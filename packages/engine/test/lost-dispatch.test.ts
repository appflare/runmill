/**
 * Dispatches that never reach their run object.
 *
 * A queue leases an item and then starts its run without awaiting the call,
 * because awaiting a run's first pass from the queue would block the release
 * and finish callbacks that pass makes and the two objects would deadlock on
 * each other's input gate. That constraint is not negotiable, and it means a
 * dispatch which vanishes is invisible to the queue: the lease records that
 * this queue tried, never that the run began.
 *
 * Left to the lease timeout alone, a lost dispatch would hold its concurrency
 * slot for a full minute. The fast rescue closes that gap, and these tests
 * hold it to both halves of its contract: it recovers a lost dispatch
 * quickly, and it costs a healthy queue nothing.
 *
 * This namespace runs a twelve second lease, which puts the rescue at one
 * second and the lease sweep at twelve. The gap is what makes the first test
 * meaningful: a run recovered in a couple of seconds cannot have been recovered
 * by the sweep, because the sweep could not have run yet.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import {
  chaosFaults,
  chaosMethodCounts,
  newRunId,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters, slotHold } from "./fixtures/worker";
import { deleteSteps, editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LOST: DurableObjectNamespace;
  }
}

/** The lease this namespace is configured with, and the rescue derived from it. */
const LEASE_MS = 12_000;
const RESCUE_MS = LEASE_MS / 12;

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  start(opts: {
    env: string;
    runId: RunId;
    taskId: string;
    payload: string;
    lease?: number;
  }): Promise<RunSnapshot & { dispatchServed?: true }>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `lost${++uniq}`;
  slotHold.release = undefined;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => {
  setChaosInjector(testEnv, undefined);
  slotHold.release?.();
});

const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);
const queue = (name: string) => stub<QueueStub>(touchQueue(queueDOName(testEnv, name), ns()));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a dispatch that never lands", () => {
  it("is rescued in seconds rather than at the lease timeout", { timeout: 60_000 }, async () => {
    // Fault every attempt of the first `start`, which is exactly one dispatch:
    // `retryDOCall` makes three attempts and then the queue's floating promise
    // is left with nothing but a log line. That is the lost dispatch.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["start"],
      modes: ["before"],
      maxFaults: 3,
    });

    const startedAt = Date.now();
    const { runId } = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 21 }),
    });

    // The dispatch was dropped, so nothing holds this run.
    await sleep(200);
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["start", "start", "start"]);
    await expect(runStub(runId).getState()).rejects.toThrow();

    const snapshot = await waitFor(
      async () => {
        try {
          return await runStub(runId).getState();
        } catch {
          return undefined;
        }
      },
      (s) => s?.status === "completed",
      LEASE_MS - 2_000
    );
    const elapsed = Date.now() - startedAt;
    expect(snapshot!.output).toBe(superjson.stringify(42));
    // Recovered before the stale-lease sweep could possibly have run, so the
    // rescue is what recovered it.
    expect(elapsed).toBeLessThan(LEASE_MS);
    // And it did not fire the instant the lease was taken, which would mean it
    // was racing healthy dispatches rather than waiting out a lost one.
    expect(elapsed).toBeGreaterThanOrEqual(RESCUE_MS);

    // The slot the lost dispatch was holding is free again.
    await waitFor(
      async () => await queue("solo").stats(),
      (s) => s.executing === 0 && s.pending === 0
    );
  });

  it("is rescued on a keyed lane as on the default one", { timeout: 60_000 }, async () => {
    // The lease index keeps a keyed lane's executing items apart from the
    // default lane's, and the rescue reads both.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 3 });
    const startedAt = Date.now();
    const { runId } = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 21 }),
      concurrencyKey: "tenant-a",
    });
    await sleep(200);
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["start", "start", "start"]);
    const snapshot = await waitFor(
      async () => {
        try {
          return await runStub(runId).getState();
        } catch {
          return undefined;
        }
      },
      (s) => s?.status === "completed",
      LEASE_MS - 2_000
    );
    expect(snapshot!.output).toBe(superjson.stringify(42));
    expect(Date.now() - startedAt).toBeLessThan(LEASE_MS);
    await waitFor(
      async () => await queue("solo").stats(),
      (s) => s.executing === 0 && s.pending === 0
    );
  });

  it("recovers a burst of lost dispatches", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["start"],
      modes: ["before"],
      // Two lanes, two dispatches, three attempts each.
      maxFaults: 6,
    });
    const q = queue("duo");
    const ids: RunId[] = [];
    for (let i = 0; i < 2; i++) {
      const { runId } = await q.enqueue({
        env: testEnv,
        queue: "duo",
        taskId: "simple",
        payload: payload({ n: i + 1 }),
      });
      ids.push(runId);
    }
    await waitFor(
      async () => await q.stats(),
      (s) => s.executing === 0 && s.pending === 0,
      LEASE_MS - 2_000
    );
    for (const runId of ids) {
      expect((await runStub(runId).getState()).status).toBe("completed");
    }
  });
});

