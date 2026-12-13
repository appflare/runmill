/**
 * Coupled writes: a state-guarded row write followed by the counter bump or
 * status flip that depends on it.
 *
 * A thrown exception does not roll back SQL statements that already ran in the
 * same tick. When the first statement is guarded on the state the second one
 * needs, a fault between them is permanent: the retry finds the guard no longer
 * matching and never reaches the second write. That is how a bulk action
 * finished reporting 999 of 1,000 targets done and none failed while a member
 * row said otherwise, and it is how a batch could lose its last child's settle
 * and park its parent forever, because a batch waiting on children arms no
 * alarm and nothing else ever revisits it.
 *
 * Three layers are covered here. Each coupled pair now runs inside
 * `transactionSync`, so a throw rolls both statements back and leaves the work
 * retryable. Transient SQLite memory pressure is classified as retryable, so
 * `retryDOCall` absorbs it rather than turning it into an outcome. And the
 * counters are recounted from the members before anything is finalized, so
 * they can never be the only copy of what happened.
 *
 * The injector fires between the two halves of each pair. It can throw, which
 * is the transient fault, or it can drop the dependent write, which the
 * settle-time recount repairs.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  batchDOName,
  bulkDirDOName,
  bulkDOName,
  isRetryableDOError,
  newBulkId,
  queueDOName,
  runDOName,
  setCoupledWriteInjector,
  type BatchId,
  type BatchOutcomePageRaw,
  type BatchProgress,
  type BulkDirectoryRow,
  type BulkId,
  type BulkKind,
  type BulkMemberPage,
  type BulkRecord,
  type CoupledWriteArgs,
  type CoupledWriteVerdict,
  type RunId,
  type RunSnapshot,
} from "../src/index";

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
  cancel(): Promise<{ canceled: boolean }>;
  children(): Promise<Array<{ runId: RunId; taskId: string; waited: boolean }>>;
}

interface BulkStub {
  createBulk(args: {
    env: string;
    bulkId: BulkId;
    kind: BulkKind;
    runIds?: RunId[];
  }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  bulkMembers(args: { env: string; bulkId: BulkId; limit?: number }): Promise<BulkMemberPage>;
  advanceClock(ms: number): Promise<void>;
}

interface BulkDirectoryStub {
  listBulk(args: { env: string; limit?: number }): Promise<BulkDirectoryRow[]>;
}

interface BatchStub {
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  batchOutcomes(args: {
    env: string;
    batchId: BatchId;
    limit?: number;
  }): Promise<BatchOutcomePageRaw>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `cpl${++uniq}`;
});
afterEach(() => {
  setCoupledWriteInjector(undefined);
});

/**
 * Every direct stub call gets a fresh stub, because a Durable Object reset
 * invalidates the old one. The tests poll, so a reset costs one attempt of a
 * loop that repeats anyway.
 */
const stub = <T>(name: string, ns: DurableObjectNamespace = env.RUNMILL) =>
  ns.get(ns.idFromName(name)) as unknown as T;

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
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The exact error workerd reports when SQLite cannot allocate for a statement. */
const nomem = () => new Error("out of memory: SQLITE_NOMEM");

/** Install an injector scoped to this test's environment. */
function inject(fn: (args: CoupledWriteArgs) => CoupledWriteVerdict): void {
  setCoupledWriteInjector((args) => (args.env === testEnv ? fn(args) : undefined));
}

