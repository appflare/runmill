/**
 * Dynamic schedules through the SDK: the `id` / `externalId` split and the
 * loud failure of the old call shape, create and update, owner directories,
 * listing by owner, by task and everything with a stable cursor, pause and
 * resume, `ctx.schedule` on every kind of scheduled run, tags and a
 * concurrency key on the runs a schedule creates, the interval floor, and the
 * HTTP routes and client.
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "../src/client/index";
import { configureSdk, sdkConfig } from "../src/config";
import { createRunmill } from "../src/runmill";
import {
  EngineError,
  MAX_INLINE_BYTES,
  PayloadTooLargeError,
  scheduleDOName,
  validateRecurrence,
  type ScheduleState,
} from "@runmill/engine";
import { runs, ScheduleNotFoundError, schedules, type DynamicSchedule } from "../src/index";
import {
  appControl,
  appEcho,
  appHandler,
  heartbeat,
  heartbeatSchedules,
  schedEcho,
  schedEchoSeen,
  schedStrict,
  sendDigest,
} from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

interface ClockStub {
  advanceClock(ms: number): Promise<void>;
  scheduleState(): Promise<ScheduleState>;
  configureSchedule(args: Record<string, unknown>): Promise<ScheduleState>;
}

/** A fresh environment per test, because listings are environment-wide. */
const freshVars = () => {
  const name = `dyn-${crypto.randomUUID().slice(0, 8)}`;
  return {
    name,
    vars: { ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: name } as Record<string, unknown>,
  };
};
const scheduleObj = (envName: string, key: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(envName, key))) as unknown as ClockStub;

async function until<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const seenFor = (userId: string) =>
  [...schedEchoSeen.entries()]
    .filter(([, v]) => (v.payload as { userId: string }).userId === userId)
    .map(([runId, v]) => ({ runId, ...v }));

const ids = (rows: DynamicSchedule[]) => rows.map((r) => `${r.taskId}/${r.id}`);

describe("create, update and the owner directories", () => {
  it("creates with upsert semantics and returns what get returns", async () => {
    const { vars } = freshVars();
    const created = await schedules.create(sendDigest, {
      id: "digest-1",
      externalId: "user-1",
      cron: "0 8 * * *",
      timezone: "Europe/Paris",
      payload: { userId: "u1" },
      tags: ["digest"],
      env: vars,
    });
    expect(created).toMatchObject({
      id: "digest-1",
      taskId: "send-digest",
      externalId: "user-1",
      active: true,
      cron: "0 8 * * *",
      timezone: "Europe/Paris",
      payload: { userId: "u1" },
      tags: ["digest"],
    });
    expect(created.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(created.createdAt).toBeInstanceOf(Date);

    const updated = await schedules.create(sendDigest, {
      id: "digest-1",
      externalId: "user-1",
      every: "30m",
      payload: { userId: "u1b" },
      env: vars,
    });
    expect(updated.everyMs).toBe(30 * 60_000);
    expect(updated.cron).toBeUndefined();
    expect(updated.createdAt.getTime()).toBe(created.createdAt.getTime());
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
    expect(await schedules.get(sendDigest, { id: "digest-1", env: vars })).toEqual(updated);
  });

  it("moves between owner directories when externalId changes, and leaves when it is cleared", async () => {
    const { vars } = freshVars();
    const make = (externalId?: string) =>
      schedules.create(sendDigest, { id: "s", externalId, every: "1h", payload: { userId: "x" }, env: vars });
    await make("alice");
    expect(ids((await schedules.list({ externalId: "alice", env: vars })).schedules)).toEqual(["send-digest/s"]);
    await make("bob");
    expect((await schedules.list({ externalId: "alice", env: vars })).schedules).toEqual([]);
    expect(ids((await schedules.list({ externalId: "bob", env: vars })).schedules)).toEqual(["send-digest/s"]);
    await make();
    expect((await schedules.list({ externalId: "bob", env: vars })).schedules).toEqual([]);
    const [row] = (await schedules.list({ env: vars })).schedules;
    expect(row).toMatchObject({ id: "s", externalId: undefined });
  });

  it("delete removes it from get and from every listing", async () => {
    const { vars } = freshVars();
    await schedules.create(sendDigest, { id: "d", externalId: "o", every: "1h", payload: { userId: "d" }, env: vars });
    expect(await schedules.delete(sendDigest, { id: "d", env: vars })).toBe(true);
    expect(await schedules.get(sendDigest, { id: "d", env: vars })).toBeUndefined();
    expect((await schedules.list({ externalId: "o", env: vars })).schedules).toEqual([]);
    expect((await schedules.list({ env: vars })).schedules).toEqual([]);
    expect(await schedules.delete(sendDigest, { id: "d", env: vars })).toBe(false);
    expect(await schedules.delete("send-digest", { id: "ghost", env: vars })).toBe(false);
  });

  it("requires exactly one of cron or every, and checks the payload against the task schema", async () => {
    const { vars } = freshVars();
    await expect(
      schedules.create(sendDigest, { id: "x", payload: { userId: "x" }, env: vars })
    ).rejects.toThrow(/exactly one/);
    await expect(
      schedules.create(sendDigest, { id: "x", cron: "0 8 * * *", every: "5m", payload: { userId: "x" }, env: vars })
    ).rejects.toThrow(/exactly one/);
    await expect(
      schedules.create(schedStrict, { id: "x", every: "1h", payload: { userId: "" }, env: vars })
    ).rejects.toThrow(/sched-strict/);
    expect(await schedules.get(schedStrict, { id: "x", env: vars })).toBeUndefined();
  });

  it("refuses tags and a concurrency key a trigger would refuse", async () => {
    const { vars } = freshVars();
    await expect(
      schedules.create(schedEcho, { id: "t", every: "1h", payload: { userId: "t" }, tags: [""], env: vars })
    ).rejects.toThrow(/invalid tag/);
    await expect(
      schedules.create(schedEcho, {
        id: "t",
        every: "1h",
        payload: { userId: "t" },
        concurrencyKey: "x".repeat(200),
        env: vars,
      })
    ).rejects.toThrow(/invalid concurrencyKey/);
  });
});

describe("listing", () => {
  it("pages one owner's schedules across tasks", async () => {
    const { vars } = freshVars();
    for (let i = 0; i < 5; i++) {
      await schedules.create(sendDigest, { id: `d${i}`, externalId: "ann", every: "1h", payload: { userId: "a" }, env: vars });
      await schedules.create(schedEcho, { id: `e${i}`, externalId: "ann", every: "1h", payload: { userId: "a" }, env: vars });
    }
    await schedules.create(sendDigest, { id: "other", externalId: "ben", every: "1h", payload: { userId: "b" }, env: vars });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await schedules.list({ externalId: "ann", limit: 3, cursor, env: vars });
      expect(page.schedules.length).toBeLessThanOrEqual(3);
      seen.push(...ids(page.schedules));
      cursor = page.cursor;
    } while (cursor);
    expect(seen).toEqual([
      ...[0, 1, 2, 3, 4].map((i) => `sched-echo/e${i}`),
      ...[0, 1, 2, 3, 4].map((i) => `send-digest/d${i}`),
    ]);
    const onlyEcho = await schedules.list({ externalId: "ann", task: "sched-echo", env: vars });
    expect(ids(onlyEcho.schedules)).toEqual([0, 1, 2, 3, 4].map((i) => `sched-echo/e${i}`));
    expect(onlyEcho.cursor).toBeUndefined();
  });

  it("pages everything across shards in key order with a cursor that holds while rows are added", async () => {
    const { vars } = freshVars();
    const make = (task: typeof sendDigest | typeof schedEcho, id: string) =>
      schedules.create(task, { id, every: "1h", payload: { userId: id }, env: vars });
    const initial: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = `m${String(i * 2).padStart(2, "0")}`;
      await make(sendDigest, id);
      await make(schedEcho, id);
      initial.push(`send-digest/${id}`, `sched-echo/${id}`);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    const added: string[] = [];
    do {
      const page = await schedules.list({ limit: 5, cursor, env: vars });
      seen.push(...ids(page.schedules));
      cursor = page.cursor;
      pages += 1;
      if (pages === 2) {
        // One row before the cursor's position and one after it. Only the
        // one after can appear, and nothing already returned comes back.
        await make(schedEcho, "a-before");
        await make(sendDigest, "m99");
        added.push("send-digest/m99");
      }
    } while (cursor);
    const expected = [...initial, ...added].sort((a, b) => {
      const [ta, ia] = a.split("/") as [string, string];
      const [tb, ib] = b.split("/") as [string, string];
      return ta === tb ? (ia < ib ? -1 : 1) : ta < tb ? -1 : 1;
    });
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain("sched-echo/a-before");

    const echo = await schedules.list({ task: schedEcho, limit: 100, env: vars });
    expect(echo.schedules.every((r) => r.taskId === "sched-echo")).toBe(true);
    expect(echo.schedules).toHaveLength(13);
  });

  it("rejects a cursor it did not make and a limit out of range", async () => {
    const { vars } = freshVars();
    await expect(schedules.list({ cursor: "nope", env: vars })).rejects.toThrow(/cursor/);
    await expect(schedules.list({ limit: 0, env: vars })).rejects.toThrow(/limit/);
    await expect(schedules.list({ limit: 501, env: vars })).rejects.toThrow(/limit/);
  });
});