describe("a rescue read that fails for some other reason", () => {
  it("leaves the queue working and recovers on a later pass", { timeout: 60_000 }, async () => {
    // The first dispatch is lost, and then the rescue's own read is faulted
    // too. The read tells the queue nothing in that case, so the lease must
    // stay unacknowledged and the pass must carry on: a throw here would take
    // the admissions and the alarm re-arm with it, and one unreadable run would
    // stop the whole queue.
    setChaosInjector(testEnv, {
      seed: 5,
      rate: 1,
      methods: ["start", "checkDispatch"],
      modes: ["before"],
      // Three attempts at the lost dispatch, then three at the first rescue
      // read. Everything after this is clean.
      maxFaults: 6,
    });

    const { runId } = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 4 }),
    });

    const snapshot = await waitFor(
      async () => {
        try {
          return await runStub(runId).getState();
        } catch {
          return undefined;
        }
      },
      (s) => s?.status === "completed",
      LEASE_MS - 2_000
    );
    expect(snapshot!.output).toBe(superjson.stringify(8));
    // The queue is still a working queue afterwards.
    const later = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 5 }),
    });
    await waitFor(
      async () => {
        try {
          return (await runStub(later.runId).getState()).status;
        } catch {
          return "missing";
        }
      },
      (s) => s === "completed"
    );
  });
});

describe("a finish too deep to start the next run, landing while the queue reads another", () => {
  it("still starts the next run at once", { timeout: 60_000 }, async () => {
    // The queue's alarm reads a run it has no word from, and the read is out
    // for 600 ms. A finish eight calls deep lands meanwhile: it frees the
    // slot, may not start the waiting run itself, and sets the alarm for
    // now. The alarm's own pass then finishes and sets the alarm last, from
    // a list it made while the slot was taken. Without the handoff carried
    // over, the waiting run sat behind a free slot until the lane check,
    // minutes later.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      modes: ["delay"],
      delayMs: 600,
      methods: ["checkDispatch"],
    });
    const q = queue("solo") as QueueStub & {
      finish(runId: RunId, status: "completed", chain: number): Promise<void>;
    };
    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    const held = await q.enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    const next = await q.enqueue({ env: testEnv, queue: "solo", taskId: "simple", payload: payload({ n: 4 }) });
    const reads = () => chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0;
    await waitFor(async () => reads(), (n) => n > 0, RESCUE_MS * 3);
    // The read is out. The held run's finish arrives as the end of a chain
    // eight calls deep.
    await q.finish(held.runId, "completed", 8);
    const state = await waitFor(
      () => runStub(next.runId).getState().catch(() => undefined),
      (s) => s?.status === "completed",
      5_000
    );
    expect(superjson.parse(state!.output!)).toBe(8);
    slotHold.release?.();
  });
});

