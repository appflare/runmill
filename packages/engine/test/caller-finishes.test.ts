/**
 * Which queue call finishes a run's queue item (issue #50).
 *
 * A queue `start` or `resume` that tells the run "I will finish the item from
 * your reply" (`callerFinishes`) takes the `finish` duty off whatever settles
 * the run while that call is in flight: a cancel then leaves the item to the
 * call, which replies with the terminal status. Once no such call is in
 * flight, the settle owes the finish itself.
 *
 * Each call used to save the run object's flag when it began and put it back
 * when it ended. Two calls that overlap without nesting (a lease-driven
 * resume that runs its own pass while the queue's start is still waiting on
 * a write after its pass) then left the flag set on an idle object: the call
 * that ended last put back the value it found, which was the other call's. A
 * later cancel believed a caller would finish the item, nobody did, and the
 * item stayed parked until a sweep reached it. The interleaving is built
 * here by hand: a delayed index write keeps the start open after its pass,
 * and the resume's pass is held until the start has replied.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import {
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { passHold } from "./fixtures/worker";
import { readRun } from "./fixtures/run-record";

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  acquire(runId: RunId): Promise<number | boolean>;
  finish(runId: RunId, status: "completed" | "failed" | "canceled"): Promise<void>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  resume(args?: { lease?: number; callerFinishes?: boolean; callerIndexes?: boolean }): Promise<unknown>;
  cancel(args?: { by?: string }): Promise<{ canceled: boolean }>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `callfin${++uniq}`;
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
});
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

/**
 * How long the start's first index write is held back. The resume's pass is
 * held until it has passed and the start has replied.
 */
const INDEX_DELAY_MS = 1_500;

// A twelve second lease on a one-slot queue: nothing here is rescued by the
// lease watchdog or the queue's sweeps inside the windows the tests check.
const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);
const queue = () => stub<QueueStub>(touchQueue(queueDOName(testEnv, "solo"), ns()));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await sleep(25);
  }
}

/** The queue's record of one item, or undefined once it is finished. */
const itemOf = (runId: RunId) =>
  runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
    const row = state.storage.sql.exec(`SELECT state FROM queue_item WHERE run_id = ?`, runId).toArray()[0];
    return row === undefined ? undefined : String(row.state);
  });

/** The run's record: its status and the duties it still owes. */
const recordOf = (runId: RunId) =>
  runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
    const run = readRun(state);
    return { status: run?.status as string | undefined, owed: (run?.duties?.p ?? []) as string[], at: run?.indexState?.at as string | undefined };
  });

/** The status on the run's index row, or undefined while it has none. */
async function listedAs(runId: RunId): Promise<string | undefined> {
  const at = (await recordOf(runId)).at;
  if (at === undefined) return undefined;
  return runInDurableObject(stub<DurableObjectStub>(at), async (_i, state) => {
    const tables = state.storage.sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'index_run'`)
      .toArray();
    if (tables.length === 0) return undefined;
    const row = state.storage.sql.exec(`SELECT status FROM index_run WHERE run_id = ?`, runId).toArray()[0];
    return row === undefined ? undefined : String(row.status);
  });
}

/** Stop the run's pass numbered `pass` inside the `gate-hold` body. */
const holdPassAt = (pass: number) => {
  let open!: () => void;
  let reached!: () => void;
  const at = new Promise<void>((r) => (reached = r));
  passHold.holdPass = pass;
  passHold.reached = () => reached();
  passHold.release = new Promise<void>((r) => (open = r));
  return { reached: at, open };
};

const complete = async (token: string) =>
  expect(
    await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
      env: testEnv,
      key: token,
      resultJson: payload({ ok: true }),
    })
  ).toBe(true);

const enqueue = (token: string) =>
  queue().enqueue({ env: testEnv, queue: "solo", taskId: "gate-hold", payload: payload({ token }) });

const parkedAgain = () => waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0);

/**
 * A lease-driven resume, sent by the test in the queue's place: the queue
 * grants the run a slot, the resume says the caller finishes the item, and
 * the caller does so from a terminal reply, as the queue's `#finishSettled`
 * does.
 */
async function leasedResume(runId: RunId): Promise<{ status?: string } | undefined> {
  const lease = await queue().acquire(runId);
  expect(typeof lease).toBe("number");
  const reply = (await runStub(runId).resume({ lease: lease as number, callerFinishes: true, callerIndexes: false })) as
    | { status?: string }
    | undefined;
  const status = reply?.status;
  if (status === "completed" || status === "failed" || status === "canceled") await queue().finish(runId, status);
  return reply ?? undefined;
}

/** Cancel the run and check that its queue item is gone by the time the cancel answers. */
async function cancelFinishesAtOnce(runId: RunId): Promise<void> {
  expect((await runStub(runId).cancel()).canceled).toBe(true);
  expect(await itemOf(runId)).toBeUndefined();
  const stats = await queue().stats();
  expect({ executing: stats.executing, parked: stats.parked, pending: stats.pending }).toEqual({
    executing: 0,
    parked: 0,
    pending: 0,
  });
  await waitFor(() => listedAs(runId), (s) => s === "canceled", 5_000);
  expect((await recordOf(runId)).owed).toEqual([]);
}

/**
 * Build the overlap: the queue's start runs pass 1, which parks, and then
 * waits on its delayed "running" index write; meanwhile a lease-driven
 * resume opens pass 2, held in the task body. Returns with both calls in
 * flight, and the time by which the start will have replied.
 */
async function overlap(token: string): Promise<{ runId: RunId; second: ReturnType<typeof holdPassAt>; resumed: Promise<unknown>; startDoneBy: number }> {
  setChaosInjector(testEnv, {
    seed: 50,
    rate: 1,
    methods: ["upsertIndexRun"],
    modes: ["delay"],
    delayMs: INDEX_DELAY_MS,
    maxFaults: 1,
  });
  const first = holdPassAt(1);
  const { runId } = await enqueue(token);
  await first.reached;
  // The start's deferred "running" index write goes out while pass 1 is held,
  // and is the one write held back.
  await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 1);
  const startDoneBy = Date.now() + INDEX_DELAY_MS + 1_000;
  first.open();
  await parkedAgain();
  expect(Date.now()).toBeLessThan(startDoneBy - 1_000);
  const second = holdPassAt(2);
  const resumed = leasedResume(runId);
  await second.reached;
  return { runId, second, resumed, startDoneBy };
}

describe("a cancel after plain queue calls", () => {
  it("finishes the item of a run the queue's start parked", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await enqueue(token);
    await parkedAgain();
    await cancelFinishesAtOnce(runId);
  });

  it("finishes the item of a run a lease-driven resume parked", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await enqueue(token);
    await parkedAgain();
    await leasedResume(runId);
    await parkedAgain();
    expect(passHold.passes.get(runId)).toBe(2);
    await cancelFinishesAtOnce(runId);
  });
});

