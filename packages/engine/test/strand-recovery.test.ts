/**
 * Two ways a run used to be stranded by a single failed cross-object hop, and
 * the two mechanisms that now heal them.
 *
 * The wake. A parked run resumes by acquiring a queue slot. That call used to
 * be bare, so a failed acquire left the run "waiting" with its token already
 * committed as completed and its queue item in "parked", a state the queue's
 * lease watchdog does not scan. Nothing anywhere would try again. The acquire
 * is retried now, and a retry that runs out of attempts arms the run's own
 * alarm rather than giving up.
 *
 * The terminal sequence. Everything a settled run owes elsewhere (the index
 * row, the queue finish, the parent notify, the failure alert, retention) used
 * to be a chain of awaits. One failed hop skipped every step after it, and the
 * hop that hurt was `queue.finish` sitting immediately before the parent
 * notify: on the ordinary success path of every `triggerAndWait`. It is a duty
 * list now, committed with the terminal status flip, each entry contained and
 * retried on its own until it lands.
 *
 * Faults come from the chaos injector, which wraps the stub seam every
 * cross-object call goes through. `rate: 1` with a method filter and a
 * `maxFaults` cap makes it deterministic: exactly the first N calls to exactly
 * that RPC fail, and nothing else does.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type ChaosMode,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  advanceClock(ms: number): Promise<void>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `strand${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const token = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));

/** Fault exactly the first `maxFaults` calls to `methods`, and nothing else. */
const fault = (methods: string[], modes: ChaosMode[], maxFaults?: number) =>
  setChaosInjector(testEnv, { seed: 1, rate: 1, methods, modes, maxFaults });

/** Poll a run until it reaches a status the caller is waiting for. */
async function waitFor(
  runId: RunId,
  ok: (snapshot: RunSnapshot) => boolean,
  what: string,
  timeoutMs = 20_000
): Promise<RunSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await run(runId).getState();
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`${runId} never reached ${what}; last status was ${last?.status}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Poll a queue shard until it holds nothing at all. */
async function waitDrained(name: string, timeoutMs = 20_000): Promise<QueueStats> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stats = await queue(name).stats();
    if (stats.pending + stats.executing + stats.parked === 0) return stats;
    if (Date.now() > deadline) {
      throw new Error(`queue "${name}" never drained: ${JSON.stringify(stats)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a resume whose queue acquire fails", () => {
  it("retries the acquire and finishes the run", async () => {
    const { runId } = await queue("strand-gate").enqueue({
      env: testEnv,
      queue: "strand-gate",
      taskId: "gate",
      payload: superjson.stringify({ token: "tok-acquire" }),
    });
    await waitFor(runId, (s) => s.status === "waiting", "waiting on its token");

    // `retryDOCall` makes three attempts, so three faults exhaust one logical
    // acquire and the run has to arm its own retry to get any further. Without
    // that retry the run stays "waiting" with a completed token behind it and
    // nothing ever looks at it again.
    fault(["acquire"], ["before"], 3);

    await token("tok-acquire").completeTokenById({
      env: testEnv,
      key: "tok-acquire",
      resultJson: superjson.stringify({ ok: true }),
    });

    const settled = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(settled.output!)).toBe("gated:tok-acquire");
    // The step the run was parked on is completed exactly once.
    const tokenSteps = settled.steps.filter((s) => s.kind === "token");
    expect(tokenSteps).toHaveLength(1);
    expect(tokenSteps[0]!.status).toBe("completed");
    await waitDrained("strand-gate");
  });

  it("leaves a denied acquire to the queue instead of retrying it", async () => {
    // A queue at capacity denies the acquire, which is an answer rather than a
    // failure: the item goes back to "pending" and dispatch resumes the run
    // when a lane frees. Two runs on a one-slot queue, both parked on tokens,
    // both completed at once, is that path. Nothing here faults anything, and
    // the point is that both runs still settle: a resume retry armed on a
    // denial would spin against the queue and race the dispatch already coming.
    const ids: RunId[] = [];
    for (const key of ["tok-deny-a", "tok-deny-b"]) {
      const { runId } = await queue("solo").enqueue({
        env: testEnv,
        queue: "solo",
        taskId: "gate",
        payload: superjson.stringify({ token: key }),
      });
      ids.push(runId);
      await waitFor(runId, (s) => s.status === "waiting", "waiting on its token");
    }

    await Promise.all(
      ["tok-deny-a", "tok-deny-b"].map((key) =>
        token(key).completeTokenById({
          env: testEnv,
          key,
          resultJson: superjson.stringify({ ok: true }),
        })
      )
    );

    for (const runId of ids) {
      await waitFor(runId, (s) => s.status === "completed", "completed");
    }
    await waitDrained("solo");
  });
});