describe("a run that cannot be read at all", () => {
  it("is asked again on a backoff, not on every alarm", { timeout: 60_000 }, async () => {
    // Every read of this run fails, so its dispatch stays unacknowledged and
    // overdue. The queue's next wake for it was the overdue time itself,
    // which is in the past, so the alarm came back a millisecond later and
    // asked again, for as long as the run stayed unreadable.
    setChaosInjector(testEnv, { seed: 5, rate: 1, methods: ["checkDispatch"], modes: ["before"] });
    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    const { runId } = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "hold-slot",
      payload: payload(null),
    });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    const reads = () => chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0;
    await waitFor(async () => reads(), (n) => n > 0, RESCUE_MS * 3);
    const from = reads();
    await sleep(4 * RESCUE_MS);
    // Three attempts per read; a backoff that starts at the rescue interval
    // and doubles reads at most three times in four intervals.
    expect(reads() - from).toBeLessThanOrEqual(9);

    // Once the run answers again, the rescue read goes through and the run
    // finishes normally.
    setChaosInjector(testEnv, undefined);
    slotHold.release?.();
    await waitFor(
      async () => (await runStub(runId).getState()).status,
      (s) => s === "completed"
    );
  });
});

describe("a queue whose dispatches are landing", () => {
  it("does no rescue work at all", { timeout: 60_000 }, async () => {
    // Armed at rate zero: the wrapper is on every cross-object call and counts
    // them, and it faults nothing. That is what makes "the queue never made
    // that call" distinguishable from "the dice never chose it".
    setChaosInjector(testEnv, { seed: 3, rate: 0 });

    const q = queue("duo");
    const ids: RunId[] = [];
    for (let i = 0; i < 6; i++) {
      const { runId } = await q.enqueue({
        env: testEnv,
        queue: "duo",
        taskId: "simple",
        payload: payload({ n: i }),
      });
      ids.push(runId);
    }
    await waitFor(
      async () => await q.stats(),
      (s) => s.executing === 0 && s.pending === 0
    );
    for (const runId of ids) {
      expect((await runStub(runId).getState()).status).toBe("completed");
    }

    // Well past the rescue interval, so a sweep that scanned on a timer rather
    // than on the existence of an overdue unacknowledged lease would have run
    // by now. The queue is woken again to be sure it had the chance.
    await sleep(RESCUE_MS * 2);
    await q.stats();
    expect(chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0).toBe(0);
    expect(chaosMethodCounts(testEnv)["run.getState"] ?? 0).toBe(0);
    expect(chaosFaults(testEnv)).toHaveLength(0);
  });

  it("reads a genuinely long run once, and never again", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, { seed: 4, rate: 0 });
    const q = queue("solo");
    await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "hold-slot",
      payload: payload(null),
    });
    await waitFor(
      async () => counters["hold-slot.runs"] ?? 0,
      (n) => n > 0
    );

    // This run holds its slot without ever parking, so the queue has no
    // evidence it exists and the rescue reads it once to find out.
    await waitFor(
      async () => {
        await q.stats();
        return chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0;
      },
      (n) => n >= 1,
      LEASE_MS - 2_000
    );

    // From here the lease is acknowledged, so the run is left alone however
    // long it takes. Several rescue intervals pass and the count does not move.
    const after = chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0;
    for (let i = 0; i < 3; i++) {
      await sleep(RESCUE_MS);
      await q.stats();
    }
    expect(chaosMethodCounts(testEnv)["run.checkDispatch"] ?? 0).toBe(after);
    expect(after).toBe(1);
    // The question is answered by the run, never by a full read of it.
    expect(chaosMethodCounts(testEnv)["run.getState"] ?? 0).toBe(0);

    slotHold.release?.();
    await waitFor(
      async () => await q.stats(),
      (s) => s.executing === 0 && s.pending === 0
    );
  });
});

