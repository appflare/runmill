import superjson from "superjson";
import {
  AbortRunError,
  EngineError,
  NonRetryableError,
  RetryAfterError,
  StepError,
  StepOutcomeUnknown,
  WaitpointTimeoutError,
} from "../errors";
import { parseDuration, type DurationInput } from "../duration";
import { digest128, hashStepId } from "../hash";
import { deriveBatchId, deriveChildRunId, newBatchId, newRunId, type BatchId, type RunId } from "../id";
import { deserializeError, serializeError, thrownText, withoutDetail } from "../serialize";
import { byteLength } from "../storage/spill";
import { runAsBody, unwatched, watchEnv, type BodyScope } from "./outside";
import { assertTokenId } from "../keys";
import {
  decodeBatchOutcome,
  type BatchMemberOptions,
  type BatchMemberSpec,
  type BatchOutcomePage,
  type BatchOutcomeQuery,
  type BatchRunResult,
  type BatchTriggerResult,
} from "../batch";
import {
  MAX_DRIFT_STEP_IDS,
  MAX_SPAWN_MISSES,
  UNORDERED_SEQ,
  type MemoEntry,
  type ReplayDrift,
  type ReplayOptions,
  type RecordTrigger,
  type ReplayOutcome,
  type ResolvedRetry,
  type ScheduleInfo,
  type ScheduleTickInfo,
  type RetryOptions,
  type SpanEvent,
  type StepContext,
  type StepOptions,
  type TaskContext,
  type TokenOptions,
  type SleepOptions,
  type TriggerAndWaitOptions,
  type TriggeredChild,
  type TriggerIdentity,
  type EngineLink,
} from "./types";

/**
 * A body call that starts children: what to call it in a message, whether
 * the body waits on what it starts, and its task, for a single child.
 */
interface SpawnCall {
  label: string;
  waited: boolean;
  taskId: string | undefined;
}

export const DEFAULT_RETRY: ResolvedRetry = {
  maxAttempts: 3,
  backoff: "exponential",
  minDelayMs: 5_000,
  maxDelayMs: 600_000,
};

export function resolveRetry(base: ResolvedRetry, override?: RetryOptions): ResolvedRetry {
  if (!override) return base;
  return {
    maxAttempts: override.maxAttempts ?? base.maxAttempts,
    backoff: override.backoff ?? base.backoff,
    minDelayMs: override.minDelay !== undefined ? parseDuration(override.minDelay) : base.minDelayMs,
    maxDelayMs: override.maxDelay !== undefined ? parseDuration(override.maxDelay) : base.maxDelayMs,
  };
}

/** Delay before the (attempt+1)th try, after `attempt` failures. */
export function backoffDelay(retry: ResolvedRetry, attempt: number): number {
  if (retry.backoff === "fixed") return retry.minDelayMs;
  return Math.min(retry.minDelayMs * 2 ** (attempt - 1), retry.maxDelayMs);
}

/**
 * Where a step body's argument carries its trigger scope (see
 * `stepRecordTrigger`). A registered symbol, so an app that ends up with two
 * copies of this module still finds it.
 */
const STEP_TRIGGER = Symbol.for("runmill.stepRecordTrigger");

/**
 * The `recordTrigger` of the step attempt whose body received `step`, which
 * scopes a `trigger` made inside the step to that step. The SDK reads it when
 * it runs a step body, and installs it as the ambient context's own, so a
 * call is scoped by the async context it was made in rather than by whichever
 * step happens to be executing: a trigger beside a running step, in a branch
 * of the body, belongs to the body.
 */
export function stepRecordTrigger(step: StepContext): RecordTrigger | undefined {
  return (step as { [STEP_TRIGGER]?: RecordTrigger })[STEP_TRIGGER];
}

/** Runs `work` as engine work; see `engineWorkOf`. */
export type EngineWork = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Where a run body's context carries its `EngineWork`. A registered symbol,
 * like `STEP_TRIGGER`, and enumerable, so a context spread into a scoped one
 * keeps it. It is not on the `TaskContext` type: a task body has no business
 * hiding its own I/O from the executor.
 */
const ENGINE_WORK = Symbol.for("runmill.engineWork");

/**
 * How the SDK runs work it does for the body on every pass against the
 * engine's own objects and secret (`wait.createToken`, `handle.publicToken()`
 * in an app) as engine work: counted as in flight until it settles, like a
 * step or a stream, so awaiting it is not awaiting something outside the
 * engine (see "One thing at a time" below). Undefined for a context that is
 * not a run body's, and for a step body's (see `withoutEngineWork`).
 */
export function engineWorkOf(ctx: TaskContext): EngineWork | undefined {
  return (ctx as { [ENGINE_WORK]?: EngineWork })[ENGINE_WORK];
}

/**
 * Where a run body's context carries its `EngineLink`, the same way as its
 * `EngineWork`: a registered symbol, enumerable so a scoped context keeps
 * it, and off the `TaskContext` type.
 */
const ENGINE_LINK = Symbol.for("runmill.engineLink");

/**
 * The run object hosting the pass whose body `ctx` belongs to, for the SDK's
 * own calls (see `EngineLink`). Undefined outside a pass that runs inside the
 * engine, such as an app's.
 */
export function engineLinkOf(ctx: TaskContext): EngineLink | undefined {
  return (ctx as { [ENGINE_LINK]?: EngineLink })[ENGINE_LINK];
}

/**
 * Where a run body's context carries its pass-end signal, the same way as
 * its `EngineWork`: a registered symbol, enumerable so a scoped context
 * keeps it, and off the `TaskContext` type.
 */
const PASS_END = Symbol.for("runmill.passEnd");

/**
 * A signal that aborts when the pass is over for the body `ctx` belongs to:
 * the pass suspended (a wait parked, a step is retried later, the host
 * detached), the engine failed the run, or the body settled. A body whose
 * pass suspended is never resumed, and its promise never settles, so this is
 * the only way it learns that the code still running in it, and any
 * resource it holds, will not be continued. An SDK adapter uses it to stop
 * the body and release what it holds; a body has no reason to read it.
 * Undefined for a context no pass made.
 */
export function passEndOf(ctx: TaskContext): AbortSignal | undefined {
  return (ctx as { [PASS_END]?: AbortSignal })[PASS_END];
}

/** Where a run body's context carries its concurrency mark, like `PASS_END`. */
const PASS_CONCURRENT = Symbol.for("runmill.passConcurrent");

/**
 * Marks the pass `ctx` belongs to as running operations side by side, as
 * the executor does itself when one starts while another is in flight (see
 * `concurrent`). For an SDK adapter that queues the body's operations and
 * runs them one at a time: the executor then sees one at a time, and would
 * judge their order as if the body's code had fixed it. Undefined for a
 * context no pass made.
 */
export function markConcurrentOf(ctx: TaskContext): (() => void) | undefined {
  return (ctx as { [PASS_CONCURRENT]?: () => void })[PASS_CONCURRENT];
}

/**
 * The one switch between the two levels of work a task body does outside a
 * step. Calls through `ctx.env` and the global `fetch` are seen as they
 * start (see `outside.ts`); work that kept the body waiting until a timer
 * fired is seen as time passing (see `opaque`).
 *
 * - **Fail:** time passing turns order matching off for the rest of the
 *   pass, and a call after it that would start a new child while an
 *   earlier pass's child is unclaimed fails the run (`outsideError`). This
 *   is the behaviour from before calls were seen as they start.
 * - **Warn,** while `enforce` is false: a call seen as it starts that the
 *   timer did not see (fast I/O, a call nothing awaits) logs a warning to
 *   the run's logs before the next engine operation, once per pass (see
 *   `warnOutside`), and changes nothing else.
 *
 * With `enforce` true, such a call counts as time passing does. A later
 * release turns it on, after the warnings show what it would fail. Not an
 * option: tests flip it to check the enforced path.
 */
export const outsideCalls: { enforce: boolean } = { enforce: false };

/** Where a warning about a call outside a step points. */
const OUTSIDE_DOCS = "https://runmill.dev/docs/concepts/child-runs#where-order-matching-stops";

/**
 * `ctx` without its `EngineWork`, for the context a step body runs with:
 * inside a step everything is already the step's work.
 */
export function withoutEngineWork<C extends TaskContext>(ctx: C): C {
  return { ...ctx, [ENGINE_WORK]: undefined };
}

/**
 * What names a batch in a task body: every member's task and serialized
 * payload, in order, as one string the executor digests once per call. Each
 * part carries its length, so no two lists of members spell the same string.
 * Member options are not part of it, as a trigger's options are not.
 */
export function batchIdentity(members: ReadonlyArray<{ taskId: string; payload: string }>): string {
  const parts: string[] = [];
  for (const m of members) parts.push(`${m.taskId.length}:${m.taskId}${m.payload.length}:${m.payload}`);
  return parts.join("");
}

/**
 * The memo key of a spawn in a task body, which a child's or batch's derived
 * id is computed from: the scope (`$spawn:<taskId>` for a `triggerAndWait`,
 * `$spawn:$batch` for a batch) and the call's name in it. `n` counts
 * identical calls before it in the same pass. For tests and tools that need
 * to predict an id; the executor names calls with the same rule.
 */
export function spawnMemoKey(
  scope: { taskId: string } | "batch",
  identity: TriggerIdentity,
  n = 0
): string {
  const tag = identityTag(identity);
  const name = tag.startsWith("k:") ? tag : `${tag}#${n}`;
  return `${scope === "batch" ? "$spawn:$batch" : `$spawn:${scope.taskId}`}/${name}`;
}

/**
 * `identityTag` of a payload, from the platform's SHA-256, which is native and
 * asynchronous. A batch's identity string grows with its members (1.7 MB for
 * 10,000 small objects), and the synchronous `digest128` takes 35 ms over
 * that where this takes 1. The digest is the same, so the tag is too.
 */
