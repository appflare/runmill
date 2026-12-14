/**
 * A bulk cancel aimed at runs that have not started yet.
 *
 * This is the case the acting path used to get wrong, and it got it wrong in
 * the situation where a bulk cancel is most tempting: a backlog behind a narrow
 * queue, where most targets are pending rather than running. Reaching a target
 * through `getState()` first meant a run with no object yet threw, the target
 * was recorded as `run-not-found`, and the queue started that run normally
 * afterwards. A deployed capture of two thousand targets came back with 28
 * cancelled, 1,972 skipped, and every skipped run went on to execute about
 * fifty seconds later.
 *
 * The fix is to plant the cancel rather than read first, which is what the
 * single-run route always did. These tests pin both halves of that: every
 * pending target is really cancelled and really never runs, and the object a
 * mistyped id leaves behind expires on its own.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import {
  bulkDOName,
  newBulkId,
  newRunId,
  queueDOName,
  runDOName,
  type BulkId,
  type BulkKind,
  type BulkMemberPage,
  type BulkRecord,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters, slotHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_CANCEL: DurableObjectNamespace;
    RUNMILL_CANCEL_EXPIRY: DurableObjectNamespace;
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
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  destroy(): Promise<{ destroyed: boolean; tags: string[]; tokenIds: string[] }>;
}

interface BulkStub {
  createBulk(args: {
    env: string;
    bulkId: BulkId;
    kind: BulkKind;
    runIds?: RunId[];
  }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  bulkMembers(args: { env: string; bulkId: BulkId }): Promise<BulkMemberPage>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bcp${++uniq}`;
  slotHold.release = undefined;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());

const ns = () => env.RUNMILL_CANCEL;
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

/** Start a cancel over the given ids and wait for the action to complete. */
async function cancelAll(runIds: RunId[], on: DurableObjectNamespace = ns()): Promise<BulkRecord> {
  const bulkId = newBulkId();
  const action = on.get(on.idFromName(bulkDOName(testEnv, bulkId))) as unknown as BulkStub;
  await action.createBulk({ env: testEnv, bulkId, kind: "cancel", runIds });
  return waitFor(
    async () => (await action.bulkRecord({ env: testEnv, bulkId }))!,
    (record) => record.status === "completed"
  );
}

describe("bulk cancel of a backlog", () => {
  it(
    "cancels every run still queued behind a busy slot, and none of them runs",
    { timeout: 60_000 },
    async () => {
      const q = queue("solo");
      // One run takes the only slot and keeps it. Everything enqueued after it
      // stays pending, which means no run object exists for any of them.
      const holder = await q.enqueue({
        env: testEnv,
        queue: "solo",
        taskId: "hold-slot",
        payload: payload(null),
      });
      await waitFor(
        async () => counters["hold-slot.runs"] ?? 0,
        (n) => n > 0
      );

      const tag = `backlog-${testEnv}`;
      const queued: RunId[] = [];
      for (let i = 0; i < 5; i++) {
        const { runId } = await q.enqueue({
          env: testEnv,
          queue: "solo",
          taskId: "count-only",
          payload: payload({ tag }),
        });
        queued.push(runId);
      }
      // The premise of the test: none of these has an object, so the old path
      // would have called every one of them a run it could not find.
      expect((await q.stats()).pending).toBe(5);
      for (const runId of queued) {
        await expect(runStub(runId).getState()).rejects.toThrow();
      }

      const record = await cancelAll(queued);
      expect(record.matched).toBe(5);
      expect(record.done).toBe(5);
      expect(record.skipped).toBe(0);
      expect(record.failed).toBe(0);
      const { members } = await stub<BulkStub>(bulkDOName(testEnv, record.bulkId)).bulkMembers({
        env: testEnv,
        bulkId: record.bulkId,
      });
      for (const member of members) {
        expect(member.outcome).toBe("done");
        expect(member.detail).toBe("canceled-before-start");
      }

      // Let the queue go. Every cancelled run is now dispatched, and each
      // dispatch has to find the record and refuse to execute the task.
      slotHold.release?.();
      await waitFor(
        async () => (await q.stats()).pending + (await q.stats()).executing,
        (n) => n === 0
      );
      for (const runId of queued) {
        expect((await runStub(runId).getState()).status).toBe("canceled");
      }
      // The whole point, in one assertion: the task body never ran.
      expect(counters[`count-only.${tag}`]).toBeUndefined();
      expect((await runStub(holder.runId).getState()).status).toBe("completed");
    }
  );

  it(
    "cancels a paused queue's whole backlog, which resuming then honours",
    { timeout: 60_000 },
    async () => {
      const q = queue("solo");
      await q.pauseQueue();
      const tag = `paused-${testEnv}`;
      const queued: RunId[] = [];
      for (let i = 0; i < 6; i++) {
        const { runId } = await q.enqueue({
          env: testEnv,
          queue: "solo",
          taskId: "count-only",
          payload: payload({ tag }),
        });
        queued.push(runId);
      }
      expect((await q.stats()).pending).toBe(6);

      const record = await cancelAll(queued);
      expect(record.done).toBe(6);
      expect(record.skipped).toBe(0);

      await q.resumeQueue();
      await waitFor(
        async () => await q.stats(),
        (s) => s.pending === 0 && s.executing === 0
      );
      for (const runId of queued) {
        expect((await runStub(runId).getState()).status).toBe("canceled");
      }
      expect(counters[`count-only.${tag}`]).toBeUndefined();
    }
  );
});

describe("the object a mistyped id leaves behind", () => {
  it("records the cancel as done, and expires on its own", { timeout: 30_000 }, async () => {
    // Two ids nothing ever started: one to watch expire, one to prove the
    // record was really there to begin with. They are separate because reading
    // the record with `destroy()` is what clears it.
    const watched = newRunId();
    const control = newRunId();
    // A namespace whose cancel records expire after 300 ms.
    const expiry = env.RUNMILL_CANCEL_EXPIRY;
    const at = <T>(name: string) => expiry.get(expiry.idFromName(name)) as unknown as T;
    const runStub = (runId: RunId) => at<RunStub>(runDOName(testEnv, runId));

    const record = await cancelAll([watched, control], expiry);
    expect(record.done).toBe(2);
    expect(record.skipped).toBe(0);
    const { members } = await at<BulkStub>(bulkDOName(testEnv, record.bulkId)).bulkMembers({
      env: testEnv,
      bulkId: record.bulkId,
    });
    expect(members.map((m) => m.detail)).toEqual([
      "canceled-before-start",
      "canceled-before-start",
    ]);

    // The control still holds its record, so the objects were not empty.
    expect(await runStub(control).destroy()).toMatchObject({ destroyed: true });

    // This namespace expires a cancellation record after 300 ms. Past that the
    // object holds nothing, which is what stops a selection full of typos
    // leaving objects behind forever.
    await waitFor(
      async () => await runStub(watched).destroy(),
      (result) => result.destroyed === false,
      15_000
    );
  });
});