describe("a resume admitted from the line that never lands", () => {
  /**
   * A run woken while its lane is full waits in line, and the queue resumes
   * it when a slot frees. That resume is a dispatch like a first start, and
   * it can be lost the same way. The run had already acknowledged its earlier
   * dispatch while it waited, so the queue used to see nothing wrong and only
   * the lease timeout brought the run back.
   */
  it("is rescued in seconds rather than at the lease timeout", { timeout: 60_000 }, async () => {
    const q = queue("solo");
    const token = `tok-${testEnv}`;
    const { runId: gateId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(
      async () => (await runStub(gateId).getState().catch(() => undefined))?.status,
      (s) => s === "waiting"
    );
    // Fill the single slot, then wake the gate into the full lane.
    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    await q.enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: payload({ ok: true }),
      })
    ).toBe(true);
    await waitFor(async () => await q.stats(), (s) => s.pending === 1 && s.executing === 1);

    // Every attempt of the resume the next admission sends is lost.
    setChaosInjector(testEnv, {
      seed: 6,
      rate: 1,
      methods: ["resume"],
      targets: [runDOName(testEnv, gateId)],
      modes: ["before"],
      maxFaults: 3,
    });
    const freedAt = Date.now();
    slotHold.release?.();
    const done = await waitFor(
      async () => await runStub(gateId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    const elapsed = Date.now() - freedAt;
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["resume", "resume", "resume"]);
    expect(done.output).toBe(payload(`gated:${token}`));
    // Back well before the stale-lease sweep could have run (a full lease
    // after the admission), so the rescue did it.
    expect(elapsed).toBeLessThan(LEASE_MS / 2);
    expect(elapsed).toBeGreaterThanOrEqual(RESCUE_MS);
    await waitFor(
      async () => await q.stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });
});

describe("a start whose run row landed without its first pass", () => {
  /**
   * `start` writes the run row, then reaches the index, then runs the first
   * pass. An object that resets in between keeps the row and never ran the
   * pass. A repeat of the start used to see the row and return, leaving the
   * run with nothing that would ever run it.
   */
  it("runs that pass on a repeat", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const runId = newRunId();
    const args = { env: testEnv, runId, taskId: "gate", payload: payload({ token }) };
    await runStub(runId).start(args);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    // Put the object back where the reset left it: the row, and nothing a
    // pass wrote.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      // Everything the first pass's opening wrote is on the run record.
      deleteSteps(state);
      editRun(state, (run) => {
        run.status = "running";
        for (const field of ["startedAt", "pass", "passLease", "dispatchLease", "attempt", "version"]) delete run[field];
      });
    });
    // And the reset itself: the instance that ran the pass is gone.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      try {
        state.abort("reset between the run row and the first pass");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});

    await runStub(runId).start(args);
    const snapshot = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "waiting"
    );
    expect(snapshot.steps.map((s) => s.tokenId)).toEqual([token]);

    // A repeat once a pass has opened is the idempotent start it always was.
    await runStub(runId).start(args);
    expect((await runStub(runId).getState()).steps).toHaveLength(1);
  });
});

describe("a new run's first pass, opened by the write that stores the run", () => {
  /**
   * A run whose task this Worker serves is stored with its first pass open,
   * and its first index write goes out alongside the body. Each case here was
   * recovered at the lost-dispatch check, or at once, while storing and
   * opening were two writes; none may now wait for the lease watchdog.
   */
  const reset = (runId: RunId, reason: string) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      try {
        state.abort(reason);
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
  const holds = () => counters["hold-slot.runs"] ?? 0;

  it("does not wait for a first index write that is slow", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["upsertIndexRun"], modes: ["delay"], delayMs: 20_000, maxFaults: 1 });
    const startedAt = Date.now();
    const { runId } = await queue("solo").enqueue({ env: testEnv, queue: "solo", taskId: "simple", payload: payload({ n: 21 }) });
    const snapshot = await waitFor(() => runStub(runId).getState(), (s) => s.status === "completed", LEASE_MS);
    expect(snapshot.output).toBe(superjson.stringify(42));
    const elapsed = Date.now() - startedAt;
    console.log(`[first pass] slow index write: completed in ${elapsed}ms`);
    expect(elapsed).toBeLessThan(LEASE_MS / 2);
  });

  for (const [what, reason, within] of [
    // The queue's call fails for good, so its check of the dispatch is what
    // finds the pass abandoned and resumes the run.
    ["a reset the queue does not retry is rescued by its check of the dispatch", "deploy", LEASE_MS / 2],
    // The queue's `retryDOCall` sends the start again, which runs the pass:
    // sooner than the check could have.
    ["a reset the queue retries is run by the repeated start", "Durable Object reset: first pass", RESCUE_MS],
  ] as const) {
    it(what, { timeout: 60_000 }, async () => {
      const before = holds();
      const startedAt = Date.now();
      const { runId } = await queue("solo").enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload({}) });
      await waitFor(async () => holds(), (n) => n > before, 5_000);
      await reset(runId, reason);
      await waitFor(async () => holds(), (n) => n > before + 1, LEASE_MS);
      const elapsed = Date.now() - startedAt;
      console.log(`[first pass] ${what}: body again ${elapsed}ms after the trigger`);
      expect(elapsed).toBeLessThan(within);
      slotHold.release!();
      const snapshot = await waitFor(() => runStub(runId).getState(), (s) => s.status === "completed", 10_000);
      expect(snapshot.output).toBe(superjson.stringify("released"));
      expect(snapshot.interrupted?.map((p) => p.pass)).toEqual([1]);
    });
  }

  it("runs a first pass a reset cut off on a repeat of the start", { timeout: 30_000 }, async () => {
    const runId = newRunId();
    const args = { env: testEnv, runId, taskId: "hold-slot", payload: payload({}) };
    const before = holds();
    const first = runStub(runId).start(args).catch(() => undefined);
    await waitFor(async () => holds(), (n) => n > before, 5_000);
    await reset(runId, "deploy");
    await first;
    const again = runStub(runId).start(args);
    await waitFor(async () => holds(), (n) => n > before + 1, 5_000);
    slotHold.release!();
    await again;
    const snapshot = await runStub(runId).getState();
    expect(snapshot.status).toBe("completed");
    expect(snapshot.interrupted?.map((p) => p.pass)).toEqual([1]);
    // A repeat once that pass settled is the idempotent start it always was.
    await runStub(runId).start(args);
    expect(holds()).toBe(before + 2);
  });
});

