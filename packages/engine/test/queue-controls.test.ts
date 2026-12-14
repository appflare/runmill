/**
 * Queue rate limits and pause/resume. A rate limit meters admissions across
 * the whole queue and composes with the concurrency budget. A paused queue
 * still accepts enqueues and still lets parked runs come back.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { queueDOName, runDOName, type RunId } from "../src/index";
import type { QueueStats, RunSnapshot } from "../src/index";
import { events } from "./fixtures/worker";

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
    idempotencyKey?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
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
  testEnv = `c${++uniq}`;
  events.length = 0;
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
      idempotencyKey?: string;
    }) => s.enqueue({ env: testEnv, queue, ...item }),
    stats: () => s.stats(),
    advanceClock: (ms: number) => s.advanceClock(ms),
    pause: () => s.pauseQueue(),
    resume: () => s.resumeQueue(),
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

const startOrder = () => events.filter((e) => e.kind === "start").map((e) => e.tag);
const drained = (s: QueueStats) => s.pending + s.executing + s.parked === 0;

/** Highest number of task bodies that ever overlapped. */
function peakOverlap(): number {
  const ordered = [...events].sort((a, b) => a.at - b.at || (a.kind === "end" ? -1 : 1));
  let executing = 0;
  let peak = 0;
  for (const e of ordered) {
    executing += e.kind === "start" ? 1 : -1;
    peak = Math.max(peak, executing);
  }
  return peak;
}

const HOUR = 3_600_000;

describe("queue rate limits", () => {
  it("admits the window maximum and holds later work until a token frees", async () => {
    const q = queueStub("throttled"); // 2 per 10s
    // A shared delay makes all three items due in the same dispatch pass, so
    // the two admissions land on one timestamp and the window math is exact.
    for (const tag of ["r1", "r2", "r3"]) {
      await q.enqueue({ taskId: "record", payload: payload({ tag }), delay: HOUR });
    }
    await q.advanceClock(HOUR);

    await waitFor(() => q.stats(), (s) => s.pending === 1 && s.executing === 0);
    expect(startOrder()).toEqual(["r1", "r2"]);

    // Just inside the window the third run still has no token, even though
    // both earlier runs already finished and freed their slots.
    await q.advanceClock(8_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(await q.stats()).toMatchObject({ pending: 1, executing: 0 });
    expect(startOrder()).toEqual(["r1", "r2"]);

    // Crossing the window boundary releases the token the queue was waiting on.
    await q.advanceClock(2_000);
    await waitFor(() => q.stats(), drained);
    expect(startOrder()).toEqual(["r1", "r2", "r3"]);
  });

  it("keeps a queue serialized when concurrency is tighter than the rate", async () => {
    const q = queueStub("throttled-solo"); // concurrency 1, 10 per 10s
    for (const tag of ["s1", "s2", "s3"]) {
      await q.enqueue({ taskId: "slow", payload: payload({ tag }) });
    }

    await waitFor(() => q.stats(), drained, 8000);
    expect(startOrder()).toHaveLength(3);
    expect(peakOverlap()).toBe(1);
  });

  it("does not spend a rate token when a parked run wakes", async () => {
    const q = queueStub("throttled-one"); // 1 per 10s
    const gate = await q.enqueue({ taskId: "gate", payload: payload({ token: "rate-gate" }) });
    const later = await q.enqueue({ taskId: "record", payload: payload({ tag: "after" }) });

    // The gate spent the only token, so the second run waits on the window.
    await waitFor(() => runStub(gate.runId).getState(), (s) => s.status === "waiting");
    await waitFor(() => q.stats(), (s) => s.parked === 1 && s.pending === 1);

    await runStub(gate.runId).completeWaitpoint("rate-gate", payload({ ok: true }));
    const done = await waitFor(
      () => runStub(gate.runId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("gated:rate-gate");
    // The wake proceeded without a token, and the queued run still has none.
    expect(await q.stats()).toMatchObject({ pending: 1 });
    expect(startOrder()).toEqual([]);

    await q.advanceClock(10_000);
    await waitFor(() => q.stats(), drained);
    expect((await runStub(later.runId).getState()).status).toBe("completed");
    expect(startOrder()).toEqual(["after"]);
  });
});

describe("queue pause and resume", () => {
  it("accepts and dedupes enqueues while dispatching nothing", async () => {
    const q = queueStub("solo");
    expect(await q.pause()).toMatchObject({ paused: true, pending: 0 });

    for (const tag of ["p1", "p2", "p3"]) {
      await q.enqueue({ taskId: "record", payload: payload({ tag }), idempotencyKey: tag });
    }
    const again = await q.enqueue({
      taskId: "record",
      payload: payload({ tag: "p1" }),
      idempotencyKey: "p1",
    });
    expect(again.deduplicated).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    expect(await q.stats()).toMatchObject({ pending: 3, executing: 0, paused: true });
    expect(startOrder()).toEqual([]);

    expect(await q.resume()).toMatchObject({ paused: false });
    await waitFor(() => q.stats(), drained);
    expect(startOrder()).toEqual(["p1", "p2", "p3"]);
  });

  it("still lets a parked run re-acquire its slot", async () => {
    const q = queueStub("solo");
    const gate = await q.enqueue({ taskId: "gate", payload: payload({ token: "pause-gate" }) });
    await waitFor(() => runStub(gate.runId).getState(), (s) => s.status === "waiting");

    await q.pause();
    await runStub(gate.runId).completeWaitpoint("pause-gate", payload({ ok: true }));

    const done = await waitFor(
      () => runStub(gate.runId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("gated:pause-gate");
  });
});
