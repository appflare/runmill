/**
 * The alert hub's schedule registry at scale, and the lease each schedule
 * holds on it.
 *
 * Every active schedule has one row on the hub, so nothing the hub does per
 * registration or per sweep may read rows in proportion to the registry: a
 * registration reads its own row and a sweep reads the rows that are overdue,
 * through an index, a batch at a time. These tests seed 100,000 rows and count
 * the rows each statement reads.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alertDOName,
  chaosFaults,
  chaosMethodCounts,
  queryRuns,
  parseDuration,
  scheduleDOName,
  setChaosInjector,
  setTestEnvOverride,
  type AlertDelivery,
  type ScheduleRefusal,
  type ScheduleState,
} from "../src/index";
import { alertDeliveries } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
  }
}

const REGISTRY = 100_000;

interface HubStub {
  registerSchedule(args: Record<string, unknown>): Promise<unknown>;
  advanceClock(ms: number): Promise<void>;
}

interface ScheduleStub {
  configureSchedule(args: Record<string, unknown>): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  setScheduleActive(args: { active: boolean }): Promise<ScheduleState>;
  deleteSchedule(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
  dropAlarm(): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `shub${++uniq}-${crypto.randomUUID().slice(0, 6)}`;
  useNs = env.RUNMILL;
});
afterEach(() => setChaosInjector(testEnv, undefined));

/** The namespace a test runs in: the alerting one when it reads alerts. */
let useNs: DurableObjectNamespace;
const ns = () => useNs;
const hubStub = () => ns().get(ns().idFromName(alertDOName(testEnv))) as unknown as HubStub;
const scheduleStub = (key: string) =>
  ns().get(ns().idFromName(scheduleDOName(testEnv, key))) as unknown as ScheduleStub;
const missed = () =>
  alertDeliveries
    .filter((d) => d.delivery.env === testEnv && d.channel === "ops")
    .map((d) => (d.delivery as AlertDelivery).event)
    .filter((e): e is Extract<AlertDelivery["event"], { type: "schedule.missed" }> => e.type === "schedule.missed");
const registry = () =>
  runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) =>
    state.storage.sql
      .exec(`SELECT key, next_tick, due_at FROM schedule_registry ORDER BY key`)
      .toArray()
      .map((r) => ({ key: String(r.key), nextTick: Number(r.next_tick), dueAt: Number(r.due_at) }))
  );