async function payloadTagAsync(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let hex = "";
  for (let i = 0; i < 16; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `p:${hex}`;
}

/**
 * What a call asked for, digested: `k:` and the caller's key, or `p:` and
 * the serialized payload. A keyed call's name is this alone; a payload's is
 * this and the call's count among identical ones (see `triggerName`).
 */
function identityTag(identity: TriggerIdentity): string {
  if ("idempotencyKey" in identity && typeof identity.idempotencyKey === "string") {
    return `k:${digest128(identity.idempotencyKey)}`;
  }
  return `p:${digest128((identity as { payload: string }).payload)}`;
}

/**
 * Run one replay pass by invoking the task function against its memo.
 * Completed steps return cached results. The first unfinished sleep, retry
 * delay, or token wait suspends the pass.
 *
 * Parking leaves its promise unsettled, so user error handling cannot catch
 * suspension as an exception. The executor returns the suspension outcome
 * through a second promise raced against the task body. Engine calls made by
 * code that continues after suspension are skipped and produce a warning.
 */
export async function executeReplay<P, Env>(opts: ReplayOptions<P, Env>): Promise<ReplayOutcome> {
  const { store, now } = opts;
  const warn = opts.warn ?? (() => {});
  const taskRetry = resolveRetry(DEFAULT_RETRY, opts.retry);
  const runAttempts = opts.runAttempts ?? 0;

  /**
   * The delay before the next attempt after `err` failed attempt `attempt`
   * of `what`, or undefined when it gets none: the budget is spent, `err` is
   * a `NonRetryableError`, or `onError` said so. A `RetryAfterError` gives
   * its own delay, and `onError` is asked about anything else. Decided only
   * on the pass that saw the failure: what it decides is stored as the
   * step's or the run's outcome.
   */
  function retryDelay(
    retry: ResolvedRetry,
    onError: RetryOptions["onError"],
    err: unknown,
    attempt: number,
    what: string
  ): number | undefined {
    if (attempt >= retry.maxAttempts || err instanceof NonRetryableError) return undefined;
    try {
      if (err instanceof RetryAfterError) return parseDuration(err.delay);
      const decision = onError?.(err, { attempt });
      if (decision === undefined) return backoffDelay(retry, attempt);
      if ("delay" in decision) return parseDuration(decision.delay);
      return decision.retry === false ? undefined : backoffDelay(retry, attempt);
    } catch (decideErr) {
      const source = err instanceof RetryAfterError ? "RetryAfterError" : "retry.onError";
      const message = `${source} could not decide the retry of ${what}, so it gets the normal backoff: ${thrownText(
        () => (decideErr instanceof Error ? decideErr.message : decideErr),
        "(could not be read)"
      )}`;
      warn(message);
      opts.emitLog?.("warn", message);
      return backoffDelay(retry, attempt);
    }
  }

  const entries = new Map<string, MemoEntry>();
  for (const e of store.all()) entries.set(e.key, e);
  // What earlier passes recorded, as this pass found it. Drift is judged
  // against this set only: an entry this pass creates is the frontier, never
  // evidence that the code changed.
  const recorded = new Set(entries.keys());

  const counters = new Map<string, number>();
  const encountered = new Set<string>();
  let seq = 0;
  let closed = false; // a suspension won this pass
  let done = false; // the pass returned (any outcome)
  let driftWarned = false;
  let executing: string | null = null;
  /**
   * True once the body did something no earlier pass recorded: started a step
   * for the first time, or parked on (or passed) a sleep or token wait it had
   * never reached. Only a pass that got this far can say anything about the
   * recorded entries it skipped, because only then is it past them.
   */
  let progressed = false;
  const reordered = { ids: [] as string[], keys: new Set<string>() };
  /**
   * Operations the body was handed and that have not settled yet. Each one is
   * released by a reaction registered on its promise before the body sees
   * the promise, so the release always runs before any code that awaited it.
   * A memoized result that is already resolved still counts until that
   * reaction runs, one microtask later: a body that starts another operation
   * in the same turn did not wait for the first.
   */
  let outstanding = 0;
  /**
   * True from the first operation that began while another was outstanding.
   * Before that, every operation began after the previous one was delivered,
   * so the pass walked one chain and positions are a property of the code.
   * From then on, which operation reaches the engine next depends on which
   * of the concurrent ones settles first: a token completed early, a memoized
   * result against a step executing for real. Order is not judged past that
   * point, and entries this pass creates past it are marked unordered so no
   * later pass judges them either. It stays set: once branches interleave,
   * positions after them depend on how they interleaved.
   *
   * Every operation the body starts counts here, a recorded `trigger` too,
   * and this is also what decides whether a call in the run body may be
   * matched by its order (see `matchByOrder`).
   */
  let concurrent = false;
  /** Operations the body has started this pass, counted as it starts them. */
  let calls = 0;
  /**
   * True from the first operation the body started after waiting on
   * something other than the engine: a macrotask went by while nothing the
   * engine tracks was in flight, so the body was awaiting a `fetch`, a timer
   * or other work outside a step. Branches that race on such work can reach
   * their calls in another order on another pass with no two operations
   * ever in flight together, so from here on order is not an identity
   * either (see `matchByOrder`). It stays set, like `concurrent`.
   *
   * A call through `ctx.env` or `fetch` the body starts outside a step is
   * seen as it starts (`outsideCall`), however fast it settles. It sets
   * this only when `outsideCalls.enforce` is on; otherwise it is warned
   * about (`warnOutside`).
   */
  let opaque = false;
  /**
   * The call outside the engine the body started since its last operation
   * began, the first one, until the next operation decides whether the
   * timer saw it.
   */
  let outsideBy: string | undefined;
  /** What `outsideError` names as having set `opaque`: a call seen starting, if one was. */
  let opaqueBy: string | undefined;
  /** Whether `opaque` was set by a call seen starting (enforced), not by time passing. */
  let opaqueByCall = false;
  let outsideWarned = false;
  /** The last step the body started this pass, for a warning's message. */
  let lastStep: string | undefined;
  /**
   * What the body's async context holds (see `outside.ts`): only whom to
   * tell, emptied when the pass ends, so a timer or client the body left
   * running keeps this holder alive and not the pass.
   */
  const bodyScope: BodyScope = { note: outsideCall };
  /** Macrotasks seen go by, and the count when the body last had nothing in flight. */
  let turns = 0;
  let idleSince = 0;
  let turnPending = false;
  /**
   * True when the engine refused an operation because the pass had already
   * ended. Only concurrent code can do that: one branch parked or finished
   * the pass while another was still on its way to its next operation, which
   * may be a recorded one this pass therefore never reached.
   */
  let cutOff = false;
  /**
   * Keys of the child and batch tokens whose spawn this pass met, for spawns
   * whose token unchanged code awaits right after the spawn returns: a batch
   * the run waits on, and a single child.
   */
  const spawnedWaits = new Set<string>();

  let onSuspend!: (o: ReplayOutcome) => void;
  const suspensionP = new Promise<ReplayOutcome>((r) => (onSuspend = r));
  /** Aborts when the pass is over for the body (see `passEndOf`). */
  const passEnd = new AbortController();
  const endPass = (): void => {
    bodyScope.note = undefined;
    if (passEnd.signal.aborted) return;
    try {
      passEnd.abort();
    } catch (err) {
      // workerd rethrows a listener's exception from abort(): it must not
      // change how the pass ends. Node and Bun do not rethrow it, they
      // report it as an uncaught exception, which this cannot catch; a
      // listener must not throw.
      warn(`a pass-end listener threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const never = () => new Promise<never>(() => {});

  function suspend(outcome: ReplayOutcome): Promise<never> {
    if (!closed && !done) {
      closed = true;
      onSuspend(outcome);
      endPass();
    }
    return never();
  }

  /**
   * End the pass with a failed run, the way a suspension ends it: the body
   * cannot catch it and carry on. For a bound the engine enforces, not for an
   * error the body could handle.
   */
  function failRun(err: EngineError): Promise<never> {
    if (!closed && !done) {
      closed = true;
      onSuspend({ type: "failed", error: serializeError(err), aborted: false, runAttempts });
      endPass();
    }
    return never();
  }

  /**
   * Memo key the next call for `id` will take, without consuming it. A caller
   * that has to know an operation's key before performing it reads it here, so
   * the key it derives from is the one the operation actually records.
   */
  function peekKey(id: string): string {
    return `${hashStepId(id)}#${counters.get(id) ?? 0}`;
  }

  function nextKey(id: string): { key: string; mySeq: number } {
    const key = peekKey(id);
    counters.set(id, (counters.get(id) ?? 0) + 1);
    return { key, mySeq: takePosition() };
  }

  /** The position of an operation the body starts now. */
  function takePosition(): number {
    beginCall();
    return seq++;
  }

  /**
   * An operation the body starts now, positioned or not: it overlaps
   * whatever is still outstanding. Returns its index among the pass's calls.
   */
  function beginCall(): number {
    if (outstanding > 0) concurrent = true;
    else if (turns !== idleSince && !opaque) {
      opaque = true;
      opaqueBy = outsideBy;
    }
    if (outsideBy !== undefined) {
      // The timer did not see the call, and order still matches: the one
      // place where enforcing would have changed what this pass does.
      if (inOrder()) warnOutside(outsideBy);
      outsideBy = undefined;
    }
    return calls++;
  }

  /** Whether order may still identify a call: see `concurrent` and `opaque`. */
  const inOrder = () => !concurrent && !opaque;

  /**
   * The body started `what`, a call outside the engine (see `outside.ts`).
   * Only the body's own async context reports here: a step and engine work
   * run in another (see `engineScoped` and `attemptStep`), and so does
   * everything they start, also after they return. Nothing reports once the
   * pass ended (`bodyScope`).
   *
   * Enforced, the call turns order matching off as time passing does.
   * Otherwise the next operation decides (`beginCall`): if the timer saw no
   * time pass, the call is warned about.
   */
  function outsideCall(what: string): void {
    if (closed || done || opaque) return;
    if (outsideCalls.enforce) {
      opaque = true;
      opaqueBy = what;
      opaqueByCall = true;
      return;
    }
    outsideBy ??= what;
  }

  /**
   * Warn, once per pass, that the body started `what` outside a step and
   * the timer did not see it: the run continues as it did before calls
   * were seen as they start (see `outsideCalls`). To the run's logs, which
   * the dashboard and the API show, and the host's log.
   */
  function warnOutside(what: string): void {
    if (outsideWarned) return;
    outsideWarned = true;
    const where = lastStep === undefined ? "before any step" : `after step "${lastStep}"`;
    const message =
      `the task body called ${what} outside a step (${where}), and went on to a Runmill call. A call ` +
      `outside a step is not recorded, so a later pass can get another answer or get it in another ` +
      `order, and a trigger or batch after it can then keep a child an earlier pass started for a ` +
      `different call. This release only warns when the call answers quickly or is not awaited; a ` +
      `later release will fail the run, as it already does when the call takes a while. Do I/O ` +
      `inside a step.do. See ${OUTSIDE_DOCS}`;
    warn(message);
    opts.emitLog?.("warn", message);
  }

  /**
   * Run `work` as engine work: in no body's async context (see
   * `outside.ts`), so what it calls through the body's bindings, and every
   * `fetch` it makes, is the engine's. That holds for everything it starts.
   */
  function engineScoped<T>(work: () => Promise<T>): Promise<T> {
    try {
      return unwatched(work);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /**
   * The body has nothing in flight. Count the next macrotask, so the next
   * operation can tell whether one went by before it (see `opaque`). One
   * timer at a time, however many operations settle in one turn.
   */
  function idle(): void {
    idleSince = turns;
    if (turnPending) return;
    turnPending = true;
    setTimeout(() => {
      turnPending = false;
      turns += 1;
    }, 0);
  }

  /** The `seq` a new entry at this position is stored with. */
  function seqToRecord(mySeq: number): number {
    return concurrent ? UNORDERED_SEQ + mySeq : mySeq;
  }

  /** Whether the body attempt this pass runs recorded `entry`. */
  function ofThisAttempt(entry: MemoEntry): boolean {
    return (entry.bodyAttempt ?? 0) === runAttempts;
  }

  /** Count an operation as outstanding until its promise settles. */
  function track<T>(p: Promise<T>): Promise<T> {
    outstanding += 1;
    const release = () => {
      outstanding -= 1;
      if (outstanding === 0) idle();
    };
    p.then(release, release);
    return p;
  }

  function persist(entry: MemoEntry): void {
    entries.set(entry.key, entry);
    store.put(entry);
  }

  const emitSpan = opts.emitSpan ?? (() => {});

  /**
   * Span of a parked operation. A child-completion token reports the child it
   * waits for, so the trace can link the two runs. `startedAt` is the memo
   * entry's creation time, which is the moment the run parked, even when the
   * span closes on a later pass.
   */
  function waitSpan(entry: MemoEntry, patch: Partial<SpanEvent>): SpanEvent {
    const childRunId = entry.tokenId?.startsWith("$child:")
      ? (entry.tokenId.slice("$child:".length) as RunId)
      : undefined;
    return {
      key: entry.key,
      kind: childRunId !== undefined ? "child" : "wait",
      name: entry.id,
      execution: 1,
      startedAt: entry.createdAt,
      status: "waiting",
      childRunId,
      resumeAt: entry.resumeAt,
      tokenId: entry.tokenId,
      ...patch,
    };
  }

  function checkDrift(entry: MemoEntry, mySeq: number): void {
    encountered.add(entry.key);
    if (entry.seq < 0) {
      // Pre-created entry (batch child token) meeting its await for the
      // first time. Assign its real position without reporting order drift.
      // SQLite storage never rewrites `seq`, so this branch runs on every
      // pass for such an entry, and every pass skips the comparison.
      entry.seq = seqToRecord(mySeq);
      persist(entry);
      return;
    }
    // An earlier body attempt may have taken another path to this entry,
    // so its position says nothing about this attempt's code.
    if (!ofThisAttempt(entry)) return;
    // Order is only a property of the code along one chain of operations:
    // this pass's, up to its first concurrent operation, and the recording
    // pass's, which marked the entry if it was past its own.
    if (concurrent || entry.seq >= UNORDERED_SEQ) return;
    if (entry.seq !== mySeq) {
      if (!reordered.keys.has(entry.key)) {
        reordered.keys.add(entry.key);
        if (!reordered.ids.includes(entry.id) && reordered.ids.length < MAX_DRIFT_STEP_IDS) {
          reordered.ids.push(entry.id);
        }
      }
      if (!driftWarned) {
        driftWarned = true;
        warn(
          `step order drift: "${entry.id}" was recorded at position ${entry.seq}, ` +
            `now encountered at ${mySeq}. Memoized results are matched by id, not ` +
            `position, so the cached result is still valid. Review the deploy if the reorder was unexpected.`
        );
      }
    }
  }

  function closedGuard(what: string): boolean {
    if (!closed && !done) return false;
    cutOff = true;
    warn(
      `${what} called after the run suspended. This code continued past a wait, ` +
        `for example through Promise.race. The engine skipped the call.`
    );
    return true;
  }

  /**
   * Hand an oversized result to the host, which returns the reference stored
   * in its place. Results that fit report no work, so persisting a normal step
   * stays in the same turn as its callback.
   */
  function hostSpill(result: string): Promise<string> | undefined {
    const threshold = opts.spillThreshold;
    if (!opts.spillValue || threshold === undefined) return undefined;
    if (byteLength(result) <= threshold) return undefined;
    return opts.spillValue("step", result);
  }

  async function attemptStep(
    entry: MemoEntry,
    stepOpts: StepOptions,
    fn: (step: { attempt: number }) => unknown
  ): Promise<unknown> {
    if (executing !== null) {
      throw new EngineError(
        `parallel steps are not supported: step "${entry.id}" started while ` +
          `"${executing}" was still executing. Await each step sequentially.`
      );
    }
    executing = entry.id;
    entry.attempts += 1;
    const execution = entry.attempts;
    const startedAt = now();
    const stepSpan = (patch: Partial<SpanEvent>): SpanEvent => ({
      key: entry.key,
      kind: "step",
      name: entry.id,
      execution,
      startedAt,
      status: "running",
      ...patch,
    });
    // Where a `once` attempt is: `committing` its start, inside the callback
    // (`running`), or past it (`returned`). Only a failure while `running` is
    // the callback's own, and only that one may lead to another attempt.
    let phase: "committing" | "running" | "returned" = "running";
    try {
      if (stepOpts.once) {
        // The start is stored, and durable, before the callback runs. It is
        // written before the span opens: a step's memo write closes the span
        // of the execution it settles, and this one settles nothing.
        entry.startedAt = startedAt;
        if (opts.startId !== undefined) entry.startId = opts.startId;
        persist(entry);
        phase = "committing";
        await opts.commitStart?.(entry);
        phase = "running";
        // Another branch ended the pass meanwhile. The callback has not run,
        // but the start is stored, so the next pass reads it as unknown.
        if (closed || done) return never();
      }
      // On a `once` step, a throw from here to `fn` (opening the span, an
      // injected failure) fails the attempt as the callback throwing would,
      // though the callback has not run, and `retry` may run the next one.
      // That is safe. Ending the pass instead would leave the committed start
      // with no outcome, and the next pass would report the step unknown,
      // for good, over a callback that never ran. An injected failure stands
      // in for the callback throwing on purpose.
      emitSpan(stepSpan({}));
      const injected = opts.injectStepFailure?.(entry.id, entry.attempts);
      if (injected) throw injected;
      const step: StepContext = { attempt: entry.attempts };
      Object.defineProperty(step, STEP_TRIGGER, { value: stepTriggers(entry.key) });
      const value = await fn(step);
      phase = "returned";
      if (closed || done) {
        emitSpan(stepSpan({ endedAt: now(), status: "completed" }));
        warn(`step "${entry.id}" finished after the run suspended; its result was discarded for this pass`);
        return never();
      }
      const result = superjson.stringify(value);
      const spilled = hostSpill(result);
      const stored = spilled === undefined ? result : await spilled;
      entry.status = "completed";
      entry.result = stored;
      entry.error = undefined;
      entry.resumeAt = undefined;
      entry.startedAt = undefined;
      entry.startId = undefined;
      persist(entry);
      emitSpan(stepSpan({ endedAt: now(), status: "completed" }));
      // The body gets what every later pass gets, the value read back from
      // what was stored, not the value the callback returned. A class
      // instance, an `Error` or a `Date` inside one does not survive the
      // round trip as itself, and a body that built a payload from the live
      // value on this pass and from the stored one on the next would name
      // two different calls. The cost is one parse of the result: about
      // 13 us for 1 KB and 16 ms for 1 MB.
      return superjson.parse(result);
    } catch (err) {
      if (closed || done) {
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: serializeError(err) }));
        return never();
      }
      if (stepOpts.once && phase !== "running" && !(err instanceof EngineError)) {
        if (phase === "committing") {
          // The start may not have reached storage, and the callback has
          // not run, so this is no attempt: end the pass, and the next one
          // makes it again under the same number. Nothing is written. In an
          // app pass the start went only to the engine, which refused it or
          // never answered; if it did store it and the answer was lost, the
          // next pass reads the start and reports the outcome unknown, the
          // safe way round. In the run object a failed commit resets it.
          warn(
            `step "${entry.id}" could not store its start, so its callback did not run: ` +
              `${err instanceof Error ? err.message : String(err)}. Ending the pass to try again.`
          );
          return suspend({ type: "suspended", reason: "detach", key: entry.key, resumeAt: now(), runAttempts });
        }
        // The callback returned, and its result could not be encoded,
        // spilled or stored. Retrying would run it again. The start is
        // stored and nothing here touches it: end the pass, and the next one
        // finds the start with no outcome and reports StepOutcomeUnknown,
        // as it does for a pass cut off inside the callback. Settling the
        // step here instead would write again to a store that may just have
        // failed; the span stays open for that pass to close.
        warn(
          `step "${entry.id}" returned, but its result could not be stored: ` +
            `${err instanceof Error ? err.message : String(err)}. It will not run again; ` +
            `the next pass reports its outcome as unknown.`
        );
        return suspend({ type: "suspended", reason: "detach", key: entry.key, resumeAt: now(), runAttempts });
      }
      if (err instanceof AbortRunError) {
        entry.startedAt = undefined;
        entry.startId = undefined;
        entry.status = "failed";
        entry.aborted = true;
        entry.error = serializeError(err);
        persist(entry);
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error }));
        throw err;
      }
      if (err instanceof EngineError) {
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: serializeError(err) }));
        throw err;
      }
      if (stepOpts.once && err instanceof StepOutcomeUnknown) {
        // The callback says it cannot tell whether it took effect (the
        // Effect adapter does for an attempt past its timeout): stored as a
        // cut-off attempt is, and never retried.
        return outcomeUnknown(entry);
      }
      entry.startedAt = undefined;
      entry.startId = undefined;
      const delay = retryDelay(
        resolveRetry(taskRetry, stepOpts.retry),
        stepOpts.retry?.onError ?? opts.retry?.onError,
        err,
        entry.attempts,
        `step "${entry.id}"`
      );
      if (delay === undefined) {
        entry.status = "failed";
        entry.error = serializeError(err);
        persist(entry);
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error }));
        throw new StepError(entry.id, err, entry.attempts);
      }
      const resumeAt = now() + delay;
      entry.status = "pending";
      entry.resumeAt = resumeAt;
      entry.error = serializeError(err);
      persist(entry);
      emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error, resumeAt }));
      return suspend({ type: "suspended", reason: "retry", key: entry.key, resumeAt, runAttempts });
    } finally {
      executing = null;
    }
  }

  /**
   * Fail a `once` step whose attempt `entry.attempts` started and stored no
   * outcome, with `StepOutcomeUnknown`. A pending entry is settled as failed
   * first, keeping `startedAt`, so every later pass reads the same outcome
   * without writing; the span of the attempt closes here, from its start.
   */
  function outcomeUnknown(entry: MemoEntry): Promise<never> {
    const err = new StepOutcomeUnknown(entry.id, entry.attempts);
    if (entry.status === "pending") {
      const span: SpanEvent = {
        key: entry.key,
        kind: "step",
        name: entry.id,
        execution: entry.attempts,
        startedAt: entry.startedAt ?? now(),
        status: "running",
      };
      emitSpan(span);
      entry.status = "failed";
      entry.error = serializeError(err);
      entry.resumeAt = undefined;
      persist(entry);
      emitSpan({ ...span, endedAt: now(), status: "failed", error: entry.error });
    }
    return Promise.reject(err);
  }

  function stepDo(id: string, optsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
    return track(stepDoUntracked(id, optsOrFn, maybeFn));
  }

  function stepDoUntracked(id: string, optsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
    const stepOpts: StepOptions = typeof optsOrFn === "function" ? {} : ((optsOrFn as StepOptions) ?? {});
    const fn = (typeof optsOrFn === "function" ? optsOrFn : maybeFn) as
      | ((step: { attempt: number }) => unknown)
      | undefined;
    if (typeof fn !== "function") {
      return Promise.reject(new EngineError(`step.do("${id}") requires a function`));
    }
    if (closedGuard(`step.do("${id}")`)) return never();

    const { key, mySeq } = nextKey(id);
    lastStep = id;
    return stepAt(id, key, mySeq, stepOpts, fn);
  }

  /** A step under `key`, which the caller took along with its position. */
  function stepAt(
    id: string,
    key: string,
    mySeq: number,
    stepOpts: StepOptions,
    fn: (step: { attempt: number }) => unknown
  ): Promise<unknown> {
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      // A `once` attempt started and stored no outcome. Read whatever the
      // step's options are now: the start was stored by code that asked.
      if (existing.startedAt !== undefined && existing.status !== "completed") {
        return outcomeUnknown(existing);
      }
      if (existing.status === "completed") {
        return Promise.resolve(superjson.parse(existing.result!));
      }
      if (existing.status === "failed") {
        if (existing.aborted) {
          return Promise.reject(new AbortRunError(existing.error?.message ?? "aborted"));
        }
        return Promise.reject(new StepError(id, deserializeError(existing.error), existing.attempts));
      }
      // This retry was scheduled by an earlier pass.
      if (existing.resumeAt !== undefined && existing.resumeAt > now()) {
        return suspend({
          type: "suspended",
          reason: "retry",
          key,
          resumeAt: existing.resumeAt,
          runAttempts,
        });
      }
      if (opts.beforeStep?.(id) === "detach") {
        return suspend({ type: "suspended", reason: "detach", key, resumeAt: now(), runAttempts });
      }
      return unwatched(() => attemptStep(existing, stepOpts, fn));
    }

    if (opts.beforeStep?.(id) === "detach") {
      return suspend({ type: "suspended", reason: "detach", key, resumeAt: now(), runAttempts });
    }
    const entry: MemoEntry = {
      key,
      id,
      kind: "step",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    entries.set(key, entry);
    progressed = true;
    return unwatched(() => attemptStep(entry, stepOpts, fn));
  }

  /**
   * Park on a wait, or stay resident when the host offers to. A resident
   * wait keeps the pass alive: the host settles its promise when the sleep
   * elapses or the token completes, the entry is recorded as it would be on
   * the next pass, and the body continues here. `detach` parks the wait the
   * ordinary way, ending the pass.
   */
  function stay(entry: MemoEntry, park: () => Promise<never>): Promise<unknown> {
    const resident = opts.residentWait?.(entry);
    if (resident === undefined) return park();
    return resident.then((result) => {
      if (closed || done) return never();
      if (result.type === "detach") return park();
      if (result.type === "failed") {
        entry.status = "failed";
        entry.error = result.error;
        persist(entry);
        emitSpan(waitSpan(entry, { endedAt: now(), status: "failed", error: entry.error }));
        throw new WaitpointTimeoutError(entry.tokenId);
      }
      entry.status = "completed";
      if (result.result !== undefined) entry.result = result.result;
      if (entry.kind === "token") entry.resumeAt = undefined;
      persist(entry);
      emitSpan(waitSpan(entry, { endedAt: now(), status: "completed" }));
      return entry.kind === "token" ? superjson.parse(entry.result ?? "null") : undefined;
    });
  }

  /**
   * The memo id of a sleep: `$sleep` for one known by its position among
   * the body's sleeps, `$sleep:<id>` for a named one, as a named token wait
   * is `$token:<id>`.
   */
  function sleepId(sleepOpts: SleepOptions | undefined, what: string): string {
    const id = sleepOpts?.id;
    if (id === undefined) return "$sleep";
    if (typeof id !== "string" || id.length === 0) throw new EngineError(`${what}: id must be a non-empty string`);
    return `$sleep:${id}`;
  }

  function parkSleep(id: string, resumeAtOf: () => number): Promise<void> {
    return track(parkSleepUntracked(id, resumeAtOf));
  }

  function parkSleepUntracked(id: string, resumeAtOf: () => number): Promise<void> {
    if (closedGuard(`wait ("${id}")`)) return never();
    const { key, mySeq } = nextKey(id);
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      if (existing.status === "completed") return Promise.resolve();
      if (existing.resumeAt !== undefined && existing.resumeAt <= now()) {
        existing.status = "completed";
        persist(existing);
        emitSpan(waitSpan(existing, { endedAt: now(), status: "completed" }));
        return Promise.resolve();
      }
      return stay(existing, () =>
        suspend({ type: "suspended", reason: "sleep", key, resumeAt: existing.resumeAt, runAttempts })
      ) as Promise<void>;
    }
    const resumeAt = resumeAtOf();
    const entry: MemoEntry = {
      key,
      id,
      kind: "sleep",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      resumeAt,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    progressed = true;
    if (resumeAt <= now()) {
      entry.status = "completed";
      persist(entry);
      emitSpan(waitSpan(entry, { endedAt: now(), status: "completed" }));
      return Promise.resolve();
    }
    persist(entry);
    emitSpan(waitSpan(entry, {}));
    return stay(entry, () =>
      suspend({ type: "suspended", reason: "sleep", key, resumeAt, runAttempts })
    ) as Promise<void>;
  }

  function forToken(tokenOpts: TokenOptions = {}): Promise<unknown> {
    return track(forTokenUntracked(tokenOpts));
  }

  function forTokenUntracked(tokenOpts: TokenOptions): Promise<unknown> {
    if (tokenOpts.id !== undefined) {
      try {
        assertTokenId(tokenOpts.id, "wait.forToken");
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const stepId = tokenOpts.id !== undefined ? `$token:${tokenOpts.id}` : "$token";
    if (closedGuard(`wait.forToken ("${stepId}")`)) return never();
    const { key, mySeq } = nextKey(stepId);
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      if (existing.status === "completed") {
        emitSpan(waitSpan(existing, { endedAt: now(), status: "completed" }));
        return Promise.resolve(superjson.parse(existing.result!));
      }
      if (existing.status === "failed") {
        emitSpan(waitSpan(existing, { endedAt: now(), status: "failed", error: existing.error }));
        return Promise.reject(new WaitpointTimeoutError(existing.tokenId));
      }
      if (existing.resumeAt !== undefined && existing.resumeAt <= now()) {
        const err = new WaitpointTimeoutError(existing.tokenId);
        existing.status = "failed";
        existing.error = serializeError(err);
        persist(existing);
        emitSpan(waitSpan(existing, { endedAt: now(), status: "failed", error: existing.error }));
        return Promise.reject(err);
      }
      return stay(existing, () =>
        suspend({ type: "suspended", reason: "token", key, resumeAt: existing.resumeAt, runAttempts })
      );
    }
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      tokenId: tokenOpts.id ?? key,
      resumeAt: tokenOpts.timeout !== undefined ? now() + parseDuration(tokenOpts.timeout) : undefined,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    progressed = true;
    persist(entry);
    emitSpan(waitSpan(entry, {}));
    return stay(entry, () =>
      suspend({ type: "suspended", reason: "token", key, resumeAt: entry.resumeAt, runAttempts })
    );
  }

  /**
   * Create every child-completion token before the parent awaits a child. A
   * later child can then settle while the parent waits for an earlier sibling.
   * A sequence of -1 marks a token the task body has not awaited yet.
   */
  function preCreateChildToken(childRunId: RunId): void {
    const stepId = `$token:$child:${childRunId}`;
    const key = `${hashStepId(stepId)}#0`;
    if (entries.has(key)) return;
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: -1,
      status: "pending",
      attempts: 0,
      tokenId: `$child:${childRunId}`,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    persist(entry);
    // The child span opens where the child was triggered, not where the parent
    // awaits it, so a batch shows every child starting together.
    emitSpan(waitSpan(entry, {}));
  }

  /**
   * Create the waitpoint a batch parks on, ahead of awaiting it. This is the
   * same pre-created-entry pattern single children use, and it is what makes a
   * batch that settles before its parent parks safe: the entry the batch
   * object completes already exists by the time the batch can finish.
   */
  function preCreateBatchToken(batchId: BatchId): void {
    const stepId = `$token:$batch:${batchId}`;
    const key = `${hashStepId(stepId)}#0`;
    if (entries.has(key)) return;
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: -1,
      status: "pending",
      attempts: 0,
      tokenId: `$batch:${batchId}`,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    persist(entry);
    emitSpan(waitSpan(entry, {}));
  }

  /**
   * The memoized step that starts one `triggerAndWait` child or one batch.
   *
   * `scope` is `$spawn:<taskId>` for a `triggerAndWait` and `$spawn:$batch`
   * for a batch, and which entry of it the call takes follows the rule a
   * `trigger` in the run body follows (see "Which recorded entry a call in
   * the run body takes" below): its key, its exact payload, its order while
   * the body is sequential, or a new entry. The step's key is that entry's,
   * and `start` derives the child's run id (or the batch id) from it, so a
   * pass whose spawn left no entry behind asks for the run that already
   * exists.
   *
   * The position is taken in the turn the body makes the call, so it is
   * where the body reached it. A batch's identity waits for its digest (`tag`
   * is then a promise); identical calls share a digest, so which of them
   * counts first does not matter.
   *
   * `waited` names a call the body waits on (`triggerAndWait`,
   * `batchTriggerAndWait`), which a payload that changes on every pass inside
   * concurrent code would keep waiting on a new child forever; see
   * `boundSpawnMiss`.
   */
  function spawnStep(
    scope: string,
    tag: string | Promise<string>,
    call: SpawnCall,
    start: (key: string) => Promise<Record<string, unknown>>
  ): Promise<unknown> {
    if (closedGuard(call.label)) return never();
    const order = calls;
    const mySeq = takePosition();
    // Waited and unwaited batches share a scope (see `fits`).
    const kind = scope === "$spawn:$batch" ? call.waited : undefined;
    const enter = (key: string, byOrder: boolean): Promise<unknown> => {
      if (entries.has(key)) {
        if (byOrder) {
          takenByOrder.add(key);
          warnChanged(scope, call);
        }
      } else {
        if (call.waited && boundSpawnMiss(scope, call)) return never();
        warnUnmatched(scope, call);
        missed.push({ scope, key, call });
      }
      return stepAt("$spawn", key, mySeq, {}, async () => {
        const made = await start(key);
        return { ...made, ...placeNote(order) };
      });
    };
    const act = (d: Decision): Promise<unknown> => ("refuse" in d ? failRun(d.refuse) : enter(d.key, d.byOrder));
    const reach = (t: string): Promise<unknown> => {
      const n = countCall(scope, t);
      const known = matchKnown(scope, t, kind);
      if (known.key !== undefined) return enter(known.key, false);
      const decided = matchByOrder(scope, t, n, kind, call, known.shifted);
      if (!(decided instanceof Promise)) return act(decided);
      return decided.then((d) => {
        if (closed || done) {
          cutOff = true;
          return never();
        }
        return act(d);
      });
    };
    if (typeof tag === "string") return track(reach(tag));
    // A digest that arrives after the pass ended is a call the engine never
    // got to: like one `closedGuard` turns away, but nothing the body did.
    return track(
      tag.then((t) => {
        if (!closed && !done) return reach(t);
        cutOff = true;
        return never();
      })
    );
  }

  /**
   * Remember the token unchanged code awaits as soon as this spawn returns,
   * so a pass that meets the spawn and not the token can say the await is
   * gone: a batch the run waited on that now fires and forgets, or a child
   * whose spawn now feeds something else. Recorded tokens only matter, and a
   * fire-and-forget batch never had one.
   */
  function noteSpawn(memoized: unknown): void {
    const child = spawnedChild(memoized);
    if (child !== undefined) {
      spawnedWaits.add(`${hashStepId(`$token:$child:${child}`)}#0`);
      return;
    }
    const batchId = (memoized as { batchId?: unknown } | null)?.batchId;
    if (typeof batchId === "string") spawnedWaits.add(`${hashStepId(`$token:$batch:${batchId}`)}#0`);
  }

  /**
   * Start one child and wait for it. A single child is not a batch and mints
   * no batch id: its spawn hands the run id back and the child settles against
   * its parent directly, completing the token this waits on.
   */
  async function triggerAndWait(
    taskId: string,
    payload: unknown,
    options: TriggerAndWaitOptions = {}
  ): Promise<unknown> {
    const spawn = opts.spawnChildren;
    if (!spawn) {
      throw new EngineError(
        "triggerAndWait is unavailable because this execution host cannot enqueue child runs"
      );
    }
    const payloadJson = superjson.stringify(payload);
    const identity: TriggerIdentity =
      options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : { payload: payloadJson };
    // A host with no run identity is a unit test driving the executor
    // directly, which mints instead (see `sealBatch`).
    const runId = opts.runInfo?.id;
    const call = { label: `triggerAndWait of "${taskId}"`, waited: true, taskId };
    const memoized = await spawnStep(`$spawn:${taskId}`, identityTag(identity), call, async (key) => {
      const childRunId = runId === undefined ? newRunId() : await deriveChildRunId(runId, taskId, key, 0);
      await spawn([{ childRunId, taskId, payload: payloadJson }]);
      return { runIds: [childRunId] };
    });
    noteSpawn(memoized);
    const childRunId = spawnedChild(memoized);
    if (childRunId === undefined) {
      throw new EngineError(`triggerAndWait of "${taskId}" found a spawn record with no child in it`);
    }
    preCreateChildToken(childRunId);
    // The child's terminal state completes this token (see run DO).
    return forToken({ id: `$child:${childRunId}` });
  }

  type BatchItem = { taskId: string; payload: unknown; options?: BatchMemberOptions };

  const encodeMembers = (items: BatchItem[]): BatchMemberSpec[] =>
    items.map((item) => ({
      taskId: item.taskId,
      payload: superjson.stringify(item.payload),
      options: item.options,
    }));

  /** The child a `triggerAndWait` spawn memo (`{ runIds: [id] }`) names. */
  function spawnedChild(memoized: unknown): RunId | undefined {
    const runIds = (memoized as { runIds?: unknown } | null)?.runIds;
    return Array.isArray(runIds) && runIds.length === 1 ? (runIds[0] as RunId) : undefined;
  }

  /** Stream one batch's members into its object and seal it, exactly once. */
  function sealBatch(items: BatchItem[], waited: boolean): Promise<unknown> {
    // The members are encoded on every pass, because their payloads are what
    // names the batch; the encoding is then reused by the step that sends them.
    const members = encodeMembers(items);
    const call = {
      label: waited ? "batchTriggerAndWait" : "batchTrigger",
      waited,
      taskId: undefined,
    };
    const runId = opts.runInfo?.id;
    // The id is derived from this run and the batch's name, so every attempt
    // of this one spawn, and every pass that reaches it with nothing recorded,
    // names the same batch object: a first attempt whose seal landed and whose
    // response was lost is not orphaned, it is the batch the retry finds and
    // re-seals with the same total.
    //
    // A host with no run identity has no run to derive from. That is a unit
    // test driving the executor directly, where there is no batch object to
    // strand, so it mints instead.
    //
    // The appends and the seal are the side effect the memo guards, so the
    // whole streaming sequence happens inside the step. The memo that survives
    // is a few dozen bytes at any batch size. The host hook is required only
    // when the step actually runs, so a run replaying a batch already created
    // never needs it.
    return spawnStep("$spawn:$batch", payloadTagAsync(batchIdentity(members)), call, async (key) => {
      const create = opts.createBatch;
      if (!create) {
        throw new EngineError(
          "batch triggers are unavailable because this execution host cannot create batches"
        );
      }
      const batchId = runId === undefined ? newBatchId() : await deriveBatchId(runId, key);
      await create({ batchId, members, waitToken: waited ? `$batch:${batchId}` : undefined });
      // `waited` says which kind of call the entry belongs to (see `spawnStep`).
      return { batchId, total: items.length, waited };
    });
  }

  async function readOutcomes(
    batchId: BatchId,
    query: BatchOutcomeQuery
  ): Promise<BatchOutcomePage<unknown>> {
    if (!opts.readBatchOutcomes) {
      throw new EngineError(
        "batch outcomes are unavailable because this execution host cannot read batches"
      );
    }
    const page = await opts.readBatchOutcomes(batchId, query);
    return {
      outcomes: page.outcomes.map((row) => decodeBatchOutcome(row, (json) => superjson.parse(json))),
      cursor: page.cursor,
    };
  }

  async function batchTriggerAndWait(items: BatchItem[]): Promise<BatchRunResult<unknown>> {
    const memoized = await sealBatch(items, true);
    noteSpawn(memoized);
    const { batchId, total } = memoized as { batchId: BatchId; total: number };
    // Park on the batch, never on its members: one waitpoint, one wake.
    preCreateBatchToken(batchId);
    const totals = (await forToken({ id: `$batch:${batchId}` })) as {
      total?: number;
      succeeded?: number;
      failed?: number;
      canceled?: number;
    };
    return {
      batchId,
      total: totals.total ?? total,
      succeeded: totals.succeeded ?? 0,
      failed: totals.failed ?? 0,
      canceled: totals.canceled ?? 0,
      // Paging reads the batch object: engine work, so it counts as in
      // flight like any operation, and is not work outside the engine.
      outcomes: (query = {}) => {
        beginCall();
        return track(engineScoped(() => readOutcomes(batchId, query)));
      },
    };
  }

  async function batchTrigger(items: BatchItem[]): Promise<BatchTriggerResult> {
    const memoized = await sealBatch(items, false);
    noteSpawn(memoized);
    const { batchId, total } = memoized as BatchTriggerResult;
    return { batchId, total };
  }

  /**
   * Name one trigger inside a step attempt: the caller's idempotency key, or
   * the payload's digest and the call's occurrence among the identical calls
   * the attempt has made so far. `counts` starts empty with each attempt.
   */
  function triggerName(counts: Map<string, number>, taskId: string, identity: TriggerIdentity): string {
    const tag = identityTag(identity);
    if (tag.startsWith("k:")) return tag;
    const same = `${taskId}\n${tag}`;
    const n = counts.get(same) ?? 0;
    counts.set(same, n + 1);
    return `${tag}#${n}`;
  }

  /**
   * The trigger scope of one step attempt. Nothing is recorded, because the
   * step's result is the memo; every attempt of the step names its calls the
   * same way, so a retried step asks for the same children, whatever order
   * its own concurrent code reaches them in.
   *
   * Order is never an identity here. An attempt is a fresh execution, and
   * plain I/O between its triggers is legitimate in a step and can reorder
   * them without the engine seeing anything. So a call whose payload changed
   * since the attempt before is a new child: steps are at-least-once, and an
   * `idempotencyKey` is how a call in one keeps its child.
   */
  function stepTriggers(stepKey: string): RecordTrigger {
    const counts = new Map<string, number>();
    return (taskId, identity, start) =>
      start(`${stepKey}/${triggerName(counts, taskId, identity)}`);
  }

  /**
   * The scope a body trigger or spawn entry is named in: its key up to the
   * call's name, which holds no slash. `$trigger:<taskId>`, `$spawn:<taskId>`
   * or `$spawn:$batch`. Undefined for any other entry.
   */
  function scopeOf(key: string): string | undefined {
    if (!key.startsWith("$trigger:") && !key.startsWith("$spawn:")) return undefined;
    const slash = key.lastIndexOf("/");
    return slash < 0 ? undefined : key.slice(0, slash);
  }

  /*
   * Which recorded entry a call in the run body takes.
   *
   * A call is a `trigger` (scope `$trigger:<taskId>`), a `triggerAndWait`
   * (`$spawn:<taskId>`) or a batch, waited or not (`$spawn:$batch`, where a
   * waited call takes only a waited batch; see `fits`). Its entry is the
   * first of these:
   *
   * 1. With an `idempotencyKey`: the entry with that key. Nothing else is
   *    considered.
   * 2. An entry no call of this pass has taken whose payload digest equals
   *    this call's, the lowest occurrence first.
   * 3. While the body has been sequential so far in this pass: the first
   *    entry no call of this pass has taken, in the order earlier passes
   *    recorded them. The payload changed (a time, a random value, a field a
   *    deploy added), so the child that exists is kept with the payload it
   *    was started with, and a warning says so (`warnChanged`).
   * 4. Otherwise a new entry, which starts a new child.
   *
   * Two cases fail the run instead of reaching rule 4, because rule 4 would
   * start a child that may duplicate one already running:
   *
   * - The entry this call's exact payload names, recorded by this body
   *   attempt, went to an earlier call of this pass through rule 3, and no
   *   other entry can be kept for this call. The calls of the scope changed
   *   number, order or payload (a deploy added one ahead), the earlier call
   *   got this call's child, and a new one would run this call's work twice
   *   (`shiftedError`). A call whose payload names an untaken entry, or that
   *   rule 3 can still give an entry, is not refused.
   * - The pass has awaited work outside the engine (`opaque`) but run
   *   nothing side by side (`concurrent`), and an untaken entry of the scope
   *   was recorded by a pass that had run nothing side by side up to it, by
   *   this body attempt, and by the code running now (`unclaimedEvidence`).
   *   This is a check that the body is deterministic: one that reads
   *   something outside a step and lets it decide which calls it makes, or
   *   what they carry, or that puts a time in a payload after such a read,
   *   fails on its first replay instead of starting a duplicate (a second
   *   charge) later (`outsideError`). Another body attempt may take another
   *   path on purpose, and other code may make other calls, so their entries
   *   are not evidence: such a call starts its child as before.
   *
   * Sequential means that since the pass began the body has never had two
   * operations in flight at once (`concurrent`): steps, waits, tokens,
   * triggers, spawns, batches, streams and outcome reads, each counted from
   * the call until its promise settles, a memoized answer too (see
   * `outstanding`). Three more conditions make that enough:
   *
   * - The body has not waited on work outside the engine either (`opaque`):
   *   no macrotask went by while nothing was in flight. A branch awaiting a
   *   `fetch` before its call is concurrency the engine cannot see as two
   *   operations at once, but it can see the time pass.
   *
   * - Only an entry recorded while its own pass was still sequential has an
   *   order to match (`order` in its result). An entry concurrent code made
   *   says nothing about where a sequential call stands.
   * - A call that would match by order first waits a macrotask, and matches
   *   by order only if the body started nothing else meanwhile. The first
   *   call of a `Promise.all` is made before its siblings start: nothing is
   *   in flight beside it yet, and its place is only its own once the engine
   *   has seen that nothing runs beside it.
   *
   * Why this is sound: concurrency made of engine operations (a `Promise.all`
   * over steps, waits and calls) shows itself as two operations in flight
   * before any branch gets an answer, on a live pass and on a replay alike,
   * and branches that differ by work outside the engine show a macrotask
   * going by first. So rule 3 only applies to code that reaches its calls
   * one after another, in the same order on every pass, where a call's place
   * among the calls of its kind is as good a name as a step's id and count.
   * Inside concurrent code order is not an identity, and only a key or an
   * exact payload matches. A step's own calls never match by order (see
   * `stepTriggers`).
   *
   * Its limits. Work outside the engine is seen as a macrotask going by, so
   * a race on work that settles within the turn (a chain of microtasks, a
   * cache already warm, a Durable Object or a `fetch` that answers at once)
   * is not, and can reach calls in another order on another pass; such a
   * body already breaks the rule that a body is deterministic and does its
   * I/O in steps. A call of that kind through `ctx.env` or the global
   * `fetch` is seen as it starts and warned about (`warnOutside`), and a
   * later release will count it here (`outsideCalls`). The other way round,
   * any wait outside the engine turns rule 3 off for the rest of the pass, a
   * sequential body's too: a call after it that would start a new child
   * fails the run (the second case above) where this code and attempt
   * recorded a call of its scope that is still unclaimed. Branches of a
   * `Promise.all` that each await such work before a call of one task can
   * fail it the same way when they reach their calls in another order, or,
   * when only one branch shows its wait on a pass, take each other's child;
   * a waited fan-out belongs in a batch. The SDK runs the work it does for
   * the body on every pass (`wait.createToken`, `handle.publicToken()`) as
   * engine work (see `engineWorkOf`), so it does not count. And a deploy can
   * shift children in a run in flight: a call it adds ahead of a recorded
   * call of the same kind and task takes that call's child by order, and
   * the recorded call then fails the run (the first case above). Removing or
   * reordering such calls whose payloads changed too shifts children without
   * either call seeing it, as removing a step shifts the count of steps that
   * share its id.
   */

  /** A trigger or spawn entry an earlier pass recorded. */
  interface RecordedCall {
    key: string;
    /** `identityTag` of the call that recorded it. */
    tag: string;
    createdAt: number;
  }
  /** Recorded trigger and spawn entries, per scope. */
  const recordedIn = new Map<string, RecordedCall[]>();
  for (const key of recorded) {
    const scope = scopeOf(key);
    if (scope === undefined) continue;
    const name = key.slice(scope.length + 1);
    const tag = name.startsWith("k:") ? name : name.slice(0, name.lastIndexOf("#"));
    let list = recordedIn.get(scope);
    if (!list) recordedIn.set(scope, (list = []));
    list.push({ key, tag, createdAt: entries.get(key)!.createdAt });
  }

  /** What a recorded call's result says about the call, beyond its child. */
  interface CallNote {
    /**
     * Its index among its pass's calls, when that pass had run nothing side
     * by side before it (see `placeNote`).
     */
    order?: number;
    /** The code version that recorded it, when its host knew it. */
    version?: string;
    /** For a batch: whether its parent waits on it. */
    waited?: boolean;
    misses?: number;
  }
  const notes = new Map<string, CallNote>();
  function noteOf(key: string): CallNote {
    let note = notes.get(key);
    if (note) return note;
    note = {};
    const result = entries.get(key)?.result;
    if (result !== undefined) {
      try {
        const value = superjson.parse(result) as Record<string, unknown> | null;
        if (typeof value?.order === "number") note.order = value.order;
        if (typeof value?.v === "string") note.version = value.v;
        if (typeof value?.waited === "boolean") note.waited = value.waited;
        if (typeof value?.misses === "number") note.misses = value.misses;
      } catch {
        // An unreadable result says nothing about the call.
      }
    }
    notes.set(key, note);
    return note;
  }

  /** Calls of one identity in one scope this pass has made, for `freshKey`. */
  const bodyCounts = new Map<string, number>();
  function countCall(scope: string, tag: string): number {
    const same = `${scope}/${tag}`;
    const n = bodyCounts.get(same) ?? 0;
    bodyCounts.set(same, n + 1);
    return n;
  }

  /**
   * Whether a batch call of `kind` (waited, or not) may take entry `key`. A
   * waited call never takes a fire-and-forget batch, whose object completes
   * no waitpoint, so the run would wait forever. A fire-and-forget call may
   * take a waited batch (a deploy that stopped waiting on it): the batch
   * exists, and nothing waits on it any more.
   */
  function fits(key: string, kind: boolean | undefined): boolean {
    if (kind !== true) return true;
    return noteOf(key).waited !== false;
  }

  /** Taken by a call of this pass, or never written. */
  const taken = (key: string) => encountered.has(key);
  /** Recorded entries a call of this pass took by its order (rule 3). */
  const takenByOrder = new Set<string>();

  /**
   * What the result of an entry a call records now says about where the call
   * stood: its `order`, while the pass has run nothing side by side, and the
   * code version that made it. An entry recorded after work outside the
   * engine has an order too: rule 3 may keep its child on a pass that sees
   * no such work (a cache cold on one pass and warm on the next), and it is
   * evidence for the refusal in `matchByOrder` on a pass that does.
   */
  function placeNote(order: number): { order?: number; v?: string } {
    if (concurrent) return {};
    return opts.codeVersion === undefined ? { order } : { order, v: opts.codeVersion };
  }

  /**
   * Rules 1 and 2: the entry a key names, or the lowest untaken one with
   * this payload. When there is none, `shifted` says whether an entry with
   * this payload that this body attempt recorded was taken on this pass by
   * another call through rule 3 (see `shiftedError`).
   */
  function matchKnown(
    scope: string,
    tag: string,
    kind: boolean | undefined
  ): { key?: string; shifted: boolean } {
    if (tag.startsWith("k:")) return { key: `${scope}/${tag}`, shifted: false };
    let shifted = false;
    for (let n = 0; ; n++) {
      const key = `${scope}/${tag}#${n}`;
      const entry = entries.get(key);
      if (entry === undefined) {
        if (!taken(key)) return { shifted };
        continue;
      }
      if (!fits(key, kind)) continue;
      if (!taken(key)) return { key, shifted: false };
      if (takenByOrder.has(key) && ofThisAttempt(entry)) shifted = true;
    }
  }

  /**
   * Whether an untaken entry of `scope` is evidence that this call was made
   * differently from the pass that recorded it (see `matchByOrder`): one
   * recorded by a pass that had run nothing side by side up to it (it has an
   * `order`), by this body attempt, and by the code running now when both
   * versions are known. A retried attempt may take another path on purpose,
   * and other code may make other calls.
   */
  function unclaimedEvidence(scope: string, kind: boolean | undefined): boolean {
    for (const r of recordedIn.get(scope) ?? []) {
      if (taken(r.key) || r.tag.startsWith("k:") || !fits(r.key, kind)) continue;
      const note = noteOf(r.key);
      if (note.order === undefined || !ofThisAttempt(entries.get(r.key)!)) continue;
      if (opts.codeVersion !== undefined && note.version !== opts.codeVersion) continue;
      return true;
    }
    return false;
  }

  /** Rule 3's candidate: the first untaken entry recorded in order. */
  function firstInOrder(scope: string, kind: boolean | undefined): string | undefined {
    let best: { key: string; createdAt: number; order: number } | undefined;
    for (const r of recordedIn.get(scope) ?? []) {
      if (taken(r.key) || r.tag.startsWith("k:")) continue;
      const note = noteOf(r.key);
      if (note.order === undefined || !fits(r.key, kind)) continue;
      if (
        best === undefined ||
        r.createdAt < best.createdAt ||
        (r.createdAt === best.createdAt && note.order < best.order)
      ) {
        best = { key: r.key, createdAt: r.createdAt, order: note.order };
      }
    }
    return best?.key;
  }

  /**
   * Rule 4: the key of a new entry, the `n`th call of this identity, or past
   * it when a call matched by order took that one. A call whose reply was
   * lost before its entry was written comes back to the same key, so it
   * derives the same child.
   */
  function freshKey(scope: string, tag: string, n: number): string {
    let i = n;
    while (entries.has(`${scope}/${tag}#${i}`) || taken(`${scope}/${tag}#${i}`)) i++;
    return `${scope}/${tag}#${i}`;
  }

  /** The entry a call takes, or the error the run fails with instead. */
  type Decision = { key: string; byOrder: boolean } | { refuse: EngineError };

  /**
   * Rules 3 and 4, for a call its key and payload did not match. A call that
   * may match by order waits for the next macrotask first: everything the
   * body starts in the meantime runs beside it, and turns the match off.
   *
   * A call that would start a new child fails the run instead in the two
   * cases described with the rules: its own child went to another call by
   * order (`shifted`, see `shiftedError`), or the pass awaited work outside
   * the engine, has run nothing side by side, and an entry of the scope is
   * evidence that this call was made differently (see `unclaimedEvidence`
   * and `outsideError`). A call made after the pass ended starts its child
   * as it always has (see `recordTrigger`): the pass that owns the memo is
   * over.
   */
  function matchByOrder(
    scope: string,
    tag: string,
    n: number,
    kind: boolean | undefined,
    call: SpawnCall,
    shifted: boolean
  ): Decision | Promise<Decision> {
    const fresh = (): Decision => {
      if (!closed && !done) {
        if (shifted) return { refuse: shiftedError(call) };
        if (opaque && !concurrent && unclaimedEvidence(scope, kind)) return { refuse: outsideError(call) };
      }
      return { key: freshKey(scope, tag, n), byOrder: false };
    };
    if (!inOrder() || firstInOrder(scope, kind) === undefined) return fresh();
    return new Promise<void>((r) => setTimeout(r, 0)).then(() => {
      const key = inOrder() ? firstInOrder(scope, kind) : undefined;
      return key !== undefined ? { key, byOrder: true } : fresh();
    });
  }

  /** Calls this pass made that took a new entry. */
  const missed: Array<{ scope: string; key: string; call: SpawnCall }> = [];
  const unmatchedWarned = new Set<string>();
  const changedWarned = new Set<string>();

  /** Recorded entries of `scope` no call of this pass has taken. */
  function unreached(scope: string): RecordedCall[] {
    return (recordedIn.get(scope) ?? []).filter((r) => !taken(r.key));
  }

  /** The most misses among this attempt's recorded entries in `scope` this pass has not reached. */
  function unreachedMisses(scope: string): number | undefined {
    let most: number | undefined;
    for (const r of unreached(scope)) {
      if (!ofThisAttempt(entries.get(r.key)!)) continue;
      most = Math.max(most ?? 0, noteOf(r.key).misses ?? 0);
    }
    return most;
  }

  /**
   * Fail the run when a waited spawn that matches nothing would start the
   * same call site's next child after `MAX_SPAWN_MISSES` passes that each
   * did so already.
   *
   * In concurrent code a call is matched only by its key or its exact
   * payload. A spawn the body waits on whose payload is computed afresh on
   * every pass (a time, a random value, an id made in the body) names a new
   * call on every pass there: each pass starts a child, parks on it, wakes
   * when it settles, and starts another, and the run never ends. A sequential
   * body is matched by order instead (rule 3), and one that awaited work
   * outside the engine fails before it starts a child (see `matchByOrder`),
   * so this has work to do in concurrent code and against children recorded
   * by it.
   *
   * Nothing at the time of one call tells that apart from branches that
   * reach new calls before recorded ones, so one miss proves nothing. What a
   * changing payload does that working code does not is leave the child it
   * started on the pass before unreached on the next pass too, pass after
   * pass. `linkMisses` counts that on the entries, and this fails the run
   * when the count on an entry this pass has still not reached is at the
   * bound. Returns true when it failed the run.
   */
  function boundSpawnMiss(scope: string, call: SpawnCall): boolean {
    const most = unreachedMisses(scope);
    if (most === undefined || most < MAX_SPAWN_MISSES) return false;
    failRun(missError(call, most + 1));
    return true;
  }

  /** How a message names what a call starts. */
  function terms(call: SpawnCall) {
    const single = call.taskId !== undefined;
    return {
      single,
      what: single ? "child" : "batch",
      payload: single ? "payload" : "items",
      /** "a different payload", "different items". */
      aDifferent: single ? "a different payload" : "different items",
      these: single ? "this payload" : "these items",
      /** The calls of its scope, and one of them. */
      calls: single ? `the calls of "${call.taskId}"` : "the batch calls",
      aCall: single ? `a call of "${call.taskId}"` : "a batch call",
      kind: call.label.split(" ")[0]!,
    };
  }

  /**
   * What the bound says when it fails a run. It is reached where a call's
   * order did not keep its child: in concurrent code, or against a child
   * that concurrent code, another body attempt or other code recorded. Each
   * statement holds in all of them.
   */
  function missError(call: SpawnCall, passes: number): EngineError {
    const t = terms(call);
    return new EngineError(
      `${call.label} started a new ${t.what} on each of the last ${passes} passes without reaching ` +
        `the ${t.what} the pass before it started, so the run was stopped before it started another. ` +
        `A call keeps its ${t.what} by its order only on a pass that runs one thing at a time; ` +
        `elsewhere a ${t.kind} is matched only by ` +
        (t.single ? `its idempotencyKey or its exact payload` : `its exact items`) +
        `. Either its ${t.single ? "payload changes" : "items change"} between passes (a time, a random value, an id made in the ` +
        `task body): compute that value in a step.do awaited before the calls start` +
        (t.single ? `, or pass an idempotencyKey` : ``) +
        `. Or branches of a Promise.all reach their calls in another order on each pass: start ` +
        `those ${t.single ? "children" : "batches"} as one batch with ` +
        `${call.waited ? "batch.triggerAndWait" : "batch.trigger"}.`
    );
  }

  /**
   * What a call in the run body fails the run with when it would start a new
   * child after work the pass awaited outside the engine, while a call of its
   * scope recorded by this code and attempt is unclaimed (see
   * `matchByOrder`). Terminal: a retry of the body would reach the same call
   * the same way.
   */
  function outsideError(call: SpawnCall): EngineError {
    const t = terms(call);
    const seen = opaqueByCall
      ? `it called ${opaqueBy}`
      : `time went by with no step or Runmill call in flight` +
        (opaqueBy !== undefined
          ? `, after it called ${opaqueBy}`
          : `: a timer, or I/O through something other than ctx.env or the global fetch`);
    return new EngineError(
      `${call.label} matched no ${t.what} an earlier pass started, and the ${t.what} an earlier pass ` +
        `started for ${t.aCall} is still unclaimed on this pass, which ${opaqueByCall ? "called" : "awaited"} ` +
        `something outside a step before this call (${seen}). So this pass ` +
        `made a call the earlier pass did not make at this point, or made it with ${t.aDifferent}: ` +
        `something read or awaited outside a step came out differently or finished in another ` +
        `order, or a value computed in the body (a time, a random value) changed, for example one ` +
        `that decides which calls the body makes or what they carry. The run was stopped instead of starting a ` +
        `${t.what} that may duplicate one already started. Read or compute that value in a step.do, ` +
        `whose result every pass sees the same` +
        (t.single ? `, or give the calls an idempotencyKey that names each one` : ``) +
        `. In branches of a Promise.all, start the ${t.single ? "children" : "batches"} as one batch ` +
        `instead.`
    );
  }

  /**
   * What a call in the run body fails the run with when the entry its exact
   * payload names went to an earlier call of this pass by order (rule 3),
   * and it would start a new child: this call's work would run twice.
   */
  function shiftedError(call: SpawnCall): EngineError {
    const t = terms(call);
    return new EngineError(
      `${call.label}: the ${t.what} an earlier pass started for ${t.these} was taken on this ` +
        `pass, by its order, by an earlier one of ${t.calls} whose ${t.payload} matched nothing ` +
        `recorded, and no other recorded ${t.what} could be kept for this call. ` +
        `${t.calls[0]!.toUpperCase()}${t.calls.slice(1)} on this pass ` +
        `differ in number, order or ${t.payload} from the pass that recorded them, for example after ` +
        `a deploy changed them. The run was stopped instead of starting a second ${t.what} for ` +
        `${t.these}. ` +
        (t.single
          ? `Give these calls an idempotencyKey, so each keeps its own child whatever its order.`
          : `A batch takes no idempotencyKey: deploy a change to batch calls when no run of this ` +
            `task is in flight.`)
    );
  }

  /**
   * After a pass that parked, count on each call it made that took a new
   * entry whether the pass also left an entry of the same scope that an
   * earlier pass of this attempt recorded unreached: one more than the most
   * misses among those, stored in the new entry's result. A call the body
   * does not wait on (`trigger`, `batchTrigger`) is judged here rather than
   * when it is made, so a fan-out that reaches every recorded call before
   * its `Promise.all` settles never counts: when its count would pass the
   * bound, this returns the error the pass then fails the run with.
   *
   * Working code cannot add to the count by itself. On a single chain of
   * operations every recorded call comes before the first new one. With
   * branches, a recorded call's branch has everything before the call
   * recorded and settled, so it reaches the call through memoized results in
   * the same pass, unless it spends the pass on work the engine does not see
   * (a fetch outside a step, reading a batch's outcomes) for longer than
   * another branch takes to start a child and park. A deploy that changes the
   * payload adds one. A pass the host detached, or one that ends the body
   * attempt, says nothing and counts nothing.
   */
  function linkMisses(o: ReplayOutcome): EngineError | undefined {
    if (o.type !== "suspended" || o.reason === "detach" || o.reason === "run-retry") return undefined;
    for (const m of missed) {
      const most = unreachedMisses(m.scope);
      if (most === undefined) continue;
      if (!m.call.waited && most >= MAX_SPAWN_MISSES) return missError(m.call, most + 1);
      const entry = entries.get(m.key);
      if (entry?.status !== "completed" || entry.result === undefined) continue;
      const value = superjson.parse(entry.result) as Record<string, unknown>;
      entry.result = superjson.stringify({ ...value, misses: most + 1 });
      persist(entry);
    }
    return undefined;
  }

  /**
   * Record a child the run body started with `trigger`, so a replay that
   * reaches the call returns the run the first pass started instead of
   * starting another.
   *
   * The entry is a completed `$trigger:<taskId>` step holding the run id,
   * keyed by the call's name (see "Which recorded entry a call in the run
   * body takes" above). It is written after `start` returns, so a pass that
   * loses the reply, or a run reset before the write, reaches the call again
   * with nothing recorded. The child key is derived from the same name either
   * way, so that pass asks for the same run id and the queue answers it with
   * the run that exists.
   *
   * A trigger takes no position in the pass. Engines before this one did not
   * record triggers at all, so a run started on one has no entry where this
   * code now writes one, and a position taken here would move every step
   * after it and read as reordering. For the same reason it is not new work
   * (`progressed`), and the entry is stored as unordered, so its own place is
   * never judged either. It does count as outstanding until it settles, like
   * every operation: a call beside it runs concurrently with it. A recorded
   * entry no pass reaches is judged on the pass that completes, like any
   * unordered entry.
   *
   * A call made after the pass ended (a branch the body left running, or
   * code that runs after the body returned) still starts its child, the way
   * an unawaited trigger always has, but records nothing: the pass that owns
   * the memo is over. A later pass that makes the call derives the same id.
   *
   * Two calls with the same key in one pass are the same child. The second
   * starts nothing: it gets the first call's run, told that it already
   * existed, and the entry keeps what the first call was told, on this pass
   * and on every replay.
   */
  /** The first call of each key this pass started, by key. */
  const starting = new Map<string, Promise<TriggeredChild>>();

  const recordTrigger: RecordTrigger = (taskId, identity, start) => {
    const scope = `$trigger:${taskId}`;
    const tag = identityTag(identity);
    const order = beginCall();
    const n = tag.startsWith("k:") ? 0 : countCall(scope, tag);
    const call: SpawnCall = { label: `trigger of "${taskId}"`, waited: false, taskId };
    const take = (d: Decision): Promise<TriggeredChild> => {
      if ("refuse" in d) return failRun(d.refuse);
      const { key, byOrder } = d;
      const again = encountered.has(key);
      const first = starting.get(key);
      if (first) return first.then((child) => ({ runId: child.runId, deduplicated: true }));
      const existing = entries.get(key);
      if (existing?.status === "completed" && existing.result !== undefined) {
        encountered.add(key);
        if (byOrder) {
          takenByOrder.add(key);
          warnChanged(scope, call);
        }
        const { runId, deduplicated } = superjson.parse(existing.result) as TriggeredChild;
        return Promise.resolve({ runId, deduplicated: again || deduplicated });
      }
      const childKey = `body/${key.slice(scope.length + 1)}`;
      if (closed || done) return start(childKey);
      warnUnmatched(scope, call);
      encountered.add(key);
      missed.push({ scope, key, call });
      const createdAt = now();
      const position = seq;
      // The SDK's enqueue is the engine's work, whatever bindings it uses.
      const started = engineScoped(() => start(childKey)).then((child) => {
        if (!closed && !done) {
          persist({
            key,
            id: scope,
            kind: "step",
            seq: UNORDERED_SEQ + position,
            status: "completed",
            attempts: 1,
            result: superjson.stringify({
              runId: child.runId,
              deduplicated: child.deduplicated,
              ...placeNote(order),
            }),
            createdAt,
            bodyAttempt: runAttempts,
          });
        }
        return child;
      });
      starting.set(key, started);
      return started;
    };
    const known = matchKnown(scope, tag, undefined);
    if (known.key !== undefined) return track(take({ key: known.key, byOrder: false }));
    const decided = matchByOrder(scope, tag, n, undefined, call, known.shifted);
    return track(decided instanceof Promise ? decided.then(take) : take(decided));
  };

  /**
   * Warn, once per scope and pass, when a body call takes a new entry while
   * a call of the same scope an earlier pass recorded is still unreached.
   * Inside concurrent code that is what a payload computed afresh on every
   * pass looks like (a time, a random value, an id made in the body): each
   * pass names a new call, and starts a new child. It is also what a pass
   * that reaches new calls before recorded ones looks like, which is
   * harmless, and nothing at the time of the call tells the two apart, so
   * this warns and changes nothing. The pass that completes reports every
   * entry no pass reached as drift, and `boundSpawnMiss` and `linkMisses`
   * end a run that keeps starting new children.
   */
  function warnUnmatched(scope: string, call: SpawnCall): void {
    const waiting = unreached(scope).length;
    if (waiting <= 0 || unmatchedWarned.has(scope)) return;
    unmatchedWarned.add(scope);
    if (call.taskId === undefined) {
      warn(
        `${call.label} matched no batch an earlier pass started, while ${waiting} recorded ` +
          `batch(es) have not been reached yet in this pass. Inside concurrent code a batch is ` +
          `matched only by its exact items, so items that change between passes (a time, a random ` +
          `value, an id made in the task body) start a new batch on every pass. Compute such a ` +
          `value inside a step.do. If this pass only reached a new batch before recorded ones, ` +
          `nothing is wrong.`
      );
      return;
    }
    const kind = call.label.slice(0, call.label.indexOf(" "));
    warn(
      `${call.label} matched no child an earlier pass started, while ${waiting} ` +
        `recorded ${kind}(s) of "${call.taskId}" have not been reached yet in this pass. Inside ` +
        `concurrent code a ${kind} without an idempotencyKey is matched only by its exact payload, ` +
        `so a payload that changes between passes (a time, a random value, an id made in the task ` +
        `body) starts a new child on every pass. Compute such a value inside a step.do, or pass an ` +
        `idempotencyKey. If this pass only reached a new ${kind} before recorded ones, nothing is wrong.`
    );
  }

  /**
   * Warn, once per scope and pass, when a call in a sequential body took the
   * entry recorded in its place although its payload differs (rule 3).
   */
  function warnChanged(scope: string, call: SpawnCall): void {
    if (changedWarned.has(scope)) return;
    changedWarned.add(scope);
    const single = call.taskId !== undefined;
    warn(
      `${call.label}: the ${single ? "payload differs" : "items differ"} from what an earlier pass recorded ` +
        `for this call. The ${single ? "child" : "batch"} that pass started is kept, with the ` +
        `${single ? "payload" : "items"} it was started with, and nothing new was started. A value ` +
        `made in the task body (a time, a random value) or a deploy that changed the call does ` +
        `this. Compute such a value inside a step.do` +
        (single ? `, or pass an idempotencyKey to name the call yourself.` : `.`)
    );
  }

  async function* iterateSource(name: string, source: unknown): AsyncGenerator<unknown> {
    const s = source as
      | (AsyncIterable<unknown> & Iterable<unknown> & { getReader?: () => ReadableStreamDefaultReader })
      | null;
    if (s && typeof s[Symbol.asyncIterator] === "function") {
      yield* s;
      return;
    }
    if (s && typeof s.getReader === "function") {
      const reader = s.getReader();
      try {
        for (;;) {
          const { done: d, value } = await reader.read();
          if (d) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
      return;
    }
    if (s && typeof s[Symbol.iterator] === "function") {
      yield* s;
      return;
    }
    throw new EngineError(`stream("${name}") requires a ReadableStream, AsyncIterable, or Iterable`);
  }

  async function streamTo(name: string, source: unknown): Promise<number> {
    if (closedGuard(`stream("${name}")`)) return never();
    // Decode bytes incrementally because a character may span chunks. Keep
    // strings unchanged and encode other values as JSON.
    const decoder = new TextDecoder();
    let index = 0;
    const emit = (text: string): void => {
      if (text.length === 0) return;
      opts.emitStreamChunk?.(name, index, text);
      index += 1;
    };
    for await (const chunk of iterateSource(name, source)) {
      // Another branch may have suspended the pass during consumption. Stop
      // emitting. Replay will produce the complete chunk sequence.
      if (closed || done) return never();
      if (typeof chunk === "string") emit(chunk);
      else if (chunk instanceof Uint8Array) emit(decoder.decode(chunk, { stream: true }));
      else if (chunk instanceof ArrayBuffer) emit(decoder.decode(chunk, { stream: true }));
      else emit(JSON.stringify(chunk));
    }
    if (closed || done) return never();
    emit(decoder.decode()); // flush a trailing partial sequence, if any
    opts.emitStreamEnd?.(name, index);
    return index;
  }

  const logAt =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string, data?: Record<string, unknown>): void => {
      // Mirror each captured line to Workers Logs and `wrangler tail`.
      // eslint-disable-next-line no-console
      console[level === "debug" ? "log" : level](`[runmill] ${message}`, data ?? "");
      opts.emitLog?.(level, message, data !== undefined ? superjson.stringify(data) : undefined);
    };

  // Overlay this pass's writes on persisted metadata so `get` and `current`
  // match the state exposed after the pass.
  const metadataMirror = new Map<string, unknown>();
  for (const [key, valueJson] of Object.entries(opts.initialMetadata ?? {})) {
    try {
      metadataMirror.set(key, superjson.parse(valueJson));
    } catch {
      // Ignore an unreadable value so other metadata remains available.
    }
  }
  const metadataApi: TaskContext["metadata"] = {
    set: (key, value) => {
      metadataMirror.set(key, value);
      opts.metadataOp?.("set", key, superjson.stringify(value));
    },
    append: (key, value) => {
      // Append creates a list for a missing key, extends a list, or converts
      // an existing scalar into a two-item list.
      const existing = metadataMirror.get(key);
      const list = existing === undefined ? [] : Array.isArray(existing) ? [...existing] : [existing];
      list.push(value);
      metadataMirror.set(key, list);
      opts.metadataOp?.("append", key, superjson.stringify(value));
    },
    get: <T>(key: string) => metadataMirror.get(key) as T | undefined,
    current: () => Object.fromEntries(metadataMirror),
  };

  const info = opts.runInfo;
  const ctx: TaskContext<Env> = {
    step: { do: stepDo as TaskContext["step"]["do"] },
    wait: {
      for: (duration: DurationInput, sleepOpts?: SleepOptions) =>
        parkSleep(sleepId(sleepOpts, "wait.for"), () => now() + parseDuration(duration)),
      until: (date: Date, sleepOpts?: SleepOptions) => parkSleep(sleepId(sleepOpts, "wait.until"), () => date.getTime()),
      forToken: forToken as TaskContext["wait"]["forToken"],
    },
    // The same view on every pass: a call through it reports itself to the
    // pass whose body makes it, read from the async context (see `outside.ts`).
    env: watchEnv(opts.env) as Env,
    run: {
      id: info?.id ?? "local",
      taskId: info?.taskId ?? "unknown",
      queue: info?.queue ?? "unknown",
      attempt: runAttempts + 1,
      createdAt: new Date(info?.createdAt ?? now()),
      tags: info?.tags ?? [],
      idempotencyKey: info?.idempotencyKey,
      concurrencyKey: info?.concurrencyKey,
      rootId: info?.rootId,
    },
    environment: {
      name: info?.env ?? "local",
      isProduction: (info?.env ?? "local") === "production",
    },
    schedule: scheduleInfoOf(info?.schedule),
    logger: { debug: logAt("debug"), info: logAt("info"), warn: logAt("warn"), error: logAt("error") },
    signal: opts.signal,
    metadata: metadataApi,
    // Consuming the source is engine work the body awaits, like an
    // operation: it counts as in flight (see `opaque`), and what the source
    // calls to produce its chunks is the stream's (see `engineScoped`), as
    // it was when only time passing was seen.
    stream: ((name: string, source: unknown) => {
      beginCall();
      return track(engineScoped(() => streamTo(name, source)));
    }) as TaskContext["stream"],
    triggerAndWait: triggerAndWait as TaskContext["triggerAndWait"],
    batchTriggerAndWait: batchTriggerAndWait as TaskContext["batchTriggerAndWait"],
    batchTrigger: batchTrigger as TaskContext["batchTrigger"],
    recordTrigger,
  };
  // Work the SDK does for the body on every pass (see `engineWorkOf`)
  // counts as in flight, like a stream, so it is not work outside the engine.
  const engineWork: EngineWork = <T>(work: () => Promise<T>): Promise<T> => {
    if (closed || done) return work();
    beginCall();
    return track(engineScoped(() => Promise.resolve().then(work)));
  };
  (ctx as { [ENGINE_WORK]?: EngineWork })[ENGINE_WORK] = engineWork;
  if (opts.link) (ctx as { [ENGINE_LINK]?: EngineLink })[ENGINE_LINK] = opts.link;
  (ctx as { [PASS_END]?: AbortSignal })[PASS_END] = passEnd.signal;
  (ctx as { [PASS_CONCURRENT]?: () => void })[PASS_CONCURRENT] = () => {
    concurrent = true;
  };

  const bodyP: Promise<ReplayOutcome> = (async () => {
    let payloadValue: P;
    try {
      payloadValue = superjson.parse(opts.payload) as P;
    } catch (err) {
      return {
        type: "failed" as const,
        error: serializeError(
          new EngineError(`payload failed to deserialize: ${err instanceof Error ? err.message : String(err)}`)
        ),
        aborted: false,
        runAttempts,
      };
    }
    try {
      idle();
      // In this pass's async context: a call outside the engine the body
      // starts reports itself here (see `outside.ts`).
      const output = await runAsBody(bodyScope, () => opts.run(payloadValue, ctx));
      return { type: "completed" as const, output: superjson.stringify(output), runAttempts };
    } catch (err) {
      // The run's own error goes to readers (the run record, its status
      // updates), so it carries no detail: a detail belongs to the step
      // whose memo entry keeps it, also when the body rethrows that error.
      const error = withoutDetail(serializeError(err));
      if (err instanceof AbortRunError) {
        return { type: "failed" as const, error, aborted: true, runAttempts };
      }
      // Retrying these errors would produce the same result. Step and timeout
      // failures and unknown step outcomes are memoized, and EngineError
      // reports invalid engine usage.
      if (
        err instanceof StepError ||
        err instanceof StepOutcomeUnknown ||
        err instanceof WaitpointTimeoutError ||
        err instanceof EngineError
      ) {
        return { type: "failed" as const, error, aborted: false, runAttempts };
      }
      // A task body failure outside a step uses the task retry budget. The
      // caller persists runAttempts between passes.
      const attempts = runAttempts + 1;
      const delay = retryDelay(taskRetry, opts.retry?.onError, err, attempts, "the task body");
      if (delay === undefined) {
        return { type: "failed" as const, error, aborted: false, runAttempts: attempts };
      }
      return {
        type: "suspended" as const,
        reason: "run-retry" as const,
        resumeAt: now() + delay,
        runAttempts: attempts,
        error,
      };
    }
  })();

  let outcome = await Promise.race([bodyP, suspensionP]);
  done = true;
  // The body settled, or the pass ended without it: either way the pass is
  // over for the body (a no-op when a suspension already said so).
  endPass();

  if (outcome.type === "suspended" && outcome.reason !== "run-retry") {
    // If Promise.race lets the task body continue past a wait, give it a few
    // microtasks to settle before checking for a late result.
    for (let i = 0; i < 10; i++) await null;
    void bodyP.then(
      (late) => {
        if (late.type !== "suspended") {
          warn(
            `task body settled (${late.type}) after the run suspended. The result was ` +
              `discarded; this usually means a Promise.race outran a wait or step`
          );
        }
      },
      () => {}
    );
    for (let i = 0; i < 10; i++) await null;
  }

  if (outcome.type === "completed" || outcome.type === "failed") {
    for (const e of entries.values()) {
      if (e.status === "pending" && !encountered.has(e.key)) {
        warn(
          `run finished with unconsumed pending step "${e.id}" (${e.key}). ` +
            `A deploy may have removed the step, so the engine ignored its stored state.`
        );
      }
    }
  }

  const bounded = linkMisses(outcome);
  if (bounded) outcome = { type: "failed", error: serializeError(bounded), aborted: false, runAttempts };

  const drift: ReplayDrift[] = [];
  if (reordered.keys.size > 0) {
    drift.push({ kind: "reordered", stepIds: reordered.ids, count: reordered.keys.size });
  }
  const missing = missingEntries(outcome);
  if (missing.length > 0) {
    const ids: string[] = [];
    for (const e of missing) {
      if (!ids.includes(e.id) && ids.length < MAX_DRIFT_STEP_IDS) ids.push(e.id);
    }
    warn(
      `replay drift: this pass moved on without reaching ${missing.length} recorded ` +
        `step(s) or wait(s) (${ids.map((id) => `"${id}"`).join(", ")}). The task's code ` +
        `no longer reaches them, usually because a deploy changed it under this run.`
    );
    drift.push({ kind: "missing", stepIds: ids, count: missing.length });
  }
  return drift.length > 0 ? { ...outcome, drift } : outcome;

  /**
   * Recorded entries this pass skipped, when the pass is in a position to
   * know it skipped them.
   *
   * Replay is deterministic, so a pass reaches every recorded entry before it
   * reaches the frontier: nothing new happens until the body has walked back
   * through everything earlier passes did. A pass that got past the frontier,
   * by doing new work or by completing, and still left recorded entries
   * behind took a path the recorded passes did not. That is the only
   * judgement made here, and these rules decide which passes and which
   * entries it covers:
   *
   * - Only entries the running body attempt recorded are judged, here and
   *   for order. A body attempt ends when the body throws outside a step,
   *   and the retry may take another path on purpose: it can branch on
   *   `ctx.run.attempt`, or skip the error handling the attempt before it
   *   ran. Entries an earlier attempt recorded keep their results, and are
   *   never evidence that the code changed. The cost is a blind spot: a step
   *   a deploy removed that only an earlier attempt recorded is not reported.
   * - A pass that ended because the body threw, whether it retries the body
   *   or fails the run, is not judged. The body stopped where the error took
   *   it, and code that catches an error and does something new about it
   *   before rethrowing is not a change of shape. A step a deploy removed
   *   ahead of recorded work still shows on such a pass, as a reorder: order
   *   is judged entry by entry as the pass meets them.
   * - A pass that parks on, or retries, a wait or step it already recorded is
   *   still behind the frontier. Whatever it has not reached yet, it reaches
   *   on a later pass.
   * - A detach is a host asking the pass to stop, not the body deciding to.
   * - Concurrent branches do not reach the frontier together. A pass that
   *   parked while the engine turned away another branch's next operation
   *   may have left that branch short of entries it records on every pass.
   * - An entry recorded while the body ran operations concurrently belongs
   *   to a branch, and a pass that parks can end while that branch is still
   *   on its way there. The branch may be inside something the engine cannot
   *   see, such as a `fetch` outside a step, so there is no call to turn
   *   away and the pass can look sequential. Only the pass that completes has
   *   seen every branch through, so only it judges those entries.
   *
   * Child-completion and batch tokens are created as a side effect of the
   * `$spawn` step that starts the children, not by a call in the body. They
   * are judged only when this pass met the spawn and unchanged code would have
   * awaited the token right after it, on a pass with a single chain of
   * operations. Otherwise the `$spawn` entry stands for them.
   */
  function missingEntries(o: ReplayOutcome): MemoEntry[] {
    if (o.type === "failed") return [];
    if (o.type === "suspended" && (o.reason === "run-retry" || o.reason === "detach")) return [];
    if (o.type === "suspended" && (!progressed || cutOff)) return [];
    const out: MemoEntry[] = [];
    for (const key of recorded) {
      if (encountered.has(key)) continue;
      const e = entries.get(key);
      if (e === undefined || !ofThisAttempt(e)) continue;
      if (o.type !== "completed" && e.seq >= UNORDERED_SEQ) continue;
      if (isSpawnedWait(e) && (concurrent || cutOff || !spawnedWaits.has(key))) continue;
      out.push(e);
    }
    return out;
  }
}

/** A token the engine creates for a child run or a batch, rather than one the body awaited by name. */
function isSpawnedWait(entry: MemoEntry): boolean {
  return (
    entry.kind === "token" &&
    (entry.id.startsWith("$token:$child:") || entry.id.startsWith("$token:$batch:"))
  );
}

/**
 * `ctx.schedule` from the tick a pass was given. Anything that is not a
 * well-formed tick reads as no schedule, so a malformed field from a
 * mismatched engine or app can never fail a run.
 */
function scheduleInfoOf(tick: ScheduleTickInfo | undefined): ScheduleInfo | undefined {
  if (tick === undefined || tick === null || typeof tick !== "object") return undefined;
  if (typeof tick.id !== "string" || typeof tick.key !== "string" || typeof tick.scheduledAt !== "number") {
    return undefined;
  }
  return {
    id: tick.id,
    key: tick.key,
    externalId: typeof tick.externalId === "string" ? tick.externalId : undefined,
    scheduledAt: new Date(tick.scheduledAt),
    lastScheduledAt:
      typeof tick.lastScheduledAt === "number" ? new Date(tick.lastScheduledAt) : undefined,
    timezone: typeof tick.timezone === "string" ? tick.timezone : undefined,
  };
}
