/**
 * A queue's breaker for an app whose passes keep failing (`src/do/breaker.ts`).
 *
 * A run whose app pass fails gives its slot back while it backs off (issue
 * #43), so without a breaker the queue starts the next waiting run of the
 * same task at once, and that one fails as fast: a backlog drains onto a dead
 * app at about `concurrency / failure latency`. With the breaker, the queue
 * holds the app's runs where they stand once two of them have failed, lets
 * one probe through on a backoff (15 s, 60 s, then 5 min), and admits the
 * rest when a probe gets through.
 *
 * Everything runs with time compressed tenfold, so the probes come 1.5 s and
 * 6 s apart, the lease (12 s) is 1.2 s, and a run's own retry ladder starts
 * at 20 ms. The queue, `wide`, runs two at a time.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  queueDOName,
  runDOName,
  setTimeCompression,
  type AppManifest,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { appControl, appHold, appRegistry, passHold } from "./fixtures/worker";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  enqueueMany(args: {
    env: string;
    queue: string;
    items: Array<{ taskId: string; payload: string }>;
  }): Promise<{ runIds: RunId[] }>;
  stats(): Promise<QueueStats>;
  configureQueue(args: { env: string; queue: string; config: { concurrency: number } }): Promise<void>;
}
interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<unknown>;
}
interface AppsStub {
  registerApp(args: { env: string; manifest: AppManifest; bypass?: string }): Promise<{ changed: boolean }>;
}

const COMPRESSION = 10;
/** The first probe step and the second, compressed. */
const PROBE_MS = 15_000 / COMPRESSION;
const SECOND_PROBE_MS = 60_000 / COMPRESSION;
/** The namespace's lease, compressed: how long a probe may be out without a verdict. */
const LEASE_MS = 12_000 / COMPRESSION;
const CONCURRENCY = 2;

const ns = () => env.RUNMILL_APPS_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
let uniq = 0;
let testEnv = "";
const queueName = () => touchQueue(queueDOName(testEnv, "wide"), ns());
const queue = () => stub<QueueStub>(queueName());
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

beforeEach(async () => {
  testEnv = `brk${++uniq}`;
  appControl.mode = "normal";
  appControl.rejectAll = false;
  appControl.rejectTask = undefined;
  appControl.deadlineOnce = undefined;
  appControl.deadlineAlways = false;
  appControl.residentMs = 0;
  appControl.calls = [];
  appControl.ns = ns();
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
  appHold.release = undefined;
  appHold.reached = undefined;
  await (ns().get(ns().idFromName(appsDOName(testEnv))) as unknown as AppsStub).registerApp({
    env: testEnv,
    bypass: "byp",
    manifest: {
      version: 1,
      app: "bots",
      url: "https://bots.test/api/runmill",
      deploymentId: "dpl_test",
      tasks: Object.keys(appRegistry).map((id) => ({
        id,
        kind: "task" as const,
        queue: "wide",
        hasSchema: false,
        retry: appRegistry[id]!.retry,
      })),
      queues: { wide: { concurrency: CONCURRENCY } },
    },
  });
  // Registration configures the shards that exist; this one does not yet.
  await queue().configureQueue({ env: testEnv, queue: "wide", config: { concurrency: CONCURRENCY } });
  setTimeCompression(COMPRESSION);
});
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => setTimeCompression(1));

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
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** App passes of `taskId`, with the virtual time each began. */
const callsOf = (taskId: string) => appControl.calls.filter((c) => c.taskId === taskId);
const backlog = async (taskId: string, n: number, body: unknown = { n: 1 }) =>
  (
    await queue().enqueueMany({
      env: testEnv,
      queue: "wide",
      items: Array.from({ length: n }, () => ({ taskId, payload: payload(body) })),
    })
  ).runIds;