describe("a cancel after two queue calls overlapped", () => {
  it("finishes the item at once, with no queue call left in flight", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, second, resumed, startDoneBy } = await overlap(token);
    // The start replies while the resume's pass is still held: the start
    // ends first, though it began first.
    await sleep(Math.max(0, startDoneBy - Date.now()));
    second.open();
    await resumed;
    await parkedAgain();
    expect(passHold.passes.get(runId)).toBe(2);
    await cancelFinishesAtOnce(runId);
  });

  it("finishes the item and lists the run when a token wakes it afterwards", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, second, resumed, startDoneBy } = await overlap(token);
    await sleep(Math.max(0, startDoneBy - Date.now()));
    second.open();
    await resumed;
    await parkedAgain();
    // The token wakes the run, which is granted its slot and runs pass 3
    // inside the token's call, not a queue call: no caller is in flight to
    // finish the item from a reply, so the settle owes the finish and the
    // index write itself. Both used to be skipped, the index write promised
    // to a flush that no call was there to run.
    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await waitFor(() => itemOf(runId), (i) => i === undefined, 2_000);
    await waitFor(() => listedAs(runId), (s) => s === "completed", 2_000);
    expect((await recordOf(runId)).owed).toEqual([]);
  });

  it("leaves no duty owed when the run completes while both calls are in flight",{ timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, second, resumed, startDoneBy } = await overlap(token);
    // The token completes while pass 2 is held. Pass 2 still read it as
    // pending, so it parks and the pass it owes runs and completes the run,
    // all inside the resume and before the start has replied.
    await complete(token);
    second.open();
    await resumed;
    expect(Date.now()).toBeLessThan(startDoneBy - 1_000);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await waitFor(() => itemOf(runId), (i) => i === undefined, 5_000);
    await waitFor(() => listedAs(runId), (s) => s === "completed", 5_000);
    await waitFor(async () => (await recordOf(runId)).owed, (p) => p.length === 0, 5_000);
  });
});

describe("a cancel while queue calls are in flight", () => {
  /** After a cancel that a call in flight answers for: the item goes once the call replies. */
  async function finishedSoonAfter(runId: RunId): Promise<void> {
    await waitFor(() => itemOf(runId), (i) => i === undefined, 5_000);
    await waitFor(async () => await queue().stats(), (s) => s.executing === 0 && s.parked === 0 && s.pending === 0, 1_000);
    expect((await runStub(runId).getState()).status).toBe("canceled");
    await waitFor(() => listedAs(runId), (s) => s === "canceled", 5_000);
    expect((await recordOf(runId)).owed).toEqual([]);
  }

  it("during the queue's start, inside its pass", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const first = holdPassAt(1);
    const { runId } = await enqueue(token);
    await first.reached;
    expect((await runStub(runId).cancel()).canceled).toBe(true);
    first.open();
    await finishedSoonAfter(runId);
  });

  it("during a lease-driven resume, inside its pass", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await enqueue(token);
    await parkedAgain();
    const second = holdPassAt(2);
    const resumed = leasedResume(runId);
    await second.reached;
    expect((await runStub(runId).cancel()).canceled).toBe(true);
    second.open();
    expect(await resumed).toMatchObject({ status: "canceled" });
    await finishedSoonAfter(runId);
  });

  it("while both overlapping calls are in flight", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, second, resumed } = await overlap(token);
    expect((await runStub(runId).cancel()).canceled).toBe(true);
    second.open();
    expect(await resumed).toMatchObject({ status: "canceled" });
    await finishedSoonAfter(runId);
  });

  it("after the start replied, with the resume still in its pass", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, second, resumed, startDoneBy } = await overlap(token);
    await sleep(Math.max(0, startDoneBy - Date.now()));
    expect((await runStub(runId).cancel()).canceled).toBe(true);
    second.open();
    expect(await resumed).toMatchObject({ status: "canceled" });
    await finishedSoonAfter(runId);
  });
});
