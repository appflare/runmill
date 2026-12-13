/**
 * Runs whose task nothing serves, and how they come back.
 *
 * A "bad deploy" here is a task id missing from the fixture registry, and the
 * fix is putting it back: the registry is a plain object shared with the
 * engine classes, so adding a key is exactly what a deploy that registers the
 * task again looks like to the run and its queue. A fresh queue instance, the
 * other half of a deploy, is made by aborting the queue object.
 *
 * The queue shard owns the check for a parked run's task. Its ladder in this
 * namespace is minutes long and on the queue's clock, so no check happens by
 * itself while a test runs: `advanceClock` on the queue is its alarm firing.
 * A parked run keeps no timer of its own, except the retry of a release its
 * queue has not confirmed, which a test fires with `advanceClock` on the run.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import {
  appsDOName,
  bulkDOName,
  chaosMethodCounts,
  newBulkId,
  queueDOName,
  runDOName,
  setChaosInjector,
  type AppManifest,
  type AppRecord,
  type BulkId,
  type BulkKind,
  type BulkRecord,
  type QueueStats,
  type RunChildRef,
  type RunId,
  type RunSnapshot,
  type TaskContext,
} from "../src/index";
import { appControl, appRegistry, counters, registry } from "./fixtures/worker";
import { readRun, readRunMeta } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PENDING: DurableObjectNamespace;
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  dropAlarm(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
  children(): Promise<RunChildRef[]>;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
  wakePendingVersion(args: { env: string; queue: string; taskIds: string[] }): Promise<number>;
}

interface BulkStub {
  createBulk(args: { env: string; bulkId: BulkId; kind: BulkKind; runIds?: RunId[] }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
}

const FIRST_CHECK = 60_000;
const MAX_CHECK = 240_000;

let uniq = 0;
let testEnv = "";
const deployed: string[] = [];
beforeEach(() => {
  testEnv = `pv${++uniq}`;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => {
  // Leave the shared registry the way the other suites expect it.
  for (const id of deployed.splice(0)) delete registry[id];
  setChaosInjector(testEnv, undefined);
});

const ns = () => env.RUNMILL_PENDING;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const queue = (name = "solo") => stub<QueueStub>(touchQueue(queueDOName(testEnv, name), ns()));

async function trigger(
  taskId: string,
  payload: unknown = null,
  queueName = "solo",
  concurrencyKey?: string
): Promise<RunId> {
  const { runId } = await queue(queueName).enqueue({
    env: testEnv,
    queue: queueName,
    taskId,
    payload: superjson.stringify(payload),
    concurrencyKey,
  });
  return runId;
}

async function waitFor(
  runId: RunId,
  ok: (s: RunSnapshot) => boolean,
  what: string,
  timeoutMs = 15_000,
  read: (runId: RunId) => Promise<RunSnapshot> = (id) => run(id).getState()
): Promise<RunSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await read(runId);
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} never reached ${what}; last status ${last?.status}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A task with a recorded step on each side of an hour's sleep, counting each step. */
function stepsTask(id: string) {
  return {
    id,
    run: async (_p: null, { step, wait }: TaskContext) => {
      counters[`${id}.body`] = (counters[`${id}.body`] ?? 0) + 1;
      const a = await step.do("a", () => {
        counters[`${id}.a`] = (counters[`${id}.a`] ?? 0) + 1;
        return 1;
      });
      await wait.for("1h");
      const b = await step.do("b", () => {
        counters[`${id}.b`] = (counters[`${id}.b`] ?? 0) + 1;
        return 2;
      });
      return a + b;
    },
  };
}

/** A task that runs one pass and finishes, counting passes. */
function onePassTask(id: string) {
  return {
    id,
    run: async () => {
      counters[`${id}.body`] = (counters[`${id}.body`] ?? 0) + 1;
      return "done";
    },
  };
}

function deploy(def: { id: string; run: (...args: any[]) => unknown }) {
  registry[def.id] = def;
  deployed.push(def.id);
}

/** A run that slept through a deploy that removed its task: parked, with steps recorded. */
async function strandMidSleep(id: string, queueName = "solo"): Promise<RunId> {
  deploy(stepsTask(id));
  const runId = await trigger(id, null, queueName);
  await waitFor(runId, (s) => s.status === "waiting", "waiting");
  delete registry[id];
  await run(runId).advanceClock(3_600_000 + 1_000);
  await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
  await until(() => items(id, queueName), (q) => q.parked === 1, "the marked item");
  return runId;
}

/**
 * Give the queue a fresh instance, the way a deploy does, without touching its
 * storage. The next call lands on a new instance running the same class.
 */
