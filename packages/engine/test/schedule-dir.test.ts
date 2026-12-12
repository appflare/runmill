/**
 * Dynamic schedule directories: the rows a schedule keeps on its owner's
 * directory and on its shard, and the guarantees around them.
 *
 * The schedule owes those rows every change of its state and retries on its
 * alarm until each lands, so a write that fails is not lost. Writes carry the
 * schedule's version, so one that arrives late or twice cannot replace a newer
 * row or bring a deleted one back. A schedule stored before the directories
 * existed registers itself the first time it wakes. And no list query reads
 * past the rows it returns.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alertDOName,
  chaosFaults,
  compareScheduleCursor,
  MAX_INLINE_BYTES,
  queryRuns,
  runDOName,
  spillPrefix,
  chaosMethodCounts,
  parseDuration,
  scheduleDOName,
  scheduleDirNextRun,
  scheduleDirStatement,
  scheduleOwnerDOName,
  scheduleShardDOName,
  setChaosInjector,
  shardIndexFor,
  SCHEDULE_DIR_SHARDS,
  type AlertDelivery,
  type ScheduleDirCursor,
  type ScheduleDirEntry,
  type ScheduleDirRow,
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
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active?: boolean;
    payloadJson?: string;
    id?: string;
    externalId?: string;
    tags?: string[];
    concurrencyKey?: string;
  }): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  setScheduleActive(args: { active: boolean }): Promise<ScheduleState>;
  deleteSchedule(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
  dropAlarm(): Promise<boolean>;
  kickSchedule(args?: { fromHub?: boolean }): Promise<ScheduleState>;
}

interface DirStub {
  scheduleDirPut(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    entry: ScheduleDirEntry;
  }): Promise<{ applied: boolean; stale?: true }>;
  scheduleDirRemove(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    taskId: string;
    id: string;
    version: number;
  }): Promise<{ applied: boolean; stale?: true }>;
  scheduleDirList(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    taskId?: string;
    after?: ScheduleDirCursor;
    limit?: number;
  }): Promise<ScheduleDirRow[]>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `sdir${++uniq}-${crypto.randomUUID().slice(0, 6)}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const TASK = "tick-log";
const ns = () => env.RUNMILL;
const scheduleStub = (id: string, n: DurableObjectNamespace = ns()) =>
  n.get(n.idFromName(scheduleDOName(testEnv, `${TASK}::${id}`))) as unknown as ScheduleStub;
const shardOf = (id: string, taskId = TASK) => shardIndexFor(`${taskId}::${id}`, SCHEDULE_DIR_SHARDS);
const shardStub = (i: number) =>
  ns().get(ns().idFromName(scheduleShardDOName(testEnv, i))) as unknown as DirStub;
const ownerStub = (owner: string) =>
  ns().get(ns().idFromName(scheduleOwnerDOName(testEnv, owner))) as unknown as DirStub;

const shardRows = (id: string) =>
  shardStub(shardOf(id)).scheduleDirList({
    env: testEnv,
    role: "schedshard",
    key: String(shardOf(id)),
    taskId: TASK,
  });
const ownerRows = (owner: string) =>
  ownerStub(owner).scheduleDirList({ env: testEnv, role: "schedowner", key: owner });

const create = (
  id: string,
  extra: Partial<Parameters<ScheduleStub["configureSchedule"]>[0]> = {},
  n?: DurableObjectNamespace
) =>
  scheduleStub(id, n).configureSchedule({
    env: testEnv,
    key: `${TASK}::${id}`,
    taskId: TASK,
    queue: TASK,
    everyMs: parseDuration("1h"),
    payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
    id,
    ...extra,
  });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const entry = (over: Partial<ScheduleDirEntry>): ScheduleDirEntry => ({
  taskId: TASK,
  id: "x",
  active: true,
  everyMs: 60_000,
  anchor: 0,
  createdAt: 0,
  updatedAt: 0,
  version: 1,
  ...over,
});

describe("directory rows", () => {
  it("a create lands on the shard and the owner before it returns", async () => {
    const state = await create("a", { externalId: "u1" });
    expect(state).toMatchObject({ id: "a", externalId: "u1", active: true });
    expect(state.directoryPending).toBeUndefined();
    expect((await shardRows("a")).map((r) => [r.id, r.externalId])).toEqual([["a", "u1"]]);
    expect((await ownerRows("u1")).map((r) => r.id)).toEqual(["a"]);
  });

  it("an owner change moves the row, and clearing the owner removes it", async () => {
    await create("a", { externalId: "u1" });
    await create("a", { externalId: "u2" });
    expect(await ownerRows("u1")).toEqual([]);
    expect((await ownerRows("u2")).map((r) => r.id)).toEqual(["a"]);
    await create("a");
    expect(await ownerRows("u2")).toEqual([]);
    expect((await shardRows("a")).map((r) => r.externalId)).toEqual([undefined]);
  });

  it("sends what the next run is worked out from, not the next run itself", async () => {
    // A listing of everything asks each of sixteen shards for a page and
    // keeps one page of the merge, so the next run is worked out by the
    // listing for the rows it returns, not by each shard for each row it sent.
    const created = await create("a", { externalId: "u1" });
    const [row] = await shardRows("a");
    expect(row).not.toHaveProperty("nextRunAt");
    expect(scheduleDirNextRun(row!, Date.now())).toBe(created.nextTick);
    await scheduleStub("a").setScheduleActive({ active: false });
    const [paused] = await ownerRows("u1");
    expect(paused!.active).toBe(false);
    expect(scheduleDirNextRun(paused!, Date.now())).toBeUndefined();
  });

  it("a code-defined schedule writes no directory", async () => {
    const s = ns().get(ns().idFromName(scheduleDOName(testEnv, "beat"))) as unknown as ScheduleStub;
    await s.configureSchedule({
      env: testEnv,
      key: "beat",
      taskId: TASK,
      queue: TASK,
      everyMs: parseDuration("1h"),
      active: true,
    });
    const all = await Promise.all(
      Array.from({ length: SCHEDULE_DIR_SHARDS }, (_, i) =>
        shardStub(i).scheduleDirList({ env: testEnv, role: "schedshard", key: String(i) })
      )
    );
    expect(all.flat()).toEqual([]);
  });

  it("a tick writes to no directory", async () => {
    await create("a", { externalId: "u1" });
    // Armed with no faults, chaos only counts the calls each object makes.
    setChaosInjector(testEnv, { seed: 1, rate: 0 });
    await scheduleStub("a").advanceClock(parseDuration("61m"));
    const counts = chaosMethodCounts(testEnv);
    expect(Object.keys(counts).filter((k) => k.startsWith("sched"))).toEqual([]);
    expect(counts["queue.enqueue"]).toBe(1);
  });
});

describe("reliable registration", () => {
  it("a write that fails is retried on the alarm until it lands", async () => {
    // Every attempt the create makes fails before it reaches the shard:
    // `retryDOCall` tries three times.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["scheduleDirPut"],
      modes: ["before"],
      maxFaults: 3,
    });
    const state = await create("a");
    expect(chaosFaults(testEnv)).toHaveLength(3);
    expect(state.directoryPending).toBe(true);
    expect(await shardRows("a")).toEqual([]);
    // The schedule's own alarm sends it again.
    await until(() => shardRows("a"), (rows) => rows.length === 1, "the retried write");
    const after = await until(
      () => scheduleStub("a").scheduleState(),
      (s) => s.directoryPending === undefined,
      "the debt clearing"
    );
    expect(after.active).toBe(true);
  });

  it("a removal that fails finishes later, and the deleted schedule then holds nothing", async () => {
    await create("a", { externalId: "u1" });
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["scheduleDirRemove"],
      modes: ["before"],
      maxFaults: 6,
    });
    expect(await scheduleStub("a").deleteSchedule()).toBe(true);
    const pending = await scheduleStub("a").scheduleState();
    expect(pending).toEqual({ active: false, directoryPending: true });
    expect((await shardRows("a")).map((r) => r.id)).toEqual(["a"]);
    expect((await ownerRows("u1")).map((r) => r.id)).toEqual(["a"]);
    await until(
      async () => [...(await shardRows("a")), ...(await ownerRows("u1"))],
      (rows) => rows.length === 0,
      "the retried removal"
    );
    await until(
      () => scheduleStub("a").scheduleState(),
      (s) => s.directoryPending === undefined,
      "the debt clearing"
    );
    expect(await scheduleStub("a").scheduleState()).toEqual({ active: false });
  });

  it("an older write that arrives after a newer one does not replace it", async () => {
    // The first create's shard write is held back; the second create's lands
    // first, then the first one arrives.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["scheduleDirPut"],
      modes: ["delay"],
      delayMs: 600,
      targets: [scheduleShardDOName(testEnv, shardOf("a"))],
      maxFaults: 1,
    });
    const first = create("a", { everyMs: parseDuration("1h") });
    await new Promise((r) => setTimeout(r, 100));
    await create("a", { everyMs: parseDuration("2h") });
    expect((await shardRows("a")).map((r) => r.everyMs)).toEqual([parseDuration("2h")]);
    await first;
    expect(chaosFaults(testEnv).map((f) => f.mode)).toEqual(["delay"]);
    expect((await shardRows("a")).map((r) => r.everyMs)).toEqual([parseDuration("2h")]);
  });

  it("an older write that arrives after a removal does not bring the row back", async () => {
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["scheduleDirPut"],
      modes: ["delay"],
      delayMs: 600,
      targets: [scheduleShardDOName(testEnv, shardOf("a"))],
      maxFaults: 1,
    });
    const first = create("a");
    await new Promise((r) => setTimeout(r, 100));
    expect(await scheduleStub("a").deleteSchedule()).toBe(true);
    await first;
    expect(chaosFaults(testEnv).map((f) => f.mode)).toEqual(["delay"]);
    expect(await shardRows("a")).toEqual([]);
  });
});

describe("the directory's version check", () => {
  const key = () => String(shardOf("x"));
  const put = (e: ScheduleDirEntry) =>
    shardStub(shardOf("x")).scheduleDirPut({ env: testEnv, role: "schedshard", key: key(), entry: e });
  const remove = (version: number) =>
    shardStub(shardOf("x")).scheduleDirRemove({
      env: testEnv,
      role: "schedshard",
      key: key(),
      taskId: TASK,
      id: "x",
      version,
    });
  const rows = () =>
    shardStub(shardOf("x")).scheduleDirList({ env: testEnv, role: "schedshard", key: key() });

  it("keeps the newest of two puts whatever their order", async () => {
    expect(await put(entry({ version: 2, everyMs: 120_000 }))).toEqual({ applied: true });
    // An older write is refused as stale, which is what the chaos campaign
    // counts to know the version check was exercised and not just a retry.
    expect(await put(entry({ version: 1, everyMs: 60_000 }))).toEqual({ applied: false, stale: true });
    expect((await rows()).map((r) => r.everyMs)).toEqual([120_000]);
    // A duplicate of the current version changes nothing, and is not stale.
    expect(await put(entry({ version: 2, everyMs: 999_000 }))).toEqual({ applied: false });
    expect((await rows()).map((r) => r.everyMs)).toEqual([120_000]);
  });

  it("does not let an older removal delete a newer row", async () => {
    await put(entry({ version: 5 }));
    expect(await remove(4)).toEqual({ applied: false, stale: true });
    expect(await rows()).toHaveLength(1);
  });

  it("does not let an older put revive a removed row, and lets a newer one", async () => {
    await put(entry({ version: 1 }));
    expect(await remove(3)).toEqual({ applied: true });
    expect(await remove(3)).toEqual({ applied: false });
    expect(await remove(2)).toEqual({ applied: false, stale: true });
    expect(await put(entry({ version: 2 }))).toEqual({ applied: false, stale: true });
    expect(await rows()).toEqual([]);
    expect(await put(entry({ version: 4 }))).toEqual({ applied: true });
    expect(await rows()).toHaveLength(1);
  });

  it("orders keys as SQLite does, past U+FFFF too, so a merge and a cursor agree with the pages", async () => {
    // JavaScript's < compares UTF-16 code units: an astral character (a
    // surrogate pair from U+D800) sorts before U+E000..U+FFFF, where SQLite,
    // comparing UTF-8 bytes, puts it after.
    const ids = ["a", "\u{1F600}", "\uFF5E", "\uE000", "z", "\u{10FFFF}", "\uD7FF", "a\u{1F600}", "a\uFFFD"];
    expect("\u{1F600}" < "\uFF5E").toBe(true);
    expect(compareScheduleCursor({ taskId: TASK, id: "\u{1F600}" }, { taskId: TASK, id: "\uFF5E" })).toBe(1);
    const stub = ownerStub("astral");
    for (const [i, id] of ids.entries()) {
      await stub.scheduleDirPut({
        env: testEnv,
        role: "schedowner",
        key: "astral",
        entry: entry({ id, externalId: "astral", version: i + 1 }),
      });
    }
    const list = (after?: ScheduleDirCursor, limit?: number) =>
      stub.scheduleDirList({ env: testEnv, role: "schedowner", key: "astral", after, limit });
    const sqliteOrder = (await list()).map((r) => r.id);
    expect(sqliteOrder).toEqual([...ids].sort((x, y) => compareScheduleCursor({ taskId: TASK, id: x }, { taskId: TASK, id: y })));
    // Paging two at a time with each page's last row as the cursor returns
    // every row once, in the same order.
    const paged: string[] = [];
    let after: ScheduleDirCursor | undefined;
    for (;;) {
      const page = (await list(after, 2)).slice(0, 2);
      if (page.length === 0) break;
      paged.push(...page.map((r) => r.id));
      after = { taskId: TASK, id: page[page.length - 1]!.id };
    }
    expect(paged).toEqual(sqliteOrder);
  });

  it("answers an unknown directory with nothing and does not create it", async () => {
    const stub = ownerStub("nobody");
    expect(await stub.scheduleDirList({ env: testEnv, role: "schedowner", key: "nobody" })).toEqual([]);
    const tables = await runInDurableObject(stub as unknown as DurableObjectStub, async (_i, state) =>
      state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray()
    );
    expect(tables).toEqual([]);
  });
});

describe("a schedule that does not exist, and one deleted long ago", () => {
  const tablesOf = (stub: ScheduleStub) =>
    runInDurableObject(stub as unknown as DurableObjectStub, async (_i, state) =>
      state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray()
    );

  it("a read, pause, resume, delete or kick of one that never existed stores nothing", async () => {
    const stub = scheduleStub("never");
    expect(await stub.scheduleState()).toEqual({ active: false });
    expect(await stub.setScheduleActive({ active: false })).toEqual({ active: false });
    expect(await stub.setScheduleActive({ active: true })).toEqual({ active: false });
    expect(await stub.kickSchedule()).toEqual({ active: false });
    expect(await stub.kickSchedule({ fromHub: true })).toEqual({ active: false });
    expect((await tablesOf(stub)).length).toBe(0);
    expect(await stub.deleteSchedule()).toBe(false);
    expect(await tablesOf(stub)).toEqual([]);
  });

  it("clears its storage once the removals have landed and the directories forgot them", async () => {
    const stub = scheduleStub("gone");
    await create("gone", { externalId: "u1" });
    const before = await shardRows("gone");
    expect(await stub.deleteSchedule()).toBe(true);
    await until(() => stub.scheduleState(), (s) => s.directoryPending !== true, "the removals");
    expect(await shardRows("gone")).toEqual([]);
    expect(await tablesOf(stub)).not.toEqual([]);
    // Within the directories' memory of the removal, the object keeps the
    // version it must stay above.
    await stub.advanceClock(parseDuration("6d"));
    expect(await tablesOf(stub)).not.toEqual([]);
    await stub.advanceClock(parseDuration("2d"));
    expect(await tablesOf(stub)).toEqual([]);
    const alarm = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();

    // Created again, it lists, with a version above the one it had.
    const again = await create("gone", { externalId: "u1" });
    expect(again.active).toBe(true);
    await until(() => shardRows("gone"), (rows) => rows.length === 1, "the new row");
    const version = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      Number(state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'sched_version'`).one().value)
    );
    expect(before).toHaveLength(1);
    expect(version).toBeGreaterThan(0);
  });

  it("a create before the storage is cleared keeps it", async () => {
    const stub = scheduleStub("back");
    await create("back");
    await stub.deleteSchedule();
    await until(() => stub.scheduleState(), (s) => s.directoryPending !== true, "the removals");
    await create("back");
    await stub.advanceClock(parseDuration("8d"));
    expect((await stub.scheduleState()).active).toBe(true);
    expect(await tablesOf(stub)).not.toEqual([]);
  });
});

describe("a schedule stored before the directories", () => {
  /**
   * The shape an older engine stored: a payload and a `${taskId}::${id}` key,
   * but no id field. Configuring without `id` writes exactly that.
   */
  const legacy = (id: string) =>
    scheduleStub(id).configureSchedule({
      env: testEnv,
      key: `${TASK}::${id}`,
      taskId: TASK,
      queue: TASK,
      everyMs: parseDuration("1h"),
      active: true,
      payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
    });

  it("registers itself the first time its alarm fires", async () => {
    await legacy("old");
    expect(await shardRows("old")).toEqual([]);
    await scheduleStub("old").advanceClock(parseDuration("61m"));
    const [row] = await until(() => shardRows("old"), (r) => r.length === 1, "registration");
    expect(row).toMatchObject({ id: "old", taskId: TASK, active: true });
  });

  it("registers itself after a read, through its alarm", async () => {
    await legacy("read");
    const state = await scheduleStub("read").scheduleState();
    expect(state.id).toBe("read");
    await until(() => shardRows("read"), (r) => r.length === 1, "registration");
  });
});

