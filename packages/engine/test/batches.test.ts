/**
 * A batch trigger has an identity. `batchTriggerAndWait` mints
 * one `batch_` id, every member run is stamped with it through its queue item,
 * and the index row carries it as `batchKey`. These tests follow one id from
 * the parent's own output down to the member rows and filter the runs list by
 * it.
 *
 * The stamp is what the runs list and a bulk action's `batchKey` filter read,
 * and it is all the index knows about a batch: the listing itself comes from
 * the batch directory, covered in `batch-directory.test.ts`.
 *
 * Every poll here fans out to one Durable Object per bucket and shard, so the
 * assertions are gathered into as few batches as they fit into, the windows stay
 * narrow, and the loops are deliberately unhurried. A tighter loop starves the
 * shared runtime and times out the neighbouring suites rather than this one.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  isBatchId,
  parseDuration,
  queryRuns,
  queueDOName,
  runDOName,
  type BatchId,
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
  children(): Promise<Array<{ runId: RunId; taskId: string }>>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bat${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
// These runs are seconds old and on the real clock, so the runs window stays
// narrow: every extra hour in it is another index object per shard per poll.
const window = () => ({
  since: Date.now() - parseDuration("5m"),
  until: Date.now() + parseDuration("5m"),
});

/** Wait until a run object reports a terminal status. */
async function settled(runId: RunId): Promise<RunSnapshot> {
  const deadline = Date.now() + 15_000;
  let last = "never started";
  for (;;) {
    try {
      const snap = await stub<RunStub>(runDOName(testEnv, runId)).getState();
      if (snap.status === "completed" || snap.status === "failed") return snap;
      last = snap.status;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} did not settle; last: ${last}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function pollRuns(
  args: Parameters<typeof queryRuns>[1],
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await queryRuns(env.RUNMILL, args);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) {
      throw new Error(`runs query never converged; last: ${JSON.stringify(rows)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Start one batch of two members, one of which completes and one fails. */
async function runBatch(): Promise<{ parentId: RunId; batchId: BatchId; outputs: unknown[] }> {
  const { runId: parentId } = await stub<QueueStub>(queueDOName(testEnv, "batch-echo")).enqueue({
    env: testEnv,
    queue: "batch-echo",
    taskId: "batch-echo",
    payload: superjson.stringify({ rows: [1, -1] }),
  });
  const parent = await settled(parentId);
  expect(parent.status).toBe("completed");
  const output = superjson.parse(parent.output!) as { batchId: BatchId; outputs: unknown[] };
  return { parentId, batchId: output.batchId, outputs: output.outputs };
}

describe("batch identity", () => {
  it("stamps one minted id on every member, on the row, and nowhere else", async () => {
    const { parentId, batchId, outputs } = await runBatch();
    expect(isBatchId(batchId)).toBe(true);
    expect(outputs).toEqual([2, "err:AbortRunError"]);

    // The batch call reports the same id to the task body that the members
    // carry, so a parent can hand the id out without holding the child ids.
    const children = await stub<RunStub>(runDOName(testEnv, parentId)).children();
    expect(children).toHaveLength(2);
    for (const child of children) {
      const snap = await stub<RunStub>(runDOName(testEnv, child.runId)).getState();
      expect(snap.batchId).toBe(batchId);
      // Batching is additive: the parent link the batch already recorded is
      // untouched by the stamp.
      expect(snap.parentRunId).toBe(parentId);
      expect(snap.rootRunId).toBe(parentId);
    }
    // The run that made the batch call is not a member of it.
    expect((await stub<RunStub>(runDOName(testEnv, parentId)).getState()).batchId).toBeUndefined();

    // A run outside the batch, so the filter is shown to narrow rather than
    // the index simply holding the two member rows.
    const { runId: soloId } = await stub<QueueStub>(queueDOName(testEnv, "simple")).enqueue({
      env: testEnv,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
    });
    await settled(soloId);

    const all = await pollRuns({ env: testEnv, ...window() }, (r) => r.length === 4);
    const members = await pollRuns(
      { env: testEnv, ...window(), batchKey: batchId },
      (r) => r.length === 2
    );
    for (const row of members) {
      expect(row.batchKey).toBe(batchId);
      expect(row.taskId).toBe("batch-leaf");
    }
    // The parent and the unrelated run carry no batch key at all.
    for (const row of all.filter((r) => r.runId === parentId || r.runId === soloId)) {
      expect(row.batchKey).toBeUndefined();
    }
    expect(
      await queryRuns(env.RUNMILL, {
        env: testEnv,
        ...window(),
        batchKey: "batch_01j0000000000000000000000" as BatchId,
      })
    ).toHaveLength(0);
  });
});
