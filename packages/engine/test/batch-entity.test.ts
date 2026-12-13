/**
 * A batch is an object of its own. These tests cover
 * what that object owns: the members streamed into it, the child runs it
 * creates from its own alarm loop, the outcomes it collects, and the single
 * waitpoint it completes on the run that is waiting.
 *
 * The property that matters most: a parent wakes once for the whole batch,
 * so its replay cost and its memo size do not grow with the member count.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  setChaosInjector,
  batchDOName,
  isBatchId,
  isRunId,
  newBatchId,
  queueDOName,
  runDOName,
  type BatchId,
  type BatchMemberSpec,
  type BatchOutcomePageRaw,
  type BatchProgress,
  type LogLine,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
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
  cancel(): Promise<{ canceled: boolean }>;
  children(): Promise<Array<{ runId: RunId; taskId: string; waited: boolean }>>;
  logs(opts?: { limit?: number }): Promise<LogLine[]>;
}

interface BatchStub {
  appendBatchMembers(args: {
    env: string;
    batchId: BatchId;
    start: number;
    members: BatchMemberSpec[];
  }): Promise<{ appended: number }>;
  sealBatch(args: {
    env: string;
    batchId: BatchId;
    total: number;
    parent?: { env: string; runId: RunId; token: string };
    parentRunId?: RunId;
  }): Promise<BatchProgress>;
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  batchOutcomes(args: {
    env: string;
    batchId: BatchId;
    cursor?: number;
    limit?: number;
  }): Promise<BatchOutcomePageRaw>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bent${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string, ns: DurableObjectNamespace = env.RUNMILL) =>
  ns.get(ns.idFromName(name)) as unknown as T;

/**
 * Every direct stub call gets a fresh stub, because a Durable Object reset
 * invalidates the old one. `retryDOCall` is not used here: the tests poll, so
 * a reset simply loses one attempt of a loop that repeats anyway.
 */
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
    await new Promise((r) => setTimeout(r, 40));
  }
}

const settled = (runId: RunId, ns?: DurableObjectNamespace) =>
  waitFor(
    () => stub<RunStub>(runDOName(testEnv, runId), ns).getState(),
    (s) => s.status === "completed" || s.status === "failed" || s.status === "canceled"
  );

