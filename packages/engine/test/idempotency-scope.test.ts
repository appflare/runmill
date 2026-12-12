/**
 * A caller's idempotency key is unique per task. Two tasks that share a queue
 * shard and use the same key each get a run of their own; a repeat of one
 * task's key still returns that task's run. A row written before keys were
 * scoped, under the caller's raw key, still answers a repeat of that key until
 * it expires.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { queueDOName, ReservedIdempotencyKeyError, assertCallerKey, type RunId } from "../src/index";
import { createLeanTable } from "../src/do/layout";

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
    idempotencyKey?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
  pauseQueue(): Promise<unknown>;
}

let uniq = 0;
let testEnv = "";
const QUEUE = "shared-q";
beforeEach(() => {
  testEnv = `idem${++uniq}`;
});

function queueStub(): DurableObjectStub {
  return env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(testEnv, QUEUE)));
}

async function pausedQueue(): Promise<QueueStub> {
  const q = queueStub() as unknown as QueueStub;
  // Paused, so no run is dispatched and none can fail and release its key.
  await q.pauseQueue();
  return q;
}

const enqueue = (q: QueueStub, taskId: string, key: string, runId: RunId) =>
  q.enqueue({
    env: testEnv,
    queue: QUEUE,
    taskId,
    payload: superjson.stringify({ runId }),
    runId,
    idempotencyKey: key,
  });

async function idemKeys(): Promise<string[]> {
  return runInDurableObject(queueStub(), async (_i, state) =>
    state.storage.sql
      .exec(`SELECT key FROM idem ORDER BY key`)
      .toArray()
      .map((r) => String(r.key))
  );
}

describe("idempotency key scope", () => {
  it("gives two tasks on one queue shard their own run for the same key", async () => {
    const q = await pausedQueue();
    const a = await enqueue(q, "simple", "order:123", "run_scope-a");
    const b = await enqueue(q, "count-only", "order:123", "run_scope-b");
    expect(a).toEqual({ runId: "run_scope-a", deduplicated: false });
    expect(b).toEqual({ runId: "run_scope-b", deduplicated: false });
    // Each task's repeat still finds its own run.
    expect(await enqueue(q, "simple", "order:123", "run_scope-a2")).toEqual({
      runId: "run_scope-a",
      deduplicated: true,
    });
    expect(await enqueue(q, "count-only", "order:123", "run_scope-b2")).toEqual({
      runId: "run_scope-b",
      deduplicated: true,
    });
  });

  it("cannot be made to collide by a task id or key that contains the separator", async () => {
    const q = await pausedQueue();
    // Naively joined with ":", both pairs would read "a:b:c".
    const first = await enqueue(q, "a:b", "c", "run_sep-1");
    const second = await enqueue(q, "a", "b:c", "run_sep-2");
    expect(first.deduplicated).toBe(false);
    expect(second).toEqual({ runId: "run_sep-2", deduplicated: false });
    expect(await idemKeys()).toHaveLength(2);
  });

  it("still answers a repeat from a row stored under the raw key before keys were scoped", async () => {
    const q = await pausedQueue();
    // A row an engine at storage version 25 wrote: the caller's key, as sent.
    // (A lean shard creates its key table with its first key.)
    await runInDurableObject(queueStub(), async (_i, state) => {
      createLeanTable(state.storage.sql, "idem");
      state.storage.sql.exec(
        `INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`,
        "legacy-order",
        "run_legacy-1",
        Date.now() + 86_400_000
      );
    });
    expect(await enqueue(q, "simple", "legacy-order", "run_legacy-2")).toEqual({
      runId: "run_legacy-1",
      deduplicated: true,
    });
    // An expired legacy row deduplicates nothing, as before.
    await runInDurableObject(queueStub(), async (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`,
        "legacy-old",
        "run_legacy-3",
        Date.now() - 1
      );
    });
    expect(await enqueue(q, "simple", "legacy-old", "run_legacy-4")).toEqual({
      runId: "run_legacy-4",
      deduplicated: false,
    });
  });

  it("reserves the prefix scoped keys are stored under", () => {
    expect(() => assertCallerKey("task:6:simple:x")).toThrow(ReservedIdempotencyKeyError);
    expect(() => assertCallerKey("order:123")).not.toThrow();
  });

  it("refuses a key in the scoped form at the queue, so it cannot take another task's key", async () => {
    const q = await pausedQueue();
    // Sent raw by a caller that is not the SDK, it would be stored as it is:
    // exactly what "simple" stores for its key "order:9".
    const raw = enqueue(q, "count-only", "task:6:simple:order:9", "run_raw-scoped").then(
      (r) => r,
      (err: unknown) => err as Error
    );
    expect(String(await raw)).toMatch(/reserves/);
    expect(await enqueue(q, "simple", "order:9", "run_scoped-own")).toEqual({
      runId: "run_scoped-own",
      deduplicated: false,
    });
  });
});