describe("an abandoned pass, rescued only while that is safe", () => {
  const reset = (runId: RunId, reason: string) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      try {
        state.abort(reason);
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
  const holds = () => counters["hold-slot.runs"] ?? 0;
  const passOf = (runId: RunId) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) =>
      Number(readRun(state)!.pass)
    );
  /** Leave the run's latest pass open and unsettled, as a reset inside it does, under `lease`. */
  const abandonNextPass = (runId: RunId, lease: number, session?: string) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      const sql = state.storage.sql;
      editRun(state, (run) => {
        run.pass += 1;
        run.passLog = { ...run.passLog, pass: run.pass };
        run.dispatchLease = lease;
      });
      if (session !== undefined) {
        // An app's pass, by its own record: a session for the pass.
        const pass = Number(readRun(state)!.pass);
        sql.exec(`CREATE TABLE IF NOT EXISTS run_session (
          pass INTEGER PRIMARY KEY, attempt INTEGER NOT NULL, ticket TEXT NOT NULL, app TEXT NOT NULL,
          app_url TEXT NOT NULL, deployment_id TEXT, region TEXT, state TEXT NOT NULL,
          dispatched_at INTEGER NOT NULL, attached_at INTEGER, last_seen_at INTEGER NOT NULL,
          ended_at INTEGER, error TEXT, instance TEXT)`);
        sql.exec(
          `INSERT INTO run_session (pass, attempt, ticket, app, app_url, state, dispatched_at, attached_at, last_seen_at)
           VALUES (?, 1, 't', 'app', 'https://app.invalid', ?, ?, ?, ?)`,
          pass,
          session,
          Date.now(),
          Date.now(),
          Date.now()
        );
      }
    });

  it("rescues a body that dies as it starts once at the rescue interval, then a lease apart", { timeout: 60_000 }, async () => {
    // Every pass is cut off as soon as its body starts, the way a body that
    // runs its isolate out of memory is. The first is run again at the
    // rescue interval; the run is then one that keeps dying, and each pass
    // after waits a whole lease, as every cut-off pass once did.
    const before = holds();
    const startedAt = Date.now();
    const { runId } = await queue("solo").enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload({}) });
    const bodies: number[] = [];
    let seen = before;
    while (Date.now() - startedAt < LEASE_MS - 1_500) {
      try {
        await waitFor(async () => holds(), (n) => n > seen, LEASE_MS - 1_500 - (Date.now() - startedAt));
      } catch {
        break;
      }
      seen = holds();
      bodies.push(Date.now() - startedAt);
      // "deploy" is not a reason the queue's transport retry repeats.
      await reset(runId, "deploy");
    }
    console.log(`[abandoned] a body that keeps dying ran at ${bodies.join(", ")}ms inside one lease`);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!).toBeLessThan(LEASE_MS / 2);
    // The next is the lease watchdog's, a lease after the rescue took its own.
    await waitFor(async () => holds(), (n) => n > seen, 2 * LEASE_MS);
    expect(Date.now() - startedAt - bodies[1]!).toBeGreaterThan(LEASE_MS - RESCUE_MS);
    slotHold.release!();
    const done = await waitFor(() => runStub(runId).getState(), (s) => s.status === "completed", 10_000);
    expect(done.interrupted?.map((p) => p.pass)).toEqual([1, 2]);
  });

  it("does not run an abandoned pass for a start older than the dispatch that opened it", { timeout: 30_000 }, async () => {
    const runId = newRunId();
    const args = { env: testEnv, runId, taskId: "gate", payload: payload({ token: `late-${testEnv}` }) };
    await runStub(runId).start({ ...args, lease: 5 });
    expect(await passOf(runId)).toBe(1);
    // A later dispatch, under lease 9, opened pass 2, and a reset cut it off.
    await abandonNextPass(runId, 9);
    await reset(runId, "deploy");
    // A copy of a start sent under lease 7, delivered late, runs nothing.
    const late = await runStub(runId)
      .start({ ...args, lease: 7 })
      .catch(() => runStub(runId).start({ ...args, lease: 7 }));
    expect(late.dispatchServed).toBeUndefined();
    expect(await passOf(runId)).toBe(2);
    // The dispatch that holds the run runs it.
    expect((await runStub(runId).start({ ...args, lease: 9 })).dispatchServed).toBe(true);
    expect(await passOf(runId)).toBe(3);
  });

  it("knows an app's pass by its session, not by which tasks the Worker serves today", { timeout: 30_000 }, async () => {
    // `gate` is served in-process, as a task moved from an app into the
    // Worker by a deploy would be. A pass whose session is still live is
    // the app's, wherever the task is served now, and is not run here.
    const runId = newRunId();
    const args = { env: testEnv, runId, taskId: "gate", payload: payload({ token: `app-${testEnv}` }) };
    await runStub(runId).start(args);
    await abandonNextPass(runId, 9, "attached");
    // A fresh instance, which reads the session table it now has.
    await reset(runId, "deploy");
    await runStub(runId).start(args).catch(() => runStub(runId).start(args));
    expect(await passOf(runId)).toBe(2);
  });
});