async function restartQueue(name = "solo", namespace = ns()) {
  const q = namespace.get(namespace.idFromName(queueDOName(testEnv, name)));
  await runInDurableObject(q, async (_instance, state) => {
    try {
      state.abort("deploy");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/** The queue's items of one task, by state, read from its storage. */
async function items(taskId: string, name = "solo", namespace = ns()) {
  const q = namespace.get(namespace.idFromName(queueDOName(testEnv, name)));
  return runInDurableObject(q, async (_instance, state) => {
    const rows = state.storage.sql
      .exec(`SELECT run_id, state, pending_version, parked_at FROM queue_item WHERE task_id = ?`, taskId)
      .toArray() as Array<{ run_id: string; state: string; pending_version: number | null; parked_at: number | null }>;
    return {
      rows,
      pending: rows.filter((r) => r.state === "pending").length,
      parked: rows.filter((r) => r.state === "parked" && r.pending_version === 1).length,
      unmarked: rows.filter((r) => r.state === "parked" && r.pending_version !== 1).length,
      executing: rows.filter((r) => r.state === "executing").length,
    };
  });
}

/** Where the queue shard's own check ladder stands, on the queue's clock. */
async function ladder(name = "solo", namespace = ns()) {
  const q = namespace.get(namespace.idFromName(queueDOName(testEnv, name)));
  return runInDurableObject(q, async (_instance, state) => {
    const meta = (key: string) => {
      const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray()[0];
      return row === undefined ? undefined : Number(row.value);
    };
    return { at: meta("pv_check_at"), rung: meta("pv_check_rung"), offset: meta("clock_offset") ?? 0 };
  });
}

/** A run object's alarm and one of its metadata keys. */
async function runMeta(runId: RunId, key: string) {
  return runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
    return { value: readRunMeta(state, key), alarm: await state.storage.getAlarm() };
  });
}

/** Whether a run object holds any state at all. */
async function exists(runId: RunId): Promise<boolean> {
  return runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
    return readRun(state) !== undefined;
  });
}

/** Count cross-object calls in this environment without faulting any. */
const countCalls = () => setChaosInjector(testEnv, { seed: 1, rate: 0 });
const calls = (key: string) => chaosMethodCounts(testEnv)[key] ?? 0;

