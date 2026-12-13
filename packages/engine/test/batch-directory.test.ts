/**
 * Every environment has a batch directory, `${env}:batchdir:hub`.
 * It is the tokendir pattern applied to batches: the batch object registers
 * itself best effort when it seals, updates its row when it is canceled and
 * again when the last member settles, and a listing reads one table without
 * touching a single member.
 *
 * The row also outlives what it describes. A settled batch object prunes its
 * own storage on the retention period the way a terminal run does, and the
 * directory row is the audit trail it leaves behind, which is what these tests
 * pin down alongside the registration itself.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  batchDirDOName,
  batchDOName,
  newBatchId,
  parseDOName,
  queueDOName,
  runDOName,
  type BatchDirectoryRow,
  type BatchId,
  type BatchMemberSpec,
  type BatchOutcomePageRaw,
  type BatchProgress,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_BATCH_PRUNE: DurableObjectNamespace;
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
}

interface BatchStub {
  appendBatchMembers(args: {
    env: string;
    batchId: BatchId;
    start: number;
    members: BatchMemberSpec[];
  }): Promise<{ appended: number }>;
  sealBatch(args: { env: string; batchId: BatchId; total: number }): Promise<BatchProgress>;
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  batchOutcomes(args: {
    env: string;
    batchId: BatchId;
    cursor?: number;
    limit?: number;
  }): Promise<BatchOutcomePageRaw>;
  cancelBatch(args: { env: string; batchId: BatchId }): Promise<void>;
}

interface BatchDirStub {
  listBatches(args: { env: string; limit?: number }): Promise<BatchDirectoryRow[]>;
  getBatchRow(args: { env: string; batchId: BatchId }): Promise<BatchDirectoryRow | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bdir${++uniq}`;
});

const stub = <T>(name: string, ns: DurableObjectNamespace = env.RUNMILL) =>
  ns.get(ns.idFromName(name)) as unknown as T;

/** Every call gets a fresh stub, because a Durable Object reset invalidates one. */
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
    await new Promise((r) => setTimeout(r, 50));
  }
}

const listing = (ns?: DurableObjectNamespace, limit?: number) =>
  stub<BatchDirStub>(batchDirDOName(testEnv), ns).listBatches({ env: testEnv, limit });

const rowOf = (batchId: BatchId, ns?: DurableObjectNamespace) =>
  stub<BatchDirStub>(batchDirDOName(testEnv), ns).getBatchRow({ env: testEnv, batchId });

const progressOf = (batchId: BatchId, ns?: DurableObjectNamespace) =>
  stub<BatchStub>(batchDOName(testEnv, batchId), ns).batchProgress({ env: testEnv, batchId });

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

const settled = (runId: RunId, ns?: DurableObjectNamespace) =>
  waitFor(
    () => stub<RunStub>(runDOName(testEnv, runId), ns).getState(),
    (s) => s.status === "completed" || s.status === "failed" || s.status === "canceled"
  );

/** Run one `batch-echo` and hand back the id its output reports. */
async function runBatch(rows: number[], ns?: DurableObjectNamespace): Promise<BatchId> {
  const runId = await start("batch-echo", { rows }, "batch-echo", ns);
  const snapshot = await settled(runId, ns);
  expect(snapshot.status).toBe("completed");
  return (superjson.parse(snapshot.output!) as { batchId: BatchId }).batchId;
}

describe("batch object names", () => {
  it("keeps the directory out of the batch key space", () => {
    // `batchdir` starts with `batch`, the same trap the token and bulk
    // directories have, so the two roles must parse apart rather than the
    // shorter one winning and leaving the hub looking like a batch called
    // "hub".
    const batchId = newBatchId();
    expect(parseDOName(batchDirDOName("prod"))).toEqual({
      env: "prod",
      role: "batchdir",
      key: "hub",
    });
    expect(parseDOName(batchDOName("prod", batchId))).toEqual({
      env: "prod",
      role: "batch",
      key: batchId,
    });
  });
});