async function start(taskId: string, payload: unknown, queue = taskId): Promise<RunId> {
  const { runId } = await stub<QueueStub>(queueDOName(testEnv, queue)).enqueue({
    env: testEnv,
    queue,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

const snapshotOf = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId)).getState();

/** Park a run on a token of its own and wait until it is actually waiting. */
async function parked(tag: string): Promise<RunId> {
  const runId = await start("gate", { token: `${testEnv}-${tag}` });
  await waitFor(
    () => snapshotOf(runId),
    (s) => s.status === "waiting"
  );
  return runId;
}

async function startBulk(kind: BulkKind, runIds: RunId[]): Promise<BulkId> {
  const bulkId = newBulkId();
  await stub<BulkStub>(bulkDOName(testEnv, bulkId)).createBulk({
    env: testEnv,
    bulkId,
    kind,
    runIds,
  });
  return bulkId;
}

const recordOf = (bulkId: BulkId) =>
  stub<BulkStub>(bulkDOName(testEnv, bulkId)).bulkRecord({ env: testEnv, bulkId });

const membersOf = (bulkId: BulkId) =>
  stub<BulkStub>(bulkDOName(testEnv, bulkId)).bulkMembers({ env: testEnv, bulkId, limit: 100 });

const finished = (bulkId: BulkId) =>
  waitFor(
    () => recordOf(bulkId),
    (r) => r !== undefined && (r.status === "completed" || r.status === "aborted")
  ) as Promise<BulkRecord>;

/**
 * Run one drain tick by hand. A tick that threw is retried by the platform, but
 * a test should not wait on that backoff to find out, so it drives the tick the
 * alarm would have driven. A tick that throws again is the injector still being
 * armed, which the caller is about to handle.
 */
async function nudgeBulk(bulkId: BulkId): Promise<void> {
  try {
    await stub<BulkStub>(bulkDOName(testEnv, bulkId)).advanceClock(1);
  } catch {
    // The injected fault escaping the tick, which is the point of the test.
  }
}

/** Count members by outcome, which is what the meta counters cache. */
function histogram(page: BulkMemberPage): Record<string, number> {
  const counts: Record<string, number> = { pending: 0, done: 0, skipped: 0, failed: 0 };
  for (const member of page.members) counts[member.state] = (counts[member.state] ?? 0) + 1;
  return counts;
}

describe("retryable error classification", () => {
  it("treats SQLite memory pressure as retryable and a user error as not", () => {
    // The message shape workerd actually produced under the hot drain loop.
    expect(isRetryableDOError(nomem())).toBe(true);
    expect(isRetryableDOError(new Error("SQLITE_NOMEM"))).toBe(true);
    // A task's own failure is a real outcome and must never be retried away,
    // which is why the match anchors on the SQLITE_NOMEM token rather than on
    // the words "out of memory".
    expect(isRetryableDOError(new Error("negative row"))).toBe(false);
    expect(isRetryableDOError(new Error("the worker ran out of memory"))).toBe(false);
    expect(isRetryableDOError("SQLITE_NOMEM")).toBe(false);
    expect(isRetryableDOError(undefined)).toBe(false);
    // The resets this helper was written for still classify.
    expect(isRetryableDOError(new Error("Durable Object reset because ..."))).toBe(true);
  });
});

describe("bulk coupled writes", () => {
  it("rolls a member outcome back with its counter bump", { timeout: 60_000 }, async () => {
    // One member's counter bump throws. Before the transaction the member row
    // kept the outcome it had just been given while the bump was lost, so the
    // counters described a member that did not exist. The discriminating
    // assertion is not that the counters sum, which they did even when broken,
    // but that they agree with the members themselves.
    const runIds = [await parked("a"), await parked("b"), await parked("c")];
    let thrown = 0;
    inject(({ site, ordinal }) => {
      if (site === "bulk-outcome" && ordinal === 1 && thrown === 0) {
        thrown++;
        return nomem();
      }
      return undefined;
    });
    const bulkId = await startBulk("cancel", runIds);
    const record = await finished(bulkId);
    expect(thrown).toBe(1);

    const counts = histogram(await membersOf(bulkId));
    expect(counts.pending).toBe(0);
    expect(record.matched).toBe(3);
    expect(record.done + record.skipped + record.failed).toBe(record.matched);
    expect(record.done).toBe(counts.done);
    expect(record.skipped).toBe(counts.skipped);
    expect(record.failed).toBe(counts.failed);
    // The fault was absorbed into that one member: the transaction put it back
    // to pending, so the recovery path recorded it as failed for real.
    expect(record.failed).toBe(1);
    expect(record.done).toBe(2);
  });

  it("re-acts a member whose tick threw all the way out", { timeout: 60_000 }, async () => {
    // Two throws: one on the outcome the action reached, one on the failure it
    // tried to record instead. That takes the fault out of the tick entirely,
    // which is what happened in the field. Both transactions rolled back, so
    // the member is still pending and the next tick acts on it again.
    const runIds = [await parked("a"), await parked("b"), await parked("c")];
    let thrown = 0;
    inject(({ site, ordinal }) => {
      if (site === "bulk-outcome" && ordinal === 1 && thrown < 2) {
        thrown++;
        return nomem();
      }
      return undefined;
    });
    const bulkId = await startBulk("cancel", runIds);
    await waitFor(
      async () => {
        await nudgeBulk(bulkId);
        return recordOf(bulkId);
      },
      (r) => r !== undefined && r.status === "completed"
    );
    expect(thrown).toBe(2);

    const record = (await recordOf(bulkId))!;
    const page = await membersOf(bulkId);
    const counts = histogram(page);
    expect(counts.pending).toBe(0);
    expect(record.matched).toBe(3);
    expect(record.pending).toBe(0);
    expect(record.done + record.skipped + record.failed).toBe(record.matched);
    expect(record.done).toBe(counts.done);
    expect(record.skipped).toBe(counts.skipped);
    expect(record.failed).toBe(counts.failed);

    // Re-acted rather than written off. Nothing was recorded failed, so the
    // storage fault never became a member outcome, and no member carries it.
    expect(record.failed).toBe(0);
    for (const member of page.members) {
      expect(member.error).toBeUndefined();
      expect(member.state === "done" || member.state === "skipped").toBe(true);
    }
    // A retried tick re-issues the cancel it already issued, and the run is
    // terminal by then, so the second pass reports it skipped for that reason
    // rather than inventing a new outcome. Either way the target was reached.
    for (const member of page.members) {
      if (member.state === "skipped") expect(member.reason).toBe("already-terminal");
    }
  });

});

describe("batch coupled writes", () => {
  /** The batch a parent's children belong to, read off the first child. */
  async function batchOf(parentId: RunId): Promise<BatchId> {
    const children = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId)).children(),
      (rows) => rows.length > 0
    );
    const child = await waitFor(
      () => snapshotOf(children[0]!.runId),
      (s) => s.batchId !== undefined
    );
    return child.batchId!;
  }

  it("settles when the final child's settle throws", { timeout: 60_000 }, async () => {
    // The critical site. Completion is decided by `settled` reaching `total`,
    // and a batch waiting on children arms no alarm, so the last child's settle
    // is the only thing that will ever check. The transaction rolls the member
    // write back with the lost bump, and classifying SQLITE_NOMEM as retryable
    // is what makes the child's own `retryDOCall` come back and redo both.
    const rows = [1, 2, 3];
    let calls = 0;
    let thrown = 0;
    inject(({ site }) => {
      if (site !== "batch-outcome") return undefined;
      // The last member to settle, whatever order the children finished in.
      if (++calls === rows.length && thrown === 0) {
        thrown++;
        return nomem();
      }
      return undefined;
    });
    const parentId = await start("batch-echo", { rows }, "batch-echo");
    const snapshot = await waitFor(
      () => snapshotOf(parentId),
      (s) => s.status === "completed" || s.status === "failed" || s.status === "canceled"
    );
    expect(thrown).toBe(1);
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as {
      total: number;
      succeeded: number;
      failed: number;
      outputs: unknown[];
    };
    expect(output.total).toBe(rows.length);
    expect(output.succeeded).toBe(rows.length);
    expect(output.failed).toBe(0);
    expect(output.outputs).toEqual(rows.map((r) => r * 2));
  });

  it("settles despite a lost bump, on the settle-time recount", { timeout: 60_000 }, async () => {
    // The dependent write is dropped rather than thrown, so nothing retries.
    // The recount at the top of the settle check is the layer that catches it:
    // the members are terminal, so the batch is done whatever the counter says.
    const rows = [1, 2, 3, 4];
    let calls = 0;
    inject(({ site }) => (site === "batch-outcome" && ++calls === rows.length ? "skip" : undefined));
    const parentId = await start("batch-echo", { rows }, "batch-echo");
    const snapshot = await waitFor(
      () => snapshotOf(parentId),
      (s) => s.status === "completed" || s.status === "failed" || s.status === "canceled"
    );
    expect(snapshot.status).toBe("completed");
    const output = superjson.parse(snapshot.output!) as { total: number; succeeded: number };
    // Repaired, not merely tolerated: the summary the parent woke with counts
    // every member.
    expect(output.total).toBe(rows.length);
    expect(output.succeeded).toBe(rows.length);
  });

});
