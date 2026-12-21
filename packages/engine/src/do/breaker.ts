/**
 * A queue shard's circuit breakers for apps whose passes keep failing.
 *
 * A run whose app pass fails gives its slot back and waits out its retry
 * backoff parked (see `#sessionFailed` in `runmill.ts`). On its own that
 * frees the slot within milliseconds, so the shard admits the next waiting
 * run of the same task, which fails as fast: a deep backlog drains onto a dead
 * or overloaded app at about `concurrency / failure latency`, and an app
 * answering 503 because it is overloaded gets more load, not less. The
 * breaker puts the bound back.
 *
 * - **Identity.** One breaker per app, by the name the app registered under,
 *   which is what a failed pass reports. It holds the tasks of that app whose
 *   passes failed while it was counting, so a task the Worker serves, a task
 *   another app serves, and a task of the same app that keeps working are
 *   never held. A task of a dead app that has not failed yet joins on its
 *   first failure.
 * - **Opening.** Failures from two different runs, with no success between
 *   them and at most `BREAKER_OPEN_WINDOW_MS` apart. One run failing again
 *   and again is that run's own backoff, and a payload that crashes the app
 *   does not hold every other run of its task.
 * - **Open.** Admission passes over waiting items of the held tasks, in
 *   every lane of the shard, where they stand: nothing is written for them,
 *   no rate token is spent for them, and the other items of their lanes go
 *   ahead. A parked run of a held task that wakes is put back in line
 *   (`acquire` answers false) instead of being given a slot.
 * - **Probe.** Exactly one held run is let through when the probe comes
 *   due, `BREAKER_STEPS_MS` after the breaker opened (15 s, 60 s, then every
 *   5 min): the first one in line past the rotation's cursor (below), or a
 *   parked run past it whose own retry asks first. A probe that fails climbs
 *   the ladder, but no higher than 60 s until the line has been probed
 *   through once: until then each failure was a different run's, which
 *   says as much about that run's payload as about the app, and a healthy
 *   run behind N failing ones waits about N minutes rather than 5 N.
 * - **Rotation.** Each breaker remembers where in line its latest failed
 *   probe stood (score, then arrival), and the next probe goes to the first
 *   held item past that place: every held run gets a probe in turn, however
 *   many fail theirs, and a run whose payload breaks the app cannot take
 *   every probe (it goes back in line where it was, oldest, and its backoff
 *   never outlasts a step). That place is the only state, whatever the
 *   number of failing runs. "First" is across the lanes admission reads:
 *   it offers the probe only once it has read them all (`settle`). The
 *   rotation starts over from the front of the line when a probe has been
 *   due a whole step with nobody past the place to take it.
 * - **Closing.** Any run of a held task that shows the app working: its pass
 *   reached a step (the run says so with `renew`), it parked from a pass that
 *   ran (`release` without a failure), or it finished. Every held item is
 *   then admissible again, and admission takes them as lane room allows, so
 *   the backlog resumes at the queue's concurrency, not all at once.
 * - **Failing open.** A probe out for a whole lease with no failure reported
 *   is taken for one the app is serving, and an open breaker with no failure
 *   for `BREAKER_QUIET_MS` closes. Both close it, so the worst a lost signal
 *   does is what a queue without a breaker does.
 *
 * State lives on the shard's instance, not in storage. A reset or an
 * eviction loses it, and the shard then behaves as one with no breaker until
 * two runs fail again, which is a burst of about `concurrency` passes, not a
 * stuck queue; in exchange the breaker writes nothing, ever. The breakers
 * are bounded: `BREAKER_APPS_MAX` apps of `BREAKER_TASKS_MAX` tasks each,
 * past which a failure is not tracked and its task is not held.
 *
 * One breaker covers every lane of the shard. An app's health does not depend
 * on the concurrency key, and a breaker per lane would let a queue keyed by
 * tenant send each tenant's `concurrency` passes and its own probe to the
 * same dead app. A queue with `shards: N` has N shards, so N breakers per app,
 * each opening on its own failures and sending its own probe each step.
 *
 * How much reaches the app before a breaker opens: every slot that starts a
 * pass before the second failure lands. That is about `concurrency` passes
 * on a queue without keys, but up to `lanes × concurrency` on a keyed queue,
 * where every lane has its own slots. The same burst follows a reset, an
 * eviction, and a close that was not earned (the quiet close, a probe out a
 * lease). It is not bounded further: the breaker cannot hold what it has not
 * seen fail.
 *
 * Times here are the shard's virtual time (`#now`), as the queue's other
 * clocks are.
 */
