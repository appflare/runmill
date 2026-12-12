/**
 * A schedule's alarm under faults: what a tick does when the work it hands
 * off fails, when its cron runs out of runs, and when its stored payload is
 * gone. Whatever happens, the alarm is never abandoned and the schedule never
 * throws from it forever.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alertDOName,
  chaosFaults,
  chaosMethodCounts,
  parseDuration,
  queryRuns,
  scheduleDOName,
  setChaosInjector,
  validateRecurrence,
  type AlertDelivery,
  type ScheduleState,
} from "../src/index";
import { alertDeliveries } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
    RUNMILL_SPILL: DurableObjectNamespace;
    R2_PAYLOADS: R2Bucket;
  }
}

interface ScheduleStub {
  configureSchedule(args: Record<string, unknown>): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  setScheduleActive(args: { active: boolean }): Promise<ScheduleState>;
  deleteSchedule(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
  kickSchedule(args?: { fromHub?: boolean }): Promise<ScheduleState>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `sfault${++uniq}-${crypto.randomUUID().slice(0, 6)}`;
});
afterEach(() => setChaosInjector(testEnv, undefined));

const TASK = "tick-log";
const ns = () => env.RUNMILL_ALERT;
const key = (id: string) => `${TASK}::${id}`;
const scheduleStub = (id: string) => ns().get(ns().idFromName(scheduleDOName(testEnv, key(id)))) as unknown as ScheduleStub;
const hub = () =>
  ns().get(ns().idFromName(alertDOName(testEnv))) as unknown as { advanceClock(ms: number): Promise<void> };
const create = (id: string, extra: Record<string, unknown> = {}) =>
  scheduleStub(id).configureSchedule({
    env: testEnv,
    key: key(id),
    taskId: TASK,
    queue: TASK,
    everyMs: parseDuration("1h"),
    payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
    id,
    ...extra,
  });
const runs = () =>
  queryRuns(ns(), {
    env: testEnv,
    taskId: TASK,
    since: Date.now() - 3_600_000,
    until: Date.now() + 3_600_000,
    limit: 50,
  });
const missed = () =>
  alertDeliveries
    .filter((d) => d.delivery.env === testEnv && d.channel === "ops")
    .map((d) => (d.delivery as AlertDelivery).event)
    .filter((e): e is Extract<AlertDelivery["event"], { type: "schedule.missed" }> => e.type === "schedule.missed");
const alarmOf = (id: string) =>
  runInDurableObject(scheduleStub(id) as unknown as DurableObjectStub, (_i, state) => state.storage.getAlarm());
const registry = () =>
  runInDurableObject(hub() as unknown as DurableObjectStub, async (_i, state) =>
    state.storage.sql.exec(`SELECT key FROM schedule_registry`).toArray().map((r) => String(r.key))
  );

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A seven-field cron for one moment: second, minute, hour, day, month, any weekday, year. */
const oneOff = (at: number) => {
  const d = new Date(at);
  return `0 ${d.getUTCMinutes()} ${d.getUTCHours()} ${d.getUTCDate()} ${d.getUTCMonth() + 1} * ${d.getUTCFullYear()}`;
};