const statusOf = async (runId: RunId) => (await runStub(runId).getState()).status;
const completedOf = async (runIds: RunId[]) => {
  let n = 0;
  for (const id of runIds) if ((await statusOf(id).catch(() => undefined)) === "completed") n++;
  return n;
};
/**
 * Wait until the app has turned away passes of two runs and the queue has
 * stopped starting more for a while (300 ms, past a run's first few retries
 * and well short of the first probe): the breaker is open. Returns how many
 * passes that took and when the last one began.
 */
const breakerOpen = async (taskId: string) => {
  await waitFor(async () => callsOf(taskId).length, (n) => n >= 2, 5_000);
  let seen = -1;
  let since = Date.now();
  await waitFor(
    async () => callsOf(taskId).length,
    (n) => {
      if (n !== seen) {
        seen = n;
        since = Date.now();
      }
      return Date.now() - since >= 300;
    },
    5_000
  );
  const calls = callsOf(taskId);
  return { burst: calls.length, at: calls.at(-1)!.now };
};

/** Reset the object: its instance goes, and every call after it gets a new one. */
async function resetObject(raw: DurableObjectStub): Promise<void> {
  await runInDurableObject(raw, async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/**
 * Let everything a test started go: cancel its runs, drop the queue's
 * breaker with a reset, and start a run so the queue dispatches whatever
 * it held, which a planted cancel then ends.
 */
async function cleanUp(runIds: RunId[]): Promise<void> {
  appControl.rejectAll = false;
  appControl.rejectTask = undefined;
  appControl.mode = "normal";
  for (const id of runIds) await runStub(id).cancel();
  appHold.release?.();
  await resetObject(queue() as unknown as DurableObjectStub);
  await queue().enqueue({ env: testEnv, queue: "wide", taskId: "simple", payload: payload({ n: 1 }) });
  await waitFor(
    async () => await queue().stats(),
    (s) => s.executing === 0 && s.pending === 0 && s.parked === 0,
    30_000
  );
}

describe("a queue whose app keeps failing", () => {
  it("sends about its concurrency in passes, then one probe a step, not one per waiting run", { timeout: 60_000 }, async () => {
    appControl.rejectTask = "app-n-steps";
    const runIds: RunId[] = [];
    try {
      runIds.push(...(await backlog("app-n-steps", 50)));
      const { burst, at: openedAt } = await breakerOpen("app-n-steps");
      // Two slots, both failed, and a run or two started into a freed slot
      // before the second failure landed.
      expect(burst).toBeLessThanOrEqual(CONCURRENCY + 3);
      // Past the second probe: one probe for each step, and nothing else.
      // Without the breaker each of the fifty runs fails on its own ladder
      // (20 ms, 50 ms, 100 ms, 500 ms, 1.5 s, 6 s here), hundreds of passes.
      await waitFor(async () => callsOf("app-n-steps").length, (n) => n >= burst + 2, PROBE_MS + SECOND_PROBE_MS + 3_000);
      await sleep(500);
      const calls = callsOf("app-n-steps");
      expect(calls).toHaveLength(burst + 2);
      const [first, second] = calls.slice(burst).map((c) => c.now);
      expect(first! - openedAt).toBeGreaterThanOrEqual(PROBE_MS * 0.9);
      expect(second! - first!).toBeGreaterThanOrEqual(SECOND_PROBE_MS * 0.95);
      // The held runs are still in line, spending no slot.
      expect(await queue().stats()).toMatchObject({ executing: 0 });
      expect((await queue().stats()).pending).toBeGreaterThanOrEqual(50 - burst - 2);
    } finally {
      await cleanUp(runIds);
    }
  });

  it("admits other tasks on the same queue while it holds the failing one's runs", { timeout: 60_000 }, async () => {
    appControl.rejectTask = "app-n-steps";
    const runIds: RunId[] = [];
    try {
      runIds.push(...(await backlog("app-n-steps", 10)));
      const { burst: held, at: openedAt } = await breakerOpen("app-n-steps");
      // A task this Worker serves, and another task of the same app that
      // works, each behind ten held runs in the same lane.
      const { runId: local } = await queue().enqueue({ env: testEnv, queue: "wide", taskId: "simple", payload: payload({ n: 4 }) });
      const { runId: sibling } = await queue().enqueue({ env: testEnv, queue: "wide", taskId: "app-steps", payload: payload(null) });
      runIds.push(local, sibling);
      await waitFor(() => statusOf(local), (s) => s === "completed", PROBE_MS * 0.8);
      await waitFor(() => statusOf(sibling), (s) => s === "completed", PROBE_MS * 0.8);
      // And until the probe is nearly due, none of the held runs is asked
      // again: without the breaker their own retries (here 20 ms to 1.5 s)
      // would have gone on all along.
      await sleep(Math.max(0, openedAt + PROBE_MS * 0.8 - Date.now()));
      expect(callsOf("app-n-steps")).toHaveLength(held);
    } finally {
      await cleanUp(runIds);
    }
  });

  it("closes on a probe that gets through, and the backlog drains from there", { timeout: 60_000 }, async () => {
    appControl.rejectTask = "app-n-steps";
    const runIds: RunId[] = [];
    try {
      runIds.push(...(await backlog("app-n-steps", 20)));
      const { burst, at: openedAt } = await breakerOpen("app-n-steps");
      // The app is back, but the queue does not know until the probe.
      appControl.rejectTask = undefined;
      await sleep(Math.max(0, openedAt + PROBE_MS * 0.6 - Date.now()));
      expect(await completedOf(runIds)).toBe(0);
      await waitFor(() => completedOf(runIds), (n) => n === 20, 15_000);
      // From the probe on, each run is asked once, and that pass completes it.
      const after = callsOf("app-n-steps").slice(burst);
      expect(after[0]!.now - openedAt).toBeGreaterThanOrEqual(PROBE_MS * 0.9);
      expect(after).toHaveLength(20);
      expect(new Set(after.map((c) => c.runId)).size).toBe(20);
    } finally {
      await cleanUp(runIds);
    }
  });

  it("falls back to the runs' own backoff after its queue resets, and drains once the app is back", { timeout: 60_000 }, async () => {
    appControl.rejectTask = "app-n-steps";
    const runIds: RunId[] = [];
    try {
      runIds.push(...(await backlog("app-n-steps", 20)));
      const { burst: before } = await breakerOpen("app-n-steps");
      // The breaker lives on the instance, so the reset takes it. The queue's
      // alarm brings the next dispatch, which admits as a queue with no
      // breaker does, until two runs fail again and it opens anew.
      await resetObject(queue() as unknown as DurableObjectStub);
      await waitFor(async () => callsOf("app-n-steps").length, (n) => n >= before + 2, PROBE_MS + 3_000);
      await sleep(800);
      expect(callsOf("app-n-steps").length - before).toBeLessThanOrEqual(CONCURRENCY + 4);
      // Nothing is stuck: once the app answers, the next probe gets through
      // and every run completes.
      appControl.rejectTask = undefined;
      await waitFor(() => completedOf(runIds), (n) => n === 20, 20_000);
    } finally {
      await cleanUp(runIds);
    }
  });

  it("closes on its own when a probe is out a whole lease without a verdict", { timeout: 60_000 }, async () => {
    // `app-hang` waits until released, heartbeating, so a probe of it never
    // fails and never reaches a step.
    appControl.rejectTask = "app-hang";
    const runIds: RunId[] = [];
    try {
      runIds.push(...(await backlog("app-hang", 6, null)));
      const { burst: before } = await breakerOpen("app-hang");
      appControl.rejectTask = undefined;
      await waitFor(async () => callsOf("app-hang").length, (n) => n >= before + 1, PROBE_MS + 3_000);
      const probeAt = callsOf("app-hang")[before]!.now;
      // The second slot stays empty while the probe is out, and is filled
      // once the probe has been out a lease.
      await waitFor(async () => callsOf("app-hang").length, (n) => n >= before + 2, LEASE_MS + 3_000);
      expect(callsOf("app-hang")[before + 1]!.now - probeAt).toBeGreaterThanOrEqual(LEASE_MS * 0.9);
    } finally {
      await cleanUp(runIds);
    }
  });
});