const hubNow = () =>
  runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
    const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'clock_offset'`).toArray()[0];
    return Date.now() + Number(row?.value ?? 0);
  });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Wrap the hub's `sql.exec` so every statement's rows read are counted. */
async function instrument(stub: unknown): Promise<void> {
  await runInDurableObject(stub as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as Record<string, unknown> & {
      exec: (...a: unknown[]) => { rowsRead: number; rowsWritten: number };
    };
    if (sql.__orig) return;
    sql.__orig = sql.exec;
    sql.__cursors = [];
    sql.exec = function (...a: unknown[]) {
      const c = (sql.__orig as (...b: unknown[]) => { rowsRead: number })(...a);
      (sql.__cursors as unknown[]).push([String(a[0]).replace(/\s+/g, " ").slice(0, 80), c]);
      return c as never;
    }.bind(sql) as never;
  });
}

/** Rows read and written since the last call, with the heaviest statement. */
async function take(stub: unknown): Promise<{ read: number; written: number; top: string }> {
  return runInDurableObject(stub as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as { __cursors?: Array<[string, { rowsRead: number; rowsWritten: number }]> };
    let read = 0;
    let written = 0;
    let top = ["", 0] as [string, number];
    for (const [text, c] of sql.__cursors ?? []) {
      read += c.rowsRead;
      written += c.rowsWritten;
      if (c.rowsRead > top[1]) top = [text, c.rowsRead];
    }
    sql.__cursors = [];
    return { read, written, top: `${top[1]} "${top[0]}"` };
  });
}

/** Seed `count` registry rows, all due far in the future, through the unwrapped `exec`. */
async function seedRegistry(count: number, dueAt: (i: number) => number): Promise<void> {
  await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as { __orig?: SqlStorage["exec"]; exec: SqlStorage["exec"] };
    const exec = (sql.__orig ?? sql.exec).bind(state.storage.sql);
    for (let done = 0; done < count; done += 10_000) {
      state.storage.transactionSync(() => {
        for (let i = done; i < Math.min(count, done + 10_000); i++) {
          const at = dueAt(i);
          exec(
            `INSERT INTO schedule_registry (key, task_id, next_tick, updated_at, due_at, version) VALUES (?, 'tick-log', ?, 0, ?, 0)`,
            `tick-log::seed-${i}`,
            at,
            at
          );
        }
      });
    }
  });
}

const create = (id: string, everyMs = parseDuration("1h")) =>
  scheduleStub(`tick-log::${id}`).configureSchedule({
    env: testEnv,
    key: `tick-log::${id}`,
    taskId: "tick-log",
    queue: "tick-log",
    everyMs,
    payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
    id,
  });

describe("the hub at 100,000 registered schedules", () => {
  it("lists the registry a page at a time, each page reading its own rows", async () => {
    await create("first");
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    await instrument(hubStub());
    await take(hubStub());
    const hub = hubStub() as unknown as {
      listSchedules(args: { env: string; after?: string; limit?: number }): Promise<{ keys: string[]; next?: string }>;
    };
    const page = await hub.listSchedules({ env: testEnv, limit: 500 });
    const cost = await take(hubStub());
    expect(page.keys).toHaveLength(500);
    expect(page.next).toBe(page.keys[499]);
    expect(cost.read, cost.top).toBeLessThan(600);
    const second = await hub.listSchedules({ env: testEnv, after: page.next, limit: 500 });
    expect(second.keys[0]! > page.keys[499]!).toBe(true);
    // All of it, page by page, once each.
    let after: string | undefined;
    let seen = 0;
    let pages = 0;
    do {
      const p = await hub.listSchedules({ env: testEnv, after, limit: 1_000 });
      seen += p.keys.length;
      after = p.next;
      pages++;
    } while (after !== undefined);
    expect(seen).toBe(REGISTRY + 1);
    expect(pages).toBe(101);
  }, 300_000);

  it("lists the code-defined keys without reading the dynamic ones, also on a hub from before the index", async () => {
    await create("first");
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    // A hub created before the index had none.
    await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`DROP INDEX IF EXISTS schedule_registry_code`);
    });
    await scheduleStub("tick-log").configureSchedule({
      env: testEnv,
      key: "tick-log",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("1h"),
      active: true,
    });
    const hub = hubStub() as unknown as {
      listSchedules(args: { env: string; codeDefined?: boolean }): Promise<{ keys: string[]; next?: string }>;
    };
    expect(await hub.listSchedules({ env: testEnv, codeDefined: true })).toEqual({ keys: ["tick-log"] });
    await instrument(hubStub());
    await take(hubStub());
    expect(await hub.listSchedules({ env: testEnv, codeDefined: true })).toEqual({ keys: ["tick-log"] });
    const cost = await take(hubStub());
    expect(cost.read, cost.top).toBeLessThan(10);
  }, 300_000);

  it("a lease renewal does not rewrite a code-defined schedule's index row", async () => {
    await create("first");
    const hub = hubStub();
    const register = (key: string, version: number) =>
      hub.registerSchedule({ env: testEnv, key, taskId: "tick-log", nextTick: 1, until: Date.now() + 3_600_000, version });
    await register("tick-log", 1);
    await register("tick-log::dyn", 1);
    await instrument(hub);
    await take(hub);
    await register("tick-log::dyn", 2);
    const dynamic = await take(hub);
    await register("tick-log", 2);
    const code = await take(hub);
    // The same writes as a dynamic schedule's renewal, which the partial index never sees.
    expect(code.written).toBe(dynamic.written);
  });

  it("a registration reads a handful of rows, not the registry", async () => {
    // Give the hub its identity and tables with one real schedule.
    await create("first");
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    await instrument(hubStub());
    await take(hubStub());
    await create("second");
    const cost = await take(hubStub());
    expect(cost.read, cost.top).toBeLessThan(50);
  }, 300_000);

  it("a sweep reads the overdue rows and not the rest", async () => {
    await create("first");
    // 100,000 rows due in a month, none overdue.
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    await instrument(hubStub());
    await take(hubStub());
    await hubStub().advanceClock(parseDuration("2h") + 1000);
    const cost = await take(hubStub());
    // The one real schedule's lease ran out on the hub's clock and it is
    // kicked: its row, the kick's rewrite of it, and the hub's bookkeeping.
    expect(cost.read, cost.top).toBeLessThan(50);
  }, 300_000);
});

describe("the watchdog sweep with a backlog", () => {
  const overdueCount = () =>
    runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'clock_offset'`).toArray()[0];
      const now = Date.now() + Number(row?.value ?? 0);
      return Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM schedule_registry WHERE due_at <= ?`, now).one().n);
    });

  it("sweeps a backlog back to back, not a batch a minute", async () => {
    await create("first");
    // 350 leases overdue, of schedules this environment no longer has, so
    // each kick answers at once and its row goes.
    await seedRegistry(350, () => Date.now() - 1);
    await hubStub().advanceClock(parseDuration("2h"));
    // No further advance: the sweeps that follow run on their own.
    await until(registry, (rows) => rows.length === 1, "the backlog clearing");
    expect((await registry()).map((r) => r.key)).toEqual(["tick-log::first"]);
  });

  it("kicks in parallel, and a kick that hangs neither holds up the others nor stays first in line", async () => {
    await create("first");
    await seedRegistry(40, (i) => Date.now() - 1_000 + i);
    // Every kick takes 400 ms, and the first one hangs.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay"], delayMs: 400, maxFaults: 1_000 });
    const started = Date.now();
    const sweeping = hubStub().advanceClock(parseDuration("2h"));
    await until(async () => chaosFaults(testEnv).length, (n) => n >= 1, "the first kick");
    // The rows were moved out of the way before any kick was sent.
    expect(await overdueCount()).toBe(0);
    await sweeping;
    // Forty 400 ms kicks one after another would take 16 s.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect((await registry()).map((r) => r.key)).toEqual(["tick-log::first"]);
  });

  it("gives up on a kick that does not answer and asks again on a later sweep", async () => {
    await create("first");
    await seedRegistry(5, () => Date.now() - 1);
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay"], delayMs: 60_000, maxFaults: 1 });
    const started = Date.now();
    await hubStub().advanceClock(parseDuration("2h"));
    expect(Date.now() - started).toBeLessThan(30_000);
    const left = await registry();
    // The four that answered are gone; the one that did not is due again a sweep out.
    expect(left).toHaveLength(2);
    const hung = left.find((r) => r.key !== "tick-log::first")!;
    expect(hung.dueAt).toBeGreaterThan(await hubNow());
  }, 60_000);
});

describe("retiring a schedule the code no longer defines", () => {
  const code = (version?: string) =>
    scheduleStub("tick-log").configureSchedule({
      env: testEnv,
      key: "tick-log",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("1h"),
      active: true,
      version,
    });
  const retire = (key: string, version?: string) =>
    (
      scheduleStub(key) as unknown as {
        retireSchedule(a: { env: string; key: string; version?: string }): Promise<boolean | ScheduleRefusal>;
      }
    ).retireSchedule({ env: testEnv, key, version });
  const runs = (id: string) =>
    setTestEnvOverride(testEnv, { CF_VERSION_METADATA: { id, tag: "", timestamp: "2026-12-01T00:00:00.000Z" } });
  afterEach(() => setTestEnvOverride(testEnv, undefined));

  it("refuses a dynamic schedule", async () => {
    await create("dyn");
    expect(await retire("tick-log::dyn")).toBe(false);
    expect((await scheduleStub("tick-log::dyn").scheduleState()).active).toBe(true);
  });

  it("takes the lease off the hub, keeps the specification, and a reconfigure brings it back", async () => {
    await code();
    expect(await retire("tick-log")).toBe(true);
    expect(await retire("tick-log")).toBe(false);
    const state = await scheduleStub("tick-log").scheduleState();
    expect(state).toMatchObject({ active: false, everyMs: parseDuration("1h") });
    expect(state.removedAt).toBeTypeOf("number");
    expect((await registry()).map((r) => r.key)).not.toContain("tick-log");
    const back = await code();
    expect(back.active).toBe(true);
    expect(back.removedAt).toBeUndefined();
    expect((await registry()).map((r) => r.key)).toContain("tick-log");
  });

  const retiredList = () =>
    (
      hubStub() as unknown as {
        listRetiredSchedules(a: { env: string }): Promise<Array<Record<string, unknown>>>;
      }
    ).listRetiredSchedules({ env: testEnv });

  it("is remembered by the hub until the schedule holds a lease again", async () => {
    await code();
    expect(await retiredList()).toEqual([]);
    await retire("tick-log");
    const { removedAt } = await scheduleStub("tick-log").scheduleState();
    expect(await retiredList()).toEqual([
      { key: "tick-log", taskId: "tick-log", everyMs: parseDuration("1h"), removedAt },
    ]);
    await code();
    expect(await retiredList()).toEqual([]);
  });

  const storedRetired = () =>
    runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'schedules_retired'`).toArray()[0];
      return row === undefined ? [] : (JSON.parse(String(row.value)) as Array<{ key: string }>).map((r) => r.key);
    });

  it("is remembered from the sweep's kick when the retire's lease removal never reached the hub", async () => {
    await code();
    // The removal is lost on its way: the hub keeps the lease and hears nothing.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["unregisterSchedule"], modes: ["unreached"], maxFaults: 1_000 });
    expect(await retire("tick-log")).toBe(true);
    setChaosInjector(testEnv, undefined);
    expect((await registry()).map((r) => r.key)).toContain("tick-log");
    expect(await storedRetired()).toEqual([]);
    // The lease runs out and the sweep kicks the schedule, which answers retired.
    await hubStub().advanceClock(parseDuration("3h"));
    const { removedAt } = await scheduleStub("tick-log").scheduleState();
    expect((await registry()).map((r) => r.key)).not.toContain("tick-log");
    expect(await retiredList()).toEqual([
      { key: "tick-log", taskId: "tick-log", everyMs: parseDuration("1h"), removedAt },
    ]);
  });

  it("is forgotten when the schedule, added back, is disabled, and is not brought back by another removal", async () => {
    await code();
    await retire("tick-log");
    expect(await storedRetired()).toEqual(["tick-log"]);
    // Defined again but disabled: it holds no lease, so only deleting the
    // record keeps it off the list.
    const back = await scheduleStub("tick-log").configureSchedule({
      env: testEnv,
      key: "tick-log",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("1h"),
      active: false,
    });
    expect(back.removedAt).toBeUndefined();
    expect(await storedRetired()).toEqual([]);
    // Removed from the code again: already inactive, so it is not retired,
    // and the old retirement does not come back.
    expect(await retire("tick-log")).toBe(false);
    expect(await retiredList()).toEqual([]);
  });

  it("records nothing for a retire's removal that arrives after a newer registration", async () => {
    await code();
    const hub = hubStub() as unknown as {
      unregisterSchedule(a: Record<string, unknown>): Promise<void>;
    };
    // Version 1 is older than the registration `code()` sent.
    await hub.unregisterSchedule({
      env: testEnv,
      key: "tick-log",
      version: 1,
      removed: { taskId: "tick-log", everyMs: parseDuration("1h"), removedAt: 1_000 },
    });
    expect((await registry()).map((r) => r.key)).toContain("tick-log");
    expect(await storedRetired()).toEqual([]);
  });

  it("keeps the 100 most recent retirements on the hub", async () => {
    await code();
    const hub = hubStub() as unknown as {
      unregisterSchedule(a: Record<string, unknown>): Promise<void>;
    };
    for (let i = 0; i < 101; i++) {
      await hub.unregisterSchedule({
        env: testEnv,
        key: `gone-${String(i).padStart(3, "0")}`,
        version: 1,
        removed: { taskId: "x", removedAt: 1_000 + i },
      });
    }
    const list = await retiredList();
    expect(list).toHaveLength(100);
    expect(list[0]!.key).toBe("gone-100");
    expect(list.map((r) => r.key)).not.toContain("gone-000");
  });

  it("keeps the retirement record within its byte bound, dropping the oldest", async () => {
    await code();
    const hub = hubStub() as unknown as {
      unregisterSchedule(a: Record<string, unknown>): Promise<void>;
    };
    // Ten retirements of about 10 KiB each: more than the 64 KiB the row may hold.
    for (let i = 0; i < 10; i++) {
      await hub.unregisterSchedule({
        env: testEnv,
        key: `big-${i}`,
        version: 1,
        removed: { taskId: "t".repeat(10_000), removedAt: 1_000 + i },
      });
    }
    const rowBytes = await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'schedules_retired'`).toArray()[0];
      return new TextEncoder().encode(String(row?.value)).length;
    });
    expect(rowBytes).toBeLessThanOrEqual(64 * 1024);
    expect(await storedRetired()).toEqual(["big-9", "big-8", "big-7", "big-6", "big-5", "big-4"]);
    // One retirement too large on its own is not remembered, and takes nothing else with it.
    await hub.unregisterSchedule({
      env: testEnv,
      key: "huge",
      version: 1,
      removed: { taskId: "t".repeat(70_000), removedAt: 2_000 },
    });
    expect(await storedRetired()).toEqual(["big-9", "big-8", "big-7", "big-6", "big-5", "big-4"]);
  });

  it("is refused, storing nothing, by code on another Worker version than the object runs", async () => {
    runs("v2");
    await code("v2");
    expect(await retire("tick-log", "v1")).toEqual({ refused: true, key: "tick-log", runs: "v2" });
    expect((await scheduleStub("tick-log").scheduleState()).active).toBe(true);
    expect((await registry()).map((r) => r.key)).toContain("tick-log");
    // The object's own version retires it. A caller that names none is
    // another Worker binding the class, and is refused.
    await code("v2");
    expect(await retire("tick-log")).toEqual({ refused: true, key: "tick-log", runs: "v2" });
    expect((await scheduleStub("tick-log").scheduleState()).active).toBe(true);
    expect(await retire("tick-log", "v2")).toBe(true);
    // An object with no version of its own takes any caller's.
    setTestEnvOverride(testEnv, undefined);
    await code("v1");
    expect(await retire("tick-log", "v1")).toBe(true);
  });
});

describe("the lease each schedule holds on the hub", () => {
  it("a schedule that fires every minute calls the hub about once an hour", async () => {
    await create("minute", parseDuration("1m"));
    // Armed with no faults, chaos only counts the calls each object makes.
    setChaosInjector(testEnv, { seed: 1, rate: 0 });
    const s = scheduleStub("tick-log::minute");
    for (let i = 0; i < 180; i++) await s.advanceClock(parseDuration("1m"));
    const counts = chaosMethodCounts(testEnv);
    expect(counts["queue.enqueue"]).toBe(180);
    // Three hours of ticks: one renewal an hour.
    expect(counts["alert.registerSchedule"] ?? 0).toBeGreaterThanOrEqual(2);
    expect(counts["alert.registerSchedule"] ?? 0).toBeLessThanOrEqual(4);
    // The hub's deadline always covers the next renewal and the grace.
    const [row] = await registry();
    const state = await s.scheduleState();
    expect(row!.dueAt).toBeGreaterThan(state.nextTick!);
  }, 300_000);

  it("a schedule whose ticks are more than an hour apart calls on every tick", async () => {
    await create("slow", parseDuration("2h"));
    setChaosInjector(testEnv, { seed: 1, rate: 0 });
    const s = scheduleStub("tick-log::slow");
    for (let i = 0; i < 3; i++) await s.advanceClock(parseDuration("2h"));
    expect(chaosMethodCounts(testEnv)["alert.registerSchedule"]).toBe(3);
    const [row] = await registry();
    expect(row!.dueAt).toBe((await s.scheduleState()).nextTick! + parseDuration("15m"));
  });

  it("finds a lost alarm within two hours and reports every tick it missed, from the schedule's own state", async () => {
    useNs = env.RUNMILL_ALERT;
    const created = await create("lost", parseDuration("1m"));
    const s = scheduleStub("tick-log::lost");
    // The alarm is lost before its first tick. From here the schedule's clock
    // and the hub's move together, and nothing wakes the schedule but a kick.
    expect(await s.dropAlarm()).toBe(true);
    const lostTick = created.nextTick!;
    let found: number | undefined;
    for (let minutes = 5; minutes <= 180 && found === undefined; minutes += 5) {
      await s.advanceClock(parseDuration("5m"));
      await hubStub().advanceClock(parseDuration("5m"));
      if (missed().length > 0) found = minutes;
    }
    expect(found, "the watchdog never found the lost alarm").toBeDefined();
    expect(found!).toBeLessThan(120);
    const [event] = missed();
    // The kick fired the latest tick and expired the rest: every minute from
    // the lost tick to the kick, which the hub could not have known.
    const after = await s.scheduleState();
    expect(event!.lastMissedAt).toBe(after.lastTick);
    expect(event!.missedTicks).toBe((after.lastTick! - lostTick) / parseDuration("1m") + 1);
    expect(event!.missedTicks).toBeGreaterThan(10);
    // And it is armed again.
    expect(
      await runInDurableObject(s as unknown as DurableObjectStub, (_i, state) => state.storage.getAlarm())
    ).not.toBeNull();
  }, 300_000);

  it("a renewal that never reaches the hub costs a kick, not a missed-tick report", async () => {
    useNs = env.RUNMILL_ALERT;
    await create("unheard", parseDuration("1m"));
    const s = scheduleStub("tick-log::unheard");
    // Every renewal for the next while fails before it reaches the hub.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["registerSchedule"],
      modes: ["before"],
      maxFaults: 1000,
    });
    for (let i = 0; i < 100; i++) {
      await s.advanceClock(parseDuration("1m"));
      if (i % 5 === 4) await hubStub().advanceClock(parseDuration("5m"));
    }
    setChaosInjector(testEnv, undefined);
    // The lease ran out an hour and a quarter in, so the hub kicked it, and
    // the kick found it alive: the row is renewed and nothing is reported.
    await hubStub().advanceClock(parseDuration("20m"));
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
    const [row] = await registry();
    expect(row!.dueAt).toBeGreaterThan(await hubNow());
  }, 300_000);

  it("a kick that answers too late does not report a healthy schedule as missed", async () => {
    useNs = env.RUNMILL_ALERT;
    await create("slow", parseDuration("1m"));
    // Its renewal was lost, so the hub thinks the lease ran out.
    const now = await hubNow();
    await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`UPDATE schedule_registry SET due_at = ?`, now - 1);
      state.storage.sql.exec(`DELETE FROM _rm_meta WHERE key = 'sweep_at'`);
    });
    // The kick reaches it after the hub stopped waiting.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay"], delayMs: 20_000, maxFaults: 1 });
    await hubStub().advanceClock(parseDuration("1m"));
    await new Promise((r) => setTimeout(r, 6_000));
    expect(missed()).toEqual([]);
  }, 60_000);

  /** The hub believes the schedule's lease ran out: its renewal was lost. */
  const lapse = async () => {
    const now = await hubNow();
    await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`UPDATE schedule_registry SET due_at = ?`, now - 1);
      state.storage.sql.exec(`DELETE FROM _rm_meta WHERE key = 'sweep_at'`);
    });
  };
  const heard = () =>
    runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) =>
      Number(state.storage.sql.exec(`SELECT updated_at FROM schedule_registry`).one().updated_at)
    );

  it("a schedule that stays unreachable is reported once, on the second sweep that cannot reach it", async () => {
    useNs = env.RUNMILL_ALERT;
    // Ticks an hour apart, so none comes due by itself while this runs.
    await create("gone", parseDuration("1h"));
    await lapse();
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["before"], maxFaults: 1_000 });
    await hubStub().advanceClock(parseDuration("1m"));
    // The first sweep that cannot reach it only marks it.
    expect(chaosFaults(testEnv).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
    expect(await heard()).toBeLessThan(0);
    // Not before the next sweep, a quarter of an hour on.
    await hubStub().advanceClock(parseDuration("14m"));
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
    await hubStub().advanceClock(parseDuration("1m"));
    await until(async () => missed().length, (n) => n > 0, "the report");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
    expect(missed()[0]).toMatchObject({ scheduleId: "tick-log::gone", missedTicks: 1 });
  }, 60_000);

  it("a late answer clears the unanswered kick, so a later one is not the second in a row", async () => {
    useNs = env.RUNMILL_ALERT;
    await create("late-twice", parseDuration("1h"));
    // Both kicks answer after the hub stopped waiting.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay"], delayMs: 18_000, maxFaults: 2 });
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    // The late answer is recorded: the row is renewed and no longer marked.
    await until(heard, (at) => at > 0, "the late answer");
    expect((await registry())[0]!.dueAt).toBeGreaterThan((await hubNow()) + parseDuration("1h"));
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    await until(heard, (at) => at > 0, "the second late answer");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
  }, 90_000);

  /** The hub hears from the schedule: a renewal, as the schedule would send it. */
  const renew = async (untilMs: number, versionBump = 0) => {
    const row = await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) =>
      state.storage.sql.exec(`SELECT key, task_id, next_tick, version FROM schedule_registry`).one()
    );
    await hubStub().registerSchedule({
      env: testEnv,
      key: String(row.key),
      taskId: String(row.task_id),
      nextTick: Number(row.next_tick),
      until: untilMs,
      version: Number(row.version) + versionBump,
    });
  };
  /** A schedule whose alarm was lost two hours ago: a kick fires its latest tick and finds the rest late. */
  const deadSchedule = async (id: string) => {
    const created = await create(id, parseDuration("1m"));
    const s = scheduleStub(`tick-log::${id}`);
    expect(await s.dropAlarm()).toBe(true);
    await s.advanceClock(parseDuration("2h"));
    await lapse();
    /** Every tick the kick found late, once it has run. */
    const lateTicks = async () => {
      const st = await until(() => s.scheduleState(), (v) => v.lastTick !== undefined, "the kick");
      return (st.lastTick! - created.nextTick!) / parseDuration("1m") + 1;
    };
    return { lateTicks };
  };
  const resetHub = () =>
    runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
      try {
        state.abort("reset");
      } catch {
        // abort() throws once it has scheduled the reset.
      }
    }).catch(() => {});

  it.each([
    { how: "the call fails after it ran", modes: ["after"] as const, delayMs: undefined, reset: false },
    { how: "the answer comes after the timeout, to a hub reset in between", modes: ["delay-after"] as const, delayMs: 18_000, reset: true },
  ])("a dead schedule whose first kick's answer is lost ($how) is reported on the next kick with every tick it missed", async ({ modes, delayMs, reset }) => {
    useNs = env.RUNMILL_ALERT;
    const { lateTicks } = await deadSchedule("lost-answer");
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: [...modes], delayMs, maxFaults: 1 });
    await hubStub().advanceClock(parseDuration("1m"));
    const ticks = await lateTicks();
    expect(ticks).toBeGreaterThan(100);
    if (reset) {
      await resetHub();
      // Past the moment the answer would have come.
      await new Promise((r) => setTimeout(r, 5_000));
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
    // The next kick is answered, and hands back what the lost answer carried.
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    await until(async () => missed().length, (n) => n > 0, "the report");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
    expect(missed()[0]).toMatchObject({ scheduleId: "tick-log::lost-answer", missedTicks: ticks });
  }, 90_000);

  it("late ticks a kick's answer carried are not reported again by a later kick, however much later", async () => {
    useNs = env.RUNMILL_ALERT;
    const { lateTicks } = await deadSchedule("answered");
    await hubStub().advanceClock(parseDuration("1m"));
    const ticks = await lateTicks();
    await until(async () => missed().length, (n) => n > 0, "the report");
    expect(missed()).toHaveLength(1);
    expect(missed()[0]!.missedTicks).toBe(ticks);
    // The schedule holds them for its next hub kick, three days on, which
    // hands them back and drops them.
    const owed = () =>
      runInDurableObject(scheduleStub("tick-log::answered") as unknown as DurableObjectStub, async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'hub_owed'`).toArray().length
      );
    expect(await owed()).toBe(1);
    await hubStub().advanceClock(parseDuration("3d"));
    await until(owed, (n) => n === 0, "the next kick");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
  }, 60_000);

  it("a late answer that finds ticks late is reported when it comes", async () => {
    useNs = env.RUNMILL_ALERT;
    const { lateTicks } = await deadSchedule("late-and-late");
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay-after"], delayMs: 18_000, maxFaults: 1 });
    await hubStub().advanceClock(parseDuration("1m"));
    const ticks = await lateTicks();
    await until(heard, (at) => at > 0, "the late answer");
    await until(async () => missed().length, (n) => n > 0, "the report");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
    expect(missed()[0]!.missedTicks).toBe(ticks);
  }, 60_000);

  it("a schedule the hub reported itself is not reported again when that kick's late answer comes", async () => {
    useNs = env.RUNMILL_ALERT;
    await deadSchedule("one-incident");
    // The first kick never reaches it; the second revives it and answers late.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["timeout"], delayMs: 10, maxFaults: 1 });
    await hubStub().advanceClock(parseDuration("1m"));
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay-after"], delayMs: 18_000, maxFaults: 1 });
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    expect(missed()).toHaveLength(1);
    await until(heard, (at) => at > 0, "the late answer");
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toHaveLength(1);
  }, 60_000);

  it("a late answer does not cut short the lease of a newer registration", async () => {
    await create("newer", parseDuration("1h"));
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["delay"], delayMs: 18_000, maxFaults: 1 });
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    // A change registers the schedule again, with a lease ten hours out,
    // while the kick's answer is still on its way.
    const until10h = (await hubNow()) + parseDuration("10h");
    await renew(until10h, 1);
    await new Promise((r) => setTimeout(r, 6_000));
    expect(chaosFaults(testEnv)).toHaveLength(1);
    expect((await registry())[0]!.dueAt).toBe(until10h + parseDuration("15m"));
  }, 60_000);

  it("a renewal between two unanswered kicks clears the first", async () => {
    useNs = env.RUNMILL_ALERT;
    await create("renewed-between", parseDuration("1h"));
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["timeout"], delayMs: 10, maxFaults: 2 });
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    await renew((await hubNow()) + parseDuration("1h"));
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    expect(chaosFaults(testEnv)).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
  }, 60_000);

  it("a renewal that lands while the second kick is out clears the first", async () => {
    useNs = env.RUNMILL_ALERT;
    await create("renewed-during", parseDuration("1h"));
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["kickSchedule"], modes: ["timeout"], delayMs: 2_000, maxFaults: 2 });
    await lapse();
    await hubStub().advanceClock(parseDuration("1m"));
    await lapse();
    const sweeping = hubStub().advanceClock(parseDuration("1m"));
    await until(async () => chaosFaults(testEnv).length, (n) => n === 2, "the second kick");
    await renew((await hubNow()) + parseDuration("1h"));
    await sweeping;
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
  }, 60_000);

  it.each([
    { what: "an interval", spec: { everyMs: parseDuration("1m") } },
    { what: "a cron", spec: { cron: "* * * * *", timezone: "America/New_York" } },
  ])("$what woken three days late fires one run for the latest tick and reports the rest", async ({ spec }) => {
    useNs = env.RUNMILL_ALERT;
    // The schedule's alarm is real: a tick that comes due while this runs
    // fires a run of its own, rightly, and a cron's ticks fall on the real
    // minute. So the test starts clear of the minute's turn, and wakes the
    // schedule just past one of its ticks.
    const intoMinute = Date.now() % 60_000;
    if (intoMinute > 55_000) await new Promise((r) => setTimeout(r, 60_000 - intoMinute + 100));
    const id = `late-${spec.cron ? "cron" : "every"}`;
    const created = await scheduleStub(`tick-log::${id}`).configureSchedule({
      env: testEnv,
      key: `tick-log::${id}`,
      taskId: "tick-log",
      queue: "tick-log",
      payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
      id,
      ...spec,
    });
    const s = scheduleStub(`tick-log::${id}`);
    // Two seconds past a tick by the schedule's clock, so its next one is
    // most of a minute of real time away.
    const pastTick = (((created.nextTick! + 2_000 - Date.now()) % 60_000) + 60_000) % 60_000;
    await s.advanceClock(parseDuration("3d") + pastTick);
    // Settled: the next tick is in the schedule's future again.
    const after = await until(
      () => s.scheduleState(),
      (st) => st.nextTick !== undefined && st.nextTick > Date.now() + parseDuration("3d"),
      "the schedule catching up"
    );
    await new Promise((r) => setTimeout(r, 500));
    const ticks = 3 * 24 * 60;
    expect(after.lastTick! - created.nextTick!).toBeGreaterThanOrEqual((ticks - 2) * 60_000);
    const runs = await queryRuns(useNs, {
      env: testEnv,
      taskId: "tick-log",
      since: Date.now() - 3_600_000,
      until: Date.now() + 3_600_000,
      limit: 50,
    });
    expect(runs).toHaveLength(1);
    const events = missed();
    expect(events).toHaveLength(1);
    expect(events[0]!.missedTicks).toBe((after.lastTick! - created.nextTick!) / 60_000);
    expect(events[0]!.lastMissedAt).toBe(after.lastTick! - 60_000);
  }, 120_000);

  it("leases taken in the same minute end spread over a quarter of an hour, the same for each schedule every time", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `spread-${i}`);
    for (const id of ids) await create(id, parseDuration("1m"));
    const first = new Map((await registry()).map((r) => [r.key, r.dueAt]));
    const due = [...first.values()];
    expect(Math.max(...due) - Math.min(...due)).toBeGreaterThan(parseDuration("10m"));
    expect(Math.max(...due) - Math.min(...due)).toBeLessThanOrEqual(parseDuration("15m") + 5_000);
    // A schedule's place in the spread is its own: renewing again lands it there again.
    for (const id of ids.slice(0, 5)) await create(id, parseDuration("2m"));
    for (const row of (await registry()).filter((r) => ids.slice(0, 5).includes(r.key.slice("tick-log::".length)))) {
      expect(Math.abs(row.dueAt - first.get(row.key)!)).toBeLessThan(5_000);
    }
  });

  it("a removal that reaches the hub after a newer registration leaves that registration", async () => {
    await create("again", parseDuration("1m"));
    const s = scheduleStub("tick-log::again");
    // The delete's removal is held on its way to the hub while the schedule
    // is created again, which registers it.
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["unregisterSchedule"], modes: ["delay"], delayMs: 800, maxFaults: 1 });
    const deleting = s.deleteSchedule();
    await until(async () => chaosFaults(testEnv).length, (n) => n === 1, "the held removal");
    const created = await create("again", parseDuration("1m"));
    await deleting;
    expect(created.active).toBe(true);
    expect((await registry()).map((r) => r.key)).toEqual(["tick-log::again"]);
    // So a lost alarm is still found.
    expect(await s.dropAlarm()).toBe(true);
    await s.advanceClock(parseDuration("2h"));
    await hubStub().advanceClock(parseDuration("2h"));
    const after = await until(() => s.scheduleState(), (st) => st.lastTick !== undefined, "the kick");
    expect(after.active).toBe(true);
  });

  it("a change to a shorter recurrence renews the lease for the new next tick", async () => {
    await create("shorter", parseDuration("1d"));
    const [before] = await registry();
    expect(before!.dueAt).toBeGreaterThan(Date.now() + parseDuration("24h"));
    // Every minute from now on: the lease must not still run a day out, or a
    // lost alarm goes unseen for most of it.
    await create("shorter", parseDuration("1m"));
    const [after] = await registry();
    expect(after!.dueAt - (await hubNow())).toBeLessThanOrEqual(parseDuration("1h") + parseDuration("30m"));
  });

  it("a schedule that holds no lease renews on its next tick", async () => {
    await create("unleased", parseDuration("1m"));
    const s = scheduleStub("tick-log::unleased");
    await runInDurableObject(s as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM _rm_meta WHERE key = 'hub_lease'`);
    });
    setChaosInjector(testEnv, { seed: 1, rate: 0 });
    await s.advanceClock(parseDuration("1m"));
    expect(chaosMethodCounts(testEnv)["alert.registerSchedule"]).toBe(1);
    await s.advanceClock(parseDuration("1m"));
    expect(chaosMethodCounts(testEnv)["alert.registerSchedule"]).toBe(1);
  });
});