describe("a run whose task nothing serves", () => {
  it("gives its queue slot back, parks with no timer of its own, and its shard arms the check", async () => {
    const ghost = `ghost-${uniq}`;
    const parked = await trigger(ghost);
    const behind = await trigger("simple", { n: 3 });
    const snap = await waitFor(parked, (s) => s.status === "pending-version", "pending-version");
    // The run behind it on a one-slot queue is not held up.
    const done = await waitFor(behind, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(6);
    expect(snap.pendingVersion).toEqual({ since: expect.any(Number) });
    await until(() => items(ghost), (q) => q.parked === 1, "the marked item");
    const stats = await until(() => queue().stats(), (s) => s.executing === 0 && s.pending === 0, "an idle queue");
    expect(stats.parked).toBe(1);

    // The queue confirmed the mark, so the run holds nothing to retry.
    expect(await runMeta(parked, "pv_unconfirmed")).toEqual({ value: undefined, alarm: null });
    // The shard's first check is one rung out on its own clock.
    const at = await ladder();
    expect(at.rung).toBe(0);
    expect(at.at! - at.offset - Date.now()).toBeGreaterThan(FIRST_CHECK - 5_000);
    expect(at.at! - at.offset - Date.now()).toBeLessThanOrEqual(FIRST_CHECK);
  });

  it("comes back on its shard's check once the task is deployed again, keeping its recorded steps", async () => {
    const id = `steps-${uniq}`;
    const runId = await strandMidSleep(id);
    expect(counters[`${id}.a`]).toBe(1);
    // Time passing on the run does nothing: it has no check of its own.
    await run(runId).advanceClock(MAX_CHECK * 10);
    expect((await run(runId).getState()).status).toBe("pending-version");
    // The fix. Nothing touches the queue, so only the shard's check can bring
    // it back.
    deploy(stepsTask(id));
    await queue().advanceClock(FIRST_CHECK);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(3);
    expect(done.pendingVersion).toBeUndefined();
    expect(counters[`${id}.a`]).toBe(1);
    expect(counters[`${id}.b`]).toBe(1);
    await until(
      () => queue().stats(),
      (s) => s.pending + s.executing + s.parked === 0,
      "the queue to let go of the run"
    );
    // Nothing is marked any more, so the shard stops checking.
    expect(await ladder()).toMatchObject({ at: undefined, rung: undefined });
  });

  it("is put back in line at once by a queue that restarts on code registering the task", async () => {
    const id = `restart-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    deploy(onePassTask(id));
    // The same queue instance has already looked once, so traffic alone does
    // not move the run: the restart check belongs to a fresh instance. The
    // enqueue's dispatch has run by the time it returns.
    await trigger("simple", { n: 1 });
    expect(await items(id)).toMatchObject({ parked: 1, pending: 0, executing: 0 });

    await restartQueue();
    await trigger("simple", { n: 2 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("done");
    expect(counters[`${id}.body`]).toBe(1);
  });

  it("runs once when every wake path races for it", async () => {
    const id = `race-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    deploy(onePassTask(id));
    const results = await Promise.all([
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
      queue().advanceClock(FIRST_CHECK),
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
    ]);
    // The item moves at most once however many callers ask.
    expect((results[0] as number) + (results[1] as number) + (results[3] as number)).toBeLessThanOrEqual(1);
    await waitFor(runId, (s) => s.status === "completed", "completed");
    // Once the item is gone nothing can dispatch the run again.
    await until(() => items(id), (q) => q.rows.length === 0, "the item settled");
    expect(counters[`${id}.body`]).toBe(1);
    expect(await queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] })).toBe(0);
  });

  it("is checked on a ladder that doubles to its cap and never gives up, restarting only for a newly marked task", async () => {
    countCalls();
    const a = `ladder-a-${uniq}`;
    const b = `ladder-b-${uniq}`;
    const first = await trigger(a, null, "spare");
    await waitFor(first, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(a, "spare"), (q) => q.parked === 1, "the marked item");
    const steps: Array<{ rung?: number; gap: number; reads: number }> = [];
    for (let i = 0; i < 4; i++) {
      const before = await ladder("spare");
      // Exactly to the due time: one check per advance.
      await queue("spare").advanceClock(before.at! - (before.offset + Date.now()) + 1_000);
      const after = await ladder("spare");
      steps.push({
        rung: after.rung,
        gap: Math.round((after.at! - after.offset - Date.now()) / FIRST_CHECK),
        reads: calls("apps.appTasksServed"),
      });
    }
    // One app registry read per check, a minute doubling to the four-minute
    // cap, and still armed at the cap.
    expect(steps).toEqual([
      { rung: 1, gap: 2, reads: 1 },
      { rung: 2, gap: 4, reads: 2 },
      { rung: 3, gap: 4, reads: 3 },
      { rung: 4, gap: 4, reads: 4 },
    ]);

    // Another run of a task already marked leaves the ladder where it is.
    const second = await trigger(a, null, "spare");
    await waitFor(second, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(a, "spare"), (q) => q.parked === 2, "both marked");
    expect((await ladder("spare")).rung).toBe(4);

    // A task newly marked here starts it over at the first rung.
    const other = await trigger(b, null, "spare");
    await waitFor(other, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(b, "spare"), (q) => q.parked === 1, "the new task marked");
    const restarted = await ladder("spare");
    expect(restarted.rung).toBe(0);
    expect(Math.round((restarted.at! - restarted.offset - Date.now()) / FIRST_CHECK)).toBe(1);

    // One check covers both tasks with one read, and brings back the one
    // that returned.
    deploy(onePassTask(a));
    await queue("spare").advanceClock(FIRST_CHECK + 1_000);
    expect(calls("apps.appTasksServed")).toBe(5);
    for (const id of [first, second]) await waitFor(id, (s) => s.status === "completed", "completed");
    expect(await items(b, "spare")).toMatchObject({ parked: 1 });
  });

  it("cancels cleanly, frees its queue item, and stays canceled when the task returns", async () => {
    const id = `cancel-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    expect((await run(runId).cancel()).canceled).toBe(true);
    const canceled = await run(runId).getState();
    expect(canceled.status).toBe("canceled");
    expect(canceled.pendingVersion).toBeUndefined();
    await until(() => items(id), (q) => q.rows.length === 0, "the queue item to go");
    deploy(onePassTask(id));
    await restartQueue();
    await trigger("simple", { n: 1 });
    await queue().advanceClock(FIRST_CHECK);
    // No item is left for any wake to move, so the run cannot run.
    expect((await run(runId).getState()).status).toBe("canceled");
    expect(counters[`${id}.body`]).toBeUndefined();
  });

  it("is canceled by a bulk cancel like any parked run, and none of them runs when the task returns", async () => {
    const id = `bulk-${uniq}`;
    const runIds: RunId[] = [];
    for (let i = 0; i < 3; i++) runIds.push(await trigger(id, null, "spare"));
    for (const runId of runIds) await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    const bulkId = newBulkId();
    const action = stub<BulkStub>(bulkDOName(testEnv, bulkId));
    await action.createBulk({ env: testEnv, bulkId, kind: "cancel", runIds });
    const record = await until(
      async () => (await action.bulkRecord({ env: testEnv, bulkId }))!,
      (r) => r.status === "completed",
      "the bulk cancel"
    );
    expect(record).toMatchObject({ matched: 3, done: 3, skipped: 0, failed: 0 });
    for (const runId of runIds) expect((await run(runId).getState()).status).toBe("canceled");
    await until(() => items(id, "spare"), (q) => q.rows.length === 0, "every item gone");
    deploy(onePassTask(id));
    await queue("spare").advanceClock(FIRST_CHECK);
    expect(counters[`${id}.body`]).toBeUndefined();
  });
});

/**
 * A gradual deployment that adds a task back, seen from one queue shard: the
 * shard runs the new version and finds the task, while the run objects still
 * run the old one and do not. The registry is shared by every object in this
 * isolate, so the split is made by answering for the task only when the
 * shard's check asks.
 */
function splitDeploy(id: string) {
  const def = onePassTask(id);
  Object.defineProperty(registry, id, {
    configurable: true,
    enumerable: true,
    get: () => (new Error().stack?.includes("checkPendingVersion") ? def : undefined),
  });
  deployed.push(id);
}

describe("a split between a shard that serves a task and runs that do not", () => {
  it("keeps the check ladder climbing instead of requeueing every minute", async () => {
    const id = `split-${uniq}`;
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    try {
      const runId = await trigger(id, null, "spare");
      await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
      await until(() => items(id, "spare"), (q) => q.parked === 1, "the marked item");
      expect((await ladder("spare")).rung).toBe(0);
      splitDeploy(id);
      const seen: Array<{ rung?: number; gap: number }> = [];
      for (let i = 0; i < 3; i++) {
        const before = await ladder("spare");
        await queue("spare").advanceClock(before.at! - (before.offset + Date.now()) + 1_000);
        // The check requeues the run, the run parks again on code without the
        // task, and the shard picks the ladder up where the requeue left it.
        const after = await until(
          () => ladder("spare"),
          (l) => l.at !== undefined && l.rung !== before.rung,
          "the ladder re-armed"
        );
        await until(() => items(id, "spare"), (q) => q.parked === 1, "the item marked again");
        seen.push({ rung: after.rung, gap: Math.round((after.at! - after.offset - Date.now()) / FIRST_CHECK) });
      }
      expect(seen).toEqual([
        { rung: 1, gap: 2 },
        { rung: 2, gap: 4 },
        { rung: 3, gap: 4 },
      ]);
      // The task went missing on this shard once, and that is all it said.
      expect(warned.filter((w) => w.includes(`"${id}"`))).toHaveLength(1);
      expect((await run(runId).getState()).status).toBe("pending-version");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not take a run that parks again after a long wait in line for a task newly missing", async () => {
    const id = `late-${uniq}`;
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    try {
      const runId = await trigger(id, null, "spare");
      await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
      await until(() => items(id, "spare"), (q) => q.parked === 1, "the marked item");
      splitDeploy(id);
      // The check puts the run back in line on a paused queue, where it waits
      // longer than the two minutes of the rung the check moved to.
      await queue("spare").pauseQueue();
      const before = await ladder("spare");
      await queue("spare").advanceClock(before.at! - (before.offset + Date.now()) + 1_000);
      await until(() => items(id, "spare"), (q) => q.pending === 1, "the run back in line");
      await queue("spare").advanceClock(3 * FIRST_CHECK);
      await queue("spare").resumeQueue();
      await until(() => items(id, "spare"), (q) => q.parked === 1, "the item marked again");
      // The shard knows it sent this run back, however long ago: the ladder
      // resumes on its rung and nothing is announced a second time.
      expect((await ladder("spare")).rung).toBe(1);
      expect(warned.filter((w) => w.includes(`"${id}"`))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

/** The queue's rate window: when each token still held was spent. */
async function rateWindow(name: string): Promise<number[]> {
  return runInDurableObject(ns().get(ns().idFromName(queueDOName(testEnv, name))), async (_instance, state) => {
    const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'rate_admits'`).toArray()[0];
    return row === undefined ? [] : (JSON.parse(String(row.value)) as number[]);
  });
}

