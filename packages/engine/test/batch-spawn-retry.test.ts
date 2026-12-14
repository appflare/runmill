/**
 * A retried batch spawn converging on one batch.
 *
 * `batchTriggerAndWait` streams its members into a batch object and seals it,
 * all inside one memoized step. A step that throws is retried, and the throw
 * that matters here is the one where nothing actually failed: the seal landed
 * and the response was lost on the way back. The batch is real, sealed, and
 * about to run every child it holds.
 *
 * Minting a fresh id per attempt made that batch an orphan. The parent's memo
 * ends up naming the second attempt's batch, so the first one runs its children
 * to completion with nobody holding its id: it is not what the parent parks on,
 * its outcomes are never read, and `#cancelOpenBatches` cannot reach it either,
 * because that sweep finds batches through the waitpoint tokens in the parent's
 * memo and the orphan has none. The work runs twice and half of it is
 * invisible.
 *
 * Deriving the id from the run and the spawn's memo key makes every attempt
 * address the same object, which turns the retry into what the appends and the
 * seal already were: a repeat of the same call.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  setChaosInjector,
  batchDirDOName,
  batchDOName,
  deriveBatchId,
  hashStepId,
  batchIdentity,
  spawnMemoKey,
  isBatchId,
  queueDOName,
  runDOName,
  type BatchDirectoryRow,
  type BatchId,
  type BatchProgress,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_BATCH: DurableObjectNamespace;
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
  advanceClock(ms: number): Promise<void>;
}

interface BatchStub {
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
}

interface BatchDirectoryStub {
  listBatches(args: { env: string; limit?: number }): Promise<BatchDirectoryRow[]>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bspawn${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const ns = () => env.RUNMILL_BATCH;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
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
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("a batch spawn whose seal response was lost", () => {
  it("retries onto the same batch instead of orphaning one", async () => {
    // `after` runs the call on the target and then replaces the response with a
    // throw: the seal lands, the parent believes it did not. One fault, so only
    // the first attempt is hit and the retry is free to succeed.
    setChaosInjector(testEnv, {
      seed: 3,
      rate: 1,
      modes: ["after"],
      roles: ["batch"],
      methods: ["sealBatch"],
      maxFaults: 1,
    });

    const rows = [1, 2, 3];
    const { runId: parentId } = await stub<QueueStub>(
      queueDOName(testEnv, "batch-echo")
    ).enqueue({
      env: testEnv,
      queue: "batch-echo",
      taskId: "batch-echo",
      payload: superjson.stringify({ rows }),
    });

    // The seal was faulted, so the `$spawn` step failed and parked on its retry
    // backoff. That backoff is five seconds of virtual time; moving the run's
    // clock past it runs the retry now.
    await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId)).getState(),
      (s) => s.steps.some((step) => step.id === "$spawn" && step.attempts >= 1)
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["sealBatch"]);
    await stub<RunStub>(runDOName(testEnv, parentId)).advanceClock(6_000);

    // The parent parks on a batch and wakes with the whole batch's totals,
    // which is the ordinary outcome: the lost response cost a retry and
    // nothing else.
    const done = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId)).getState(),
      (s) => s.status === "completed" || s.status === "failed"
    );
    expect(done.status).toBe("completed");
    const output = superjson.parse(done.output!) as {
      batchId: BatchId;
      total: number;
      succeeded: number;
    };
    expect(isBatchId(output.batchId)).toBe(true);
    expect(output.total).toBe(rows.length);
    expect(output.succeeded).toBe(rows.length);

    // Exactly one batch exists in the environment. The directory registers a
    // batch when it seals, so an attempt that sealed and was then abandoned
    // would be sitting right here.
    const listed = await stub<BatchDirectoryStub>(batchDirDOName(testEnv)).listBatches({
      env: testEnv,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.batchId).toBe(output.batchId);

    // And it is the id the derivation predicts from the parent and the spawn's
    // memo key, not one that happens to be alone because the other attempt
    // failed early.
    const members = rows.map((row) => ({ taskId: "batch-leaf", payload: superjson.stringify({ row }) }));
    expect(output.batchId).toBe(
      await deriveBatchId(parentId, spawnMemoKey("batch", { payload: batchIdentity(members) }))
    );

    // The one batch really did settle, with every member accounted for once.
    const progress = await stub<BatchStub>(
      batchDOName(testEnv, output.batchId)
    ).batchProgress({ env: testEnv, batchId: output.batchId });
    expect(progress!.total).toBe(rows.length);
    expect(progress!.settled).toBe(rows.length);
    expect(progress!.succeeded).toBe(rows.length);
  });

  it("refuses a reseal that disagrees about the member count", async () => {
    // Reusing the id means the second attempt meets the first attempt's members
    // rather than a clean object, so a task body that produced a different
    // batch the second time round is a disagreement the batch can see. Silently
    // running whichever count arrived first would be the wrong answer: the
    // members already streamed in are the ones that would run.
    const batchId = await deriveBatchId(
      "run_01m1aq685der49c5r7mq4g7yeg" as RunId,
      `${hashStepId("$spawn")}#0`
    );
    const batch = stub<{
      appendBatchMembers(args: {
        env: string;
        batchId: BatchId;
        start: number;
        members: Array<{ taskId: string; payload: string }>;
      }): Promise<{ appended: number }>;
      sealBatch(args: { env: string; batchId: BatchId; total: number }): Promise<BatchProgress>;
    }>(batchDOName(testEnv, batchId));

    await batch.appendBatchMembers({
      env: testEnv,
      batchId,
      start: 0,
      members: [1, 2].map((row) => ({
        taskId: "batch-leaf",
        payload: superjson.stringify({ row }),
      })),
    });
    const sealed = await batch.sealBatch({ env: testEnv, batchId, total: 2 });
    expect(sealed.total).toBe(2);

    // The same seal again is the retry shape, and it is a read.
    const again = await batch.sealBatch({ env: testEnv, batchId, total: 2 });
    expect(again.total).toBe(2);
    expect(again.sealed).toBe(true);

    // A different total is not a retry.
    await expect(batch.sealBatch({ env: testEnv, batchId, total: 3 })).rejects.toThrow(
      /already sealed with 2 members/
    );
  });
});