describe("terminal finalization as a duty list", () => {
  it("wakes the waiting parent even when the child's queue finish faults", async () => {
    // "after" mode is the nasty one: `queue.finish` actually runs on the queue
    // and the caller is then told it failed. The child's finish sits
    // immediately before its parent notify, so the old chain dropped the notify
    // and the parent waited forever with its child already terminal.
    fault(["finish"], ["after"], 1);

    const { runId } = await queue("parent-one").enqueue({
      env: testEnv,
      queue: "parent-one",
      taskId: "parent-one",
      payload: superjson.stringify({ n: 21 }),
    });

    const parent = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(parent.output!)).toBe(42);

    // The finish that was reported as failed stays on the child's duty list and
    // is re-run on the child's own alarm, so both queues still empty out.
    setChaosInjector(testEnv, undefined);
    await waitDrained("parent-one");
    await waitDrained("simple");
  });

  it("drains the rest of the list when one duty keeps failing", async () => {
    // The index write is the first duty. Faulting it must not hold up the
    // queue finish, the parent notify, or retention behind it: each duty is
    // contained on its own.
    fault(["upsertIndexRun"], ["before"]);

    const { runId } = await queue("parent-one").enqueue({
      env: testEnv,
      queue: "parent-one",
      taskId: "parent-one",
      payload: superjson.stringify({ n: 5 }),
    });

    const parent = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(parent.output!)).toBe(10);
    setChaosInjector(testEnv, undefined);
    await waitDrained("parent-one");
    await waitDrained("simple");
  });
});

describe("a duty pass in flight", () => {
  it("keeps an alarm armed, so a reset mid-pass cannot leave an owed duty with none", async () => {
    // Direct start drives the run's own `index` duty, which hangs and fails so
    // the terminal pass is out with an owed duty.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["upsertIndexRun"], modes: ["timeout"], delayMs: 3_000, maxFaults: 1 });
    const runId = `run_01strandreset${uniq}`.padEnd(30, "0") as RunId;
    const startP = (run(runId) as unknown as {
      start(args: { env: string; runId: RunId; taskId: string; payload: string }): Promise<unknown>;
    }).start({
      env: testEnv,
      runId,
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
    });
    const deadline = Date.now() + 10_000;
    while (chaosFaults(testEnv).length === 0) {
      if (Date.now() > deadline) throw new Error("the index write was never sent");
      await new Promise((r) => setTimeout(r, 5));
    }
    const runStub = run(runId) as unknown as DurableObjectStub;
    // Whatever woke the pass, an alarm stands for the duties it has not landed.
    const alarm = await runInDurableObject(runStub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThan(Date.now() + 60_000);

    // The object resets with the pass out. Nothing touches the run after
    // this: only its alarm can bring the owed duty back.
    await runInDurableObject(runStub, async (_i, state) => {
      state.abort("deploy");
    }).catch(() => {});
    await startP.catch(() => {});
    setChaosInjector(testEnv, undefined);
    // A fresh stub: the old one went with the instance.
    expect(await runDurableObjectAlarm(run(runId) as unknown as DurableObjectStub)).toBe(true);
    const remaining = await runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_i, state) =>
      (readRun(state)?.duties as { p?: string[] } | undefined)?.p
    );
    expect(remaining).toEqual([]);
  });

  it("takes the retry back once every duty landed, leaving retention on the index shard", async () => {
    const { runId } = await queue("strand-clean").enqueue({
      env: testEnv,
      queue: "strand-clean",
      taskId: "simple",
      payload: superjson.stringify({ n: 4 }),
    });
    await waitFor(runId, (s) => s.status === "completed", "completed");
    const read = () =>
      runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_i, state) => ({
        alarm: await state.storage.getAlarm(),
        duties: JSON.stringify(readRun(state)?.duties),
        pruneAt: Number(readRun(state)?.pruneAt),
        shard: readRun(state)?.indexState?.at as string | undefined,
      }));
    const deadline = Date.now() + 10_000;
    while (JSON.parse(String((await read()).duties ?? "{}")).p?.length !== 0) {
      if (Date.now() > deadline) throw new Error("the duties never drained");
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 30));
    const { alarm, pruneAt, shard } = await read();
    expect(alarm).toBeNull();
    const shardAlarm = await runInDurableObject(
      env.RUNMILL.get(env.RUNMILL.idFromName(shard!)) as unknown as DurableObjectStub,
      async (_i, state) => await state.storage.getAlarm()
    );
    expect(shardAlarm).not.toBeNull();
    expect(shardAlarm!).toBeLessThanOrEqual(pruneAt);
  });
});

describe("touching a terminal run re-drives what it still owes", () => {
  it("completes the duties on a touch after its alarm is gone", async () => {
    // Every `upsertIndexRun` fails while this is armed, so the duty cannot
    // drain on its own on a direct start.
    fault(["upsertIndexRun"], ["before"]);

    const runId = `run_01strandtouch${uniq}`.padEnd(30, "0") as RunId;
    const settled = await (run(runId) as unknown as {
      start(args: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
    }).start({
      env: testEnv,
      runId,
      taskId: "simple",
      payload: superjson.stringify({ n: 8 }),
    });
    expect(settled.status).toBe("completed");
    expect(superjson.parse(settled.output!)).toBe(16);

    const duties = () =>
      runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_i, state) => {
        return (readRun(state)?.duties as { p?: string[] } | undefined)?.p ?? [];
      });
    expect(await duties()).toContain("index");

    setChaosInjector(testEnv, undefined);
    // `advanceClock` deletes whatever alarm the run had armed, which is exactly
    // how a duty retry alarm gets lost, and then touches the run. The duties
    // have to come back from the touch itself.
    await run(runId).advanceClock(1);

    expect(await duties()).toEqual([]);
  });
});
