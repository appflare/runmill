/**
 * Alert delivery tests. `run.failed` fires only after the final attempt.
 * Throttled rules deliver the first event immediately and combine later
 * events into a digest. `schedule.missed` reports expired ticks. A separate
 * engine class captures channel deliveries in the isolate shared by Vitest
 * and the Durable Objects.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { type RunId,
  alertDOName,
  chaosFaults,
  chaosMethodCounts,
  setChaosInjector,
  parseDuration,
  queueDOName,
  scheduleDOName,
  type AlertActivityRow,
  type AlertDelivery,
} from "../src/index";
import { alertDeliveries, counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_ALERT: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<{ executing: number }>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    everyMs?: number;
    active: boolean;
  }): Promise<unknown>;
  advanceClock(ms: number): Promise<void>;
}

interface AlertHubStub {
  sendTestAlert(args: { env: string; channel: string }): Promise<{ ok: boolean; error?: string }>;
  alertActivity(args: { env: string; limit?: number }): Promise<AlertActivityRow[]>;
}

const ns = () => env.RUNMILL_ALERT;
const queueStub = (envName: string, queue: string) =>
  ns().get(ns().idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const scheduleStub = (envName: string, key: string) =>
  ns().get(ns().idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub;
const hubStub = (envName: string) =>
  ns().get(ns().idFromName(alertDOName(envName))) as unknown as AlertHubStub;

const forEnv = (envName: string) => alertDeliveries.filter((d) => d.delivery.env === envName);

async function until<T>(fn: () => T, pred: (v: T) => boolean, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`until timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe("alerting", () => {
  it("run.failed fires once after the final attempt, not after each attempt", async () => {
    const envName = "alert-final";
    const { runId } = await queueStub(envName, "ab").enqueue({
      env: envName,
      queue: "ab",
      taskId: "always-broken",
      payload: superjson.stringify(null),
    });

    const got = await until(
      () => forEnv(envName),
      (d) => d.some((x) => x.delivery.event.type === "run.failed")
    );
    // Two failed attempts produce one final alert.
    expect(counters["always-broken.attempts"]).toBe(2);
    const failures = got.filter((x) => x.delivery.event.type === "run.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.channel).toBe("ops");
    const event = failures[0]!.delivery.event as Extract<
      AlertDelivery["event"],
      { type: "run.failed" }
    >;
    expect(event.runId).toBe(runId);
    expect(event.taskId).toBe("always-broken");
    // The StepError wrapper supplies the final error fingerprint.
    expect(event.error.name).toBe("StepError");
    expect(event.error.message).toContain("permanent outage");
    expect(failures[0]!.delivery.kind).toBe("alert");
  });

  it("task.missing fires once when a queue shard first parks runs of a task nothing serves", async () => {
    const envName = "alert-missing";
    const taskId = "never-deployed";
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    try {
      const first = await queueStub(envName, "gone").enqueue({
        env: envName,
        queue: "gone",
        taskId,
        payload: superjson.stringify(null),
      });
      const got = await until(
        () => forEnv(envName),
        (d) => d.some((x) => x.delivery.event.type === "task.missing")
      );
      expect(got.map((x) => x.delivery.event)).toEqual([
        { type: "task.missing", taskId, queue: "gone", runId: first.runId, at: expect.any(Number) },
      ]);
      // A second run of the same task on the same shard is not news.
      await queueStub(envName, "gone").enqueue({
        env: envName,
        queue: "gone",
        taskId,
        payload: superjson.stringify(null),
      });
      await new Promise((r) => setTimeout(r, 600));
      expect(forEnv(envName).filter((x) => x.delivery.event.type === "task.missing")).toHaveLength(1);
      const warnings = warned.filter((w) => w.includes(`"${taskId}"`) && w.includes("pending-version"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("gone");
    } finally {
      spy.mockRestore();
    }
  });

  it("delivers the first event immediately and later events in one digest", async () => {
    const envName = "alert-digest";
    const q = queueStub(envName, "boomq");
    // Three AbortRunError failures for the same task occur within 400 ms.
    for (let i = 0; i < 3; i++) {
      await q.enqueue({
        env: envName,
        queue: "boomq",
        taskId: "boom",
        payload: superjson.stringify({ n: i }),
      });
    }

    const got = await until(
      () => forEnv(envName),
      (d) => d.some((x) => x.delivery.kind === "digest")
    );
    const alerts = got.filter((x) => x.delivery.kind === "alert");
    const digests = got.filter((x) => x.delivery.kind === "digest");
    expect(alerts).toHaveLength(1);
    expect(digests).toHaveLength(1);
    expect(digests[0]!.delivery.count).toBe(2);
    expect(digests[0]!.delivery.windowMs).toBeGreaterThanOrEqual(parseDuration("400ms"));
    expect(digests[0]!.delivery.event.type).toBe("run.failed");
    // After the window closed, a fresh failure alerts immediately again.
    await q.enqueue({
      env: envName,
      queue: "boomq",
      taskId: "boom",
      payload: superjson.stringify({ n: 9 }),
    });
    await until(
      () => forEnv(envName).filter((x) => x.delivery.kind === "alert"),
      (a) => a.length === 2
    );
  });

  it("run.failed is delivered once when a lease expires while the run is failing", async () => {
    // The digest test's intermittent count. A run that fails drives its duty
    // list: index, queue finish, parent notify, alert, retention. If the
    // queue finish is slow, the queue still holds the run as executing, its
    // 1 s lease expires, and it re-dispatches the run. A settled run answers
    // the re-dispatch by driving its duties again, and the first drive is
    // still out, so both send the alert. Holding the finish call is what
    // makes the drive slow here; machine load did it in the flaky run.
    const envName = `alert-lease-${Date.now()}`;
    setChaosInjector(envName, {
      seed: 1,
      rate: 1,
      methods: ["notifyAlert"],
      modes: ["delay"],
      delayMs: 2_500,
      maxFaults: 1,
    });
    try {
      await queueStub(envName, "boomq").enqueue({
        env: envName,
        queue: "boomq",
        taskId: "boom",
        payload: superjson.stringify({ n: 1 }),
      });
      await until(() => chaosFaults(envName), (f) => f.length === 1);
      // Well before the held finish call is sent, the queue reaches the
      // settled run again: its lost-dispatch read finds the run settled, or
      // the lease expires and the re-dispatch's start does. Either way the
      // queue finishes the item itself and sends no resume.
      await until(
        () => chaosMethodCounts(envName),
        (seen) => (seen["run.start"] ?? 0) >= 2 || (seen["run.checkDispatch"] ?? 0) >= 1,
        8_000
      );
      // Past the held finish, the first drive's own alert, and the 400 ms
      // throttle window, so a duplicate would show up as a digest.
      await new Promise((r) => setTimeout(r, 3_500));
      const failed = forEnv(envName).filter((x) => x.delivery.event.type === "run.failed");
      expect(failed.map((x) => x.delivery.kind)).toEqual(["alert"]);
      // The re-dispatch did not run the duty list again beside the first
      // drive: the hub was asked once and the queue was finished once. The
      // hub's occurrence key used to be what hid the second ask.
      const calls = chaosMethodCounts(envName);
      expect(calls["alert.notifyAlert"]).toBe(1);
      // Single-pass runs settle directly through the start/checkDispatch reply
      // without a separate queue.finish RPC, and the queue item is cleared.
      expect((await queueStub(envName, "boomq").stats()).executing).toBe(0);
    } finally {
      setChaosInjector(envName, undefined);
    }
  });

  it("schedule.missed reports expired ticks to every rule channel", async () => {
    const envName = "alert-sched";
    const s = scheduleStub(envName, "pulse");
    await s.configureSchedule({
      env: envName,
      key: "pulse",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    await s.advanceClock(parseDuration("2h") + 1000); // Eight ticks are due, and seven expire.

    const got = await until(
      () => forEnv(envName),
      (d) => d.filter((x) => x.delivery.event.type === "schedule.missed").length === 2
    );
    const missed = got.filter((x) => x.delivery.event.type === "schedule.missed");
    expect(missed.map((x) => x.channel).sort()).toEqual(["ops", "team"]);
    const event = missed[0]!.delivery.event as Extract<
      AlertDelivery["event"],
      { type: "schedule.missed" }
    >;
    expect(event.scheduleId).toBe("pulse");
    expect(event.taskId).toBe("tick-log");
    expect(event.missedTicks).toBe(7);
    expect(event.lastMissedAt).toBeLessThan(event.at);
  });

  it("records successful and failed test sends for each channel", async () => {
    const envName = "alert-test-send";
    const hub = hubStub(envName);

    expect(await hub.sendTestAlert({ env: envName, channel: "ops" })).toEqual({ ok: true });
    const testDelivery = forEnv(envName).find((x) => x.delivery.kind === "test");
    expect(testDelivery?.channel).toBe("ops");

    const broken = await hub.sendTestAlert({ env: envName, channel: "broken" });
    expect(broken.ok).toBe(false);
    expect(broken.error).toContain("webhook down");

    const unknown = await hub.sendTestAlert({ env: envName, channel: "nope" });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("unknown alert channel");

    const activity = await hub.alertActivity({ env: envName });
    expect(activity.map((a) => [a.channel, a.status])).toEqual([
      ["nope", "failed"],
      ["broken", "failed"],
      ["ops", "sent"],
    ]);
    expect(activity.every((a) => a.kind === "test" && a.eventType === "test")).toBe(true);
  });
});