import { scaledMs } from "../test-hooks";

/** Probe ladder of an open breaker, indexed by failed probes, clamped to the last. */
export const BREAKER_STEPS_MS = [15_000, 60_000, 300_000] as const;
/** The last index of `BREAKER_STEPS_MS`: an open breaker climbs no further. */
const TOP_STEP = 2;
/** The highest step before the rotation first wraps (60 s; see "Probe" above). */
const ROTATING_TOP_STEP = 1;
/** Two failures further apart than this, with nothing between, open nothing. */
export const BREAKER_OPEN_WINDOW_MS = 60_000;
/** An open breaker that hears of no failure for this long closes. */
export const BREAKER_QUIET_MS = 600_000;
/** Apps a shard tracks at once. */
export const BREAKER_APPS_MAX = 64;
/** Tasks one breaker holds. */
export const BREAKER_TASKS_MAX = 64;
/**
 * Held items one lane read passes over at most, past the items it can take,
 * in any lane: a concurrency key's, and the shared lane of items with no key.
 * An item of another task further behind them than this waits for the
 * breaker to close, however long the app stays down; the read stays bounded
 * however deep the held backlog is. A lane whose read admits nothing is not
 * read again until something could change that (`HeldLanes` in
 * `admission.ts`).
 */
export const BREAKER_SKIP_ROWS = 256;

interface Breaker {
  app: string;
  tasks: Set<string>;
  open: boolean;
  /** The run behind the latest failure while closed, for the two-run rule. */
  lastRun: string | undefined;
  lastFailureAt: number;
  /** Failed probes since it opened. */
  step: number;
  /** When the next probe may go, while open and no probe is out. */
  probeAt: number;
  probe: { runId: string; at: number; place: Place } | undefined;
  /**
   * Where the latest failed probe stood in line. Items at or before it are
   * passed over for the next probes, until the rotation wraps.
   */
  cursor: Place | undefined;
  /** Whether the rotation has wrapped since it opened: the ladder climbs past 60 s from then on. */
  wrapped: boolean;
  /** What `ask` answers for the items it holds, one object per breaker. */
  hold: GateHold;
  nominee: GateHold;
}

/**
 * Where a waiting item stands in line, as far as the rotation needs: its
 * score, then its arrival (`seq`). Both stay put when a run goes back in
 * line (`acquire` keeps the score), unlike the rest of admission order,
 * which a dispatch moves.
 */
export interface Place {
  score: number;
  seq: number;
}

/** Whether `a` stands at or before `b`. */
function atOrBefore(a: Place, b: Place): boolean {
  return a.score < b.score || (a.score === b.score && a.seq <= b.seq);
}

/** What the gate says of an item it holds: whose breaker, and whether it is the best probe so far. */
export interface GateHold {
  readonly app: string;
  /**
   * The item could take its app's due probe and stands before every other
   * one asked about so far. `settle` picks among these.
   */
  readonly nominee: boolean;
}

/**
 * What admission asks for each waiting item it reads, for one pass. It goes
 * in two parts. While admission reads its lanes, `ask` holds every item of
 * an open breaker, and marks as a nominee each item that could take a due
 * probe and stands first so far. Once every lane is read, `settle` picks
 * each due breaker's first nominee, and from then on `ask` lets exactly that
 * item through. Admission reads a lane with a chosen item again;
 * `AppBreakers.admitted` records the probe if it was taken.
 */
export interface AdmissionGate {
  /** Undefined to admit the item, or why it is held. */
  ask(taskId: string, item: { runId: string } & Place): GateHold | undefined;
  /** End the first part: the run ids let through as probes from now on. */
  settle(): ReadonlySet<string>;
  /** Whether `app`'s probe is due and none is out, so its held items may hold the probe. */
  offers(app: string): boolean;
  /** Whether any breaker `offers`. */
  readonly offering: boolean;
}

export class AppBreakers {
  #apps = new Map<string, Breaker>();
  #tasks = new Map<string, Breaker>();
  #open = 0;
  #generation = 0;

  /** Apps tracked, open or counting. */
  get size(): number {
    return this.#apps.size;
  }

  /** Tasks held or counted across all of them. */
  get taskCount(): number {
    return this.#tasks.size;
  }

  get anyOpen(): boolean {
    return this.#open > 0;
  }

  /**
   * Moves on whenever a held task stops being held (a breaker closes, a task
   * moves to another app), so a reader that remembered which waiting items
   * admission passes over knows to forget it.
   */
  get generation(): number {
    return this.#generation;
  }