describe("list queries", () => {
  it("are ranges of the primary key with a limit", async () => {
    await create("a");
    const shapes = [
      scheduleDirStatement({ limit: 100 }),
      scheduleDirStatement({ limit: 100, after: { taskId: TASK, id: "a" } }),
      scheduleDirStatement({ limit: 100, taskId: TASK }),
      scheduleDirStatement({ limit: 100, taskId: TASK, after: { taskId: TASK, id: "a" } }),
    ];
    const plans = await runInDurableObject(
      shardStub(shardOf("a")) as unknown as DurableObjectStub,
      async (_i, state) =>
        shapes.map((stmt) =>
          state.storage.sql
            .exec(`EXPLAIN QUERY PLAN ${stmt.sql}`, ...stmt.params)
            .toArray()
            .map((r) => String((r as { detail: string }).detail))
            .join(" | ")
        )
    );
    for (const plan of plans) {
      // A seek or an ordered walk of the primary key, never a sort. An object
      // the ladder built keys the table by an index beside its rowid; a lean
      // one is keyed by the primary key itself (WITHOUT ROWID).
      expect(plan).toMatch(/sqlite_autoindex_sched_dir_1|USING PRIMARY KEY|^SCAN sched_dir$/);
      expect(plan).not.toMatch(/TEMP B-TREE/);
    }
    // The cursor and the task are seeks, not a walk from the top.
    expect(plans[1]).toMatch(/SEARCH sched_dir USING (?:INDEX sqlite_autoindex_sched_dir_1|PRIMARY KEY) \(\(task_id,schedule_id\)>\(\?,\?\)\)/);
    expect(plans[2]).toMatch(/SEARCH sched_dir USING (?:INDEX sqlite_autoindex_sched_dir_1|PRIMARY KEY) \(task_id=\? AND schedule_id>\?\)/);
    expect(plans[3]).toMatch(/SEARCH sched_dir USING (?:INDEX sqlite_autoindex_sched_dir_1|PRIMARY KEY) \(task_id=\? AND schedule_id>\?\)/);
  });
});

