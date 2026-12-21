/**
 * When a queue shard buffers a finished run's `DELETE FROM queue_item` to
 * ride along with the next enqueue (`#pendingDirectDeletes`), and when it
 * deletes directly.
 *
 * A buffered delete pays off only when another enqueue is there to carry it.
 * Before #36 the shard buffered whenever a finish came within
 * `DIRECT_DELETE_WINDOW_MS` of the last enqueue, the run's own enqueue
 * included. A lone run then buffered or not depending on how fast it ran, and
 * when it did, it paid a dispatch the direct delete skips. Now a shard buffers
 * only when another enqueue has arrived since the run was kicked.
 *
 * The buffer notes its size as the gauge `pendingDirectDeletes`, so a peak
 * above 0 is a finish that was buffered.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gaugePeaks, queueDOName, runDOName, setGauges, type RunId, type RunSnapshot } from "../src/index";
import { slotHold } from "./fixtures/worker";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `qdd${++uniq}${Date.now().toString(36)}`;
  slotHold.release = undefined;
  setGauges(testEnv, true);
});
afterEach(() => setGauges(testEnv, false));
afterEach(() => expectTouchedQueuesInStep());

// RUNMILL_LOST's `wide` queue is not configured, so it has the default
// concurrency: a buffered delete needs slots to spare.
const QUEUE = "wide";
const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const shard = () => stub<{ enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }> }>(touchQueue(queueDOName(testEnv, QUEUE), ns()));
const enqueue = (taskId: string, payload: unknown) =>
  shard().enqueue({ env: testEnv, queue: QUEUE, taskId, payload: superjson.stringify(payload) });

async function until(pred: () => boolean | Promise<boolean>, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * The run completed and its shard has deleted its queue item, buffered or
 * not. A run records itself completed before its reply reaches the shard, so
 * the run's own status alone let the next enqueue reach the shard first: the
 * finish then had another enqueue since its kick, and was rightly buffered.
 */
const completed = (runId: RunId) =>
  until(async () => {
    try {
      if ((await stub<{ getState(): Promise<RunSnapshot> }>(runDOName(testEnv, runId)).getState()).status !== "completed") return false;
    } catch {
      return false; // Not started yet.
    }
    return runInDurableObject(
      shard() as unknown as DurableObjectStub,
      async (_i, state) => state.storage.sql.exec(`SELECT 1 FROM queue_item WHERE run_id = ?`, runId).toArray().length === 0
    );
  }, `run ${runId} to complete and leave its shard`);

/** The largest the shard's buffer of finished runs' deletes has been. */
const buffered = () => Math.max(0, ...Object.values(gaugePeaks(testEnv)).map((g) => g.pendingDirectDeletes ?? 0));

describe("a finished run's queue delete", () => {
  it("is never buffered for a run alone on its shard, however fast it finishes", { timeout: 60_000 }, async () => {
    // Each run finishes a few ms after its own enqueue, inside the window
    // that used to buffer it about half the time.
    for (let i = 0; i < 10; i++) {
      const { runId } = await enqueue("simple", { n: i });
      await completed(runId);
    }
    // Let any flush timer the shard might have armed run out.
    await new Promise((r) => setTimeout(r, 100));
    expect(buffered()).toBe(0);
  });

  it("is buffered when another enqueue arrives between the run's start and its finish", { timeout: 60_000 }, async () => {
    // The finish must also land within DIRECT_DELETE_WINDOW_MS (20 ms) of
    // that enqueue, a real-time window. So the holder is let go first and the
    // other run enqueued at once: the enqueue reaches the shard while the
    // holder's reply is on its way. A loaded machine can still miss the
    // window, so a few tries are allowed.
    for (let attempt = 0; attempt < 5 && buffered() === 0; attempt++) {
      const holder = await enqueue("hold-slot", null);
      await until(() => slotHold.release !== undefined, "the holder to start");
      slotHold.release!();
      slotHold.release = undefined;
      const other = await enqueue("simple", { n: attempt });
      await completed(holder.runId);
      await completed(other.runId);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(buffered()).toBeGreaterThan(0);
  });
});
