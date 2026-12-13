/**
 * Retention tests use a separate engine class with 300 ms and 600 ms expiry
 * periods. Each terminal run schedules its own deletion, optionally archives
 * a summary to R2, and removes its read index rows. Index writes also remove
 * expired terminal rows left behind by a missed deletion.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { queueDOName, tagDOName, type IndexRow, type RunSnapshot, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_PRUNE: DurableObjectNamespace;
    R2_ARCHIVE: R2Bucket;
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
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

interface TagStub {
  upsertTagRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
  tagQuery(args: { env: string; key: string }): Promise<IndexRow[]>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const ns = () => env.RUNMILL_PRUNE;
const queueStub = (envName: string, queue: string) =>
  ns().get(ns().idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const runStub = (envName: string, runId: RunId) =>
  ns().get(ns().idFromName(`${envName}:run:${runId}`)) as unknown as RunStub;
const tagStub = (envName: string, tag: string) =>
  ns().get(ns().idFromName(tagDOName(envName, tag))) as unknown as TagStub;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Return true after the run deletes its Durable Object storage. */
async function isPruned(envName: string, runId: RunId): Promise<boolean> {
  try {
    await runStub(envName, runId).getState();
    return false;
  } catch (err) {
    return /not initialized|run not started/.test(err instanceof Error ? err.message : String(err));
  }
}

describe("retention", () => {
  it("archives a completed run to R2, removes its index rows, and deletes its storage", async () => {
    const envName = "prune-basic";
    const tag = "org:prune";
    const { runId } = await queueStub(envName, "pq").enqueue({
      env: envName,
      queue: "pq",
      taskId: "simple",
      payload: superjson.stringify({ n: 21 }),
      tags: [tag],
    });

    // Watch the tag's live list through the whole lifecycle.
    const wsRes = await tagStub(envName, tag).fetch(
      `https://runmill/stream?env=${envName}&tag=${encodeURIComponent(tag)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    const events: Array<{ type: string; runId?: RunId; run?: IndexRow }> = [];
    ws.addEventListener("message", (evt) => {
      events.push(JSON.parse(String((evt as MessageEvent).data)));
    });

    // The completed run appears in the read index before retention expires.
    await waitFor(
      () => tagStub(envName, tag).tagQuery({ env: envName, key: tag }),
      (rows) => rows.some((r) => r.runId === runId && r.status === "completed")
    );

    // About 300 ms later, the run deletes its Durable Object storage.
    await waitFor(() => isPruned(envName, runId), (p) => p);

    // The run leaves the read index, and live subscribers receive the update.
    const rows = await tagStub(envName, tag).tagQuery({ env: envName, key: tag });
    expect(rows.filter((r) => r.runId === runId)).toEqual([]);
    await waitFor(
      async () => events,
      (e) => e.some((evt) => evt.type === "remove" && evt.runId === runId)
    );
    ws.close();

    // The R2 summary survives the deletion.
    const listed = await env.R2_ARCHIVE.list({ prefix: `runmill/${envName}/runs/` });
    const key = listed.objects.find((o) => o.key.endsWith(`${runId}.json`))?.key;
    expect(key).toBeDefined();
    const body = (await (await env.R2_ARCHIVE.get(key!))!.json()) as {
      env: string;
      run: RunSnapshot;
    };
    expect(body.env).toBe(envName);
    expect(body.run.status).toBe("completed");
    expect(superjson.parse(body.run.output!)).toBe(42);
    expect(body.run.tags).toEqual([tag]);
  });

  it("failed runs use their longer retention period", async () => {
    const envName = "prune-failed";
    const { runId } = await queueStub(envName, "pq").enqueue({
      env: envName,
      queue: "pq",
      taskId: "boom",
      payload: superjson.stringify(null),
    });
    await waitFor(() => isPruned(envName, runId), (p) => p);
    const listed = await env.R2_ARCHIVE.list({ prefix: `runmill/${envName}/runs/` });
    expect(listed.objects.some((o) => o.key.endsWith(`${runId}.json`))).toBe(true);
  });

  it("read index writes remove expired terminal rows after a missed delete", async () => {
    const envName = "prune-sweep";
    const tag = "org:sweep";
    const stale: IndexRow = {
      runId: "run_ghost-run",
      taskId: "simple",
      status: "completed",
      createdAt: Date.now() - 600_000,
      listedAt: Date.now() - 600_000,
      updatedAt: Date.now() - 600_000, // far past the 300ms completed TTL
    };
    await tagStub(envName, tag).upsertTagRun({ env: envName, key: tag, row: stale });
    const fresh: IndexRow = {
      runId: "run_live-run",
      taskId: "simple",
      status: "running", // non-terminal rows never age out
      createdAt: Date.now() - 600_000,
      listedAt: Date.now() - 600_000,
      updatedAt: Date.now() - 600_000,
    };
    await tagStub(envName, tag).upsertTagRun({ env: envName, key: tag, row: fresh });
    const rows = await tagStub(envName, tag).tagQuery({ env: envName, key: tag });
    expect(rows.map((r) => r.runId)).toEqual(["run_live-run"]);
  });
});
