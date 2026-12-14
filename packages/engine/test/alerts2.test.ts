/**
 * Queue depth alerts, acknowledgement and snooze, durable delivery, and the
 * dead schedule watchdog. The hub keeps digest windows, retry backoff, and
 * sweeps on its own clock, so these tests drive it with `advanceClock` instead
 * of waiting. Group tests call `notifyAlert` directly because the hub, not the
 * emitting role, owns grouping.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { type RunId,
  alertDOName,
  parseDuration,
  queueDOName,
  queueShardDOName,
  scheduleDOName,
  type AlertActivityRow,
  type AlertDelivery,
  type AlertEvent,
  type AlertGroupRow,
  type ScheduleState,
} from "../src/index";
import { alertDeliveries, flakyAlertFailures } from "./fixtures/worker";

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
    delay?: number;
  }): Promise<{ runId: RunId }>;
  cancelPending(runId: RunId): Promise<boolean>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    everyMs?: number;
    active: boolean;
  }): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  kickSchedule(): Promise<ScheduleState>;
  dropAlarm(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
}

interface AlertHubStub {
  notifyAlert(args: { env: string; event: AlertEvent }): Promise<void>;
  listAlertGroups(args: { env: string }): Promise<AlertGroupRow[]>;
  ackAlert(args: { env: string; key: string }): Promise<{ ok: boolean; group?: AlertGroupRow }>;
  snoozeAlert(args: {
    env: string;
    key: string;
    until: number;
  }): Promise<{ ok: boolean; group?: AlertGroupRow }>;
  alertActivity(args: { env: string; limit?: number }): Promise<AlertActivityRow[]>;
  advanceClock(ms: number): Promise<void>;
}

const ns = () => env.RUNMILL_ALERT;
const queueStub = (envName: string, queue: string) =>
  ns().get(ns().idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const shardStub = (envName: string, queue: string, shard: number) =>
  ns().get(ns().idFromName(queueShardDOName(envName, queue, shard))) as unknown as QueueStub;
const scheduleStub = (envName: string, key: string) =>
  ns().get(ns().idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub;
const hubStub = (envName: string) =>
  ns().get(ns().idFromName(alertDOName(envName))) as unknown as AlertHubStub;

const forEnv = (envName: string) => alertDeliveries.filter((d) => d.delivery.env === envName);
const depthEvents = (envName: string) =>
  forEnv(envName)
    .map((d) => d.delivery.event)
    .filter((e): e is Extract<AlertEvent, { type: "queue.depth" }> => e.type === "queue.depth");

/** The fixture's rule order. Group keys carry the index of the matching rule. */
const RULE_RUN_FAILED_THROTTLED = 0;
const RULE_SCHEDULE_MISSED = 1;

const HOUR = 3_600_000;
const parked = { delay: HOUR }; // Keeps enqueued items pending instead of dispatching them.

