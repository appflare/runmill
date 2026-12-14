/**
 * Cancellation covers a waiting run, a run canceled before dispatch, repeat
 * calls, and the outcome a canceled child reports to its parent.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { parseDuration, queueDOName, runDOName, type RunId } from "../src/index";
import type { QueueStats, RunSnapshot } from "../src/index";
import { counters } from "./fixtures/worker";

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
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  cancelPending(runId: RunId): Promise<boolean>;
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  children(): Promise<Array<{ runId: RunId; taskId: string }>>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `cancel${++uniq}`;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const queueStub = (queue: string) => stub<QueueStub>(touchQueue(queueDOName(testEnv, queue)));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err; // The run object may not have been dispatched yet.
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${String(last)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("cancel", () => {
  it("cancels a waiting run, frees its queue slot, and never resumes it", async () => {
    const q = queueStub("solo");
    const before = counters["drip.b"] ?? 0;
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "drip",
      payload: payload(null),
    });
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");

    expect(await runStub(runId).cancel()).toMatchObject({ canceled: true, pending: false });
    const canceled = await runStub(runId).getState();
    expect(canceled.status).toBe("canceled");
    expect(canceled.error?.name).toBe("RunCanceled");
    expect(await q.stats()).toEqual({
      pending: 0,
      executing: 0,
      parked: 0,
      duePending: 0,
      lanes: 0,
      paused: false,
    });

    // Moving past the sleep must not wake the run, because cancel dropped its
    // alarm and a replay pass refuses to run a terminal run.
    await runStub(runId).advanceClock(parseDuration("2 days") + 1000);
    expect((await runStub(runId).getState()).status).toBe("canceled");
    expect(counters["drip.b"] ?? 0).toBe(before);
  });

  it("ignores a waitpoint completion for a canceled run", async () => {
    const q = queueStub("solo");
    const token = `cancel-gate-${testEnv}`;
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    await runStub(runId).cancel();

    expect(await runStub(runId).completeWaitpoint(token, payload({ done: true }))).toBe(false);
    expect((await runStub(runId).getState()).status).toBe("canceled");
  });

  it("records a cancel before start and refuses to run the task", async () => {
    const runId: RunId = `run_virgin-${testEnv}`;
    const before = counters["drip.a"] ?? 0;
    // No object holds this run, so the cancel is a record rather than a stop.
    expect(await runStub(runId).cancel()).toEqual({ canceled: true, pending: true });

    const started = await runStub(runId).start({
      env: testEnv,
      runId,
      taskId: "drip",
      payload: payload(null),
    });
    expect(started.status).toBe("canceled");
    expect(started.error?.name).toBe("RunCanceled");
    expect(counters["drip.a"] ?? 0).toBe(before);
    expect((await runStub(runId).getState()).status).toBe("canceled");
  });

  it("reports false on a second cancel and on a settled run", async () => {
    const runId: RunId = `run_twice-${testEnv}`;
    expect(await runStub(runId).cancel()).toEqual({ canceled: true, pending: true });
    // The record is already there, so the second call changed nothing. The
    // cancel still stands, which is what `pending` keeps saying.
    expect(await runStub(runId).cancel()).toEqual({ canceled: false, pending: true });

    const q = queueStub("simple");
    const done = await q.enqueue({
      env: testEnv,
      queue: "simple",
      taskId: "simple",
      payload: payload({ n: 2 }),
    });
    await waitFor(() => runStub(done.runId).getState(), (s) => s.status === "completed");
    expect(await runStub(done.runId).cancel()).toMatchObject({ canceled: false, pending: false });
    expect((await runStub(done.runId).getState()).status).toBe("completed");
  });

  it("removes a queued item that has not started", async () => {
    const q = queueStub("solo");
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: payload({ n: 1 }),
      delay: parseDuration("1h"),
    });
    expect((await q.stats()).pending).toBe(1);
    expect(await q.cancelPending(runId)).toBe(true);
    expect((await q.stats()).pending).toBe(0);
    expect(await q.cancelPending(runId)).toBe(false);
  });

  it("reports a canceled batch member to the parent waiting on the batch", async () => {
    const q = queueStub("solo");
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gather",
      payload: payload({ tokens: [`child-gate-${testEnv}`] }),
    });
    // The parent parks on the batch, not on the member, so the member is
    // found through the child listing rather than through a waitpoint.
    const parked = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.steps.some((e) => e.tokenId?.startsWith("$batch:") === true)
    );
    expect(parked.steps.some((e) => e.tokenId?.startsWith("$child:") === true)).toBe(false);
    const children = await waitFor(() => runStub(runId).children(), (c) => c.length === 1);
    const childRunId = children[0]!.runId;
    await waitFor(() => runStub(childRunId).getState(), (s) => s.status === "waiting");

    expect(await runStub(childRunId).cancel()).toMatchObject({ canceled: true, pending: false });
    const parent = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.status === "completed" || s.status === "failed"
    );
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toEqual(["err:RunCanceled"]);
  });
});
