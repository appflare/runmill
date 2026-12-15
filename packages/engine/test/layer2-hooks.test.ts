/**
 * The test hooks Layer 2 (the load simulation, `test/sim/`) is built on:
 * injected latency at the cross-object seam, time compression, and gauges
 * of in-memory collections. Each must reach what it claims to reach, and
 * leave the engine as it was when disarmed.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";
import {
  chaosArmed,
  chaosFaults,
  gaugePeaks,
  latencyQuantile,
  latencyStats,
  queueDOName,
  runDOName,
  scaledMs,
  setChaosInjector,
  setGauges,
  setLatencyModel,
  setTimeCompression,
  timeCompression,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LOST: DurableObjectNamespace;
  }
}

let uniq = 0;
let testEnv = "";
const fresh = () => (testEnv = `l2hooks${++uniq}${Date.now().toString(36)}`);
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => {
  setLatencyModel(testEnv, undefined);
  setChaosInjector(testEnv, undefined);
  setGauges(testEnv, false);
  setTimeCompression(1);
});

const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const enqueue = (queue: string) =>
  stub<{ enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }> }>(
    touchQueue(queueDOName(testEnv, queue), ns())
  ).enqueue({ env: testEnv, queue, taskId: "simple", payload: superjson.stringify({ n: 2 }) });

async function completed(runId: RunId, ms = 30_000): Promise<number> {
  const started = Date.now();
  for (;;) {
    try {
      const s = await stub<{ getState(): Promise<RunSnapshot> }>(runDOName(testEnv, runId)).getState();
      if (s.status === "completed") return Date.now() - started;
    } catch {
      // Not started yet.
    }
    if (Date.now() - started > ms) throw new Error(`run ${runId} did not complete`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const dist = { min: 1, p50: 2, p90: 3, p99: 4, max: 5 };

describe("latency model", () => {
  it("interpolates between the calibrated percentiles", () => {
    expect(latencyQuantile(dist, 0)).toBe(1);
    expect(latencyQuantile(dist, 0.5)).toBe(2);
    expect(latencyQuantile(dist, 0.7)).toBeCloseTo(2.5);
    expect(latencyQuantile(dist, 0.99)).toBeCloseTo(4);
    expect(latencyQuantile(dist, 1)).toBe(5);
  });

  it("delays every call a run's objects make, first calls from the fresh distribution", async () => {
    fresh();
    setLatencyModel(testEnv, { warm: dist, fresh: { min: 30, p50: 30, p90: 30, p99: 30, max: 30 } });
    expect(chaosArmed()).toBe(true);
    const { runId } = await enqueue("solo");
    await completed(runId);
    // A settled run's index writes may still be in flight; let their sleeps end.
    await new Promise((r) => setTimeout(r, 300));
    const stats = latencyStats(testEnv)!;
    // The queue's start, and the run's index writes and finish.
    expect(stats.calls).toBeGreaterThanOrEqual(3);
    expect(stats.fresh).toBeGreaterThanOrEqual(2);
    expect(stats.byRole.run?.calls).toBeGreaterThanOrEqual(1);
    // A fresh call asks for at least the fresh draw; a warm one for at least the minimum.
    expect(stats.wantedMs).toBeGreaterThanOrEqual(30 * stats.fresh + (stats.calls - stats.fresh));
    // Workers' clock advances only across I/O, so a sleep can read a little short; never by half.
    expect(stats.realizedMs).toBeGreaterThan(stats.wantedMs / 2);
    setLatencyModel(testEnv, undefined);
    expect(latencyStats(testEnv)).toBeUndefined();
    expect(chaosArmed()).toBe(false);
  });
});

describe("time compression", () => {
  it("returns durations unchanged unless armed, and never compresses below 1 ms", () => {
    expect(timeCompression()).toBe(1);
    expect(scaledMs(60_000)).toBe(60_000);
    setTimeCompression(10);
    expect(scaledMs(60_000)).toBe(6_000);
    expect(scaledMs(5)).toBe(1);
    expect(scaledMs(0)).toBe(0);
    expect(() => setTimeCompression(0.5)).toThrow();
  });

  it("brings the lost-dispatch rescue forward with the lease", { timeout: 60_000 }, async () => {
    // RUNMILL_LOST runs a 12 s lease, so its rescue comes 1 s after a lost
    // start. Compressed 12x the lease is 1 s and the rescue about 83 ms.
    fresh();
    setTimeCompression(12);
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 3 });
    const { runId } = await enqueue("solo");
    const took = await completed(runId);
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["start", "start", "start"]);
    expect(took).toBeLessThan(1_000);
  });
});

describe("gauges", () => {
  it("keep the peak size of an object's in-memory collections", async () => {
    fresh();
    setGauges(testEnv, true);
    const { runId } = await enqueue("solo");
    await completed(runId);
    const peaks = Object.values(gaugePeaks(testEnv));
    expect(peaks.some((g) => (g.passesHere ?? 0) >= 1)).toBe(true);
    setGauges(testEnv, false);
    expect(gaugePeaks(testEnv)).toEqual({});
  });
});
