/**
 * Schedule tests cover interval and cron ticks, expired backlog ticks,
 * deactivation, and Date payload delivery.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { parseDuration, queryRuns, scheduleDOName, setTestEnvOverride, type ScheduleState } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active: boolean;
    version?: string;
  }): Promise<ScheduleState>; // or a ScheduleRefusal, when it names another version
  scheduleState(): Promise<ScheduleState>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `sched${++uniq}`;
});

const scheduleStub = (key: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(testEnv, key))) as unknown as ScheduleStub;

async function pollRuns(
  taskId: string,
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
) {
  // Scheduled runs use the run object's clock for indexing. The schedule's
  // virtual-clock offset does not affect `updated_at`. A narrow query window
  // also limits the number of index objects queried.
  const win = { since: Date.now() - 3_600_000, until: Date.now() + 3_600_000 };
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await queryRuns(env.RUNMILL, { env: testEnv, taskId, ...win, limit: 50 });
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`schedule runs never converged: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("schedule DO", () => {
  it("takes a spec that names a Worker version only from the version the object runs", async () => {
    // The object runs v2; code on v1 is the other side of a gradual deployment.
    setTestEnvOverride(testEnv, { CF_VERSION_METADATA: { id: "v2", tag: "", timestamp: "2026-12-01T00:00:00.000Z" } });
    try {
      const s = scheduleStub("versioned");
      const spec = {
        env: testEnv,
        key: "versioned",
        taskId: "tick-log",
        queue: "tick-log",
        everyMs: parseDuration("15m"),
        active: true,
      };
      expect(await s.configureSchedule({ ...spec, version: "v1" })).toEqual({
        refused: true,
        key: "versioned",
        runs: "v2",
      });
      expect((await s.scheduleState()).active).toBe(false);
      expect(await s.configureSchedule({ ...spec, version: "v2" })).toMatchObject({ active: true });
      // v1 cannot switch it off again.
      expect(await s.configureSchedule({ ...spec, active: false, version: "v1" })).toMatchObject({ refused: true });
      expect((await s.scheduleState()).active).toBe(true);
      // A call that names no version is applied, as before.
      expect(await s.configureSchedule({ ...spec, active: false })).toMatchObject({ active: false });
    } finally {
      setTestEnvOverride(testEnv, undefined);
    }
  });

  it("an advance retried after one that deleted the alarm and was cut off still fires the tick", async () => {
    const s = scheduleStub("retried");
    await s.configureSchedule({
      env: testEnv,
      key: "retried",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    // What an advance leaves when its isolate is replaced after it deleted
    // the alarm and before the wake ran: no alarm, and no lost-alarm mark.
    await runInDurableObject(s as unknown as DurableObjectStub, (_i, state) => state.storage.deleteAlarm());
    await s.advanceClock(parseDuration("16m"));
    const rows = await pollRuns("tick-log", (r) => r.some((x) => x.status === "completed"));
    expect(rows.filter((r) => r.status === "completed")).toHaveLength(1);
  });

  it("an interval schedule fires on advance and carries a Date scheduledAt", async () => {
    const s = scheduleStub("heartbeat");
    const state = await s.configureSchedule({
      env: testEnv,
      key: "heartbeat",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    expect(state.active).toBe(true);
    expect(state.nextTick).toBeGreaterThan(Date.now());

    await s.advanceClock(parseDuration("16m"));
    const rows = await pollRuns("tick-log", (r) => r.some((x) => x.status === "completed"));
    expect(rows.filter((r) => r.status === "completed")).toHaveLength(1);
  });

  it("fires only the latest due tick after waking hours late", async () => {
    const s = scheduleStub("laggy");
    await s.configureSchedule({
      env: testEnv,
      key: "laggy",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });

    await s.advanceClock(parseDuration("2h") + 1000); // 8 ticks due
    await pollRuns("tick-log", (r) => r.filter((x) => x.status === "completed").length === 1);

    // Next interval fires normally again.
    await s.advanceClock(parseDuration("15m"));
    await pollRuns("tick-log", (r) => r.filter((x) => x.status === "completed").length === 2);
  });

  it("a cron schedule computes future ticks and fires across a day jump", async () => {
    const s = scheduleStub("nightly");
    const state = await s.configureSchedule({
      env: testEnv,
      key: "nightly",
      taskId: "tick-log",
      queue: "tick-log",
      cron: "0 3 * * *",
      timezone: "UTC",
      active: true,
    });
    expect(new Date(state.nextTick!).getUTCHours()).toBe(3);

    await s.advanceClock(parseDuration("25h"));
    const rows = await pollRuns("tick-log", (r) => r.some((x) => x.status === "completed"));
    expect(rows.filter((r) => r.status === "completed")).toHaveLength(1);
  });

  it("deactivation clears the alarm and stops firing", async () => {
    const s = scheduleStub("paused");
    await s.configureSchedule({
      env: testEnv,
      key: "paused",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    await s.configureSchedule({
      env: testEnv,
      key: "paused",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: false,
    });
    expect((await s.scheduleState()).active).toBe(false);

    await s.advanceClock(parseDuration("1h"));
    await new Promise((r) => setTimeout(r, 100));
    const rows = await queryRuns(env.RUNMILL, {
      env: testEnv,
      taskId: "tick-log",
      since: Date.now() - 3_600_000,
      until: Date.now() + 3_600_000,
    });
    expect(rows).toHaveLength(0);
  });
});

describe("schedule payload", () => {
  it("the task receives scheduledAt as a real Date", async () => {
    const s = scheduleStub("dated");
    await s.configureSchedule({
      env: testEnv,
      key: "dated",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    await s.advanceClock(parseDuration("16m"));
    const rows = await pollRuns("tick-log", (r) => r.some((x) => x.status === "completed"));
    const runId = rows.find((r) => r.status === "completed")!.runId;
    const runStub = env.RUNMILL.get(
      env.RUNMILL.idFromName(`${testEnv}:run:${runId}`)
    ) as unknown as { getState(): Promise<{ output?: string }> };
    const snap = await runStub.getState();
  // `tick-log` calls `scheduledAt.toISOString()`, which requires a Date.
    expect(superjson.parse(snap.output!)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