  /** Whether an open breaker holds this task. */
  covers(taskId: string): boolean {
    return this.#tasks.get(taskId)?.open === true;
  }

  /** The app whose open breaker holds this task, if one does. */
  holder(taskId: string): string | undefined {
    const b = this.#tasks.get(taskId);
    return b?.open ? b.app : undefined;
  }

  /** The app's open breaker, for tests and logs. */
  state(app: string):
    | { open: boolean; step: number; probeAt: number; probe?: string; cursor?: Place; wrapped: boolean; tasks: string[] }
    | undefined {
    const b = this.#apps.get(app);
    if (!b) return undefined;
    return {
      open: b.open,
      step: b.step,
      probeAt: b.probeAt,
      probe: b.probe?.runId,
      cursor: b.cursor,
      wrapped: b.wrapped,
      tasks: [...b.tasks],
    };
  }

  /**
   * A pass of `runId`, a run of `taskId`, failed on `app`. Returns "opened"
   * when this failure opened the app's breaker.
   */
  failed(app: string, taskId: string, runId: string, now: number): "opened" | undefined {
    let b = this.#apps.get(app);
    if (!b) {
      if (this.#apps.size >= BREAKER_APPS_MAX && !this.#evictClosed()) return undefined;
      b = {
        app,
        tasks: new Set(),
        open: false,
        lastRun: undefined,
        lastFailureAt: now,
        step: 0,
        probeAt: 0,
        probe: undefined,
        cursor: undefined,
        wrapped: false,
        hold: { app, nominee: false },
        nominee: { app, nominee: true },
      };
      this.#apps.set(app, b);
    }
    const had = this.#tasks.get(taskId);
    if (had !== b) {
      // A task now served by another app moves with its route.
      if (had) this.#dropTask(had, taskId);
      if (b.tasks.size < BREAKER_TASKS_MAX) {
        b.tasks.add(taskId);
        this.#tasks.set(taskId, b);
      }
    }
    if (b.open) {
      if (b.probe?.runId === runId) {
        b.step = Math.min(b.step + 1, b.wrapped ? TOP_STEP : ROTATING_TOP_STEP);
        b.cursor = b.probe.place;
        b.probe = undefined;
        b.probeAt = now + scaledMs(BREAKER_STEPS_MS[b.step]!);
      }
      b.lastFailureAt = now;
      return undefined;
    }
    const opens =
      b.lastRun !== undefined && b.lastRun !== runId && now - b.lastFailureAt <= scaledMs(BREAKER_OPEN_WINDOW_MS);
    b.lastFailureAt = now;
    if (!opens) {
      b.lastRun = runId;
      return undefined;
    }
    b.open = true;
    this.#open++;
    b.step = 0;
    b.probe = undefined;
    b.cursor = undefined;
    b.wrapped = false;
    b.probeAt = now + scaledMs(BREAKER_STEPS_MS[0]);
    return "opened";
  }

  /**
   * A run of `taskId` showed its app working. Returns "closed" when that
   * closed an open breaker, whose held items are admissible from now on.
   */
  succeeded(taskId: string): "closed" | undefined {
    const b = this.#tasks.get(taskId);
    if (!b) return undefined;
    const wasOpen = b.open;
    this.#remove(b);
    return wasOpen ? "closed" : undefined;
  }

  /** The probe's run went away without a verdict (canceled): the next probe may go at once. */
  forget(runId: string): void {
    if (this.#open === 0) return;
    for (const b of this.#apps.values()) if (b.probe?.runId === runId) b.probe = undefined;
  }

  /**
   * Close what has failed open: a probe out for `probeTimeoutMs` with no
   * failure, and a breaker quiet for `BREAKER_QUIET_MS`. Forget counting
   * breakers whose last failure is too old to open anything. Start the
   * rotation over from the front of the line once a probe has been due a
   * whole step without going (nobody past the cursor was there to take it).
   * Returns whether anything closed.
   */
  expire(now: number, probeTimeoutMs: number): boolean {
    if (this.#apps.size === 0) return false;
    let closed = false;
    for (const b of [...this.#apps.values()]) {
      if (b.open) {
        const probeDone = b.probe !== undefined && now - b.probe.at >= probeTimeoutMs;
        if (probeDone || now - b.lastFailureAt >= scaledMs(BREAKER_QUIET_MS)) {
          this.#remove(b);
          closed = true;
        } else if (b.cursor !== undefined && b.probe === undefined && now >= this.#rotationEnds(b)) {
          b.cursor = undefined;
          b.wrapped = true;
        }
      } else if (now - b.lastFailureAt > scaledMs(BREAKER_OPEN_WINDOW_MS)) {
        this.#remove(b);
      }
    }
    return closed;
  }

  /** The gate for one admission pass, or undefined when nothing is held. */
  gate(now: number): AdmissionGate | undefined {
    if (this.#open === 0) return undefined;
    const due = new Set<Breaker>();
    for (const b of this.#apps.values()) if (b.open && b.probe === undefined && b.probeAt <= now) due.add(b);
    const best = new Map<Breaker, { runId: string } & Place>();
    let chosen: Set<string> | undefined;
    return {
      offering: due.size > 0,
      offers: (app) => {
        const b = this.#apps.get(app);
        return b !== undefined && due.has(b);
      },
      ask: (taskId, item) => {
        const b = this.#tasks.get(taskId);
        if (!b || !b.open) return undefined;
        if (chosen !== undefined) return chosen.has(item.runId) ? undefined : b.hold;
        if (!due.has(b) || (b.cursor !== undefined && atOrBefore(item, b.cursor))) return b.hold;
        const first = best.get(b);
        if (first !== undefined && atOrBefore(first, item)) return b.hold;
        best.set(b, { runId: item.runId, score: item.score, seq: item.seq });
        return b.nominee;
      },
      settle: () => (chosen ??= new Set([...best.values()].map((n) => n.runId))),
    };
  }

  /** Record the probes among items an admission pass took. */
  admitted(items: ReadonlyArray<{ runId: string; taskId: string } & Place>, now: number): void {
    if (this.#open === 0) return;
    for (const { runId, taskId, score, seq } of items) {
      const b = this.#tasks.get(taskId);
      if (b?.open && b.probe === undefined) b.probe = { runId, at: now, place: { score, seq } };
    }
  }

  /**
   * Whether a parked run of `taskId` standing at `place` and waking now may
   * have a slot. A held task may not, unless its probe is due, none is out
   * and the run stands past the rotation's cursor, in which case this run
   * is the probe.
   */
  mayResume(taskId: string, runId: string, place: Place, now: number): boolean {
    const b = this.#tasks.get(taskId);
    if (!b || !b.open) return true;
    if (b.probe === undefined && b.probeAt <= now && (b.cursor === undefined || !atOrBefore(place, b.cursor))) {
      b.probe = { runId, at: now, place: { score: place.score, seq: place.seq } };
      return true;
    }
    return b.probe?.runId === runId;
  }

  /**
   * When the shard next has to look: a probe coming due, a probe timing out,
   * a quiet breaker closing, the rotation starting over. A
   * probe already due is not a wake: admission just offered it, and whatever
   * kept it out (a full lane, a spent rate window, a pause) brings its own
   * dispatch.
   */
  nextWake(now: number, probeTimeoutMs: number): number | undefined {
    let at: number | undefined;
    const take = (t: number) => {
      if (t > now && (at === undefined || t < at)) at = t;
    };
    for (const b of this.#apps.values()) {
      if (!b.open) continue;
      if (b.probe !== undefined) take(b.probe.at + probeTimeoutMs);
      else {
        take(b.probeAt);
        if (b.cursor !== undefined) take(this.#rotationEnds(b));
      }
      take(b.lastFailureAt + scaledMs(BREAKER_QUIET_MS));
    }
    return at;
  }

  /** When a due probe nobody past the cursor took starts the rotation over: a step after it came due. */
  #rotationEnds(b: Breaker): number {
    return b.probeAt + scaledMs(BREAKER_STEPS_MS[b.step]!);
  }

  #remove(b: Breaker): void {
    if (b.open) {
      this.#open--;
      this.#generation++;
    }
    for (const t of b.tasks) if (this.#tasks.get(t) === b) this.#tasks.delete(t);
    this.#apps.delete(b.app);
  }

  #dropTask(b: Breaker, taskId: string): void {
    if (b.open) this.#generation++;
    b.tasks.delete(taskId);
    this.#tasks.delete(taskId);
    if (b.tasks.size === 0) this.#remove(b);
  }

  /** Make room for a new app by forgetting a counting one; false when all are open. */
  #evictClosed(): boolean {
    for (const b of this.#apps.values()) {
      if (!b.open) {
        this.#remove(b);
        return true;
      }
    }
    return false;
  }
}
