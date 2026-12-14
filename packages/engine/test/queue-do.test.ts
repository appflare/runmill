/**
 * Queue tests cover dispatch order and concurrency leases. A waiting run
 * releases its slot, and due runs dispatch in ascending score order.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { parseDuration, queueDOName, runDOName, type RunId } from "../src/index";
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
    runId?: RunId;
    delay?: number;
    priority?: number;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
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
  testEnv = `t${++uniq}`;
  events.length = 0;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());

function queueStub(queue: string) {
  const s = stub<QueueStub>(touchQueue(queueDOName(testEnv, queue)));
  return {
    enqueue: (item: { taskId: string; payload: string; runId?: RunId; delay?: number; priority?: number }) =>
      s.enqueue({ env: testEnv, queue, ...item }),
    stats: () => s.stats(),
    advanceClock: (ms: number) => s.advanceClock(ms),
  };
}
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 3000): Promise<T> {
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

describe("queue DO", () => {
  it("drains a queue and completes runs end to end", async () => {
    const q = queueStub("simple");
    const { runId } = await q.enqueue({ taskId: "simple", payload: payload({ n: 4 }) });
    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0);
    const snap = await runStub(runId).getState();
    expect(snap.status).toBe("completed");
    expect(superjson.parse(snap.output!)).toBe(8);
  });

  it("prevents executions from overlapping on a queue with concurrency 1", async () => {
    const q = queueStub("solo");
    await q.enqueue({ taskId: "slow", payload: payload({ tag: "s1" }) });
    await q.enqueue({ taskId: "slow", payload: payload({ tag: "s2" }) });
    await q.enqueue({ taskId: "slow", payload: payload({ tag: "s3" }) });

    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0, 5000);

    const ends = events.filter((e) => e.kind === "end");
    expect(ends).toHaveLength(3);
    // With concurrency 1, each start must come after the previous end.
    const ordered = [...events].sort((a, b) => a.at - b.at);
    let executing = 0;
    for (const e of ordered) {
      executing += e.kind === "start" ? 1 : -1;
      expect(executing).toBeLessThanOrEqual(1);
    }
  });

  it("waiting runs release their slots and acquire new slots on wake", async () => {
    const q = queueStub("solo"); // concurrency 1
    const a = await q.enqueue({ taskId: "gate", payload: payload({ token: "gate-a" }) });
    const b = await q.enqueue({ taskId: "simple", payload: payload({ n: 10 }) });

    // A parks on its token and releases the only slot; B runs to completion
    // even though A is "ahead" of it. Without slot release this deadlocks.
    await waitFor(() => runStub(b.runId).getState(), (s) => s.status === "completed");
    const parkedA = await runStub(a.runId).getState();
    expect(parkedA.status).toBe("waiting");
    expect((await q.stats()).parked).toBe(1);

    // Completing the token re-acquires a slot and finishes A.
    await runStub(a.runId).completeWaitpoint("gate-a", payload({ done: true }));
    const doneA = await waitFor(() => runStub(a.runId).getState(), (s) => s.status === "completed");
    expect(superjson.parse(doneA.output!)).toBe("gated:gate-a");
    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0);
  });

  it("uses virtual time to dispatch delayed items only when due", async () => {
    const q = queueStub("simple");
    const { runId } = await q.enqueue({
      taskId: "simple",
      payload: payload({ n: 3 }),
      delay: parseDuration("1h"),
    });
    expect((await q.stats()).pending).toBe(1);
    await new Promise((r) => setTimeout(r, 30));
    expect((await q.stats()).pending).toBe(1); // still not due

    await q.advanceClock(parseDuration("1h") + 1000);
    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0);
    expect((await runStub(runId).getState()).status).toBe("completed");
  });

  it("orders dispatch by score and applies priority as a virtual time shift", async () => {
    const q = queueStub("solo");
    const hour = parseDuration("1h");
    // Both future-dated so neither dispatches on enqueue; "vip" carries a
    // priority shift that gives it the lower score despite equal delay.
    await q.enqueue({ taskId: "record", payload: payload({ tag: "normal" }), delay: hour });
    await q.enqueue({ taskId: "record", payload: payload({ tag: "vip" }), delay: hour, priority: parseDuration("30m") });

    await q.advanceClock(hour + 1000);
    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0);

    const order = events.filter((e) => e.kind === "start").map((e) => e.tag);
    expect(order).toEqual(["vip", "normal"]);
  });
});
