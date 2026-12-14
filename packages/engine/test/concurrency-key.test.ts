/**
 * Concurrency keys split a queue into lanes. Each lane holds the queue's full
 * concurrency budget, dispatch alternates between lanes with due work, and
 * slot release and re-acquisition stay inside a lane.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { queueDOName, runDOName, type RunId } from "../src/index";
import type { QueueStats, RunSnapshot } from "../src/index";
import { laneEvents } from "./fixtures/worker";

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
    delay?: number;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
}

let uniq = 0;
const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
// Fresh env per test isolates queue DOs without cross-test state.
let testEnv = "";
beforeEach(() => {
  testEnv = `p${++uniq}`;
  laneEvents.length = 0;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());

function queueStub(queue: string) {
  const s = stub<QueueStub>(touchQueue(queueDOName(testEnv, queue)));
  return {
    enqueue: (item: {
      taskId: string;
      payload: string;
      delay?: number;
      concurrencyKey?: string;
    }) => s.enqueue({ env: testEnv, queue, ...item }),
    stats: () => s.stats(),
  };
}
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      last = v;
      if (pred(v)) return v;
    } catch (err) {
      last = err; // The run object may not have been dispatched yet.
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${String(last)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Highest number of `lane` bodies that ever overlapped. */
function peakOverlap(tags?: (tag: string) => boolean): number {
  const ordered = [...laneEvents]
    .filter((e) => (tags ? tags(e.tag) : true))
    .sort((a, b) => a.at - b.at || (a.kind === "end" ? -1 : 1));
  let executing = 0;
  let peak = 0;
  for (const e of ordered) {
    executing += e.kind === "start" ? 1 : -1;
    peak = Math.max(peak, executing);
  }
  return peak;
}

const startOrder = () => laneEvents.filter((e) => e.kind === "start").map((e) => e.tag);
const drained = (s: QueueStats) => s.pending + s.executing + s.parked === 0;