describe("a missing task on a queue with a rate limit", () => {
  it("gives back the token of a dispatch that found the task missing", async () => {
    const id = `refund-${uniq}`;
    const runId = await trigger(id, null, "metered");
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id, "metered"), (q) => q.parked === 1, "the marked item");
    // That dispatch ran no task code, so the hour's only token is free again
    // and the next run takes it.
    expect(await rateWindow("metered")).toHaveLength(0);
    const other = await trigger("simple", { n: 1 }, "metered");
    await waitFor(other, (s) => s.status === "completed", "completed");
    expect(await rateWindow("metered")).toHaveLength(1);
  });

  it("paces a run whose task returns like a first start", async () => {
    const id = `paced-${uniq}`;
    const runId = await trigger(id, null, "metered");
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id, "metered"), (q) => q.parked === 1, "the marked item");
    const other = await trigger("simple", { n: 1 }, "metered");
    await waitFor(other, (s) => s.status === "completed", "completed");

    // The task is back. The check puts the run in line, and with the hour's
    // token spent it waits there instead of starting.
    deploy(onePassTask(id));
    const before = await ladder("metered");
    await queue("metered").advanceClock(before.at! - (before.offset + Date.now()) + 1_000);
    await until(() => items(id, "metered"), (q) => q.pending === 1, "the run back in line");
    await new Promise((r) => setTimeout(r, 200));
    expect(await items(id, "metered")).toMatchObject({ pending: 1 });
    expect(counters[`${id}.body`]).toBeUndefined();
    // The window frees the token an hour after it was spent.
    await queue("metered").advanceClock(3_600_000);
    await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${id}.body`]).toBe(1);
    expect(await rateWindow("metered")).toHaveLength(1);
  });

  it("keeps the token of a dispatch that ran task code before its task went missing", async () => {
    const id = `ran-${uniq}`;
    deploy({
      id,
      run: async (_p: null, { step }: TaskContext) => {
        await step.do("a", () => {
          counters[`${id}.a`] = (counters[`${id}.a`] ?? 0) + 1;
          return 1;
        });
        // The pass stays here until its object is reset.
        await new Promise(() => {});
      },
    });
    const runId = await trigger(id, null, "metered");
    await until(() => Promise.resolve(counters[`${id}.a`]), (n) => n === 1, "the first step");
    // A deploy removes the task and replaces the run's instance mid-pass.
    delete registry[id];
    await runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
      try {
        state.abort("deploy");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    // The lease runs out, the queue dispatches the run again, and that pass
    // finds the task gone. The token paid for the step that ran, so it stays.
    await queue("metered").advanceClock(2_000);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id, "metered"), (q) => q.parked === 1, "the marked item");
    expect(counters[`${id}.a`]).toBe(1);
    expect(await rateWindow("metered")).toHaveLength(1);
  });

  it("costs the rate limit nothing when a run put back in line parks again", async () => {
    const id = `bounce-${uniq}`;
    const runId = await trigger(id, null, "metered");
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id, "metered"), (q) => q.parked === 1, "the marked item");
    splitDeploy(id);
    const before = await ladder("metered");
    await queue("metered").advanceClock(before.at! - (before.offset + Date.now()) + 1_000);
    // The run takes the token, parks again on code without the task, and
    // gives the token back, so new work is not held up by the round trip.
    await until(() => ladder("metered"), (l) => l.rung === 1 && l.at !== undefined, "the run parked again");
    await until(() => items(id, "metered"), (q) => q.parked === 1, "the item marked again");
    expect(await rateWindow("metered")).toHaveLength(0);
    const other = await trigger("simple", { n: 1 }, "metered");
    await waitFor(other, (s) => s.status === "completed", "completed");
  });
});

describe("a producer still pointed at a missing task", () => {
  it("leaves one parked run per trigger, each costing nothing more, and they all run when the task returns", async () => {
    const ghost = `busy-${uniq}`;
    const runIds: RunId[] = [];
    for (let i = 0; i < 5; i++) runIds.push(await trigger(ghost, null, "spare"));
    // Another task on the same queue runs as usual.
    const other = await trigger("simple", { n: 5 }, "spare");
    await waitFor(other, (s) => s.status === "completed", "completed");
    for (const runId of runIds) await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(ghost, "spare"), (q) => q.parked === 5, "five marked items");
    // An ordinary run object each, with no alarm: nothing recurs per run.
    for (const runId of runIds) {
      expect(await exists(runId)).toBe(true);
      expect((await runMeta(runId, "pv_since")).alarm).toBeNull();
    }

    deploy(onePassTask(ghost));
    await queue("spare").advanceClock(FIRST_CHECK);
    for (const runId of runIds) await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${ghost}.body`]).toBe(5);
  });
});