describe("a cron with a year field", () => {
  it("is refused for dynamic and code-defined schedules, pointing at a delayed trigger", async () => {
    const cron = oneOff(Date.now() + parseDuration("2h"));
    expect(() => validateRecurrence({ cron }, { what: "x" })).toThrow(/year field.*trigger the task with a `delay`/);
    await expect(create("once", { everyMs: undefined, cron, timezone: "UTC" })).rejects.toThrow(/year field/);
    const code = ns().get(ns().idFromName(scheduleDOName(testEnv, "code-once"))) as unknown as ScheduleStub;
    await expect(
      code.configureSchedule({ env: testEnv, key: "code-once", taskId: TASK, queue: TASK, cron, active: true })
    ).rejects.toThrow(/year field/);
  });

  it("one stored before that fires its last due tick and stops, without throwing", async () => {
    await create("stored", { everyMs: undefined, cron: "0 0 1 1 *", timezone: "UTC" });
    const s = scheduleStub("stored");
    // As stored by an engine that took the year: due in two hours, then never.
    const at = Math.ceil((Date.now() + parseDuration("2h")) / 60_000) * 60_000;
    await runInDurableObject(s as unknown as DurableObjectStub, async (_i, state) => {
      const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'schedule_spec'`).one();
      const spec = JSON.parse(String(row.value));
      spec.cron = oneOff(at);
      state.storage.sql.exec(`UPDATE _rm_meta SET value = ? WHERE key = 'schedule_spec'`, JSON.stringify(spec));
      // A full schedule keeps its next tick in its own row, a lean one with
      // its last tick in `sched_ticks`.
      state.storage.sql.exec(`UPDATE _rm_meta SET value = ? WHERE key = 'next_tick'`, String(at));
      state.storage.sql.exec(`UPDATE _rm_meta SET value = json_set(value, '$.n', ?) WHERE key = 'sched_ticks'`, at);
    });
    await s.advanceClock(parseDuration("3h"));
    await until(runs, (r) => r.length === 1, "the last run");
    const state = await s.scheduleState();
    expect(state).toMatchObject({ active: false, nextTick: undefined, lastTick: at });
    // Nothing armed for a tick, no lease, and another wake changes nothing.
    await until(registry, (keys) => keys.length === 0, "the lease's removal");
    await s.advanceClock(parseDuration("1d"));
    await s.kickSchedule({ fromHub: true });
    expect((await runs()).length).toBe(1);
  });
});

describe("a tick whose enqueue keeps failing", () => {
  it("keeps its own retry armed, reports once, and fires the latest tick when the queue is back", async () => {
    await create("flaky", { everyMs: parseDuration("1m") });
    const s = scheduleStub("flaky");
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["enqueue"], modes: ["before"], maxFaults: 100_000 });
    // Twenty-five minutes of wakes whose enqueue fails. The platform gives a
    // throwing alarm six retries over about 2.5 minutes and then drops it;
    // every one of these returns and leaves the schedule's own retry armed,
    // a few minutes out at most.
    for (let i = 0; i < 25; i++) {
      await s.advanceClock(parseDuration("1m"));
      const alarm = await alarmOf("flaky");
      expect(alarm, `no alarm after failing wake ${i + 1}`).not.toBeNull();
      expect(alarm! - Date.now()).toBeLessThanOrEqual(parseDuration("5m"));
    }
    // The alarm itself returns too.
    expect(await runDurableObjectAlarm(s as unknown as DurableObjectStub)).toBe(true);
    expect(await alarmOf("flaky")).not.toBeNull();
    expect(await runs()).toEqual([]);
    // Failing past the hub's grace is reported, once.
    const failing = await until(async () => missed(), (m) => m.length === 1, "the failing schedule's report");
    expect(failing[0]!.overdueMs).toBeGreaterThanOrEqual(parseDuration("15m"));
    expect(failing[0]!.missedTicks).toBeGreaterThanOrEqual(15);

    // The queue is back: one run, for the latest due tick, and the ticks that
    // came due meanwhile reported as any late wake reports them.
    setChaosInjector(testEnv, undefined);
    await s.advanceClock(parseDuration("1m"));
    await until(runs, (r) => r.length === 1, "the run for the latest tick");
    const state = await s.scheduleState();
    const all = await until(async () => missed(), (m) => m.length === 2, "the report of the expired ticks");
    expect(all[1]!.missedTicks).toBe(25);
    expect(all[1]!.lastMissedAt).toBe(state.lastTick! - parseDuration("1m"));
    // Back on its ticks, and the failures forgotten.
    const offset = await runInDurableObject(s as unknown as DurableObjectStub, async (_i, st) => ({
      clock: Number(st.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'clock_offset'`).one().value),
      fail: st.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'sched_tick_fail'`).toArray().length,
    }));
    expect(offset.fail).toBe(0);
    expect(await alarmOf("flaky")).toBe(state.nextTick! - offset.clock);
    await s.advanceClock(parseDuration("1m"));
    await until(runs, (r) => r.length === 2, "the next tick");
    expect(missed()).toHaveLength(2);
  });
});

describe("the report of a schedule that keeps failing", () => {
  it("is sent once the hub takes it, after the hub was unreachable when it came due", async () => {
    await create("hubdown", { everyMs: parseDuration("1m") });
    const s = scheduleStub("hubdown");
    const faults = (methods: string[]) =>
      setChaosInjector(testEnv, { seed: 1, rate: 1, methods, modes: ["before"], maxFaults: 100_000 });
    faults(["enqueue", "notifyAlert"]);
    for (let i = 0; i < 20; i++) await s.advanceClock(parseDuration("1m"));
    expect(missed()).toEqual([]);
    // The hub is back; the queue is not.
    faults(["enqueue"]);
    for (let i = 0; i < 10; i++) await s.advanceClock(parseDuration("1m"));
    const failing = await until(async () => missed(), (m) => m.length >= 1, "the failing schedule's report");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
    expect(failing[0]!.scheduleId).toBe(key("hubdown"));
  });

  it("leaves the schedule its retry alarm while the hub call hangs", { timeout: 60_000 }, async () => {
    await create("hubhangs", { everyMs: parseDuration("1m") });
    const s = scheduleStub("hubhangs");
    // Past the grace period with every tick failing and the hub down.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueue", "notifyAlert"],
      modes: ["before"],
      maxFaults: 100_000,
    });
    for (let i = 0; i < 16; i++) await s.advanceClock(parseDuration("1m"));
    expect(missed()).toEqual([]);
    // Now the tick fails again and the report's call hangs for two seconds.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueue", "notifyAlert"],
      modes: ["timeout"],
      delayMs: 2_000,
      maxFaults: 100_000,
    });
    const advance = s.advanceClock(parseDuration("1m"));
    await until(
      async () => chaosFaults(testEnv).some((f) => f.method === "notifyAlert"),
      Boolean,
      "the report's call"
    );
    await new Promise((r) => setTimeout(r, 300));
    // The wake took the alarm when it began; the tick's retry is armed again
    // before the hub is called.
    expect(await alarmOf("hubhangs")).not.toBeNull();
    await advance;
  });

  it("is sent once when the hub takes it and its answer is lost", async () => {
    await create("lostreply", { everyMs: parseDuration("1m") });
    const s = scheduleStub("lostreply");
    // Every tick's enqueue and every report land, and their answers are lost,
    // so the schedule sends the report again on each retry.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueue", "notifyAlert"],
      modes: ["after"],
      maxFaults: 100_000,
    });
    for (let i = 0; i < 30; i++) await s.advanceClock(parseDuration("1m"));
    await until(async () => missed(), (m) => m.length >= 1, "the failing schedule's report");
    await new Promise((r) => setTimeout(r, 200));
    expect(chaosMethodCounts(testEnv)["alert.notifyAlert"]).toBeGreaterThan(1);
    expect(missed()).toHaveLength(1);
  });
});

describe("a schedule whose payload copy in R2 is gone", () => {
  const spillNs = () => env.RUNMILL_SPILL;
  const sp = (id: string) =>
    spillNs().get(spillNs().idFromName(scheduleDOName(testEnv, key(id)))) as unknown as ScheduleStub & {
      updateSchedule(args: Record<string, unknown>): Promise<ScheduleState & { payloadMissing?: boolean }>;
    };
  const big = (fill: string) => superjson.stringify({ blob: fill.repeat(2_000) });
  const copies = async () =>
    (await env.R2_PAYLOADS.list({ prefix: `runmill/spill/${testEnv}/schedules/` })).objects.map((o) => o.key);
  const spillRuns = () =>
    queryRuns(spillNs(), {
      env: testEnv,
      taskId: TASK,
      since: Date.now() - 3_600_000,
      until: Date.now() + 7_200_000,
      limit: 50,
    });
  const createBig = (id: string, payloadJson: string) =>
    sp(id).configureSchedule({
      env: testEnv,
      key: key(id),
      taskId: TASK,
      queue: TASK,
      everyMs: parseDuration("1h"),
      payloadJson,
      id,
    });

  it("still answers, pauses, resumes and ticks without throwing, reports once, and an update repairs it", async () => {
    await createBig("lost", big("a"));
    const [copy] = await copies();
    await env.R2_PAYLOADS.delete(copy!);
    // A fresh instance, so no copy is cached in memory.
    await runInDurableObject(sp("lost") as unknown as DurableObjectStub, async (_i, state) => state.abort("reset")).catch(
      () => undefined
    );
    // The first call after the reset may land on the dropped instance.
    let read: ScheduleState & { payloadMissing?: boolean };
    for (let i = 0; ; i++) {
      try {
        read = await sp("lost").scheduleState();
        break;
      } catch (err) {
        if (i >= 5 || !String(err).includes("reset")) throw err;
      }
    }
    const s = sp("lost");
    expect(read).toMatchObject({ active: true, payloadMissing: true, payloadJson: undefined });
    expect(await s.setScheduleActive({ active: false })).toMatchObject({ active: false, payloadMissing: true });
    expect(await s.setScheduleActive({ active: true })).toMatchObject({ active: true, payloadMissing: true });
    // Two ticks: no run without its payload, and one report.
    await s.advanceClock(parseDuration("61m"));
    await s.advanceClock(parseDuration("60m"));
    await new Promise((r) => setTimeout(r, 300));
    expect(await spillRuns()).toEqual([]);
    expect(missed()).toHaveLength(1);
    expect(missed()[0]).toMatchObject({ scheduleId: key("lost"), reason: "payload-missing", missedTicks: 1 });
    expect(
      await runInDurableObject(s as unknown as DurableObjectStub, (_i, state) => state.storage.getAlarm())
    ).not.toBeNull();
    // An update with a payload repairs it, and the next tick fires with it.
    const second = big("b");
    const repaired = await s.updateSchedule({ env: testEnv, key: key("lost"), changes: { payloadJson: second } });
    expect(repaired.payloadMissing).toBeUndefined();
    expect(repaired.payloadJson).toBe(second);
    await s.advanceClock(parseDuration("60m"));
    await until(spillRuns, (r) => r.length === 1, "the run once the payload is back");
    expect(missed()).toHaveLength(1);
    // Deleting it works too, and leaves no copy.
    expect(await s.deleteSchedule()).toBe(true);
    await until(copies, (keys) => keys.length === 0, "the copy's removal");
  });

  it("is reported on a later tick when the hub could not be reached on the first", async () => {
    await createBig("lost-hub", big("a"));
    const [copy] = await copies();
    await env.R2_PAYLOADS.delete(copy!);
    await runInDurableObject(sp("lost-hub") as unknown as DurableObjectStub, async (_i, state) => state.abort("reset")).catch(
      () => undefined
    );
    const s = sp("lost-hub");
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["notifyAlert"], modes: ["before"], maxFaults: 100_000 });
    for (let i = 0; ; i++) {
      try {
        await s.advanceClock(parseDuration("61m"));
        break;
      } catch (err) {
        if (i >= 5 || !String(err).includes("reset")) throw err;
      }
    }
    expect(missed()).toEqual([]);
    setChaosInjector(testEnv, undefined);
    await s.advanceClock(parseDuration("60m"));
    await s.advanceClock(parseDuration("60m"));
    await new Promise((r) => setTimeout(r, 300));
    expect(missed()).toHaveLength(1);
    expect(missed()[0]).toMatchObject({ scheduleId: key("lost-hub"), reason: "payload-missing" });
  });

  it("is reported once on a schedule slower than hourly whose first report's answer was lost", async () => {
    await sp("lost-slow").configureSchedule({
      env: testEnv,
      key: key("lost-slow"),
      taskId: TASK,
      queue: TASK,
      everyMs: parseDuration("3h"),
      payloadJson: big("a"),
      id: "lost-slow",
    });
    const [copy] = await copies();
    await env.R2_PAYLOADS.delete(copy!);
    await runInDurableObject(sp("lost-slow") as unknown as DurableObjectStub, async (_i, state) =>
      state.abort("reset")
    ).catch(() => undefined);
    const s = sp("lost-slow");
    // The report lands at the hub, and its answer is lost.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["notifyAlert"], modes: ["after"], maxFaults: 1 });
    for (let i = 0; ; i++) {
      try {
        await s.advanceClock(parseDuration("181m"));
        break;
      } catch (err) {
        if (i >= 5 || !String(err).includes("reset")) throw err;
      }
    }
    await until(async () => missed(), (m) => m.length >= 1, "the first report");
    setChaosInjector(testEnv, undefined);
    // The next tick is three hours on; the hub's alarm runs meanwhile.
    const spillHub = spillNs().get(spillNs().idFromName(alertDOName(testEnv))) as unknown as {
      advanceClock(ms: number): Promise<void>;
    };
    await spillHub.advanceClock(parseDuration("180m"));
    await s.advanceClock(parseDuration("180m"));
    await new Promise((r) => setTimeout(r, 300));
    expect(missed()).toHaveLength(1);
  });

  it("a copy whose delete failed is deleted later, from what the schedule owes", async () => {
    await createBig("orphan", big("a"));
    const [first] = await copies();
    const s = sp("orphan");
    // R2 refuses deletes while the payload is replaced.
    await runInDurableObject(s as unknown as DurableObjectStub, async (instance) => {
      const bucket = (instance as unknown as { env: { R2_PAYLOADS: R2Bucket & { __del?: unknown } } }).env.R2_PAYLOADS;
      bucket.__del = bucket.delete;
      bucket.delete = async () => {
        throw new Error("R2 unavailable");
      };
    });
    await createBig("orphan", big("b"));
    await new Promise((r) => setTimeout(r, 200));
    expect((await copies()).includes(first!)).toBe(true);
    await runInDurableObject(s as unknown as DurableObjectStub, async (instance) => {
      const bucket = (instance as unknown as { env: { R2_PAYLOADS: R2Bucket & { __del?: R2Bucket["delete"] } } }).env.R2_PAYLOADS;
      bucket.delete = bucket.__del!;
    });
    // The schedule's own alarm finishes it.
    await runDurableObjectAlarm(s as unknown as DurableObjectStub);
    await until(copies, (keys) => keys.length === 1 && keys[0] !== first, "the orphan's removal");
  });
});
