/**
 * Unconditional deletion: `destroySelf` empties any object whatever its role,
 * and the run role's `destroy` deletes the run and what it spilled without
 * waiting for a retention period. Its listing rows are the environment
 * destroyer's to remove (see `listing-rows.test.ts`).
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { type RunId,
  queueDOName,
  spillPrefix,
  tagDOName,
  type IndexRow,
  type QueueStats,
  type RunDestroyResult,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_SPILL: DurableObjectNamespace;
    R2_PAYLOADS: R2Bucket;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    tags?: string[];
  }): Promise<{ runId: RunId }>;
  pauseQueue(): Promise<QueueStats>;
  stats(): Promise<QueueStats>;
  destroySelf(): Promise<{ destroyed: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  destroy(): Promise<RunDestroyResult>;
}

interface TagStub {
  tagQuery(args: { env: string; key: string }): Promise<IndexRow[]>;
}

const queueStub = (ns: DurableObjectNamespace, envName: string, queue: string) =>
  ns.get(ns.idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const runStub = (ns: DurableObjectNamespace, envName: string, runId: RunId) =>
  ns.get(ns.idFromName(`${envName}:run:${runId}`)) as unknown as RunStub;

async function waitForRun(
  ns: DurableObjectNamespace,
  envName: string,
  runId: RunId,
  pred: (snap: RunSnapshot) => boolean,
  ms = 8000
): Promise<RunSnapshot> {
  const deadline = Date.now() + ms;
  let last = "never started";
  for (;;) {
    try {
      const snap = await runStub(ns, envName, runId).getState();
      if (pred(snap)) return snap;
      last = snap.status;
    } catch (err) {
      last = err instanceof Error ? err.message : String(last);
    }
    if (Date.now() > deadline) throw new Error(`waitForRun timeout for ${runId}; last: ${last}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("destroy", () => {
  it("empties a queue object and leaves it reading as untouched", async () => {
    const envName = "destroy-queue";
    const ns = env.RUNMILL;
    const queue = queueStub(ns, envName, "destroyq");
    // Pausing first keeps the item pending, so the object has state to lose.
    await queue.pauseQueue();
    await queue.enqueue({
      env: envName,
      queue: "destroyq",
      taskId: "simple",
      payload: superjson.stringify({ n: 1 }),
    });
    expect(await queue.stats()).toMatchObject({ pending: 1, paused: true });

    expect(await queue.destroySelf()).toEqual({ destroyed: true });
    expect(await queue.stats()).toEqual({
      pending: 0,
      executing: 0,
      parked: 0,
      duePending: 0,
      lanes: 0,
      paused: false,
    });
    // A second call finds nothing left to destroy.
    expect(await queue.destroySelf()).toEqual({ destroyed: false });
  });

  it("destroys a run with its spilled objects, and leaves its rows", async () => {
    const envName = "destroy-spill";
    const ns = env.RUNMILL_SPILL;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "payload-size",
      payload: superjson.stringify({ blob: "x".repeat(5_000) }),
      tags: ["destroy-me"],
    });
    await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    expect(
      (await env.R2_PAYLOADS.list({ prefix: spillPrefix(envName, runId) })).objects.length
    ).toBeGreaterThan(0);

    // Its settle's listing writes have landed.
    const tag = ns.get(ns.idFromName(tagDOName(envName, "destroy-me"))) as unknown as TagStub;
    for (let i = 0; i < 200; i++) {
      const rows = await tag.tagQuery({ env: envName, key: "destroy-me" });
      if (rows.some((r) => r.runId === runId && r.status === "completed")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = await runStub(ns, envName, runId).destroy();
    expect(result).toEqual({ destroyed: true, tokenIds: [] });
    expect(
      (await env.R2_PAYLOADS.list({ prefix: spillPrefix(envName, runId) })).objects
    ).toHaveLength(0);
    await expect(runStub(ns, envName, runId).getState()).rejects.toThrow(
      /not initialized|run not started/
    );
    // The rows stay for the environment destroyer, which finds the run by them.
    expect((await tag.tagQuery({ env: envName, key: "destroy-me" })).map((r) => r.runId)).toEqual([runId]);

    // Destroying an unknown run is not an error.
    expect(await runStub(ns, envName, runId).destroy()).toEqual({
      destroyed: false,
      tokenIds: [],
    });
  });
});