describe("the release that parks a run must be confirmed", () => {
  it("retries an unconfirmed release, so an item parked without the mark recovers", async () => {
    const id = `unconfirmed-${uniq}`;
    // Every release lands on the queue, but its reply is lost: the run cannot
    // tell whether the queue knows what the item waits for.
    setChaosInjector(testEnv, { seed: 7, rate: 1, roles: ["queue"], methods: ["release"], modes: ["after"] });
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    const pending = await until(() => runMeta(runId, "pv_unconfirmed"), (m) => m.value === "1", "the unconfirmed mark");
    // The retry is armed: the only timer a parked run keeps.
    expect(pending.alarm).not.toBeNull();

    // What a queue still on older code leaves behind: the item parked with
    // no mark and no check. Nothing on the queue side would ever wake it.
    const q = queue() as unknown as DurableObjectStub;
    const stranded = await runInDurableObject(q, async (_instance, state) => {
      state.storage.sql.exec(`UPDATE queue_item SET pending_version = NULL WHERE run_id = ?`, runId);
      state.storage.sql.exec(`DELETE FROM _rm_meta WHERE key IN ('pv_check_at', 'pv_check_rung')`);
      return state.storage.sql.exec(`SELECT state, pending_version FROM queue_item WHERE run_id = ?`, runId).one();
    });
    expect(stranded).toEqual({ state: "parked", pending_version: null });

    // The queue is current again; the run's retry fires and releases again.
    setChaosInjector(testEnv, undefined);
    await run(runId).advanceClock(1);
    const confirmed = await until(
      () => runMeta(runId, "pv_unconfirmed"),
      (m) => m.value === undefined,
      "the release confirmed"
    );
    expect(confirmed.alarm).toBeNull();
    expect(await items(id)).toMatchObject({ parked: 1, unmarked: 0 });
    expect((await ladder()).at).toBeDefined();

    deploy(onePassTask(id));
    await queue().advanceClock(FIRST_CHECK);
    await waitFor(runId, (s) => s.status === "completed", "completed");
  });

  it("a wake addressed to the run moves its own item even when it carries no mark", async () => {
    const id = `own-item-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_instance, state) => {
      state.storage.sql.exec(`UPDATE queue_item SET pending_version = NULL WHERE run_id = ?`, runId);
    });
    deploy(onePassTask(id));
    // A resume retry armed on the run is its own wake; firing it asks the
    // queue for this run's item rather than for marked items of its task.
    await runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await run(runId).advanceClock(1);
    await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${id}.body`]).toBe(1);
  });

  it("records the run a wake addressed to it put back, so its next park is not a task newly missing", async () => {
    const id = `own-bounce-${uniq}`;
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    try {
      const runId = await trigger(id, null, "spare");
      await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
      await until(() => items(id, "spare"), (q) => q.parked === 1, "the marked item");
      // The wake finds the task and the pass it leads to does not, the way a
      // run can land on two versions during a gradual deployment.
      const def = onePassTask(id);
      Object.defineProperty(registry, id, {
        configurable: true,
        enumerable: true,
        get: () => (new Error().stack?.includes("pendingVersionWake") ? def : undefined),
      });
      deployed.push(id);
      await runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      await run(runId).advanceClock(1);
      const requeued = () =>
        runInDurableObject(queue("spare") as unknown as DurableObjectStub, async (_instance, state) => {
          const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'pv_requeued'`).toArray()[0];
          return row === undefined ? {} : (JSON.parse(String(row.value)) as Record<string, unknown>);
        });
      await until(requeued, (held) => id in held, "the requeue recorded");
      await until(() => items(id, "spare"), (q) => q.parked === 1, "the item marked again");
      expect(warned.filter((w) => w.includes(`"${id}"`))).toHaveLength(1);
      expect((await run(runId).getState()).status).toBe("pending-version");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("an app registry that does not answer", () => {
  it("does not park a run: the pass ends and the lease brings it back", async () => {
    countCalls();
    const id = `hub-down-${uniq}`;
    setChaosInjector(testEnv, { seed: 3, rate: 1, roles: ["apps"], methods: ["resolveAppTask"], modes: ["before"] });
    const runId = await trigger(id);
    // Two passes' worth of failed lookups: the first, and the lease watchdog's
    // re-dispatch a second later, which only happens to a run still holding
    // its slot.
    await until(() => Promise.resolve(chaosMethodCounts(testEnv)["apps.resolveAppTask"] ?? 0), (n) => n >= 6, "two failed passes");
    expect((await run(runId).getState()).status).toBe("running");
    expect(await items(id)).toMatchObject({ parked: 0, executing: 1 });

    setChaosInjector(testEnv, undefined);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
  });

  it("does not lose the shard's marked items: the next rung tries again", async () => {
    const id = `check-down-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    setChaosInjector(testEnv, { seed: 5, rate: 1, roles: ["apps"], methods: ["appTasksServed"], modes: ["before"] });
    await queue().advanceClock(FIRST_CHECK);
    expect(chaosMethodCounts(testEnv)["apps.appTasksServed"]).toBeGreaterThanOrEqual(1);
    expect(await items(id)).toMatchObject({ parked: 1 });
    expect((await ladder()).rung).toBe(1);

    setChaosInjector(testEnv, undefined);
    deploy(onePassTask(id));
    await queue().advanceClock(2 * FIRST_CHECK);
    await waitFor(runId, (s) => s.status === "completed", "completed");
  });
});

describe("waking a run whose task is back goes through admission", () => {
  it("waits for a paused queue to resume", async () => {
    const id = `paused-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    await queue().pauseQueue();
    deploy(onePassTask(id));
    await queue().advanceClock(FIRST_CHECK);
    // Back in line, and held there by the pause: the dispatch that moved it
    // admitted nothing.
    expect(await items(id)).toMatchObject({ pending: 1, executing: 0 });
    expect((await run(runId).getState()).status).toBe("pending-version");
    expect(counters[`${id}.body`]).toBeUndefined();

    await queue().resumeQueue();
    await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${id}.body`]).toBe(1);
  });
});