/** Start one run of `taskId` and return its id. */
async function start(
  taskId: string,
  payload: unknown,
  queue = taskId,
  ns?: DurableObjectNamespace
): Promise<RunId> {
  const q = stub<QueueStub>(queueDOName(testEnv, queue), ns);
  const { runId } = await q.enqueue({
    env: testEnv,
    queue,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

const progressOf = (batchId: BatchId, ns?: DurableObjectNamespace) =>
  stub<BatchStub>(batchDOName(testEnv, batchId), ns).batchProgress({ env: testEnv, batchId });

describe("batch entity", () => {
  it("wakes the parent once whatever the member count", { timeout: 45_000 }, async () => {
    // The fixture logs a line per replay pass, so counting those lines counts
    // passes. Under the old design a batch of N children woke the parent N
    // times; here both sizes take the same small number of passes.
    const sizes = [2, 12];
    const observed: Array<{ passes: number; steps: number; total: number }> = [];
    for (const size of sizes) {
      const runId = await start(
        "batch-wake",
        { rows: Array.from({ length: size }, (_, i) => i + 1) },
        "batch-wake"
      );
      const snapshot = await settled(runId);
      expect(snapshot.status).toBe("completed");
      const output = superjson.parse(snapshot.output!) as {
        batchId: BatchId;
        total: number;
        succeeded: number;
      };
      expect(isBatchId(output.batchId)).toBe(true);
      expect(output.total).toBe(size);
      expect(output.succeeded).toBe(size);
      const logs = await stub<RunStub>(runDOName(testEnv, runId)).logs({ limit: 200 });
      observed.push({
        passes: logs.filter((line) => line.message === "pass").length,
        // Two memo entries at any size: the spawn and the one batch waitpoint.
        steps: snapshot.steps.length,
        total: output.total,
      });
    }
    for (const seen of observed) {
      expect(seen.passes).toBeLessThanOrEqual(3);
      expect(seen.steps).toBe(2);
    }
    // The point of the design: the cost does not grow with the batch.
    expect(observed[1]!.passes).toBeLessThanOrEqual(observed[0]!.passes + 1);
  });

  it("pages member outcomes in ordinal order", { timeout: 30_000 }, async () => {
    const rows = [1, 2, 3, 4, 5];
    const runId = await start("batch-echo", { rows }, "batch-echo");
    const snapshot = await settled(runId);
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as {
      batchId: BatchId;
      outputs: unknown[];
      succeeded: number;
    };
    expect(output.outputs).toEqual(rows.map((r) => r * 2));

    // A page smaller than the batch walks the cursor to the end, and the last
    // page reports no cursor at all.
    const batch = stub<BatchStub>(batchDOName(testEnv, output.batchId));
    const seen: number[] = [];
    let cursor: number | undefined;
    let pages = 0;
    for (;;) {
      const page = await batch.batchOutcomes({
        env: testEnv,
        batchId: output.batchId,
        cursor,
        limit: 2,
      });
      pages++;
      for (const outcome of page.outcomes) {
        seen.push(outcome.ordinal);
        expect(outcome.taskId).toBe("batch-leaf");
        expect(isRunId(outcome.runId!)).toBe(true);
        expect(outcome.ok).toBe(true);
      }
      if (page.cursor === undefined) break;
      cursor = page.cursor;
      expect(pages).toBeLessThan(10);
    }
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(pages).toBe(3);
  });

  it("records an unstartable member as failed without stalling its siblings", { timeout: 30_000 }, async () => {
    const runId = await start("batch-unknown", { rows: [3, 4] }, "batch-unknown");
    const snapshot = await settled(runId);
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as {
      total: number;
      succeeded: number;
      failed: number;
      errors: string[];
    };
    // Three members: two that run and one naming a task nothing registers.
    expect(output.total).toBe(3);
    expect(output.succeeded).toBe(2);
    expect(output.failed).toBe(1);
    expect(output.errors).toEqual(["EngineError"]);
  });

  it("streams and drains a batch across several appends and ticks", { timeout: 45_000 }, async () => {
    // This namespace's engine takes three members per append call and creates
    // two per drain tick, so seven members mean three appends and four ticks.
    const rows = [1, 2, 3, 4, 5, 6, 7];
    const runId = await start("batch-echo", { rows }, "batch-echo", env.RUNMILL_BATCH);
    const snapshot = await settled(runId, env.RUNMILL_BATCH);
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as {
      batchId: BatchId;
      outputs: unknown[];
      total: number;
      succeeded: number;
    };
    expect(output.total).toBe(7);
    expect(output.succeeded).toBe(7);
    expect(output.outputs).toEqual(rows.map((r) => r * 2));
    const progress = await progressOf(output.batchId, env.RUNMILL_BATCH);
    expect(progress!.appended).toBe(7);
    expect(progress!.created).toBe(7);
    expect(progress!.settled).toBe(7);
    expect(progress!.done).toBe(true);
    expect(progress!.sealed).toBe(true);
    expect(progress!.tasks).toEqual(["batch-leaf"]);
  });

  it("starts a fire-and-forget batch and creates its children in the background", { timeout: 30_000 }, async () => {
    const rows = [1, 2, 3];
    const runId = await start("batch-fire", { rows }, "batch-fire");
    const snapshot = await settled(runId);
    expect(snapshot.status).toBe("completed");
    const started = superjson.parse(snapshot.output!) as { batchId: BatchId; total: number };
    expect(isBatchId(started.batchId)).toBe(true);
    expect(started.total).toBe(3);
    // The run that started the batch never parked on it: one memoized spawn
    // and no waitpoint at all.
    expect(snapshot.steps).toHaveLength(1);
    expect(snapshot.steps[0]!.id).toBe("$spawn");

    // Creation carries on after the caller returned.
    const progress = await waitFor(
      () => progressOf(started.batchId),
      (p) => p !== undefined && p.done
    );
    expect(progress!.total).toBe(3);
    expect(progress!.succeeded).toBe(3);
    // Nobody is waiting, so the batch finishes without waking anything.
    expect(progress!.notified).toBe(true);
  });

  it("appends are idempotent per ordinal", async () => {
    const batchId = newBatchId();
    const batch = stub<BatchStub>(batchDOName(testEnv, batchId));
    const members: BatchMemberSpec[] = [
      { taskId: "simple", payload: superjson.stringify({ n: 1 }) },
      { taskId: "simple", payload: superjson.stringify({ n: 2 }) },
    ];
    expect(await batch.appendBatchMembers({ env: testEnv, batchId, start: 0, members })).toEqual({
      appended: 2,
    });
    // The same slice again, as a retry after a reset would send it.
    expect(await batch.appendBatchMembers({ env: testEnv, batchId, start: 0, members })).toEqual({
      appended: 2,
    });
    const progress = await batch.batchProgress({ env: testEnv, batchId });
    expect(progress!.appended).toBe(2);
    expect(progress!.sealed).toBe(false);
    // An unsealed batch creates nothing, so a half-streamed batch costs rows
    // and never runs.
    expect(progress!.created).toBe(0);
  });

  it("hands a completion the parent is not ready for to the parent to keep", { timeout: 30_000 }, async () => {
    // A batch that settles before its parent parks must not lose the wake. The
    // parent here is a real run that never created this waitpoint, which is
    // exactly what a parent that has not reached its park looks like. It
    // keeps the completion and accepts it, so the batch is finished at once
    // rather than pushing on a ladder.
    const parentId = await start("approval", null, "approval");
    await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId)).getState(),
      (s) => s.status === "waiting"
    );
    const batchId = newBatchId();
    const batch = stub<BatchStub>(batchDOName(testEnv, batchId));
    await batch.appendBatchMembers({ env: testEnv, batchId, start: 0, members: [] });
    const sealed = await batch.sealBatch({
      env: testEnv,
      batchId,
      total: 0,
      parent: { env: testEnv, runId: parentId, token: `$batch:${batchId}` },
      parentRunId: parentId,
    });
    expect(sealed.done).toBe(true);
    expect(sealed.notified).toBe(true);
    const kept = await runInDurableObject(
      stub<RunStub>(runDOName(testEnv, parentId)) as unknown as DurableObjectStub,
      async (_i, state) =>
        state.storage.sql.exec(`SELECT token_id FROM kept_completion`).toArray().map((r) => r.token_id)
    );
    expect(kept).toEqual([`$batch:${batchId}`]);
  });

  it("survives a run of one-member batches without losing a wake", { timeout: 45_000 }, async () => {
    // The tightest version of the same race on the real path: a member fast
    // enough to settle while the parent is still parking. The pre-created
    // waitpoint entry is what makes every one of these land.
    for (let i = 0; i < 4; i++) {
      const runId = await start("batch-echo", { rows: [i + 1] }, "batch-echo");
      const snapshot = await settled(runId);
      expect(snapshot.status).toBe("completed");
      const output = superjson.parse(snapshot.output!) as { succeeded: number; total: number };
      expect(output).toMatchObject({ total: 1, succeeded: 1 });
    }
  });
});