describe("batch directory", () => {
  it("registers a batch and carries its settled counters", { timeout: 45_000 }, async () => {
    const batchId = await runBatch([1, 2, -1]);
    const row = await waitFor(
      () => rowOf(batchId),
      (r) => r !== undefined && r.status === "settled"
    );
    expect(row).toMatchObject({
      batchId,
      status: "settled",
      total: 3,
      created: 3,
      settled: 3,
      succeeded: 2,
      failed: 1,
      canceled: 0,
      tasks: ["batch-leaf"],
      moreTasks: false,
    });
    // A batch made from inside a run records the run that made the call, so a
    // listing can link back to it without opening the batch.
    expect(row!.parentRunId).toBeDefined();
    expect(row!.settledAt).toBeGreaterThanOrEqual(row!.createdAt);

    // The row a listing returns is the same row a lookup by id returns.
    const listed = await listing();
    expect(listed.find((r) => r.batchId === batchId)).toEqual(row);
  });

  it("lists newest first and caps the listing", { timeout: 60_000 }, async () => {
    const first = await runBatch([1]);
    const second = await runBatch([2]);
    const all = await waitFor(
      () => listing(),
      (rows) => rows.length === 2 && rows.every((r) => r.status === "settled")
    );
    // Creation order, newest first: the directory sorts by when the batch
    // started rather than by when it last changed, so a long batch does not
    // jump the queue when it finally settles.
    expect(all.map((r) => r.batchId)).toEqual([second, first]);
    expect(await listing(undefined, 1)).toHaveLength(1);
    expect((await listing(undefined, 1))[0]!.batchId).toBe(second);
    // A limit past the ceiling is clamped rather than refused.
    expect(await listing(undefined, 10_000)).toHaveLength(2);
  });

  it("marks a canceled batch canceled and keeps its counters", async () => {
    // Driving the object directly keeps this to the status transition under
    // test: members that were never created are recorded as canceled by the
    // unwind, which is what a cancel that lands before the drain looks like.
    const batchId = newBatchId();
    const batch = stub<BatchStub>(batchDOName(testEnv, batchId));
    await batch.appendBatchMembers({
      env: testEnv,
      batchId,
      start: 0,
      members: [
        { taskId: "simple", payload: superjson.stringify({ n: 1 }) },
        { taskId: "simple", payload: superjson.stringify({ n: 2 }) },
      ],
    });
    // Nothing is registered before the seal: a half-streamed batch creates no
    // runs, so it is not a batch anyone should be shown.
    expect(await rowOf(batchId)).toBeUndefined();

    await stub<BatchStub>(batchDOName(testEnv, batchId)).cancelBatch({ env: testEnv, batchId });
    const row = await waitFor(
      () => rowOf(batchId),
      (r) => r !== undefined && r.status === "canceled"
    );
    expect(row).toMatchObject({
      batchId,
      status: "canceled",
      total: 2,
      settled: 2,
      canceled: 2,
      succeeded: 0,
      failed: 0,
    });
  });

  it("reports nothing for an id no batch ever used", async () => {
    expect(await rowOf(newBatchId())).toBeUndefined();
    expect(await listing()).toEqual([]);
  });
});

describe("batch retention", () => {
  it(
    "prunes a settled batch and leaves its directory row behind",
    { timeout: 45_000 },
    async () => {
      const ns = env.RUNMILL_BATCH_PRUNE;
      const batchId = await runBatch([1, 2], ns);

      // Before the period is up the object is still the authority: live
      // progress, and every member outcome still pageable.
      const live = await waitFor(
        () => progressOf(batchId, ns),
        (p) => p !== undefined && p.done
      );
      expect(live).toMatchObject({ total: 2, succeeded: 2, settled: 2 });
      const before = await stub<BatchStub>(batchDOName(testEnv, batchId), ns).batchOutcomes({
        env: testEnv,
        batchId,
      });
      expect(before.outcomes).toHaveLength(2);

      // This namespace keeps a settled batch for three seconds. Past that the
      // object empties itself, exactly as a terminal run does.
      const gone = await waitFor(
        () => progressOf(batchId, ns),
        (p) => p === undefined,
        30_000
      );
      expect(gone).toBeUndefined();
      const after = await stub<BatchStub>(batchDOName(testEnv, batchId), ns).batchOutcomes({
        env: testEnv,
        batchId,
      });
      expect(after.outcomes).toEqual([]);

      // The directory row survives the object it describes, with the final
      // counters intact. That row is the audit trail.
      const row = await rowOf(batchId, ns);
      expect(row).toMatchObject({
        batchId,
        status: "settled",
        total: 2,
        succeeded: 2,
        settled: 2,
      });
    }
  );
});