describe("a lost-dispatch check that crosses a run parking for its task", () => {
  it("does not resume the run outside admission", async () => {
    // The queue reads a run whose dispatch it has no word from, and the run
    // parks for its missing task while the read is out. The read answers
    // that no pass opened, which is true, but it is about a dispatch the run
    // no longer holds, and resuming on it ran the run while its queue was
    // paused. Both calls are held, the release less than the read.
    const id = `crossed-${uniq}`;
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      modes: ["delay"],
      delayMs: 400,
      methods: ["release", "checkDispatch"],
    });
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    deploy(onePassTask(id));
    await queue().pauseQueue();
    // Past the lost-dispatch interval and short of the lease timeout: the
    // dispatch pass reads the run, and its read lands after the release.
    await queue().advanceClock(500);
    await until(() => items(id), (q) => q.parked === 1, "the marked item");
    await new Promise((r) => setTimeout(r, 500));
    expect(counters[`${id}.body`]).toBeUndefined();
    expect((await run(runId).getState()).status).toBe("pending-version");
    expect(calls("run.checkDispatch")).toBeGreaterThan(0);
  });
});

describe("runs that park for their task wherever they came from", () => {
  it("a run on a queue other than its task's default comes back through that queue", async () => {
    const id = `override-${uniq}`;
    const runId = await strandMidSleep(id, "spare");
    deploy(stepsTask(id));
    await restartQueue("spare");
    await trigger("simple", { n: 1 }, "spare");
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(3);
  });

  it("a child its parent waits on comes back, and the parent finishes", async () => {
    const child = `pv-child-${uniq}`;
    const parent = `pv-parent-${uniq}`;
    deploy(stepsTask(child));
    deploy({
      id: parent,
      run: async (_p: null, ctx: TaskContext) => {
        const result = await ctx.triggerAndWait(child, null);
        return result.ok ? `parent:${String(result.output)}` : "parent:failed";
      },
    });
    const parentId = await trigger(parent);
    const kids = await until(() => run(parentId).children(), (c) => c.length === 1, "the child");
    const childId = kids[0]!.runId;
    await waitFor(childId, (s) => s.status === "waiting", "the child waiting");
    delete registry[child];
    await run(childId).advanceClock(3_600_000 + 1_000);
    await waitFor(childId, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(child, child), (q) => q.parked === 1, "the child's marked item");
    expect((await run(parentId).getState()).status).toBe("waiting");

    deploy(stepsTask(child));
    // The child dispatches through its task's default queue.
    await queue(child).advanceClock(FIRST_CHECK);
    const done = await waitFor(parentId, (s) => s.status === "completed", "the parent completed");
    expect(superjson.parse(done.output!)).toBe("parent:3");
  });

  it("batch members come back together on one check", async () => {
    const member = `pv-member-${uniq}`;
    const parent = `pv-batch-${uniq}`;
    deploy(stepsTask(member));
    deploy({
      id: parent,
      run: async (_p: null, ctx: TaskContext) => {
        const result = await ctx.batchTriggerAndWait([
          { taskId: member, payload: null },
          { taskId: member, payload: null },
        ]);
        return result.succeeded;
      },
    });
    const parentId = await trigger(parent);
    const kids = await until(() => run(parentId).children(), (c) => c.length === 2, "both members");
    for (const kid of kids) await waitFor(kid.runId, (s) => s.status === "waiting", "a member waiting");
    delete registry[member];
    for (const kid of kids) {
      await run(kid.runId).advanceClock(3_600_000 + 1_000);
      await waitFor(kid.runId, (s) => s.status === "pending-version", "pending-version");
    }
    await until(() => items(member, member), (q) => q.parked === 2, "both marked");

    deploy(stepsTask(member));
    await queue(member).advanceClock(FIRST_CHECK);
    for (const kid of kids) await waitFor(kid.runId, (s) => s.status === "completed", "a member completed");
    const done = await waitFor(parentId, (s) => s.status === "completed", "the parent completed");
    expect(superjson.parse(done.output!)).toBe(2);
  });
});