describe("batch cancellation", () => {
  it("seals, cancels every member, and settles without waking a terminal parent", { timeout: 45_000 }, async () => {
    const tokens = [`bc-a-${testEnv}`, `bc-b-${testEnv}`, `bc-c-${testEnv}`];
    const runId = await start("batch-gate", { tokens }, "batch-gate");
    const parked = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, runId)).getState(),
      (s) => s.steps.some((e) => e.tokenId?.startsWith("$batch:") === true)
    );
    const batchId = parked.steps
      .find((e) => e.tokenId?.startsWith("$batch:") === true)!
      .tokenId!.slice("$batch:".length) as BatchId;
    // Every member is created and parked on its own token before the cancel.
    const children = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, runId)).children(),
      (c) => c.length === 3
    );
    for (const child of children) {
      await waitFor(
        () => stub<RunStub>(runDOName(testEnv, child.runId)).getState(),
        (s) => s.status === "waiting"
      );
    }

    expect(await stub<RunStub>(runDOName(testEnv, runId)).cancel()).toMatchObject({
      canceled: true,
    });

    // The batch still settles, so nothing dangles, and every member counts as
    // canceled rather than failed.
    const progress = await waitFor(
      () => progressOf(batchId),
      (p) => p !== undefined && p.done
    );
    expect(progress!.canceling).toBe(true);
    expect(progress!.total).toBe(3);
    expect(progress!.canceled).toBe(3);
    expect(progress!.failed).toBe(0);
    expect(progress!.succeeded).toBe(0);
    // Members that were running are canceled through the ordinary run path.
    for (const child of children) {
      const snapshot = await settled(child.runId);
      expect(snapshot.status).toBe("canceled");
    }
    // The parent is terminal, so the batch skips waking it and stops trying.
    await waitFor(() => progressOf(batchId), (p) => p !== undefined && p.notified);
    expect((await stub<RunStub>(runDOName(testEnv, runId)).getState()).status).toBe("canceled");
  });
  /**
   * The batch is told its enqueue failed after the enqueue landed.
   *
   * `enqueueMany` in `after` mode runs on the queue and then answers with a
   * throw, so the member runs exist and the batch believes they do not. The
   * batch used to take that throw as a verdict and record `failed-create` for
   * every member in the group, which put a member in two places at once: a live
   * run on the queue, and a failure on the batch it belongs to. Nothing
   * reconciled them, because the child's own settle is refused for a member
   * that is already terminal.
   *
   * The enqueue is idempotent per run id, so the throw now buys a retry instead
   * of a verdict, and the retry is what makes the accounting come out.
   */
  it("keeps a member whose enqueue response was lost", { timeout: 45_000 }, async () => {
    const rows = [1, 2, 3, 4];
    // Exactly the first enqueue of the batch, and nothing else in the run.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueueMany"],
      modes: ["after"],
      maxFaults: 1,
    });
    const runId = await start("batch-echo", { rows }, "batch-echo");
    const snapshot = await settled(runId);
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as {
      batchId: BatchId;
      outputs: unknown[];
      succeeded: number;
    };
    // Every member ran, and every member is counted as having run.
    expect(output.succeeded).toBe(rows.length);
    expect(output.outputs).toEqual(rows.map((r) => r * 2));

    const progress = (await progressOf(output.batchId))!;
    expect(progress.total).toBe(rows.length);
    expect(progress.succeeded).toBe(rows.length);
    expect(progress.failed).toBe(0);
    // The counter that the old behavior left permanently short.
    expect(progress.created).toBe(rows.length);

    // And no member carries the "could not start" verdict.
    const page = await stub<BatchStub>(batchDOName(testEnv, output.batchId)).batchOutcomes({
      env: testEnv,
      batchId: output.batchId,
      limit: 50,
    });
    expect(page.outcomes.every((o) => o.ok)).toBe(true);
  });
});
