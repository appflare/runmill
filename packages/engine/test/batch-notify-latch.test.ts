/**
 * A batch that finished before its parent ever parked.
 *
 * The batch object pushes its completion to the parent's `$batch:<id>`
 * waitpoint, and it gives that push a budget: eight attempts, then it records
 * itself notified and never asks again. The budget rests on an assumption
 * written next to it, that "the parent creates that waitpoint entry before it
 * parks, so the first attempt lands", with the retries covering only a parent
 * whose object reset in between.
 *
 * The assumption holds for a parent whose `$spawn` step succeeds on its first
 * try, because that pass creates the batch and the waitpoint entry without
 * stopping in between. It does not hold when the seal lands and its response
 * does not. Then the step throws, the pass unwinds before it reaches
 * `preCreateBatchToken`, and the batch is sealed, marching, and pointed at a
 * parent that has no entry and will not have one until the step is retried.
 * Everything the batch tries in that window answers "nothing was waiting", and
 * a retried settle report answers it again for free, with no backoff between
 * one answer and the next.
 *
 * Spending the budget in that window did not delay the wake, it discarded it:
 * `notified` latched, the reconcile declined the batch because every member had
 * already settled, and the alarm fell through to the retention prune. The parent
 * then parked on a token that nothing in the system would ever complete.
 *
 * This is the chaos finding on seed 4302 reduced to its mechanism: a
 * `batchTriggerAndWait` parent, `runAttempts` zero, no `finishedAt`, one
 * memoized `$spawn` completed after several attempts, resting in `waiting`
 * forever.
 *
 * Three things stand between that report and this test now. The parent reads
 * the batch on its way into the park, which is what this test was written for;
 * the budget itself is gone, because a count of failed pushes turned out to say
 * nothing about whether a parent was reachable (see
 * `batch-notify-transport.test.ts`); and a parent that has not written the
 * entry yet keeps the completion it is handed and applies it when it parks
 * (see `early-completion.test.ts`). So the first push in the window lands: the
 * assertion in the middle of this test is that the parent holds it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  batchDOName,
  deriveBatchId,
  batchIdentity,
  spawnMemoKey,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type BatchId,
  type BatchProgress,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { passHold } from "./fixtures/worker";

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
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  children(): Promise<Array<{ runId: RunId; taskId: string; waited: boolean }>>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

interface BatchStub {
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  settleBatchMember(args: {
    env: string;
    batchId: BatchId;
    runId: RunId;
    ok: boolean;
    outputJson?: string;
  }): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `latch${++uniq}`;
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
  passHold.holdPass = 0;
  passHold.release = undefined;
  passHold.reached = undefined;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const token = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
const batch = (batchId: BatchId) => stub<BatchStub>(batchDOName(testEnv, batchId));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a batch whose parent had not parked yet", () => {
  it("still wakes the parent when the batch settles inside that window", async () => {
    const tokens = ["latch-gate-a", "latch-gate-b"];

    // Pass two is held at the top of the task, before the batch call. Pass one
    // is not held, so it runs the spawn, and the seal below is what stops it.
    let reached!: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    passHold.holdPass = 2;
    passHold.reached = () => reached();
    passHold.release = new Promise<void>((r) => (open = r));

    // One dropped response on `sealBatch`, in `after` mode: the call runs, the
    // batch is sealed with its parent token recorded, and the caller is told it
    // failed. This is the exact fault the campaign injects, and it is the only
    // thing this test does to the engine.
    setChaosInjector(testEnv, {
      seed: 5,
      rate: 1,
      modes: ["after"],
      methods: ["sealBatch"],
      maxFaults: 1,
    });

    const { runId: parentId } = await queue("latch-q").enqueue({
      env: testEnv,
      queue: "latch-q",
      taskId: "batch-gate-hold",
      payload: superjson.stringify({ tokens }),
    });

    // The step threw, the run was re-driven, and pass two is now parked at the
    // hold. The parent is `running` with no `$batch:` entry anywhere in its
    // memo, which is the window the batch is about to spend its budget in.
    await atHold;
    setChaosInjector(testEnv, undefined);

    // The retry derives the same id, so the id pass one sealed is computable
    // here without reading a memo the failed step never wrote.
    const members = tokens.map((token) => ({ taskId: "gate", payload: superjson.stringify({ token }) }));
    const batchId = await deriveBatchId(parentId, spawnMemoKey("batch", { payload: batchIdentity(members) }));
    const progress = () => batch(batchId).batchProgress({ env: testEnv, batchId });

    // Sealed by the call whose response was dropped, and marching on its own
    // alarm: the members are placed even though the parent believes the spawn
    // failed.
    const placed = await waitFor(progress, (p) => p !== undefined && p.created === tokens.length);
    expect(placed!.sealed).toBe(true);
    expect(placed!.total).toBe(tokens.length);

    // Let the children finish. They report themselves, so the batch reaches its
    // total the ordinary way rather than through the reconcile, which is what
    // leaves the reconcile with nothing to do later.
    for (const key of tokens) {
      await token(key).completeTokenById({
        env: testEnv,
        key,
        resultJson: superjson.stringify({ ok: true }),
      });
    }
    const done = await waitFor(progress, (p) => p?.done === true);
    expect(done!.settled).toBe(tokens.length);

    // Spend the budget the way the campaign's fault log spends it. A settle
    // report whose response was dropped is retried, the retry finds the member
    // already settled and writes nothing, and it re-runs the completion check
    // anyway, which is deliberate. Each of those checks answers "nothing was
    // waiting" and costs one attempt, with no delay between them.
    const kids = await run(parentId).children();
    expect(kids.length).toBe(tokens.length);
    for (let i = 0; i < 8; i++) {
      await batch(batchId).settleBatchMember({
        env: testEnv,
        batchId,
        runId: kids[0]!.runId,
        ok: true,
      });
    }

    // The parent is still running and has no entry for the batch, so it kept
    // the completion it was handed instead of answering that nothing was
    // waiting. The batch is finished with it, and the repeats changed nothing.
    const pushing = await progress();
    expect(pushing!.notified).toBe(true);
    expect(pushing!.settled).toBe(tokens.length);
    expect((await run(parentId).getState()).status).toBe("running");
    const kept = await runInDurableObject(
      run(parentId) as unknown as DurableObjectStub,
      async (_i, state) =>
        state.storage.sql.exec(`SELECT token_id FROM kept_completion`).toArray().map((r) => r.token_id)
    );
    expect(kept).toEqual([`$batch:${batchId}`]);

    // Release the hold. The retried `$spawn` re-seals the same batch, the step
    // memoizes, and the parent creates its waitpoint and parks on it.
    open();
    const parked = await waitFor(
      () => run(parentId).getState(),
      (s) => s.status === "waiting" || s.status === "completed"
    );
    expect(parked.steps.find((s) => s.id === "$spawn")?.status).toBe("completed");

    // The wake is still owed, so it still has to arrive. Nothing outside the
    // engine touches the batch or the parent from here.
    const woken = await waitFor(() => run(parentId).getState(), (s) => s.status === "completed");
    expect(superjson.parse(woken.output!)).toEqual({
      total: tokens.length,
      succeeded: tokens.length,
    });

    // The batch stays finished, and the parent applied what it kept.
    const closed = await progress();
    expect(closed!.notified).toBe(true);
    const left = await runInDurableObject(
      run(parentId) as unknown as DurableObjectStub,
      async (_i, state) => state.storage.sql.exec(`SELECT 1 FROM kept_completion`).toArray().length
    );
    expect(left).toBe(0);
  });
});