describe("an app that serves the task registers", () => {
  const appsNs = () => env.RUNMILL_APPS;
  const appStub = <T>(name: string) => appsNs().get(appsNs().idFromName(name)) as unknown as T;
  const manifest = (): AppManifest => ({
    version: 1,
    app: "bots",
    url: "https://bots.test/api/runmill",
    deploymentId: "dpl_test",
    tasks: Object.keys(appRegistry).map((id) => ({
      id,
      kind: "task" as const,
      queue: id === "app-observant" ? "app-q" : id,
      hasSchema: false,
      retry: appRegistry[id]!.retry,
    })),
    queues: { "app-q": { concurrency: 2 } },
  });
  type Hub = {
    registerApp(args: { env: string; manifest: AppManifest }): Promise<{ changed: boolean; owed?: string }>;
    settleApp(args: { env: string; app: string; owed: string }): Promise<void>;
    listApps(args: { env: string }): Promise<AppRecord[]>;
  };
  const read = (id: RunId) => appStub<RunStub>(runDOName(testEnv, id)).getState();
  /** Park a run of the app task on `queueName`, before any app serves it. */
  async function parkAppRun(queueName: string): Promise<{ q: QueueStub; runId: RunId }> {
    appControl.mode = "normal";
    appControl.calls = [];
    appControl.ns = appsNs();
    const q = appStub<QueueStub>(queueDOName(testEnv, queueName));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: queueName,
      taskId: "app-observant",
      payload: superjson.stringify({ n: 4 }),
    });
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version", 15_000, read);
    await until(() => items("app-observant", queueName, appsNs()), (i) => i.parked === 1, "the marked item");
    return { q, runId };
  }

  it("wakes the runs of its tasks through their queue, once", async () => {
    const { q, runId } = await parkAppRun("app-q");
    const hub = appStub<Hub>(appsDOName(testEnv));
    expect((await hub.registerApp({ env: testEnv, manifest: manifest() })).changed).toBe(true);
    // The queue half of what the Worker's registration route does for every
    // queue the app's tasks use; the route itself is covered in the SDK suite.
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(1);
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(0);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 15_000, read);
    expect(superjson.parse(done.output!)).toEqual({ doubled: 8 });
    expect(appControl.calls.filter((c) => c.runId === runId)).toHaveLength(1);
  });

  it("a run on a queue the registration does not wake is found by its shard's check", async () => {
    // Triggered on a queue other than the task's own, which a registration
    // has no way to know about.
    const { q, runId } = await parkAppRun("elsewhere");
    const hub = appStub<Hub>(appsDOName(testEnv));
    await hub.registerApp({ env: testEnv, manifest: manifest() });
    expect((await read(runId)).status).toBe("pending-version");
    // The default ladder's first rung, on the queue's clock.
    await q.advanceClock(60_000);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 15_000, read);
    expect(superjson.parse(done.output!)).toEqual({ doubled: 8 });
  });

  it("keeps handing a changed registration's steps to every retry until they are confirmed", async () => {
    const hub = appStub<Hub>(appsDOName(testEnv));
    const first = await hub.registerApp({ env: testEnv, manifest: manifest() });
    expect(first.changed).toBe(true);
    expect(first.owed).toBeDefined();
    // The steps after the first call failed, so nothing confirmed them. The
    // retry sends the same manifest, which is no longer a change, and is
    // still told the steps are owed.
    const retry = await hub.registerApp({ env: testEnv, manifest: manifest() });
    expect(retry).toEqual({ changed: false, owed: first.owed });
    expect((await hub.listApps({ env: testEnv }))[0]!.settling).toBe(true);

    // A newer change replaces the debt, and an older confirmation does not
    // clear it.
    const changed = await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } });
    expect(changed.owed).not.toBe(first.owed);
    await hub.settleApp({ env: testEnv, app: "bots", owed: first.owed! });
    expect((await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } })).owed).toBe(
      changed.owed
    );
    await hub.settleApp({ env: testEnv, app: "bots", owed: changed.owed! });
    expect(await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } })).toEqual({
      changed: false,
    });
    expect((await hub.listApps({ env: testEnv }))[0]!.settling).toBeUndefined();
  });

  it("asks a queue shard that never held work without creating it", async () => {
    const untouched = appStub<QueueStub>(queueDOName(testEnv, "never-used#3"));
    expect(await untouched.wakePendingVersion({ env: testEnv, queue: "never-used#3", taskIds: ["x"] })).toBe(0);
    const tables = await runInDurableObject(untouched as unknown as DurableObjectStub, async (_instance, state) =>
      state.storage.sql.exec(`SELECT name FROM sqlite_master`).toArray()
    );
    expect(tables).toEqual([]);
  });
});