describe("a dispatch to a run that has settled, whose reply was lost", () => {
  /**
   * An item can name a run that has settled (see `settled-run-items.test.ts`),
   * and the dispatch that reaches the run is what finishes it. When that
   * dispatch's reply is lost, the rescue read used to answer yes, as for any
   * run a dispatch reached, and the item held its slot until the lease ran
   * out. The read now says the run has settled, and the rescue finishes it.
   */
  it("is finished by the rescue rather than at the lease timeout", { timeout: 60_000 }, async () => {
    const { runId } = await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 3 }),
    });
    await waitFor(
      async () => {
        try {
          return (await runStub(runId).getState()).status;
        } catch {
          return "missing";
        }
      },
      (s) => s === "completed"
    );
    await waitFor(async () => await queue("solo").stats(), (s) => s.executing === 0 && s.pending === 0);

    setChaosInjector(testEnv, {
      seed: 23,
      rate: 1,
      modes: ["after"],
      roles: ["run"],
      methods: ["start"],
      maxFaults: 1,
    });
    // Anything that names the run again lands an item for it.
    await queue("solo").enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 3 }),
      runId,
    });
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 1, 5_000);
    const faulted = Date.now();
    expect((await queue("solo").stats()).executing).toBe(1);
    await waitFor(
      async () => await queue("solo").stats(),
      (s) => s.executing === 0 && s.pending === 0,
      LEASE_MS - 2_000
    );
    expect(Date.now() - faulted).toBeLessThan(LEASE_MS);
  });
});
