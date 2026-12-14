/**
 * Canceling a run that is still in line, through the path the SDK's
 * `runs.cancel` takes: plant the cancel on the run object, then ask the queue
 * to take the item out (`cancelPending`).
 *
 * The queue used to delete the item and stop there. A run canceled that way
 * never existed as a run, so nothing told the parent awaiting it, or the batch
 * it belonged to, and the parent waited forever. Now the run is settled as
 * canceled like any other canceled run.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  queueDOName,
  runDOName,
  setChaosInjector,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
  cancelPending(runId: RunId): Promise<boolean>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean; pending: boolean }>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `cancelpend${++uniq}`;
});
afterEach(() => setChaosInjector(testEnv, undefined));

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined as T);
    if (value !== undefined && pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

const settled = (s: RunSnapshot) => s.status !== "waiting" && s.status !== "running";

/** The run ids of the items `name`'s queue holds, in any state. */
const items = (name: string) =>
  runInDurableObject(queue(name) as unknown as DurableObjectStub, async (_i, state) =>
    state.storage.sql
      .exec(`SELECT run_id FROM queue_item`)
      .toArray()
      .map((r) => String(r.run_id) as RunId)
  );

/** What `runs.cancel` does for a run that has not started. */
async function cancelInLine(name: string, runId: RunId): Promise<void> {
  expect(await run(runId).cancel()).toMatchObject({ pending: true });
  expect(await queue(name).cancelPending(runId)).toBe(true);
}

describe("a run canceled while still in line", () => {
  it("settles as canceled and wakes the parent awaiting it", async () => {
    await queue("solo").pauseQueue();
    const { runId: parentId } = await queue("spawn-failing").enqueue({
      env: testEnv,
      queue: "spawn-failing",
      taskId: "spawn-failing",
      payload: superjson.stringify({ tag: testEnv }),
    });
    const [childId] = await waitFor(() => items("solo"), (ids) => ids.length === 1);
    await waitFor(() => run(parentId).getState(), (s) => s.status === "waiting");

    await cancelInLine("solo", childId!);

    const parent = await waitFor(() => run(parentId).getState(), settled);
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toBe("err:RunCanceled");
    expect((await run(childId!).getState()).status).toBe("canceled");
    expect(await items("solo")).toEqual([]);
  });

  it("ends the same way when the reply to the start is lost", async () => {
    await queue("solo").pauseQueue();
    const { runId: parentId } = await queue("spawn-failing").enqueue({
      env: testEnv,
      queue: "spawn-failing",
      taskId: "spawn-failing",
      payload: superjson.stringify({ tag: testEnv }),
    });
    const [childId] = await waitFor(() => items("solo"), (ids) => ids.length === 1);
    await waitFor(() => run(parentId).getState(), (s) => s.status === "waiting");

    // The start lands and its reply is lost, so the call fails with the item
    // still in line; dispatching it is what finishes the job.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["start"],
      targets: [runDOName(testEnv, childId!)],
      modes: ["after"],
      maxFaults: 1,
    });
    expect(await run(childId!).cancel()).toMatchObject({ pending: true });
    await expect(queue("solo").cancelPending(childId!)).rejects.toThrow();
    await queue("solo").resumeQueue();

    const parent = await waitFor(() => run(parentId).getState(), settled);
    expect(superjson.parse(parent.output!)).toBe("err:RunCanceled");
    expect((await run(childId!).getState()).status).toBe("canceled");
    await waitFor(() => items("solo"), (ids) => ids.length === 0);
  });

  it("counts as a canceled member of the batch it belongs to", async () => {
    await queue("batch-kids").pauseQueue();
    const { runId: parentId } = await queue("batch-echo").enqueue({
      env: testEnv,
      queue: "batch-echo",
      taskId: "batch-echo",
      payload: superjson.stringify({ rows: [1, 2] }),
    });
    const members = await waitFor(() => items("batch-kids"), (ids) => ids.length === 2);
    await cancelInLine("batch-kids", members[0]!);
    await queue("batch-kids").resumeQueue();

    const parent = await waitFor(() => run(parentId).getState(), settled);
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toMatchObject({ total: 2, succeeded: 1, canceled: 1 });
  });
});