describe("concurrency keys", () => {
  it("runs two concurrency keys at once on a queue with concurrency 1", async () => {
    const q = queueStub("solo");
    // Long windows: under full-suite load the second start can otherwise slip
    // past a short first run's end, and the overlap this test asserts is lost.
    await q.enqueue({ taskId: "lane", payload: payload({ tag: "a1", ms: 400 }), concurrencyKey: "org-a" });
    await q.enqueue({ taskId: "lane", payload: payload({ tag: "b1", ms: 400 }), concurrencyKey: "org-b" });

    await waitFor(() => q.stats(), drained);
    expect(peakOverlap()).toBe(2);
  });

  it("serializes runs that share one concurrency key", async () => {
    const q = queueStub("solo");
    for (const tag of ["s1", "s2", "s3"]) {
      await q.enqueue({ taskId: "lane", payload: payload({ tag }), concurrencyKey: "org-a" });
    }

    await waitFor(() => q.stats(), drained);
    expect(startOrder()).toHaveLength(3);
    expect(peakOverlap()).toBe(1);
  });

  it("gives a later lane its own budget instead of queueing behind a backlog", async () => {
    const q = queueStub("solo");
    // Long windows for the same reason the first test uses them: six enqueues
    // are six round trips, and with a short first run lane A can finish and
    // start its second run before lane B's item has even arrived, which loses
    // the ordering this test is about rather than the fairness it asserts.
    for (const tag of ["a1", "a2", "a3", "a4", "a5"]) {
      await q.enqueue({
        taskId: "lane",
        payload: payload({ tag, ms: 400 }),
        concurrencyKey: "org-a",
      });
    }
    await q.enqueue({
      taskId: "lane",
      payload: payload({ tag: "b1", ms: 400 }),
      concurrencyKey: "org-b",
    });

    await waitFor(() => q.stats(), drained, 8000);
    // The single run of lane B starts in the first round, not after lane A's
    // five runs drain one at a time.
    expect(startOrder().slice(0, 2).sort()).toEqual(["a1", "b1"]);
    expect(peakOverlap((t) => t.startsWith("a"))).toBe(1);
  });

  it("does not starve a keyed run behind unkeyed work", async () => {
    const q = queueStub("solo");
    // Long windows, as above: the keyed run must arrive while the first
    // unkeyed run is still holding its slot for the round to be observable.
    for (const tag of ["u1", "u2", "u3", "u4", "u5"]) {
      await q.enqueue({ taskId: "lane", payload: payload({ tag, ms: 400 }) });
    }
    await q.enqueue({
      taskId: "lane",
      payload: payload({ tag: "k1", ms: 400 }),
      concurrencyKey: "org-k",
    });

    await waitFor(() => q.stats(), drained, 8000);
    expect(startOrder().slice(0, 2).sort()).toEqual(["k1", "u1"]);
    // Runs without a key still share one lane and its single slot.
    expect(peakOverlap((t) => t.startsWith("u"))).toBe(1);
  });

  it("releases and re-acquires a lane slot without exceeding its budget", async () => {
    const q = queueStub("solo");
    const gate = await q.enqueue({
      taskId: "gate",
      payload: payload({ token: "lane-gate" }),
      concurrencyKey: "org-w",
    });
    const work = await q.enqueue({
      taskId: "lane",
      payload: payload({ tag: "w1", ms: 400 }),
      concurrencyKey: "org-w",
    });

    // The gate parks on its token, which hands the lane's only slot to w1.
    await waitFor(() => runStub(gate.runId).getState(), (s) => s.status === "waiting");
    await waitFor(() => q.stats(), (s) => s.executing === 1 && s.parked === 1);

    await runStub(gate.runId).completeWaitpoint("lane-gate", payload({ ok: true }));
    // The lane is full, so the woken run waits for the slot instead of doubling up.
    expect(await q.stats()).toMatchObject({ pending: 1, executing: 1, lanes: 1 });

    const done = await waitFor(
      () => runStub(gate.runId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("gated:lane-gate");
    // Polled rather than read once: under load the work run's lease can expire
    // and re-dispatch it, which puts it back in `running` for a moment. What
    // this test is about is that it finishes, not how many passes it took.
    await waitFor(() => runStub(work.runId).getState(), (s) => s.status === "completed");
    await waitFor(() => q.stats(), drained);
  });

  it("counts one lane per distinct key and one for unkeyed runs", async () => {
    const q = queueStub("solo");
    const hour = 3_600_000;
    await q.enqueue({ taskId: "lane", payload: payload({ tag: "l1" }), delay: hour });
    await q.enqueue({
      taskId: "lane",
      payload: payload({ tag: "l2" }),
      delay: hour,
      concurrencyKey: "org-a",
    });
    await q.enqueue({
      taskId: "lane",
      payload: payload({ tag: "l3" }),
      delay: hour,
      concurrencyKey: "org-a",
    });
    expect(await q.stats()).toMatchObject({ pending: 3, duePending: 0, lanes: 2 });
  });

  it("exposes the concurrency key on ctx.run", async () => {
    const q = queueStub("simple");
    const { runId } = await q.enqueue({
      taskId: "lane-info",
      payload: payload(null),
      concurrencyKey: "org-ctx",
    });
    const snap = await waitFor(() => runStub(runId).getState(), (s) => s.status === "completed");
    expect(superjson.parse(snap.output!)).toBe("org-ctx");
    expect(snap.concurrencyKey).toBe("org-ctx");
  });

  it("rejects an empty or oversized concurrency key", async () => {
    const q = queueStub("simple");
    await expect(
      q.enqueue({ taskId: "simple", payload: payload({ n: 1 }), concurrencyKey: "" })
    ).rejects.toThrow(/invalid concurrencyKey/);
    await expect(
      q.enqueue({ taskId: "simple", payload: payload({ n: 1 }), concurrencyKey: "x".repeat(129) })
    ).rejects.toThrow(/invalid concurrencyKey/);
  });
});