describe("pause and resume", () => {
  it("fires nothing while paused and restarts from now", async () => {
    const { name, vars } = freshVars();
    await schedules.create(schedEcho, { id: "p", every: "1h", payload: { userId: `${name}-p` }, env: vars });
    const paused = await schedules.pause(schedEcho, { id: "p", env: vars });
    expect(paused).toMatchObject({ active: false, nextRunAt: undefined });
    expect((await schedules.list({ env: vars })).schedules[0]).toMatchObject({ active: false, nextRunAt: undefined });
    const obj = scheduleObj(name, "sched-echo::p");
    await obj.advanceClock(3 * 3_600_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(seenFor(`${name}-p`)).toEqual([]);

    // A create leaves it paused; only `active` changes that.
    expect(
      (await schedules.create(schedEcho, { id: "p", every: "1h", payload: { userId: `${name}-p` }, env: vars })).active
    ).toBe(false);
    const resumed = await schedules.resume(schedEcho, { id: "p", env: vars });
    expect(resumed?.active).toBe(true);
    // An hour from the resume, in the schedule's own clock.
    expect(resumed!.nextRunAt!.getTime()).toBe(resumed!.updatedAt.getTime() + 3_600_000);
    await obj.advanceClock(3_600_000 + 1000);
    const [run] = await until(() => seenFor(`${name}-p`), (s) => s.length === 1, "the tick after resume");
    expect(run!.schedule?.scheduledAt.getTime()).toBe(resumed!.nextRunAt!.getTime());
    expect(await schedules.pause(schedEcho, { id: "missing", env: vars })).toBeUndefined();
    // The detail names the tick by when it was scheduled for.
    const after = await schedules.get(schedEcho, { id: "p", env: vars });
    expect(after!.lastScheduledAt!.getTime()).toBe(run!.schedule!.scheduledAt.getTime());
    expect(after).not.toHaveProperty("lastRunAt");
  });

  it("creates a schedule paused when active is false", async () => {
    const { vars } = freshVars();
    const created = await schedules.create(schedEcho, {
      id: "off",
      every: "1h",
      payload: { userId: "off" },
      active: false,
      env: vars,
    });
    expect(created).toMatchObject({ active: false, nextRunAt: undefined });
  });
});

describe("ctx.schedule", () => {
  it("reports the tick and the one before it on a dynamic schedule, and a replay keeps them", async () => {
    const { name, vars } = freshVars();
    const userId = `${name}-c`;
    await schedules.create(schedEcho, {
      id: "c",
      externalId: "owner-c",
      every: "1h",
      timezone: "Europe/Paris",
      payload: { userId },
      tags: ["nightly", "user:c"],
      concurrencyKey: "owner-c",
      env: vars,
    });
    const obj = scheduleObj(name, "sched-echo::c");
    await obj.advanceClock(3_600_000 + 1000);
    const [first] = await until(() => seenFor(userId), (s) => s.length === 1, "the first tick");
    expect(first!.payload).toEqual({ userId });
    expect(first!.schedule).toMatchObject({ id: "c", externalId: "owner-c", timezone: "Europe/Paris" });
    expect(first!.schedule!.scheduledAt).toBeInstanceOf(Date);
    expect(first!.schedule!.lastScheduledAt).toBeUndefined();
    expect(first!.tags).toEqual(["nightly", "user:c"]);
    expect(first!.concurrencyKey).toBe("owner-c");

    await obj.advanceClock(3_600_000);
    const both = await until(() => seenFor(userId), (s) => s.length === 2, "the second tick");
    const second = both.find((s) => s.runId !== first!.runId)!;
    expect(second.schedule!.lastScheduledAt!.getTime()).toBe(first!.schedule!.scheduledAt.getTime());
    expect(second.schedule!.scheduledAt.getTime()).toBe(first!.schedule!.scheduledAt.getTime() + 3_600_000);

    // The run's own record carries the lane and the schedule's tags.
    const snapshot = await runs.get(first!.runId as never, { env: vars });
    expect(snapshot?.tags).toEqual(["nightly", "user:c"]);
    expect(snapshot?.concurrencyKey).toBe("owner-c");

    const replay = await runs.replay(first!.runId as never, { env: vars });
    const replayed = await until(
      () => schedEchoSeen.get(replay!.runId),
      (v) => v !== undefined,
      "the replay"
    );
    expect(replayed!.schedule).toEqual(first!.schedule);
  });

  it("reports the tick on a code-defined schedule, whose payload stays { scheduledAt }", async () => {
    const { name, vars } = freshVars();
    await heartbeat.reconcile(vars);
    const obj = scheduleObj(name, "heartbeat");
    await obj.advanceClock(15 * 60_000 + 1000);
    await obj.advanceClock(15 * 60_000);
    const listRuns = () => runs.list({ env: vars, task: "heartbeat", since: "2h", limit: 10 }).then((p) => p.runs);
    const rows = await until(
      listRuns,
      (r) => r.filter((x) => x.status === "completed").length === 2,
      "two heartbeat runs"
    );
    const infos = rows.map((r) => heartbeatSchedules.get(r.runId)!).sort(
      (a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime()
    );
    expect(infos[0]).toMatchObject({ id: "heartbeat", externalId: undefined });
    expect(infos[0]!.lastScheduledAt).toBeUndefined();
    expect(infos[1]!.lastScheduledAt!.getTime()).toBe(infos[0]!.scheduledAt.getTime());
    // The payload is unchanged: the run's output is the tick it was given.
    const snap = await runs.get(rows[0]!.runId, { env: vars });
    expect(typeof snap?.payloadJson).toBe("string");
  });

  it("lists a dynamic schedule's runs by its task and id, and refuses a filter that cannot match", async () => {
    const { name, vars } = freshVars();
    const userId = `${name}-f`;
    const created = await schedules.create(schedEcho, { id: "f", every: "1h", payload: { userId }, env: vars });
    expect(created.key).toBe("sched-echo::f");
    await scheduleObj(name, "sched-echo::f").advanceClock(3_600_000 + 1000);
    const [seen] = await until(() => seenFor(userId), (s) => s.length === 1, "the tick");
    // The run's context carries the key the filter takes.
    expect(seen!.schedule!.key).toBe("sched-echo::f");
    const byTaskAndId = async () =>
      (await runs.list({ env: vars, since: "2h", schedule: { task: schedEcho, id: "f" } })).runs;
    const rows = await until(byTaskAndId, (r) => r.length === 1, "the run listed by schedule");
    expect(rows[0]!.runId).toBe(seen!.runId);
    expect(
      (await runs.list({ env: vars, since: "2h", schedule: { task: "sched-echo", id: "f" } })).runs.map((r) => r.runId)
    ).toEqual([seen!.runId]);
    expect(
      (await runs.list({ env: vars, since: "2h", scheduleKey: seen!.schedule!.key })).runs.map((r) => r.runId)
    ).toEqual([seen!.runId]);

    // A schedule's runs are its task's runs, so a key for another task, or a
    // bare dynamic id beside its task, can never match: refused, not empty.
    await expect(
      runs.list({ env: vars, task: "sched-echo", scheduleKey: "f" })
    ).rejects.toThrow(/schedule: \{ task, id \}/);
    await expect(
      runs.list({ env: vars, task: "heartbeat", schedule: { task: "sched-echo", id: "f" } })
    ).rejects.toThrow(EngineError);
    await expect(
      runs.list({ env: vars, scheduleKey: "sched-echo::f", schedule: { task: "sched-echo", id: "f" } })
    ).rejects.toThrow(EngineError);
    await expect(runs.list({ env: vars, schedule: { task: "sched-echo", id: "" } })).rejects.toThrow(
      EngineError
    );
  });

  it("keeps a code-defined schedule's id as its key", async () => {
    const { name, vars } = freshVars();
    await heartbeat.reconcile(vars);
    await scheduleObj(name, "heartbeat").advanceClock(15 * 60_000 + 1000);
    const rows = await until(
      async () => (await runs.list({ env: vars, since: "2h", scheduleKey: "heartbeat", task: "heartbeat" })).runs,
      (r) => r.length === 1,
      "the heartbeat run listed by its schedule"
    );
    expect(heartbeatSchedules.get(rows[0]!.runId)?.key).toBe("heartbeat");
  });

  it("is undefined on a triggered run", async () => {
    const { vars } = freshVars();
    const handle = await schedEcho.trigger({ userId: "triggered" }, { env: vars });
    await handle.result({ timeoutMs: 20_000 });
    expect(schedEchoSeen.get(handle.runId)?.schedule).toBeUndefined();
  });

  it("reaches a task served by an app", async () => {
    appControl.env = env;
    // The default environment, where the app is registered.
    const registered = await SELF.fetch("https://app/admin/runmill/api/apps", {
      method: "PUT",
      headers: { Authorization: "Bearer rm_test_key" },
      body: JSON.stringify({ manifest: appHandler.manifest(), bypassSecret: "byp" }),
    });
    expect(registered.status).toBe(200);
    const id = `app-${crypto.randomUUID().slice(0, 6)}`;
    await schedules.create(appEcho, { id, externalId: "app-owner", every: "1h", payload: { text: id }, env });
    await scheduleObj((env as unknown as { RUNMILL_ENV: string }).RUNMILL_ENV, `app-echo::${id}`).advanceClock(
      3_600_000 + 1000
    );
    const info = await until(
      () => [...appControl.schedules.values()].find((s) => s?.id === id),
      (v) => v !== undefined,
      "the app pass"
    );
    expect(info).toMatchObject({ id, externalId: "app-owner" });
    expect(info!.scheduledAt).toBeInstanceOf(Date);
    await schedules.delete(appEcho, { id, env });
  });
});

describe("the interval floor", () => {
  const saved = sdkConfig().scheduleMinIntervalMs;
  afterEach(() => configureSdk({ scheduleMinIntervalMs: saved }));

  it("refuses an every below one minute by default", async () => {
    const { vars } = freshVars();
    await expect(
      schedules.create(schedEcho, { id: "fast", every: "30s", payload: { userId: "f" }, env: vars })
    ).rejects.toThrow(/at least 60000 ms/);
    await schedules.create(schedEcho, { id: "cron", cron: "* * * * *", payload: { userId: "f" }, env: vars });
  });

  it("holds a cron to the same floor: a seconds field may not fire more than once a minute", async () => {
    const { vars } = freshVars();
    const create = (id: string, cron: string) =>
      schedules.create(schedEcho, { id, cron, payload: { userId: "f" }, env: vars });
    for (const cron of ["* * * * * *", "*/30 * * * * *", "0,1 * * * * *"]) {
      const err = await create("secs", cron).catch((e: unknown) => e);
      expect(err, cron).toBeInstanceOf(EngineError);
      expect((err as Error).message, cron).toMatch(/closer than the 60000 ms floor/);
    }
    expect(await schedules.get(schedEcho, { id: "secs", env: vars })).toBeUndefined();
    // One second of each minute is a minute apart.
    expect((await create("one-a-minute", "30 * * * * *")).cron).toBe("30 * * * * *");
  });

  it("holds a cron to a floor the instance raised or lowered", async () => {
    const { vars } = freshVars();
    const create = (id: string, cron: string) =>
      schedules.create(schedEcho, { id, cron, payload: { userId: "f" }, env: vars });
    configureSdk({ scheduleMinIntervalMs: 5 * 60_000 });
    await expect(create("two", "*/2 * * * *")).rejects.toThrow(/fires 120000 ms apart/);
    await expect(create("twice", "0,1 9 * * *")).rejects.toThrow(/fires 60000 ms apart/);
    await create("five", "*/5 * * * *");
    configureSdk({ scheduleMinIntervalMs: 5_000 });
    await expect(create("secs", "*/2 * * * * *")).rejects.toThrow(/fires 2000 ms apart/);
    await expect(create("uneven", "0,10,20,30,40,43 * * * * *")).rejects.toThrow(/fires 3000 ms apart/);
    await create("five-secs", "*/5 * * * * *");
  });

  it("judges a cron's gaps on its own clock, so the answer does not depend on the date", async () => {
    const { vars } = freshVars();
    configureSdk({ scheduleMinIntervalMs: 86_400_000 });
    const create = (id: string, cron: string, timezone?: string) =>
      schedules.create(schedEcho, { id, cron, timezone, payload: { userId: "f" }, env: vars });
    // A spring-forward day is 23 hours long, but a daily cron is a day apart
    // on its own clock, every day of the year.
    expect((await create("daily-ny", "0 0 * * *", "America/New_York")).cron).toBe("0 0 * * *");
    expect((await create("daily-lon", "30 1 * * *", "Europe/London")).cron).toBe("30 1 * * *");
    await expect(create("twice", "0 0,12 * * *", "America/New_York")).rejects.toThrow(/43200000 ms apart/);
    // Asked in December, the next hundred runs take in a spring-forward day,
    // which measured in elapsed time is 23 hours.
    expect(() =>
      validateRecurrence({ cron: "0 0 * * *", timezone: "America/New_York" }, { what: "x", minIntervalMs: 86_400_000 })
    ).not.toThrow();
  });

  it("is held by the schedule object too, at the instance's floor, for dynamic schedules", async () => {
    const { name } = freshVars();
    const obj = scheduleObj(name, "sched-echo::direct-floor");
    const args = { env: name, key: "sched-echo::direct-floor", taskId: "sched-echo", queue: "sched-echo", id: "direct-floor", payloadJson: "{}" };
    await expect(obj.configureSchedule({ ...args, everyMs: 1_000 })).rejects.toThrow(/at least 60000 ms/);
    await expect(obj.configureSchedule({ ...args, cron: "*/10 * * * * *" })).rejects.toThrow(/closer than the 60000 ms floor/);
    await obj.configureSchedule({ ...args, everyMs: 60_000 });
    // An update that leaves the recurrence alone is not held to a floor raised since.
    configureSdk({ scheduleMinIntervalMs: 5 * 60_000 });
    const stub = obj as unknown as { updateSchedule(a: Record<string, unknown>): Promise<ScheduleState> };
    expect((await stub.updateSchedule({ env: name, key: args.key, changes: { tags: ["t"] } })).tags).toEqual(["t"]);
    await expect(stub.updateSchedule({ env: name, key: args.key, changes: { everyMs: 120_000 } })).rejects.toThrow(
      /at least 300000 ms/
    );
  });

  it("leaves schedules defined in code unrestricted", async () => {
    const { name } = freshVars();
    const state = await scheduleObj(name, "every-second").configureSchedule({
      env: name,
      key: "every-second",
      taskId: "sched-echo",
      queue: "sched-echo",
      cron: "* * * * * *",
      active: true,
    });
    expect(state.nextTick! - Date.now()).toBeLessThanOrEqual(1_000);
  });

  it("follows the instance's setting", async () => {
    const { vars } = freshVars();
    configureSdk({ scheduleMinIntervalMs: 5_000 });
    await schedules.create(schedEcho, { id: "fast", every: "5s", payload: { userId: "f" }, env: vars });
    await expect(
      schedules.create(schedEcho, { id: "faster", every: "4s", payload: { userId: "f" }, env: vars })
    ).rejects.toThrow(/at least 5000 ms/);
  });

  it("cannot be configured below one second", () => {
    expect(() => createRunmill({ tasks: [], schedules: { minInterval: "500ms" } })).toThrow(
      /at least 1000 ms/
    );
    expect(() => createRunmill({ tasks: [], schedules: { minInterval: "soon" as never } })).toThrow(
      /minInterval/
    );
  });
});

describe("every, as a caller passes it back", () => {
  it.each([
    ["1h", "1h", 3_600_000],
    ["90 seconds", "90s", 90_000],
    [5_400_000, "90m", 5_400_000],
    ["2 days", "2d", 172_800_000],
    [61_500, "61500ms", 61_500],
  ] as const)("%s reads back as %s", async (input, every, everyMs) => {
    const { vars } = freshVars();
    const created = await schedules.create(schedEcho, { id: "e", every: input, payload: { userId: "e" }, env: vars });
    expect([created.every, created.everyMs]).toEqual([every, everyMs]);
    const [row] = (await schedules.list({ env: vars })).schedules;
    expect(row!.every).toBe(every);
    // Passed back in, it is the same schedule: the next tick does not move.
    const again = await schedules.create(schedEcho, { id: "e", every: created.every, payload: { userId: "e" }, env: vars });
    expect(again.nextRunAt!.getTime()).toBe(created.nextRunAt!.getTime());
  });

  it("a cron schedule has none", async () => {
    const { vars } = freshVars();
    const created = await schedules.create(schedEcho, { id: "c", cron: "0 9 * * *", payload: { userId: "c" }, env: vars });
    expect(created.every).toBeUndefined();
  });
});

describe("update", () => {
  it("changes the fields given and keeps the rest, the next tick included", async () => {
    const { vars } = freshVars();
    const created = await schedules.create(schedEcho, {
      id: "u",
      externalId: "owner",
      every: "1h",
      payload: { userId: "u" },
      tags: ["a"],
      concurrencyKey: "lane",
      env: vars,
    });
    const tagged = await schedules.update(schedEcho, { id: "u", tags: ["b"], env: vars });
    expect(tagged).toMatchObject({ externalId: "owner", every: "1h", tags: ["b"], concurrencyKey: "lane", payload: { userId: "u" } });
    expect(tagged.nextRunAt!.getTime()).toBe(created.nextRunAt!.getTime());

    const cleared = await schedules.update(schedEcho, { id: "u", externalId: null, concurrencyKey: null, env: vars });
    expect(cleared.externalId).toBeUndefined();
    expect(cleared.concurrencyKey).toBeUndefined();
    expect((await schedules.list({ externalId: "owner", env: vars })).schedules).toEqual([]);

    // A new recurrence replaces the old one, whichever kind, and restarts it.
    const cron = await schedules.update(schedEcho, { id: "u", cron: "0 9 * * *", env: vars });
    expect([cron.cron, cron.every]).toEqual(["0 9 * * *", undefined]);
    const paused = await schedules.update(schedEcho, { id: "u", active: false, env: vars });
    expect(paused.active).toBe(false);
    expect((await schedules.update(schedEcho, { id: "u", payload: { userId: "v" }, env: vars })).active).toBe(false);
    expect((await schedules.get(schedEcho, { id: "u", env: vars }))!.payload).toEqual({ userId: "v" });
  });

  it("keeps the payload when the change spells it out as undefined, and sets one to null when asked", async () => {
    const { vars } = freshVars();
    await schedules.create(schedEcho, { id: "keep", every: "1h", payload: { userId: "k" }, env: vars });
    const kept = await schedules.update(schedEcho, { id: "keep", payload: undefined, tags: ["t"], env: vars });
    expect(kept.payload).toEqual({ userId: "k" });
    expect((await schedules.get(schedEcho, { id: "keep", env: vars }))!.payload).toEqual({ userId: "k" });
    // null is a payload like any other: the task receives null.
    const nulled = await schedules.update(schedEcho, { id: "keep", payload: null as never, env: vars });
    expect(nulled.payload).toBeNull();
  });

  it("two updates of different fields at once both land", async () => {
    const { vars } = freshVars();
    await schedules.create(schedEcho, { id: "both", every: "1h", payload: { userId: "x" }, env: vars });
    await Promise.all([
      schedules.update(schedEcho, { id: "both", tags: ["t"], env: vars }),
      schedules.update(schedEcho, { id: "both", externalId: "o", env: vars }),
      schedules.update(schedEcho, { id: "both", payload: { userId: "y" }, env: vars }),
    ]);
    expect(await schedules.get(schedEcho, { id: "both", env: vars })).toMatchObject({
      tags: ["t"],
      externalId: "o",
      payload: { userId: "y" },
    });
  });

  it("throws ScheduleNotFoundError for a schedule that does not exist, and checks what it is given", async () => {
    const { vars } = freshVars();
    await expect(schedules.update(schedEcho, { id: "nope", every: "1h", env: vars })).rejects.toBeInstanceOf(
      ScheduleNotFoundError
    );
    await schedules.create(schedStrict, { id: "s", every: "1h", payload: { userId: "ok" }, env: vars });
    for (const changes of [
      { every: "1s" },
      { cron: "0 9 * * *", every: "1h" },
      { timezone: "Mars/Base" },
      { externalId: "" },
      { tags: [""] },
    ]) {
      const err = await schedules.update(schedStrict, { id: "s", ...changes, env: vars }).catch((e: unknown) => e);
      expect(err, JSON.stringify(changes)).toBeInstanceOf(EngineError);
    }
    await expect(
      schedules.update(schedStrict, { id: "s", payload: { userId: "" }, env: vars })
    ).rejects.toThrow(/invalid payload/i);
  });
});

describe("ids", () => {
  const make = (id: string, externalId?: string) =>
    schedules.create(schedEcho, { id, externalId, every: "1h", payload: { userId: "x" }, env: freshVars().vars });

  it.each([
    ["an id with ::", "a::b", undefined, /must not contain "::"/],
    ["an id with a control character", "a\u0007b", undefined, /control characters/],
    ["an id with a newline", "a\nb", undefined, /control characters/],
    ["an id longer than 256 characters", "x".repeat(257), undefined, /at most 256 characters \(got 257\)/],
    ["an empty externalId", "ok", "", /externalId must be a non-empty string/],
    ["an externalId longer than 256 characters", "ok", "u".repeat(257), /externalId must be at most 256/],
    // A URL path drops `.` and `..` segments, so the client could never reach these.
    ["the id .", ".", undefined, /id must not be "." or ".."/],
    ["the id ..", "..", undefined, /id must not be "." or ".."/],
    // encodeURIComponent throws on half a surrogate pair, and a query string
    // turns one into U+FFFD, so neither could be named over HTTP.
    ["an id with half a surrogate pair", "a\uD800b", undefined, /lone surrogate/],
    ["an externalId with half a surrogate pair", "ok", "\uDC00u", /externalId must not contain a lone surrogate/],
  ])("refuses %s with an EngineError, storing nothing", async (_what, id, externalId, message) => {
    const err = await make(id, externalId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toMatch(message);
  });

  it("takes 256 characters, astral ones counted once, and a lone colon", async () => {
    expect((await make("x".repeat(256), "u".repeat(256))).id).toHaveLength(256);
    const astral = "\u{1F600}".repeat(256);
    expect((await make(astral)).id).toBe(astral);
    expect((await make("a:b")).id).toBe("a:b");
  });

  it("reaches every id it takes over HTTP, dots, slashes and reserved characters included", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const c = createClient({
      url: "https://app/admin/runmill",
      apiKey: "rm_test_key",
      fetch: (input, init) => SELF.fetch(input, { ...init, headers: new Headers(init?.headers) }),
    });
    const tag = crypto.randomUUID().slice(0, 6);
    for (const id of [`...${tag}`, `.${tag}`, `${tag}/..`, `a/./b${tag}`, `%2e%2e${tag}`, `?#${tag}&=`, `\\${tag}`]) {
      await schedules.create(schedEcho, { id, every: "1h", payload: { userId: "x" }, env: vars });
      expect((await c.schedules.get("sched-echo", { id }))?.id, id).toBe(id);
      expect(await c.schedules.delete("sched-echo", { id }), id).toBe(true);
      expect(await schedules.get(schedEcho, { id, env: vars }), id).toBeUndefined();
    }
  });

  it("answers 400 over HTTP", async () => {
    const res = await SELF.fetch(`https://app/admin/runmill/api/schedules/sched-echo/${encodeURIComponent("a::b")}`, {
      method: "PUT",
      headers: { Authorization: "Bearer rm_test_key" },
      body: JSON.stringify({ every: "1h", payload: { userId: "x" } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/::/);
  });
});

describe("recurrence validation", () => {
  const bad = [
    { what: "a cron that does not parse", cron: "61 * * * *", error: /invalid cron "61 \* \* \* \*"/ },
    { what: "a cron with too few fields", cron: "* * * *", error: /invalid cron/ },
    { what: "an unknown time zone", cron: "0 9 * * *", timezone: "Mars/Base", error: /unknown time zone "Mars\/Base"/ },
    { what: "a cron that never fires", cron: "0 0 30 2 *", error: /never fires/ },
  ];

  it.each(bad)("refuses $what with an EngineError, before storing anything, active or paused", async (c) => {
    const { vars } = freshVars();
    for (const active of [undefined, false]) {
      const err = await schedules
        .create(schedEcho, { id: "bad", cron: c.cron, timezone: c.timezone, payload: { userId: "b" }, active, env: vars })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineError);
      expect((err as Error).message).toMatch(c.error);
    }
    expect(await schedules.get(schedEcho, { id: "bad", env: vars })).toBeUndefined();
  });

  it("an interval with a time zone it does not know is refused too", async () => {
    const { vars } = freshVars();
    await expect(
      schedules.create(schedEcho, { id: "tz", every: "1h", timezone: "Nowhere/Land", payload: { userId: "b" }, env: vars })
    ).rejects.toThrow(/unknown time zone/);
  });

  it("the schedule object refuses the same, whatever the caller checked", async () => {
    const { name } = freshVars();
    const obj = scheduleObj(name, "sched-echo::direct");
    for (const args of [
      { cron: "61 * * * *" },
      { cron: "0 9 * * *", timezone: "Mars/Base" },
      { cron: "0 0 30 2 *" },
      { cron: "0 9 * * *", active: false, timezone: "Mars/Base" },
    ]) {
      await expect(
        obj.configureSchedule({
          env: name,
          key: "sched-echo::direct",
          taskId: "sched-echo",
          queue: "sched-echo",
          id: "direct",
          payloadJson: JSON.stringify({ json: { userId: "d" } }),
          ...args,
        })
      ).rejects.toThrow(/invalid cron|unknown time zone|never fires/);
    }
    expect((await obj.scheduleState()).taskId).toBeUndefined();
  });
});

describe("HTTP routes and the client", () => {
  const client = (name: string) =>
    createClient({
      url: "https://app/admin/runmill",
      apiKey: "rm_test_key",
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        return SELF.fetch(input, { ...init, headers });
      },
    });

  it("lists a dynamic schedule's runs by task and id, and answers 400 for a filter that cannot match", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const id = `runs-${crypto.randomUUID().slice(0, 6)}`;
    const userId = `http-${id}`;
    await schedules.create(schedEcho, { id, every: "1h", payload: { userId }, env: vars });
    await scheduleObj(env.RUNMILL_ENV, `sched-echo::${id}`).advanceClock(3_600_000 + 1000);
    const [seen] = await until(() => seenFor(userId), (s) => s.length === 1, "the tick");
    const c = client(id);
    const listed = await until(
      async () => (await c.runs.list({ since: "2h", schedule: { task: "sched-echo", id } })).runs,
      (r) => r.length === 1,
      "the run listed over HTTP"
    );
    expect(listed[0]!.runId).toBe(seen!.runId);
    // The row's key is the same filter.
    const row = (await c.schedules.list({ task: "sched-echo", kind: "dynamic", limit: 100 })).schedules.find(
      (r) => r.id === id
    )!;
    expect((await c.runs.list({ since: "2h", scheduleKey: row.key })).runs.map((r) => r.runId)).toEqual([
      seen!.runId,
    ]);
    const status = (q: string) =>
      SELF.fetch(`https://app/admin/runmill/api/runs?${q}`, {
        headers: { Authorization: "Bearer rm_test_key" },
      }).then((r) => r.status);
    expect(await status(`task=sched-echo&schedule=${id}`)).toBe(400);
    expect(await status(`scheduleTask=sched-echo`)).toBe(400);
    expect(await status(`schedule=x&scheduleTask=sched-echo&scheduleId=${id}`)).toBe(400);
    expect(await status(`scheduleTask=sched-echo&scheduleId=${id}&since=2h`)).toBe(200);
  });

  it("lists code-defined and dynamic schedules together, with kind, filters and paging", async () => {
    // The default environment, which is the one the handler serves.
    const vars = env as unknown as Record<string, unknown>;
    const owner = `http-${crypto.randomUUID().slice(0, 6)}`;
    await schedules.create(schedEcho, { id: `${owner}-1`, externalId: owner, every: "1h", payload: { userId: owner }, env: vars });
    await schedules.create(schedEcho, { id: `${owner}-2`, externalId: owner, every: "1h", payload: { userId: owner }, env: vars });
    const c = client(owner);

    const first = await c.schedules.list({ limit: 1 });
    expect(first.schedules).toHaveLength(1);
    expect(first.schedules[0]!.kind).toBe("code");
    expect(first.cursor).toBeDefined();

    // Everything, page by page: code-defined first, then dynamic.
    const all = [];
    let cursor: string | undefined;
    do {
      const page = await c.schedules.list({ limit: 2, cursor });
      all.push(...page.schedules);
      cursor = page.cursor;
    } while (cursor);
    const kinds = all.map((s) => s.kind);
    expect(kinds.indexOf("dynamic")).toBeGreaterThan(kinds.lastIndexOf("code"));
    expect(all.filter((s) => s.kind === "code").map((s) => s.id)).toContain("heartbeat");
    expect(all.filter((s) => s.kind === "dynamic").map((s) => s.id)).toEqual(
      expect.arrayContaining([`${owner}-1`, `${owner}-2`])
    );

    const mine = await c.schedules.list({ externalId: owner });
    expect(mine.schedules.map((s) => [s.kind, s.id, s.key])).toEqual([
      ["dynamic", `${owner}-1`, `sched-echo::${owner}-1`],
      ["dynamic", `${owner}-2`, `sched-echo::${owner}-2`],
    ]);
    const heartbeatOnly = await c.schedules.list({ task: "heartbeat" });
    expect(heartbeatOnly.schedules.map((s) => [s.kind, s.id])).toEqual([["code", "heartbeat"]]);

    const bad = await SELF.fetch("https://app/admin/runmill/api/schedules?limit=0", {
      headers: { Authorization: "Bearer rm_test_key" },
    });
    expect(bad.status).toBe(400);
    const unauth = await SELF.fetch("https://app/admin/runmill/api/schedules");
    expect(unauth.status).toBe(401);
  });

  it("lists one kind on its own, and never ends with an empty page", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const owner = `kind-${crypto.randomUUID().slice(0, 6)}`;
    await schedules.create(schedEcho, { id: `${owner}-1`, externalId: owner, every: "1h", payload: { userId: owner }, env: vars });
    const c = client(owner);

    const code = await c.schedules.list({ kind: "code", limit: 500 });
    expect(code.schedules.length).toBeGreaterThan(0);
    expect(new Set(code.schedules.map((s) => s.kind))).toEqual(new Set(["code"]));
    expect(code.cursor).toBeUndefined();

    const dynamic = [];
    let cursor: string | undefined;
    do {
      const page = await c.schedules.list({ kind: "dynamic", limit: 2, cursor });
      dynamic.push(...page.schedules);
      cursor = page.cursor;
    } while (cursor);
    expect(new Set(dynamic.map((s) => s.kind))).toEqual(new Set(["dynamic"]));
    expect(dynamic.map((s) => s.id)).toContain(`${owner}-1`);

    // One code-defined schedule fills a page of one exactly. No dynamic
    // schedule belongs to that task, so there is no next page to point at.
    const heartbeat = await c.schedules.list({ task: "heartbeat", limit: 1 });
    expect(heartbeat.schedules.map((s) => s.id)).toEqual(["heartbeat"]);
    expect(heartbeat.cursor).toBeUndefined();
    // With dynamic schedules after it, the page points at them.
    const echo = await c.schedules.list({ task: "sched-echo", limit: 1 });
    expect(echo.schedules[0]!.kind).toBe("dynamic");

    const bad = await SELF.fetch("https://app/admin/runmill/api/schedules?kind=other", {
      headers: { Authorization: "Bearer rm_test_key" },
    });
    expect(bad.status).toBe(400);
  });

  it("works out a listed schedule's next run as its object holds it", async () => {
    const { vars } = freshVars();
    const created = await schedules.create(schedEcho, { id: "n1", every: "1h", payload: { userId: "n1" }, env: vars });
    const [row] = (await schedules.list({ env: vars })).schedules;
    expect(row!.nextRunAt!.getTime()).toBe(created.nextRunAt!.getTime());
  });

  it("creates, reads, pauses, resumes and deletes one dynamic schedule", async () => {
    const id = `http-${crypto.randomUUID().slice(0, 6)}`;
    const c = client(id);
    const at = new Date("2026-01-02T03:04:05Z");
    const created = await c.schedules.create("sched-echo", {
      id,
      externalId: "http-owner",
      every: "2h",
      payload: { userId: id, at },
      tags: ["http"],
      concurrencyKey: "http-owner",
    });
    expect(created).toMatchObject({ kind: "dynamic", id, taskId: "sched-echo", active: true, every: "2h", everyMs: 7_200_000 });
    expect(created.payload).toEqual({ userId: id, at });
    expect((created.payload as { at: Date }).at).toBeInstanceOf(Date);

    expect(await c.schedules.get("sched-echo", { id })).toMatchObject({ id, tags: ["http"], concurrencyKey: "http-owner" });
    expect((await c.schedules.pause("sched-echo", { id }))?.active).toBe(false);
    expect((await c.schedules.resume("sched-echo", { id }))?.active).toBe(true);
    // An update changes what it names and keeps the rest.
    const updated = await c.schedules.update("sched-echo", { id, externalId: null, tags: ["patched"] });
    expect(updated).toMatchObject({ id, tags: ["patched"], every: "2h", concurrencyKey: "http-owner" });
    expect(updated.externalId).toBeUndefined();
    expect(updated.payload).toEqual({ userId: id, at });
    // A payload spelled out as undefined is a payload left out.
    const same = await c.schedules.update("sched-echo", { id, payload: undefined, tags: ["again"] });
    expect(same.payload).toEqual({ userId: id, at });
    expect(await c.schedules.delete("sched-echo", { id })).toBe(true);
    expect(await c.schedules.get("sched-echo", { id })).toBeUndefined();
    expect(await c.schedules.delete("sched-echo", { id })).toBe(false);
    expect(await c.schedules.pause("sched-echo", { id })).toBeUndefined();
    await expect(c.schedules.update("sched-echo", { id, every: "3h" })).rejects.toMatchObject({ status: 404 });

    // A missing schedule's DELETE answers 404 in the shape every other 404 has.
    const del = await SELF.fetch(`https://app/admin/runmill/api/schedules/sched-echo/${id}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer rm_test_key" },
    });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ error: `unknown schedule "${id}" of task "sched-echo"` });
  });

  it("PATCH changes the fields its body names, clears with null, and checks them as PUT does", async () => {
    const id = `patch-${crypto.randomUUID().slice(0, 6)}`;
    const patch = (body: unknown) =>
      SELF.fetch(`https://app/admin/runmill/api/schedules/sched-echo/${id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer rm_test_key" },
        body: JSON.stringify(body),
      });
    expect((await patch({ every: "2h" })).status).toBe(404);
    await client(id).schedules.create("sched-echo", {
      id,
      externalId: "o",
      cron: "0 9 * * *",
      timezone: "Europe/London",
      payload: { userId: id },
    });
    const res = await patch({ timezone: null, payload: { userId: `${id}-2` } });
    expect(res.status).toBe(200);
    const { schedule } = (await res.json()) as { schedule: Record<string, unknown> };
    expect(schedule).toMatchObject({ cron: "0 9 * * *", externalId: "o", payload: { userId: `${id}-2` } });
    expect(schedule.timezone).toBeUndefined();
    for (const body of [{ every: "1s" }, { cron: "0 9 * * *", every: "1h" }, { timezone: "Mars/Base" }, { cron: null }, { payload: { userId: "" } }]) {
      // sched-echo has no schema, so an empty userId is a valid payload there.
      if ("payload" in body) continue;
      expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("kicks a dynamic schedule by the key its row carries, answering with the route's own fields only", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const id = `kick-${crypto.randomUUID().slice(0, 6)}`;
    await schedules.create(schedEcho, { id, externalId: id, every: "2h", payload: { userId: id }, env: vars });
    const [row] = (await client(id).schedules.list({ externalId: id })).schedules;
    const res = await SELF.fetch(
      `https://app/admin/runmill/api/schedules/${encodeURIComponent(row!.key)}/kick`,
      { method: "POST", headers: { Authorization: "Bearer rm_test_key" } }
    );
    expect(res.status).toBe(200);
    const { schedule } = (await res.json()) as { schedule: Record<string, unknown> };
    expect(Object.keys(schedule).sort()).toEqual(
      ["active", "everyMs", "id", "nextTick", "taskId"].filter((k) => schedule[k] !== undefined).sort()
    );
    expect(schedule).toMatchObject({ id: `sched-echo::${id}`, taskId: "sched-echo", active: true, everyMs: 7_200_000 });
  });

  it("answers 400 for a bad schedule and 404 for an unknown task", async () => {
    const c = client("bad");
    await expect(c.schedules.create("sched-echo", { id: "fast", every: "1s", payload: { userId: "x" } })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      c.schedules.create("sched-strict", { id: "bad", every: "1h", payload: { userId: "" } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(c.schedules.create("no-such-task", { id: "x", every: "1h", payload: {} })).rejects.toMatchObject({
      status: 404,
    });
    const res = await SELF.fetch("https://app/admin/runmill/api/schedules/sched-echo/x", {
      method: "PUT",
      headers: { Authorization: "Bearer rm_test_key" },
      body: JSON.stringify({ every: true, payload: {} }),
    });
    expect(res.status).toBe(400);
  });

  it("answers 400 with the reason for a recurrence it cannot run, and for a body that is not an object", async () => {
    const put = (body: string) =>
      SELF.fetch("https://app/admin/runmill/api/schedules/sched-echo/x", {
        method: "PUT",
        headers: { Authorization: "Bearer rm_test_key" },
        body,
      });
    for (const [body, error] of [
      [{ cron: "61 * * * *", payload: { userId: "x" } }, /invalid cron/],
      [{ cron: "0 9 * * *", timezone: "Mars/Base", payload: { userId: "x" } }, /unknown time zone/],
      [{ cron: "0 0 30 2 *", payload: { userId: "x" } }, /never fires/],
      [{ cron: "* * * * * *", payload: { userId: "x" } }, /floor/],
      [{ cron: "61 * * * *", active: false, payload: { userId: "x" } }, /invalid cron/],
    ] as const) {
      const res = await put(JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(error);
    }
    for (const body of ["null", "[]", "3"]) {
      const res = await put(body);
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/JSON object/);
    }
  });

  it("answers 413 for a payload larger than a trigger may carry, for a schedule and a trigger alike", async () => {
    // This deployment has no R2 binding for payloads, so the limit is the
    // inline one.
    const userId = "x".repeat(MAX_INLINE_BYTES);
    const id = `big-${crypto.randomUUID().slice(0, 6)}`;
    const res = await SELF.fetch(`https://app/admin/runmill/api/schedules/sched-echo/${id}`, {
      method: "PUT",
      headers: { Authorization: "Bearer rm_test_key" },
      body: JSON.stringify({ every: "1h", payload: { userId } }),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toMatch(/exceeds the 1048576 byte limit/);
    const vars = env as unknown as Record<string, unknown>;
    expect(await schedules.get(schedEcho, { id, env: vars })).toBeUndefined();
    await expect(
      schedules.create(schedEcho, { id, every: "1h", payload: { userId }, env: vars })
    ).rejects.toBeInstanceOf(PayloadTooLargeError);

    const trigger = await SELF.fetch("https://app/admin/runmill/api/tasks/send-receipt/trigger", {
      method: "POST",
      headers: { Authorization: "Bearer rm_test_key" },
      body: JSON.stringify({ payload: { orderId: "o", to: userId } }),
    });
    expect(trigger.status).toBe(413);
  });
});