describe("pause and resume", () => {
  const alertNs = () => env.RUNMILL_ALERT;
  const forEnv = () => alertDeliveries.filter((d) => d.delivery.env === testEnv);

  it("fires nothing while paused and reports no missed ticks for the span", async () => {
    const s = scheduleStub("p", alertNs());
    const created = await create("p", { everyMs: parseDuration("15m") }, alertNs());
    expect(created.nextTick).toBeDefined();
    const paused = await s.setScheduleActive({ active: false });
    expect(paused).toMatchObject({ active: false, nextTick: undefined });
    // Eight intervals pass while paused.
    await s.advanceClock(parseDuration("2h") + 1000);
    expect((await s.scheduleState()).lastTick).toBeUndefined();
    const resumed = await s.setScheduleActive({ active: true });
    // The next tick is a whole interval after the resume, not the backlog.
    const resumedAt = resumed.updatedAt!;
    expect(resumed.nextTick).toBe(resumedAt + parseDuration("15m"));
    await s.advanceClock(parseDuration("16m"));
    const fired = await until(() => s.scheduleState(), (st) => st.lastTick !== undefined, "a tick");
    expect(fired.lastTick).toBe(resumed.nextTick);
    // Give a missed-tick alert time to arrive, then check there is none.
    await new Promise((r) => setTimeout(r, 300));
    const missed = forEnv().filter((d) => (d.delivery as AlertDelivery).event.type === "schedule.missed");
    expect(missed).toEqual([]);
    // Nor did the hub's watchdog keep a row for it while it was paused.
    const registry = await runInDurableObject(
      alertNs().get(alertNs().idFromName(alertDOName(testEnv))) as unknown as DurableObjectStub,
      async (_i, state) =>
        state.storage.sql.exec(`SELECT key FROM schedule_registry`).toArray().map((r) => r.key)
    );
    expect(registry).toEqual([`${TASK}::p`]);
  });

  it("a create on a paused schedule keeps it paused unless active is passed", async () => {
    await create("q");
    await scheduleStub("q").setScheduleActive({ active: false });
    expect((await create("q", { everyMs: parseDuration("2h") })).active).toBe(false);
    expect((await create("q", { active: true })).active).toBe(true);
    expect((await create("r", { active: false })).active).toBe(false);
  });

  it("refuses to pause a code-defined schedule", async () => {
    const s = ns().get(ns().idFromName(scheduleDOName(testEnv, "beat"))) as unknown as ScheduleStub;
    await s.configureSchedule({
      env: testEnv,
      key: "beat",
      taskId: TASK,
      queue: TASK,
      everyMs: parseDuration("1h"),
      active: true,
    });
    await expect(s.setScheduleActive({ active: false })).rejects.toThrow(/defined in code/);
  });
});

