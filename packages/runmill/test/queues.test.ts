/**
 * Queue listing, pause, and resume through the SDK namespace, the HTTP
 * routes, and the typed client.
 */
import { env, SELF } from "cloudflare:test";
import { shardIndexFor } from "@runmill/engine";
import { describe, expect, it } from "vitest";
import { queues, type QueueInfo } from "../src/index";
import { resolveQueueSettings } from "../src/queue";
import { createClient } from "../src/client/index";
import type * as jobs from "./fixtures/worker";
import { controlledNoop, spreadNoop } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };

const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

const client = createClient<typeof jobs>({
  url: BASE,
  apiKey: "rm_test_key",
  fetch: (input, init) => SELF.fetch(input, init),
});

// Direct SDK calls use their own environment name so their queue objects stay
// untouched by the HTTP tests.
const envName = `queuesapi-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;

/** A concurrency key that routes to one chosen shard of the `spread` queue. */
function keyForShard(shard: number, seed: string): string {
  for (let i = 0; ; i++) {
    const key = `${seed}-${i}`;
    if (shardIndexFor(key, 2) === shard) return key;
  }
}

async function runStatus(runId: string): Promise<string | undefined> {
  const res = await api(`/api/runs/${runId}`);
  if (res.status !== 200) return undefined;
  const { run } = (await res.json()) as { run: { status: string } };
  return run.status;
}

async function completedOverHttp(runId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if ((await runStatus(runId)) === "completed") return;
    if (Date.now() > deadline) throw new Error(`run ${runId} never completed`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("queue rate limit config", () => {
  it("parses durations and rejects impossible limits", () => {
    expect(resolveQueueSettings("q", { rateLimit: { max: 5, per: "2m" } })).toEqual({
      rateLimit: { max: 5, per: 120_000 },
    });
    expect(() => resolveQueueSettings("q", { rateLimit: { max: 0, per: "1m" } })).toThrow(
      /rateLimit.max/
    );
    expect(() => resolveQueueSettings("q", { rateLimit: { max: 1.5, per: "1m" } })).toThrow(
      /rateLimit.max/
    );
    expect(() => resolveQueueSettings("q", { rateLimit: { max: 1, per: 0 } })).toThrow(
      /rateLimit.per/
    );
    expect(resolveQueueSettings("q", { concurrency: 5_000 })).toEqual({ concurrency: 5_000 });
    for (const concurrency of [Number.POSITIVE_INFINITY, 0, -1, 2.5, Number.NaN]) {
      expect(() => resolveQueueSettings("q", { concurrency })).toThrow(/concurrency must be a whole number/);
    }
    expect(() => resolveQueueSettings("q", { rateLimit: { max: 1, per: "soon" } })).toThrow(
      /invalid duration/
    );
  });

  it("accepts a whole shard count from 1 to 64 and rejects anything else", () => {
    expect(resolveQueueSettings("q", { shards: 4 })).toEqual({ shards: 4 });
    for (const shards of [0, -1, 1.5, 65]) {
      expect(() => resolveQueueSettings("q", { shards })).toThrow(/shards/);
    }
  });
});

describe("queues API", () => {
  it("lists task queues and configured queues, with zeros for untouched ones", async () => {
    const res = await api("/api/queues");
    expect(res.status).toBe(200);
    const { queues: rows } = (await res.json()) as { queues: QueueInfo[] };
    const byName = new Map(rows.map((q) => [q.name, q]));

    // A queue named after a task with no explicit queue.
    expect(byName.get("send-digest")).toMatchObject({ concurrency: 100, paused: false });
    // Configured queues appear whether or not a task points at them.
    expect(byName.get("emails")).toMatchObject({ concurrency: 10 });
    expect(byName.get("metered")).toEqual({
      name: "metered",
      pending: 0,
      executing: 0,
      parked: 0,
      lanes: 0,
      paused: false,
      concurrency: 5,
      rateLimit: { max: 2, per: 60_000 },
      shards: 1,
    });
    expect(rows.map((q) => q.name)).toEqual([...rows.map((q) => q.name)].sort());
  });

  it("requires the API key", async () => {
    expect((await SELF.fetch(`${BASE}/api/queues`)).status).toBe(401);
    expect(
      (await SELF.fetch(`${BASE}/api/queues/emails/pause`, { method: "POST" })).status
    ).toBe(401);
  });

  it("returns 404 for a queue this deployment does not know", async () => {
    const res = await api("/api/queues/no-such-queue/pause", { method: "POST" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("no-such-queue");
  });

  it("holds a triggered run while the queue is paused and drains it on resume", async () => {
    const paused = await api("/api/queues/controlled/pause", { method: "POST" });
    const body = (await paused.json()) as { queue: QueueInfo };
    expect(body.queue).toMatchObject({ name: "controlled", paused: true });

    const trigger = await api("/api/tasks/controlled-noop/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { tag: "held" } }),
    });
    const { runId } = (await trigger.json()) as { runId: string };

    await new Promise((r) => setTimeout(r, 100));
    // A run that never dispatched has no object state, so detail reports 404.
    expect(await runStatus(runId)).toBeUndefined();
    const listed = (await (await api("/api/queues")).json()) as { queues: QueueInfo[] };
    expect(listed.queues.find((q) => q.name === "controlled")).toMatchObject({
      pending: 1,
      paused: true,
    });

    const resumed = await api("/api/queues/controlled/resume", { method: "POST" });
    expect(((await resumed.json()) as { queue: QueueInfo }).queue.paused).toBe(false);
    await completedOverHttp(runId);
  });

  it("pauses and resumes through the typed client", async () => {
    expect((await client.queues.pause("controlled")).paused).toBe(true);
    const listed = await client.queues.list();
    expect(listed.find((q) => q.name === "controlled")?.paused).toBe(true);

    expect((await client.queues.resume("controlled")).paused).toBe(false);
    expect((await client.queues.list()).find((q) => q.name === "controlled")?.paused).toBe(false);

    await expect(client.queues.pause("nope")).rejects.toThrow(/nope/);
  });

  it("aggregates a sharded queue into one row and routes by concurrency key", async () => {
    const vars = testVars();
    // Pausing reaches both shards, so the triggers below stay pending.
    expect(await queues.pause("spread", { env: vars })).toMatchObject({
      name: "spread",
      paused: true,
      shards: 2,
      concurrency: 4,
    });

    const keys = [keyForShard(0, "org"), keyForShard(1, "org")];
    const held: Array<{ key: string; run: Awaited<ReturnType<typeof spreadNoop.trigger>> }> = [];
    for (const key of keys) {
      for (let i = 0; i < 2; i++) {
        held.push({ key, run: await spreadNoop.trigger({ tag: key }, { concurrencyKey: key, env: vars }) });
      }
    }

    const rows = await queues.list({ env: vars });
    expect(rows.filter((q) => q.name.startsWith("spread"))).toHaveLength(1);
    // One row, with the depth of both shards summed and one lane per shard.
    expect(rows.find((q) => q.name === "spread")).toMatchObject({
      pending: 4,
      lanes: 2,
      paused: true,
      shards: 2,
    });

    expect((await queues.resume("spread", { env: vars }))?.paused).toBe(false);
    for (const { key, run } of held) {
      expect(await run.result({ timeoutMs: 10_000 })).toBe(`ok:${key}`);
    }
  }, 20_000);

  it("controls queues from application code without HTTP", async () => {
    const vars = testVars();
    expect(await queues.pause("nope", { env: vars })).toBeUndefined();
    expect(await queues.resume("nope", { env: vars })).toBeUndefined();

    const paused = await queues.pause("controlled", { env: vars });
    expect(paused).toMatchObject({ name: "controlled", paused: true, concurrency: 5 });

    const run = await controlledNoop.trigger({ tag: "direct" }, { env: vars });
    const listed = await queues.list({ env: vars });
    expect(listed.find((q) => q.name === "controlled")).toMatchObject({ pending: 1, paused: true });
    expect(listed.find((q) => q.name === "metered")).toMatchObject({
      rateLimit: { max: 2, per: 60_000 },
    });

    expect((await queues.resume("controlled", { env: vars }))?.paused).toBe(false);
    expect(await run.result({ timeoutMs: 5000 })).toBe("ok:direct");
  });
});
