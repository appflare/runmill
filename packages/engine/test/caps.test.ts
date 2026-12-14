/**
 * Log, stream, and span caps are configurable per deployment. Logs and spans
 * keep the newest rows, streams keep the first chunks, and an invalid cap
 * rejects the config.
 */
import { defineRunmill } from "../src/do/index";
import { indexTargets, queryRunsMetrics } from "../src/index";
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  runDOName,
  type LogLine,
  type RunSnapshot,
  type RunId,
  type RunTrace,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_CAPS: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  logs(opts?: { limit?: number }): Promise<LogLine[]>;
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
}

const stubIn = (ns: DurableObjectNamespace, runId: RunId) =>
  ns.get(ns.idFromName(runDOName("production", runId))) as unknown as RunStub;

describe("configurable log and stream caps", () => {
  it("keeps the newest logs.keep lines and the first streams.keep chunks", async () => {
    const stub = stubIn(env.RUNMILL_CAPS, "run_caps-small");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-small",
      taskId: "chatty",
      payload: superjson.stringify({ lines: 8, chunks: 5 }),
    });
    expect(snap.status).toBe("completed");

    // The capped class keeps the 3 newest lines of the 8 written.
    const lines = await stub.logs();
    expect(lines.map((l) => l.message)).toEqual(["line 5", "line 6", "line 7"]);

    // The capped class persists the first 2 chunks of the 5 streamed.
    expect(snap.streams.out).toEqual(["c0", "c1"]);
  });

  it("keeps everything under the default caps", async () => {
    const stub = stubIn(env.RUNMILL, "run_caps-default");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-default",
      taskId: "chatty",
      payload: superjson.stringify({ lines: 8, chunks: 5 }),
    });
    expect(snap.status).toBe("completed");
    expect((await stub.logs()).map((l) => l.message)).toEqual(
      Array.from({ length: 8 }, (_, i) => `line ${i}`)
    );
    expect(snap.streams.out).toEqual(["c0", "c1", "c2", "c3", "c4"]);
  });

  it("rejects a cap below 1", () => {
    expect(() => defineRunmill({}, { logs: { keep: 0 } })).toThrowError(
      /logs\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { streams: { keep: 2.5 } })).toThrowError(
      /streams\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { trace: { keep: 0 } })).toThrowError(
      /trace\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { trace: { keep: 1.5 } })).toThrowError(
      /trace\.keep must be a whole number of at least 1/
    );
  });
});

describe("index layout", () => {
  it("rejects at startup only a layout whose one bucket has more shards than a request may read", () => {
    // A listing pages through any window under the read budget, so the
    // number of buckets in a window no longer limits the layout. One bucket
    // is read whole, every shard at once, so the shards must fit.
    expect(() => defineRunmill({}, { index: { shards: 31 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { bucketMs: 300_000 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { shards: 800 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { shards: 801 } })).toThrowError(
      "index layout of 801 shards cannot be listed: a listing reads every shard of a bucket at once, and one request reads at most 800 index objects. Lower index.shards to at most 800, or on the Workers Paid plan raise index.maxQueryTargets (up to 5000)."
    );
    expect(() => defineRunmill({}, { index: { shards: 0 } })).toThrowError(/index\.shards must be a whole number/);
    expect(() => defineRunmill({}, { index: { bucketMs: 1.5 } })).toThrowError(/index\.bucketMs must be a whole number/);
  });

  it("accepts a larger layout when the budget is raised, and reads by the raised budget", () => {
    expect(() => defineRunmill({}, { index: { shards: 2_000, maxQueryTargets: 2_000 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { shards: 2_001, maxQueryTargets: 2_000 } })).toThrowError(
      /one request reads at most 2000 index objects \(index\.maxQueryTargets\)\. Lower index\.shards to at most 2000\.$/
    );
    expect(() => defineRunmill({}, { index: { maxQueryTargets: 5_001 } })).toThrowError(
      /index\.maxQueryTargets must be a whole number from 1 to 5000/
    );
    expect(() => defineRunmill({}, { index: { maxQueryTargets: 0 } })).toThrowError(
      /index\.maxQueryTargets must be a whole number from 1 to 5000/
    );
    // Twelve days on four shards is 1,156 objects at once: over the default, under 2,000.
    expect(() => indexTargets(0, 12 * 86_400_000, 4, 3_600_000)).toThrow();
    expect(indexTargets(0, 12 * 86_400_000, 4, 3_600_000, 2_000)).toHaveLength(1_156);
  });

  it("metrics read their whole window at once, under the read budget: 24h is 96 objects on the default layout", async () => {
    let most = 0;
    for (let i = 0; i < 200; i++) {
      let calls = 0;
      const ns = {
        idFromName: (name: string) => name,
        get: () => {
          calls++;
          return { indexMetrics: async () => ({ buckets: [], tasks: [], samples: [], capped: false }) };
        },
      } as unknown as DurableObjectNamespace;
      const until = 1_765_000_000_000 + Math.floor(Math.random() * 30 * 86_400_000);
      await queryRunsMetrics(ns, { env: "m", range: "24h", until });
      most = Math.max(most, calls);
    }
    // 24 hourly buckets on 4 shards, wherever the window falls.
    expect(most).toBe(96);
    // A layout whose 24 hours would pass the budget is told to narrow it:
    // 34 shards is 816 objects.
    await expect(
      queryRunsMetrics({} as DurableObjectNamespace, { env: "m", range: "24h", until: 1_765_000_000_000 }, { shards: 34 })
    ).rejects.toThrow(/spans 816 index objects .* above the maximum of 800/);
  });

  it("tells a caller with a window too wide how far to narrow it", () => {
    expect(() => indexTargets(0, 12 * 86_400_000, 4, 3_600_000)).toThrowError(
      "runs query spans 1156 index objects (289 buckets of 1 hour on 4 shards), above the maximum of 800. Narrow the time window (since and until) to at most 199 hours."
    );
    // The window it names fits.
    expect(() => indexTargets(1_800_000, 1_800_000 + 199 * 3_600_000, 4, 3_600_000)).not.toThrow();
  });
});

describe("configurable span cap", () => {
  it("keeps the newest trace.keep span rows and marks the trace truncated", async () => {
    const stub = stubIn(env.RUNMILL_CAPS, "run_caps-spans");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-spans",
      taskId: "many-steps",
      payload: superjson.stringify({ steps: 6 }),
    });
    expect(snap.status).toBe("completed");

    // Six steps opened six rows; the capped class keeps the newest 3, which
    // are the last three steps the body ran.
    const trace = await stub.getTrace();
    const steps = trace.spans.filter((s) => s.kind === "step");
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.name)).toEqual(["s3", "s4", "s5"]);
    expect(trace.truncated).toBe(true);
    // The attempt framing is assembled from attempt records, so it survives.
    expect(trace.spans.some((s) => s.kind === "attempt")).toBe(true);
  });

  it("keeps every span under the default cap", async () => {
    const stub = stubIn(env.RUNMILL, "run_caps-spans-default");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-spans-default",
      taskId: "many-steps",
      payload: superjson.stringify({ steps: 6 }),
    });
    expect(snap.status).toBe("completed");

    const trace = await stub.getTrace();
    expect(trace.spans.filter((s) => s.kind === "step").map((s) => s.name)).toEqual([
      "s0",
      "s1",
      "s2",
      "s3",
      "s4",
      "s5",
    ]);
    expect(trace.truncated).toBe(false);
  });
});