describe("labels", () => {
  it("validates tags and the concurrency key the way a trigger does", async () => {
    await expect(create("bad", { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).rejects.toThrow(
      /too many tags/
    );
    await expect(create("bad", { concurrencyKey: "" })).rejects.toThrow(/invalid concurrencyKey/);
    await expect(create("bad", { tags: [""] })).rejects.toThrow(/invalid tag/);
  });
});

describe("a reset between a change and its alarm", () => {
  /** The schedule object's alarm, read on whatever instance answers now. */
  const alarmOf = async (id: string): Promise<number | null> => {
    for (let i = 0; ; i++) {
      try {
        return await runInDurableObject(scheduleStub(id) as unknown as DurableObjectStub, (_i, state) =>
          state.storage.getAlarm()
        );
      } catch (err) {
        // The first call after a reset may land on the dropped instance.
        if (i >= 5) throw err;
      }
    }
  };
  /** Start `call`, hold the hub call it makes, and reset the object meanwhile. */
  const resetDuring = async (id: string, method: string, call: () => Promise<unknown>) => {
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: [method],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    const pending = call().catch(() => undefined);
    await until(async () => chaosFaults(testEnv).length, (n) => n === 1, `the ${method} call`);
    await runInDurableObject(scheduleStub(id) as unknown as DurableObjectStub, async (_i, state) => {
      state.abort("reset while the hub call is out");
    }).catch(() => undefined);
    await pending;
    setChaosInjector(testEnv, undefined);
  };
  const registry = () =>
    runInDurableObject(
      ns().get(ns().idFromName(alertDOName(testEnv))) as unknown as DurableObjectStub,
      async (_i, state) => state.storage.sql.exec(`SELECT key FROM schedule_registry`).toArray().map((r) => r.key)
    );

  it("a create is armed before it calls the hub", async () => {
    await resetDuring("c", "registerSchedule", () => create("c"));
    expect((await scheduleStub("c").scheduleState()).active).toBe(true);
    expect(await alarmOf("c")).not.toBeNull();
  });

  it("a resume is armed before it calls the hub, and resuming again settles what it still owes", async () => {
    await create("r", { externalId: "u1" });
    await scheduleStub("r").setScheduleActive({ active: false });
    await resetDuring("r", "registerSchedule", () => scheduleStub("r").setScheduleActive({ active: true }));
    expect(await alarmOf("r")).not.toBeNull();
    // The SDK retries a call that failed: the schedule is already active, and
    // the retry finishes what the reset cut off, the hub's lease included.
    expect(await registry()).toEqual([]);
    const again = await scheduleStub("r").setScheduleActive({ active: true });
    expect(again.active).toBe(true);
    expect(await alarmOf("r")).toBe(again.nextTick);
    expect(await registry()).toEqual([`${TASK}::r`]);
  });

  it("a tick is armed for the next one before it renews its lease", async () => {
    // Ticks two hours apart, so every tick renews.
    await create("t", { everyMs: parseDuration("2h") });
    await resetDuring("t", "registerSchedule", () => scheduleStub("t").advanceClock(parseDuration("2h")));
    const state = await scheduleStub("t").scheduleState();
    expect(state.lastTick).toBeDefined();
    expect(await alarmOf("t")).not.toBeNull();
  });

  it("a delete of a paused schedule is armed for its directory removals before it calls the hub", async () => {
    await create("d", { externalId: "u1" });
    await scheduleStub("d").setScheduleActive({ active: false });
    // The reset lands before the removals are sent, so the alarm is all that
    // sends them.
    await resetDuring("d", "unregisterSchedule", () => scheduleStub("d").deleteSchedule());
    expect(await alarmOf("d")).not.toBeNull();
    await until(
      async () => [...(await shardRows("d")), ...(await ownerRows("u1"))],
      (rows) => rows.length === 0,
      "the removals"
    );
  });
});

describe("a large payload", () => {
  interface RunStateStub {
    getState(): Promise<{ payloadJson: string; status: string }>;
  }
  const big = (fill: string, bytes: number) => superjson.stringify({ blob: fill.repeat(bytes) });
  const scheduleObjects = async () =>
    (await env.R2_PAYLOADS.list({ prefix: `runmill/spill/${testEnv}/schedules/` })).objects.map((o) => o.key);

  it("keeps a payload above the spill threshold in R2, and each run its own copy", async () => {
    const spillNs = env.RUNMILL_SPILL;
    const first = big("a", 2_000);
    const created = await create("big", { payloadJson: first }, spillNs);
    expect(created.payloadJson).toBe(first);
    const [stored] = await scheduleObjects();
    expect(stored).toBeDefined();
    expect(await (await env.R2_PAYLOADS.get(stored!))!.text()).toBe(first);
    expect((await scheduleStub("big", spillNs).scheduleState()).payloadJson).toBe(first);

    await scheduleStub("big", spillNs).advanceClock(parseDuration("61m"));
    const [run] = await until(
      () => queryRuns(spillNs, { env: testEnv, taskId: TASK, since: Date.now() - 3_600_000, until: Date.now() + 7_200_000, limit: 5 }),
      (rows) => rows.length === 1,
      "the tick's run"
    );
    const runStub = spillNs.get(spillNs.idFromName(runDOName(testEnv, run!.runId))) as unknown as RunStateStub;
    expect((await runStub.getState()).payloadJson).toBe(first);
    const runCopies = (await env.R2_PAYLOADS.list({ prefix: spillPrefix(testEnv, run!.runId) })).objects;
    expect(runCopies).toHaveLength(1);

    // A new payload replaces the schedule's object, and the run keeps its own.
    const second = big("b", 3_000);
    expect((await create("big", { payloadJson: second }, spillNs)).payloadJson).toBe(second);
    const after = await until(scheduleObjects, (keys) => keys.length === 1 && keys[0] !== stored, "the old object's delete");
    expect(await (await env.R2_PAYLOADS.get(after[0]!))!.text()).toBe(second);
    expect((await runStub.getState()).payloadJson).toBe(first);

    // A small one is kept inline, and the object goes.
    await create("big", { payloadJson: superjson.stringify({ small: true }) }, spillNs);
    await until(scheduleObjects, (keys) => keys.length === 0, "the object's delete on a small payload");
    await create("big", { payloadJson: second }, spillNs);
    await until(scheduleObjects, (keys) => keys.length === 1, "a large payload stored again");
    expect(await scheduleStub("big", spillNs).deleteSchedule()).toBe(true);
    await until(scheduleObjects, (keys) => keys.length === 0, "the object's delete on a delete");
  });

  it("refuses a payload over the inline limit without an R2 binding, storing nothing", async () => {
    await expect(create("huge", { payloadJson: big("x", MAX_INLINE_BYTES) })).rejects.toThrow(
      /payload of \d+ bytes exceeds the 1048576 byte limit/
    );
    const state = await scheduleStub("huge").scheduleState();
    expect([state.active, state.taskId, state.payloadJson]).toEqual([false, undefined, undefined]);
    // At the limit it is stored.
    const fits = big("x", MAX_INLINE_BYTES - 32);
    expect((await create("huge", { payloadJson: fits })).payloadJson).toBe(fits);
  });
});

describe("a change while a tick is enqueuing", () => {
  const alertNs = () => env.RUNMILL_ALERT;
  const s = (id: string) => scheduleStub(id, alertNs());
  const hub = () =>
    alertNs().get(alertNs().idFromName(alertDOName(testEnv))) as unknown as {
      advanceClock(ms: number): Promise<void>;
    };
  const registry = () =>
    runInDurableObject(hub() as unknown as DurableObjectStub, async (_i, state) =>
      state.storage.sql.exec(`SELECT key FROM schedule_registry`).toArray().map((r) => r.key)
    );
  const missed = () =>
    alertDeliveries.filter(
      (d) => d.delivery.env === testEnv && (d.delivery as AlertDelivery).event.type === "schedule.missed"
    );
  /** The tick rows and the lease, as a full schedule keeps them (a lean one's `sched_ticks` read as those). */
  const meta = (id: string) =>
    runInDurableObject(s(id) as unknown as DurableObjectStub, async (_i, state) => {
      const out: Record<string, string> = {};
      for (const r of state.storage.sql
        .exec(`SELECT key, value FROM _rm_meta WHERE key IN ('next_tick', 'last_tick', 'sched_ticks', 'hub_lease')`)
        .toArray()) {
        if (r.key !== "sched_ticks") {
          out[String(r.key)] = String(r.value);
          continue;
        }
        const t = JSON.parse(String(r.value)) as { n?: number; l?: number };
        if (t.n !== undefined) out.next_tick = String(t.n);
        if (t.l !== undefined) out.last_tick = String(t.l);
      }
      return out;
    });
  /** Fire the next tick with its enqueue held, and run `during` meanwhile. */
  const tickWith = async (id: string, during: () => Promise<unknown>) => {
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["enqueue"], modes: ["delay"], delayMs: 800, maxFaults: 1 });
    const ticking = s(id).advanceClock(parseDuration("61m"));
    await until(async () => chaosFaults(testEnv).length, (n) => n === 1, "the held enqueue");
    await during();
    await ticking;
    setChaosInjector(testEnv, undefined);
  };

  it("a pause leaves no next tick and no lease on the hub", async () => {
    await create("p", {}, alertNs());
    // The hub holds the lease the create took.
    expect(await registry()).toEqual([`${TASK}::p`]);
    await tickWith("p", () => s("p").setScheduleActive({ active: false }));
    const state = await s("p").scheduleState();
    expect(state).toMatchObject({ active: false, nextTick: undefined });
    // The tick did fire; only what it would have written after is gone.
    expect(await meta("p")).toEqual({ last_tick: String(state.lastTick) });
    expect(await registry()).toEqual([]);
    await hub().advanceClock(parseDuration("4h"));
    await new Promise((r) => setTimeout(r, 200));
    expect(missed()).toEqual([]);
  });

  it("a delete leaves nothing behind, and a create of the same id starts with no last tick", async () => {
    await create("d", {}, alertNs());
    await tickWith("d", () => s("d").deleteSchedule());
    expect(await meta("d")).toEqual({});
    expect(await registry()).toEqual([]);
    const again = await create("d", {}, alertNs());
    expect(again.lastTick).toBeUndefined();
  });

  it("an update keeps the next tick it set", async () => {
    await create("u", {}, alertNs());
    let updated: ScheduleState | undefined;
    await tickWith("u", async () => {
      updated = await create("u", { everyMs: parseDuration("3h") }, alertNs());
    });
    expect((await s("u").scheduleState()).nextTick).toBe(updated!.nextTick);
  });
});