async function until<T>(
  fn: () => T | Promise<T>,
  pred: (v: T) => boolean,
  ms = 8000
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`until timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** Give a deferred hub call time to land before asserting that none did. */
const settle = () => new Promise((r) => setTimeout(r, 250));

const park = (envName: string, queue: string, n: number) =>
  superjson.stringify({ n, queue, env: envName });

describe("queue.depth alerts", () => {
  it("fires on the crossing, stays quiet above it, and re-arms after draining", async () => {
    const envName = "alert-depth";
    const q = queueStub(envName, "depthq");
    const enqueue = () =>
      q.enqueue({
        env: envName,
        queue: "depthq",
        taskId: "simple",
        payload: park(envName, "depthq", 1),
        ...parked,
      });

    const first = await enqueue();
    const second = await enqueue();
    await settle();
    expect(depthEvents(envName)).toHaveLength(0); // depth 2, below the threshold of 3

    await enqueue();
    const crossed = await until(() => depthEvents(envName), (e) => e.length === 1);
    expect(crossed[0]).toMatchObject({ queue: "depthq", depth: 3, threshold: 3 });

    // Still above the threshold: the crossing is latched, so nothing repeats.
    await enqueue();
    await settle();
    expect(depthEvents(envName)).toHaveLength(1);

    // Draining below the threshold re-arms the rule.
    expect(await q.cancelPending(first.runId)).toBe(true);
    expect(await q.cancelPending(second.runId)).toBe(true);
    await settle();
    await enqueue();
    await enqueue();
    const again = await until(() => depthEvents(envName), (e) => e.length === 2);
    expect(again[1]).toMatchObject({ queue: "depthq", depth: 3, threshold: 3 });
  });

  it("applies the per-shard share of the threshold and reports the base queue name", async () => {
    const envName = "alert-depth-shards";
    const shard = shardStub(envName, "depth-shards", 1);
    for (let i = 0; i < 2; i++) {
      await shard.enqueue({
        env: envName,
        queue: "depth-shards#1",
        taskId: "simple",
        payload: park(envName, "depth-shards", i),
        ...parked,
      });
    }
    const events = await until(() => depthEvents(envName), (e) => e.length === 1);
    // Two shards split a threshold of 4, so this shard alerts at 2 of its own.
    expect(events[0]).toMatchObject({ queue: "depth-shards", depth: 2, threshold: 2 });
  });
});

describe("alert acknowledgement and snooze", () => {
  const failure = (taskId: string, runId: RunId): AlertEvent => ({
    type: "run.failed",
    taskId,
    runId,
    error: { name: "Boom", message: "kaboom" },
    at: Date.now(),
  });

  it("an ack silences the current window and the next window alerts again", async () => {
    const envName = "alert-ack";
    const hub = hubStub(envName);
    await hub.notifyAlert({ env: envName, event: failure("acked-task", "run_r1") });
    expect(forEnv(envName)).toHaveLength(1);

    const [group] = await hub.listAlertGroups({ env: envName });
    expect(group!.key).toBe(`${RULE_RUN_FAILED_THROTTLED}:acked-task:Boom`);
    expect(group!.rule).toEqual({ on: "run.failed", channels: ["ops"] });
    const acked = await hub.ackAlert({ env: envName, key: group!.key });
    expect(acked.ok).toBe(true);
    expect(acked.group?.acked).toBe(true);

    await hub.notifyAlert({ env: envName, event: failure("acked-task", "run_r2") });
    expect(forEnv(envName)).toHaveLength(1); // counted, not delivered
    expect((await hub.listAlertGroups({ env: envName }))[0]!.suppressed).toBe(1);

    // The window closes without a digest, and the next failure opens a new one.
    await hub.advanceClock(parseDuration("1s"));
    expect(forEnv(envName)).toHaveLength(1);
    expect(await hub.listAlertGroups({ env: envName })).toEqual([]);
    await hub.notifyAlert({ env: envName, event: failure("acked-task", "run_r3") });
    expect(forEnv(envName)).toHaveLength(2);
    expect(forEnv(envName)[1]!.delivery.kind).toBe("alert");
  });

  it("a snooze holds the group until it expires, then digests what it suppressed", async () => {
    const envName = "alert-snooze";
    const hub = hubStub(envName);
    await hub.notifyAlert({ env: envName, event: failure("snoozed-task", "run_r1") });
    const key = `${RULE_RUN_FAILED_THROTTLED}:snoozed-task:Boom`;
    const until1 = Date.now() + parseDuration("30m");
    const snoozed = await hub.snoozeAlert({ env: envName, key, until: until1 });
    expect(snoozed.ok).toBe(true);
    expect(snoozed.group?.snoozedUntil).toBe(until1);

    await hub.notifyAlert({ env: envName, event: failure("snoozed-task", "run_r2") });
    await hub.notifyAlert({ env: envName, event: failure("snoozed-task", "run_r3") });
    expect(forEnv(envName)).toHaveLength(1);

    // The throttle window closes inside the snooze, which defers the digest.
    await hub.advanceClock(parseDuration("1s"));
    expect(forEnv(envName)).toHaveLength(1);
    expect((await hub.listAlertGroups({ env: envName }))[0]!.suppressed).toBe(2);

    await hub.advanceClock(parseDuration("31m"));
    const delivered = forEnv(envName);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.delivery.kind).toBe("digest");
    expect(delivered[1]!.delivery.count).toBe(2);
    expect(await hub.listAlertGroups({ env: envName })).toEqual([]);
  });

  it("acks and snoozes a rule that has no throttle by creating its group", async () => {
    const envName = "alert-unthrottled";
    const hub = hubStub(envName);
    const missed = (scheduleId: string): AlertEvent => ({
      type: "schedule.missed",
      scheduleId,
      taskId: "tick-log",
      missedTicks: 2,
      lastMissedAt: Date.now() - 1000,
      at: Date.now(),
    });

    // A key naming no configured rule cannot create a group.
    expect(await hub.ackAlert({ env: envName, key: "99:ghost" })).toEqual({ ok: false });

    const ackKey = `${RULE_SCHEDULE_MISSED}:acked-schedule`;
    expect((await hub.ackAlert({ env: envName, key: ackKey })).group?.acked).toBe(true);
    await hub.notifyAlert({ env: envName, event: missed("acked-schedule") });
    expect(forEnv(envName)).toHaveLength(0);

    const snoozeKey = `${RULE_SCHEDULE_MISSED}:snoozed-schedule`;
    await hub.snoozeAlert({
      env: envName,
      key: snoozeKey,
      until: Date.now() + parseDuration("30m"),
    });
    await hub.notifyAlert({ env: envName, event: missed("snoozed-schedule") });
    expect(forEnv(envName)).toHaveLength(0);
    const groups = await hub.listAlertGroups({ env: envName });
    expect(groups.map((g) => g.key).sort()).toEqual([ackKey, snoozeKey]);
    expect(groups.find((g) => g.key === snoozeKey)!.suppressed).toBe(1);

    // The digest at the end of the snooze reports what the snooze held back.
    await hub.advanceClock(parseDuration("31m"));
    const delivered = forEnv(envName);
    expect(delivered.map((d) => d.channel).sort()).toEqual(["ops", "team"]);
    expect(delivered[0]!.delivery.kind).toBe("digest");
    expect(delivered[0]!.delivery.count).toBe(1);
    const event = delivered[0]!.delivery.event as Extract<
      AlertDelivery["event"],
      { type: "schedule.missed" }
    >;
    expect(event.scheduleId).toBe("snoozed-schedule");
  });
});

describe("durable alert delivery", () => {
  it("retries a failed send on the hub alarm and logs both attempts", async () => {
    const envName = "alert-outbox";
    const hub = hubStub(envName);
    flakyAlertFailures.remaining = 1; // Only the inline attempt fails.
    await queueStub(envName, "outboxq").enqueue({
      env: envName,
      queue: "outboxq",
      taskId: "simple",
      payload: park(envName, "outboxq", 1),
      ...parked,
    });

    const failed = await until(
      () => hub.alertActivity({ env: envName }),
      (rows) => rows.length === 1
    );
    expect(failed[0]).toMatchObject({ channel: "flaky", status: "failed" });
    expect(forEnv(envName)).toHaveLength(0);

    // The first retry is due 30 seconds after the inline failure.
    await hub.advanceClock(parseDuration("31s"));
    const delivered = await until(() => forEnv(envName), (d) => d.length === 1);
    expect(delivered[0]!.channel).toBe("flaky");
    const activity = await hub.alertActivity({ env: envName });
    expect(activity.map((a) => a.status)).toEqual(["sent", "failed"]);
    expect(activity.every((a) => a.eventType === "queue.depth")).toBe(true);
  });

  it("gives up after the attempt cap and records it with a status of its own", async () => {
    const envName = "alert-giveup";
    const hub = hubStub(envName);
    await queueStub(envName, "deadq").enqueue({
      env: envName,
      queue: "deadq",
      taskId: "simple",
      payload: park(envName, "deadq", 1),
      ...parked,
    });
    await until(
      () => hub.alertActivity({ env: envName }),
      (rows) => rows.length === 1
    );

    // Seven retries follow the inline attempt; the backoff caps at one hour.
    for (let i = 0; i < 7; i++) await hub.advanceClock(HOUR + 1000);
    const activity = await hub.alertActivity({ env: envName });
    expect(activity).toHaveLength(8);
    expect(activity[0]).toMatchObject({ channel: "broken", status: "gave-up" });
    expect(activity[0]!.detail).toContain("webhook down");
    expect(activity.slice(1).every((a) => a.status === "failed")).toBe(true);

    // Nothing is left to retry, so a later alarm adds no attempts.
    await hub.advanceClock(HOUR + 1000);
    expect(await hub.alertActivity({ env: envName })).toHaveLength(8);
  });
});

describe("dead schedule watchdog", () => {
  it("reports and re-arms a schedule whose alarm was lost, once", async () => {
    const envName = "alert-watchdog";
    const hub = hubStub(envName);
    const schedule = scheduleStub(envName, "wd-pulse");
    await schedule.configureSchedule({
      env: envName,
      key: "wd-pulse",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });

    // The schedule loses its alarm, and two hours pass for it and for the
    // hub: its lease (an hour) and the grace run out, and a sweep finds it.
    expect(await schedule.dropAlarm()).toBe(true);
    await schedule.advanceClock(2 * HOUR);
    await hub.advanceClock(2 * HOUR);
    const swept = await until(
      () => forEnv(envName),
      (d) => d.length === 2
    );
    expect(swept.map((d) => d.channel).sort()).toEqual(["ops", "team"]);
    const event = swept[0]!.delivery.event as Extract<
      AlertDelivery["event"],
      { type: "schedule.missed" }
    >;
    expect(event.scheduleId).toBe("wd-pulse");
    expect(event.taskId).toBe("tick-log");
    // Eight quarter hours: the kick fired the last and expired seven.
    expect(event.missedTicks).toBe(8);
    expect(event.overdueMs).toBeGreaterThanOrEqual(parseDuration("105m"));
    // The kick left the schedule armed.
    expect(await schedule.scheduleState()).toMatchObject({ active: true, taskId: "tick-log" });

    // The kick renewed its lease, so the next sweeps are quiet.
    await hub.advanceClock(HOUR + 1000);
    await settle();
    expect(forEnv(envName)).toHaveLength(2);
  });

  it("kickSchedule re-arms a schedule and reports its state", async () => {
    const envName = "alert-kick";
    const schedule = scheduleStub(envName, "kick-pulse");
    await schedule.configureSchedule({
      env: envName,
      key: "kick-pulse",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    const state = await schedule.kickSchedule();
    expect(state.active).toBe(true);
    expect(state.nextTick).toBeGreaterThan(Date.now());
  });
});