describe("the watchdog and a stale registry row", () => {
  it("drops the row of a paused schedule whose removal never reached the hub, and reports nothing", async () => {
    const alertNs = env.RUNMILL_ALERT;
    const s = scheduleStub("stale", alertNs);
    await create("stale", { everyMs: parseDuration("15m") }, alertNs);
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["unregisterSchedule"], modes: ["before"], maxFaults: 3 });
    await s.setScheduleActive({ active: false });
    setChaosInjector(testEnv, undefined);
    const hub = alertNs.get(alertNs.idFromName(alertDOName(testEnv))) as unknown as {
      advanceClock(ms: number): Promise<void>;
    };
    const registry = () =>
      runInDurableObject(hub as unknown as DurableObjectStub, async (_i, state) =>
        state.storage.sql.exec(`SELECT key FROM schedule_registry`).toArray().map((r) => r.key)
      );
    expect(await registry()).toEqual([`${TASK}::stale`]);
    for (let i = 0; i < 4; i++) await hub.advanceClock(parseDuration("2h"));
    await new Promise((r) => setTimeout(r, 200));
    expect(await registry()).toEqual([]);
    expect(
      alertDeliveries.filter(
        (d) => d.delivery.env === testEnv && (d.delivery as AlertDelivery).event.type === "schedule.missed"
      )
    ).toEqual([]);
  });
});

describe("creating again with the same id", () => {
  it("keeps the next tick when the recurrence is unchanged, whatever else changes", async () => {
    const first = await create("same", { externalId: "u1" });
    const s = scheduleStub("same");
    // Fifty minutes into a one-hour interval.
    await s.advanceClock(parseDuration("50m"));
    const again = await create("same", { externalId: "u1" });
    expect(again.nextTick).toBe(first.nextTick);
    const changed = await create("same", {
      externalId: "u2",
      tags: ["t"],
      concurrencyKey: "k",
      payloadJson: superjson.stringify({ scheduledAt: new Date(1) }),
    });
    expect(changed.nextTick).toBe(first.nextTick);
    // It fires on time, ten minutes later.
    await s.advanceClock(parseDuration("11m"));
    expect((await s.scheduleState()).lastTick).toBe(first.nextTick);
  });

  it("restarts the interval when the recurrence or the time zone changes", async () => {
    const first = await create("moved");
    const s = scheduleStub("moved");
    await s.advanceClock(parseDuration("50m"));
    const every = await create("moved", { everyMs: parseDuration("2h") });
    expect(every.nextTick).toBeGreaterThan(first.nextTick! + parseDuration("1h"));
    const zoned = await create("moved", { everyMs: parseDuration("2h"), timezone: "Europe/London" });
    expect(zoned.nextTick).toBeGreaterThan(every.nextTick!);
  });

  it("a create that resumes a paused schedule restarts it from now", async () => {
    const first = await create("resumed");
    const s = scheduleStub("resumed");
    await s.setScheduleActive({ active: false });
    await s.advanceClock(parseDuration("50m"));
    const resumed = await create("resumed", { active: true });
    expect(resumed.nextTick).toBeGreaterThanOrEqual(first.nextTick! + parseDuration("50m"));
    expect(resumed.nextTick).toBeLessThan(first.nextTick! + parseDuration("51m"));
  });
});
