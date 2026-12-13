/**
 * Storage layouts (see `src/do/layout.ts`).
 *
 * A new object is lean: only its role's tables, in their current shape, with
 * the rarely used ones created on first write. An object the migration
 * ladder built keeps every table and climbs the rungs since. These tests hold
 * the lean layout to the ladder's shapes, pin what each role creates, check
 * the lazy tables, show that an engine before format 32 refuses a lean
 * object, and carry objects written at format 25 through the real rungs into
 * use. `lean-layouts.ts` freezes the lean layout of each format, so a later
 * rung is checked on lean objects of every earlier format as well.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  bootstrapMeta,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  EngineFormatError,
  ensureFormat,
  indexDOName,
  queryRuns,
  alertDOName,
  appsDOName,
  batchDOName,
  poolDOName,
  queueDOName,
  runDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  setLegacyLayout,
  shardOf,
  tagDOName,
  tokenDOName,
  type BatchId,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { formatMeta, metaSet } from "../src/do/schema";
import { legacyLayoutFor } from "../src/test-hooks";
import {
  LEAN_FORMAT,
  LEAN_TABLES,
  ROLE_TABLES,
  createLeanLayout,
  createLeanTable,
  createStoredObject,
  ifTable,
  metaIsView,
  writeStoredObject,
  type LeanTable,
} from "../src/do/layout";
import { LEAN_LANE_TRIGGERS } from "../src/do/lanes";
import type { DORole } from "../src/do/naming";
import { FROZEN_LEAN_LAYOUTS } from "./fixtures/lean-layouts";
import { FROZEN_RUNS } from "./fixtures/frozen-runs";
import { editStep, readSteps } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

let seq = 0;
/** An environment whose new objects are lean in either test project. */
const leanEnv = (tag: string) => {
  const e = `layout${++seq}${tag}`;
  setLegacyLayout(e, false);
  return e;
};
const stubOf = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const raw = (name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as DurableObjectStub;
/** A fresh object nothing in the engine has touched, for raw SQL. */
const scratch = () => raw(`layout-scratch-${++seq}`);

// Schema shapes, read inside an object.

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt: unknown;
  pk: number;
}
interface Shape {
  tables: Record<string, { columns: Column[]; withoutRowid: boolean; autoincrement: boolean }>;
  indexes: Record<string, { table: string; unique: boolean; columns: string[]; where: string | null }>;
  triggers: Record<string, string>;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function shapeOf(sql: SqlStorage): Shape {
  const objects = sql
    .exec(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL`)
    .toArray()
    .map((r) => ({ type: String(r.type), name: String(r.name), table: String(r.tbl_name), sql: String(r.sql) }))
    .filter((o) => !o.name.startsWith("_cf_") && o.name !== "sqlite_sequence");
  const shape: Shape = { tables: {}, indexes: {}, triggers: {} };
  for (const o of objects) {
    if (o.type === "table") {
      shape.tables[o.name] = {
        columns: sql
          .exec(`PRAGMA table_xinfo("${o.name}")`)
          .toArray()
          .map((c) => ({
            name: String(c.name),
            type: String(c.type),
            notnull: Number(c.notnull),
            dflt: c.dflt_value,
            pk: Number(c.pk),
          })),
        withoutRowid: /WITHOUT ROWID\s*$/i.test(o.sql),
        autoincrement: /AUTOINCREMENT/i.test(o.sql),
      };
    } else if (o.type === "index") {
      shape.indexes[o.name] = {
        table: o.table,
        unique: /^CREATE UNIQUE/i.test(o.sql),
        columns: sql
          .exec(`PRAGMA index_info("${o.name}")`)
          .toArray()
          .map((c) => String(c.name)),
        where: /\bWHERE\b([\s\S]*)$/i.exec(o.sql)?.[1] ? squash(/\bWHERE\b([\s\S]*)$/i.exec(o.sql)![1]!) : null,
      };
    } else if (o.type === "trigger") {
      shape.triggers[o.name] = squash(o.sql);
    }
  }
  return shape;
}

/** Names in a shape, sorted, for exact comparisons. */
const names = (shape: Shape) => ({
  tables: Object.keys(shape.tables).sort(),
  indexes: Object.keys(shape.indexes).sort(),
  triggers: Object.keys(shape.triggers).sort(),
});

/** The ladder's full layout at the current format. */
const ladderShape = () =>
  runInDurableObject(scratch(), async (_i, state) => {
    const sql = state.storage.sql;
    ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS);
    return shapeOf(sql);
  });

/** Every table of the lean catalogue, created in one object. */
const catalogueShape = () =>
  runInDurableObject(scratch(), async (_i, state) => {
    const sql = state.storage.sql;
    for (const table of Object.keys(LEAN_TABLES) as LeanTable[]) createLeanTable(sql, table);
    return shapeOf(sql);
  });

/**
 * Where the lean layout departs from the ladder's on purpose, all in one
 * place. The lean queue item was reshaped for what a run writes before lean
 * objects were released (see `layout.ts` and `queue-shape.ts`): it adds `seq`
 * in place of the rowid and `idem_key`, the key it was admitted under, and has
 * its own indexes and lane triggers. Its `idem` table has no index by run id,
 * which the item's key replaces, and a lean `index_run` has no index of
 * finished rows, which the retention walk replaces, and a lean
 * `token_directory` no index by creation, which a capped directory does
 * without. A lean `_rm_meta` has an
 * `object` column, which its format row carries the object's identity in. A
 * full object keeps the ladder's shape, and the engine reads both.
 *
 * The ladder's `run` and `memo` tables are not in the catalogue: a run is
 * kept in key-value storage, and on an object the ladder built those tables
 * hold a run only until the engine moves it there (see `run-store.ts`).
 */
const LEAN_ONLY = {
  columns: { queue_item: ["seq", "idem_key"], _rm_meta: ["object"] } as Record<string, string[]>,
  /** Tables whose indexes and triggers are pinned below instead of the ladder's. */
  reshaped: ["queue_item", "idem", "index_run", "token_directory"],
  /** The ladder's tables no lean object has. */
  ladderOnly: ["memo", "run"],
};

describe("the lean layout's shapes", () => {
  it("are the ladder's: every table, column for column, with the same indexes and triggers", async () => {
    const [ladder, lean] = await Promise.all([ladderShape(), catalogueShape()]);
    // No table of the ladder is missing from the catalogue but those it
    // leaves out on purpose, and the catalogue invents none.
    expect(Object.keys(lean.tables).sort()).toEqual(
      Object.keys(ladder.tables)
        .filter((t) => !LEAN_ONLY.ladderOnly.includes(t))
        .sort()
    );
    expect(LEAN_ONLY.ladderOnly.every((t) => t in ladder.tables)).toBe(true);
    for (const [name, table] of Object.entries(lean.tables)) {
      // A primary key column is never null either way; WITHOUT ROWID just
      // says so in the pragma.
      const columns = (t: Shape["tables"][string]) =>
        t.columns.map((c) => ({ ...c, notnull: c.pk > 0 ? null : c.notnull }));
      const extra = LEAN_ONLY.columns[name] ?? [];
      expect(columns(table).filter((c) => !extra.includes(c.name)), name).toEqual(columns(ladder.tables[name]!));
      expect(table.columns.filter((c) => extra.includes(c.name)).map((c) => c.name), name).toEqual(extra);
    }
    // Every secondary index and trigger the ladder builds is kept, with the
    // same columns and the same partial clause, except on a reshaped table.
    const declared = (shape: Shape) =>
      Object.fromEntries(
        Object.entries(shape.indexes).filter(
          ([n, i]) => !n.startsWith("sqlite_autoindex_") && !LEAN_ONLY.reshaped.includes(i.table)
        )
      );
    expect(declared(lean)).toEqual(declared(ladder));
    const kept = (shape: Shape) =>
      Object.fromEntries(
        Object.entries(shape.triggers).filter(([, t]) => !LEAN_ONLY.reshaped.some((r) => t.includes(` ON ${r} `)))
      );
    expect(kept(lean)).toEqual(kept(ladder));
  });

  it("give the queue item one index per state it is read in, idem and index_run no index the item or the walk replaces, and the lean lane triggers", async () => {
    const lean = await catalogueShape();
    const indexesOf = (table: string) =>
      Object.fromEntries(
        Object.entries(lean.indexes)
          .filter(([n, i]) => i.table === table && !n.startsWith("sqlite_autoindex_"))
          .map(([n, i]) => [n, `(${i.columns.join(", ")})${i.where ? ` WHERE ${i.where}` : ""}`])
      );
    expect(indexesOf("idem")).toEqual({ idem_expiry: "(expires_at)" });
    expect(indexesOf("token_directory")).toEqual({});
    expect(indexesOf("index_run")).toEqual({
      index_run_updated: "(updated_at)",
      index_run_schedule: "(schedule_key, updated_at) WHERE schedule_key IS NOT NULL",
    });
    const indexes = indexesOf("queue_item");
    expect(indexes).toEqual({
      queue_item_lane: "(concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending'",
      queue_item_resumable:
        "(concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending' AND started = 1 AND metered IS NULL",
      queue_item_due: "(score, seq) WHERE state = 'pending'",
      queue_item_lease: "(dispatch_ack, leased_at) WHERE state = 'executing'",
      queue_item_executing: "(concurrency_key) WHERE state = 'executing'",
      queue_item_park: "(resume_at) WHERE state = 'parked'",
      queue_item_pending_version: "(task_id) WHERE pending_version = 1",
      queue_item_metered: "(task_id) WHERE metered = 1",
    });
    const triggers = Object.values(lean.triggers).filter((t) => t.includes(" ON queue_item "));
    // SQLite keeps a trigger's statement without its IF NOT EXISTS.
    expect(triggers.sort()).toEqual(LEAN_LANE_TRIGGERS.map((t) => squash(t).replace(" IF NOT EXISTS", "")).sort());
  });

  it("are keyed without rowid except where code reads rowid order, and keep AUTOINCREMENT only on the alert outbox", async () => {
    const lean = await catalogueShape();
    const rowidTables = Object.entries(lean.tables)
      .filter(([, t]) => !t.withoutRowid && t.columns.some((c) => c.pk > 0 && c.type !== "INTEGER"))
      .map(([n]) => n)
      .sort();
    // kept_completion: applied by `kept_at, rowid`. pool_instance: placement
    // breaks ties by connection order. (A lean queue item breaks admission's
    // ties by its own `seq`, not the rowid.)
    expect(rowidTables).toEqual(["kept_completion", "pool_instance"]);
    const autoincrement = Object.entries(lean.tables)
      .filter(([, t]) => t.autoincrement)
      .map(([n]) => n);
    expect(autoincrement).toEqual(["alert_outbox"]);
  });
});

/** What each role's new object holds: named here, not derived from the catalogue. */
const EXPECTED: Record<DORole, { tables: string[]; indexes?: string[]; triggers?: string[]; lazy?: string[] }> = {
  // A run object's `_rm_meta` is a view, made with its identity (see
  // `createStoredObject`), and its run is in key-value storage.
  run: {
    tables: [],
    lazy: [
      "kept_completion",
      "logs",
      "run_attempt",
      "run_child",
      "run_drift",
      "run_metadata",
      "run_session",
      "run_span",
      "run_version",
      "stream_chunk",
    ],
  },
  queue: {
    tables: ["_rm_meta", "queue_depth", "queue_item", "queue_lane"],
    indexes: [
      "queue_item_due",
      "queue_item_executing",
      "queue_item_lane",
      "queue_item_lease",
      "queue_item_metered",
      "queue_item_park",
      "queue_item_pending_version",
      "queue_item_resumable",
      "queue_lane_due",
      "queue_lane_resumable",
    ],
    triggers: ["queue_lane_delete", "queue_lane_insert", "queue_lane_move", "queue_lane_update"],
    lazy: ["idem"],
  },
  index: { tables: ["_rm_meta", "index_run"], indexes: ["index_run_schedule", "index_run_updated"] },
  tag: { tables: ["_rm_meta", "index_run"], indexes: ["index_run_schedule", "index_run_updated"] },
  queuedir: { tables: ["_rm_meta", "queue_dir"] },
  token: { tables: ["_rm_meta"], lazy: ["token_result"] },
  tokendir: { tables: ["_rm_meta", "token_directory"] },
  schedule: { tables: ["_rm_meta"] },
  schedowner: { tables: ["_rm_meta", "sched_dir", "sched_dir_gone"], indexes: ["sched_dir_gone_at"] },
  schedshard: { tables: ["_rm_meta", "sched_dir", "sched_dir_gone"], indexes: ["sched_dir_gone_at"] },
  alert: {
    tables: ["_rm_meta", "alert_activity", "alert_group", "alert_outbox", "schedule_registry"],
    indexes: ["schedule_registry_due"],
  },
  batch: { tables: ["_rm_meta", "batch_member", "batch_meta"], indexes: ["batch_member_run", "batch_member_state"] },
  batchdir: { tables: ["_rm_meta", "batch_directory"], indexes: ["batch_directory_created"] },
  bulk: { tables: ["_rm_meta", "bulk_member", "bulk_meta"], indexes: ["bulk_member_run", "bulk_member_state"] },
  bulkdir: { tables: ["_rm_meta", "bulk_directory"], indexes: ["bulk_directory_created"] },
  destroyer: { tables: ["_rm_meta", "destroy_meta", "destroy_target"], indexes: ["destroy_target_todo"] },
  apps: { tables: ["_rm_meta", "app_registry"] },
  pool: { tables: ["_rm_meta", "pool_assignment", "pool_instance", "pool_waiting"] },
};

const expectedNames = (role: DORole) => ({
  tables: EXPECTED[role].tables,
  indexes: EXPECTED[role].indexes ?? [],
  triggers: EXPECTED[role].triggers ?? [],
});

/** The names an object holds now. */
const namesIn = (name: string) => runInDurableObject(raw(name), async (_i, state) => names(shapeOf(state.storage.sql)));

/**
 * An object's `_rm_meta` rows by key, and as `object` what its format row
 * says the object is (a lean `_rm_meta` has that column, and no row has
 * that key).
 */
const stored = (name: string) =>
  runInDurableObject(raw(name), async (_i, state) => {
    const rows = state.storage.sql.exec(`SELECT * FROM _rm_meta`).toArray();
    const meta: Record<string, string> = Object.fromEntries(rows.map((r) => [String(r.key), String(r.value)]));
    expect(meta.object).toBeUndefined();
    const object = rows.find((r) => r.key === "format_version")?.object;
    if (object !== undefined && object !== null) meta.object = String(object);
    return meta;
  });

describe("a new object of each role", () => {
  it("is created with exactly its role's eager tables, indexes and triggers", async () => {
    for (const role of Object.keys(EXPECTED) as DORole[]) {
      const shape = await runInDurableObject(scratch(), async (_i, state) => {
        createLeanLayout(state.storage.sql, role);
        return names(shapeOf(state.storage.sql));
      });
      expect(shape, role).toEqual(expectedNames(role));
      expect([...ROLE_TABLES[role].lazy].sort(), role).toEqual(EXPECTED[role].lazy ?? []);
    }
  });

  it("is created lean by the first call that names it, with its format and identity in one row", async () => {
    const e = leanEnv("roles");
    const row = (runId: RunId): IndexRow => ({
      runId,
      taskId: "simple",
      status: "completed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const dirEntry = {
      taskId: "simple",
      id: "nightly",
      active: true,
      everyMs: 60_000,
      anchor: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 1,
    };
    const made: Array<[DORole, string, () => Promise<unknown>]> = [
      [
        "run",
        runDOName(e, "run_layout1" as RunId),
        () =>
          stubOf<{ start(a: unknown): Promise<RunSnapshot> }>(runDOName(e, "run_layout1" as RunId)).start({
            env: e,
            runId: "run_layout1",
            taskId: "simple",
            payload: superjson.stringify({ n: 1 }),
          }),
      ],
      [
        "queue",
        queueDOName(e, "q"),
        () =>
          stubOf<{ configureQueue(a: unknown): Promise<void> }>(queueDOName(e, "q")).configureQueue({
            env: e,
            queue: "q",
            config: {},
          }),
      ],
      [
        "index",
        indexDOName(e, 1, 0),
        () =>
          stubOf<{ upsertIndexRun(a: unknown): Promise<void> }>(indexDOName(e, 1, 0)).upsertIndexRun({
            env: e,
            key: "1:0",
            row: row("run_layout2" as RunId),
          }),
      ],
      [
        "tag",
        tagDOName(e, "blue"),
        () =>
          stubOf<{ upsertTagRun(a: unknown): Promise<void> }>(tagDOName(e, "blue")).upsertTagRun({
            env: e,
            key: "blue",
            row: row("run_layout3" as RunId),
          }),
      ],
      [
        "token",
        tokenDOName(e, "tok"),
        () =>
          stubOf<{ registerToken(a: unknown): Promise<unknown> }>(tokenDOName(e, "tok")).registerToken({
            env: e,
            key: "tok",
            runId: "run_layout4",
          }),
      ],
      ...(["schedowner", "schedshard"] as const).map(
        (role) =>
          [
            role,
            role === "schedowner" ? scheduleOwnerDOName(e, "owner-1") : scheduleShardDOName(e, 3),
            () =>
              stubOf<{ scheduleDirPut(a: unknown): Promise<unknown> }>(
                role === "schedowner" ? scheduleOwnerDOName(e, "owner-1") : scheduleShardDOName(e, 3)
              ).scheduleDirPut({
                env: e,
                role,
                key: role === "schedowner" ? "owner-1" : "3",
                entry: dirEntry,
              }),
          ] as [DORole, string, () => Promise<unknown>]
      ),
    ];
    for (const [role, name, create] of made) {
      await create();
      expect(await namesIn(name), role).toEqual(expectedNames(role));
      // A run object's format row is a view, and its run is in key-value storage.
      const kept = await runInDurableObject(raw(name), async (_i, state) => ({
        view: metaIsView(state.storage.sql),
        keys: [...state.storage.kv.list()].map(([k]) => k.split(":")[0]),
      }));
      expect(kept.view, role).toBe(role === "run");
      expect(kept.keys.includes("run"), role).toBe(role === "run");
      const meta = await stored(name);
      expect(meta.format_version, role).toBe(String(ENGINE_FORMAT_VERSION));
      expect(JSON.parse(meta.object!), role).toMatchObject({ layout: "lean", role, env: e });
      // Only a schedule directory carries a `do_role` row as well: see below.
      expect(meta.do_role, role).toBe(role === "schedowner" || role === "schedshard" ? role : undefined);
      expect([meta.do_env, meta.do_key], role).toEqual([undefined, undefined]);
    }
  });

  it("is not created by a read: an index, a tag, a queue and a token answer empty and stay empty", async () => {
    const e = leanEnv("reads");
    const index = indexDOName(e, 7, 0);
    expect(
      await stubOf<{ indexQuery(a: unknown): Promise<IndexRow[]> }>(index).indexQuery({
        env: e,
        key: "7:0",
        since: 0,
        until: Date.now(),
        limit: 10,
      })
    ).toEqual([]);
    await stubOf<{ deleteIndexRun(id: RunId): Promise<void> }>(index).deleteIndexRun("run_x" as RunId);
    const tag = tagDOName(e, "red");
    expect(await stubOf<{ tagQuery(a: unknown): Promise<IndexRow[]> }>(tag).tagQuery({ env: e, key: "red" })).toEqual(
      []
    );
    await stubOf<{ deleteTagRun(id: RunId): Promise<void> }>(tag).deleteTagRun("run_x" as RunId);
    const queue = queueDOName(e, "idle");
    const stats = await stubOf<{ stats(): Promise<QueueStats>; resumeQueue(): Promise<QueueStats> }>(queue).stats();
    expect(stats.pending).toBe(0);
    await stubOf<{ resumeQueue(): Promise<QueueStats> }>(queue).resumeQueue();

    // The hubs a dashboard reads on every load, and the changes that find
    // nothing to change on them.
    type Hub = Record<string, (a: unknown) => Promise<unknown>>;
    const alert = stubOf<Hub>(alertDOName(e));
    expect(await alert.listAlertGroups!({ env: e })).toEqual([]);
    expect(await alert.alertActivity!({ env: e })).toEqual([]);
    expect(await alert.ackAlert!({ env: e, key: "99:nothing" })).toEqual({ ok: false });
    expect(await alert.snoozeAlert!({ env: e, key: "99:nothing", until: Date.now() + 1_000 })).toEqual({ ok: false });
    await alert.unregisterSchedule!({ env: e, key: "simple::nightly" });
    const apps = stubOf<Hub>(appsDOName(e));
    expect(await apps.listApps!({ env: e })).toEqual([]);
    expect(await apps.resolveAppTask!({ env: e, taskId: "simple" })).toBeUndefined();
    expect(await apps.appTasksServed!({ env: e, taskIds: ["simple"] })).toEqual([]);
    await apps.settleApp!({ env: e, app: "bots", owed: "x" });
    expect(await apps.removeApp!({ env: e, app: "bots" })).toBe(false);
    const pool = stubOf<Hub>(poolDOName(e));
    expect(await pool.listRunners!({ env: e })).toEqual([]);
    await pool.poolRelease!({ env: e, runId: "run_x" });
    const batchId = "batch_00000000000000000000000000";
    const batch = stubOf<Hub>(batchDOName(e, batchId as BatchId));
    await batch.settleBatchMember!({ env: e, batchId, runId: "run_x", ok: true });
    await expect(batch.sealBatch!({ env: e, batchId, total: 3 })).rejects.toThrow(/expected 3 members but holds 0/);

    for (const name of [index, tag, queue, alertDOName(e), appsDOName(e), poolDOName(e), batchDOName(e, batchId as BatchId)]) {
      expect(await namesIn(name), name).toEqual({ tables: [], indexes: [], triggers: [] });
    }
  });

  it("keeps a queue's lane records through the triggers its layout creates", async () => {
    const e = leanEnv("lanes");
    // The lean catalogue carries the lean lane triggers; it once read the
    // ladder's through an import cycle that left them undefined.
    expect(LEAN_LANE_TRIGGERS).toHaveLength(4);
    expect(LEAN_TABLES.queue_item.triggers).toEqual(LEAN_LANE_TRIGGERS);
    const name = queueDOName(e, "lanes");
    await stubOf<{ enqueue(a: unknown): Promise<unknown> }>(name).enqueue({
      env: e,
      queue: "lanes",
      taskId: "simple",
      payload: superjson.stringify({ n: 1 }),
      concurrencyKey: "k1",
      delay: 3_600_000,
    });
    const lanes = await runInDurableObject(raw(name), async (_i, state) =>
      state.storage.sql.exec(`SELECT lane, executing, head IS NOT NULL AS waiting FROM queue_lane`).toArray()
    );
    expect(lanes).toEqual([{ lane: ".k1", executing: 0, waiting: 1 }]);
  });

  it("made by a call that knows only its role gets that role's layout, and its first name later", async () => {
    const e = leanEnv("early");
    // Such a call knows no environment to pin, so pin every one for now.
    const project = legacyLayoutFor(undefined);
    setLegacyLayout("*", false);
    onTestFinished(() => setLegacyLayout("*", project));
    // A cancel before the run's first start, and a pause before any enqueue.
    const runId = "run_early1" as RunId;
    const run = stubOf<{ cancel(): Promise<unknown>; start(a: unknown): Promise<RunSnapshot> }>(runDOName(e, runId));
    await run.cancel();
    expect(await namesIn(runDOName(e, runId))).toEqual(expectedNames("run"));
    expect(JSON.parse((await stored(runDOName(e, runId))).object!)).toEqual({ layout: "lean", role: "run" });
    // The cancel's mark (and when to clear it) are the run's `_rm_meta` keys,
    // in key-value storage; there is no run yet.
    const marked = await runInDurableObject(raw(runDOName(e, runId)), async (_i, state) =>
      [...state.storage.kv.list()].map(([k]) => k)
    );
    expect(marked).toContain("meta:cancel_requested");
    expect(marked.filter((k) => !k.startsWith("meta:"))).toEqual([]);
    const snap = await run.start({ env: e, runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    expect(snap.status).toBe("canceled");
    expect(JSON.parse((await stored(runDOName(e, runId))).object!)).toEqual({
      layout: "lean",
      role: "run",
      env: e,
      key: runId,
    });

    const queue = queueDOName(e, "paused");
    await stubOf<{ pauseQueue(): Promise<QueueStats> }>(queue).pauseQueue();
    expect(await namesIn(queue)).toEqual(expectedNames("queue"));
    expect(JSON.parse((await stored(queue)).object!)).toEqual({ layout: "lean", role: "queue" });
  });
});

describe("a lazy table", () => {
  it("is absent until a run first writes to it, and reads before then answer empty without creating it", async () => {
    const e = leanEnv("lazy");
    const runId = "run_lazy1" as RunId;
    type RunStub = {
      start(a: unknown): Promise<RunSnapshot>;
      getState(): Promise<RunSnapshot>;
      getTrace(): Promise<{ logs?: unknown[] }>;
      logs(): Promise<unknown[]>;
      children(): Promise<unknown[]>;
    };
    const run = stubOf<RunStub>(runDOName(e, runId));
    const snap = await run.start({ env: e, runId, taskId: "simple", payload: superjson.stringify({ n: 2 }) });
    expect(snap.status).toBe("completed");
    // Every read that a lazy table answers, on a run that wrote to none.
    expect(await run.logs()).toEqual([]);
    expect(await run.children()).toEqual([]);
    const state = await run.getState();
    expect(state.metadata ?? {}).toEqual({});
    await run.getTrace();
    expect(await namesIn(runDOName(e, runId))).toEqual(expectedNames("run"));

    // A run that runs a step, logs and sets metadata creates the log and
    // metadata tables, and reads them back; its step is in key-value storage.
    const loud = "run_lazy2" as RunId;
    const observant = stubOf<RunStub>(runDOName(e, loud));
    const done = await observant.start({ env: e, runId: loud, taskId: "observant", payload: superjson.stringify(null) });
    expect(done.status).toBe("completed");
    expect((await observant.logs()).length).toBe(2);
    expect(Object.keys((await observant.getState()).metadata ?? {}).sort()).toEqual(["events", "progress"]);
    const tables = (await namesIn(runDOName(e, loud))).tables;
    expect(tables).toEqual([...expectedNames("run").tables, "logs", "run_metadata"].sort());
  });

  it("keeps a token's early completion without creating a table", async () => {
    const e = leanEnv("token");
    type TokenStub = {
      registerToken(a: unknown): Promise<{ buffered?: string }>;
      completeTokenById(a: unknown): Promise<boolean>;
    };
    const waited = tokenDOName(e, "waited");
    await stubOf<TokenStub>(waited).registerToken({ env: e, key: "waited", runId: "run_tok1" });
    expect((await namesIn(waited)).tables).toEqual(["_rm_meta"]);

    // A completion with nobody registered is kept in a row of `_rm_meta`.
    const early = tokenDOName(e, "early");
    await stubOf<TokenStub>(early).completeTokenById({ env: e, key: "early", resultJson: superjson.stringify(1) });
    expect((await namesIn(early)).tables).toEqual(["_rm_meta"]);
    const handed = await stubOf<TokenStub>(early).registerToken({ env: e, key: "early", runId: "run_tok2" });
    expect(handed.buffered).toBe(superjson.stringify(1));
  });
});

describe("an engine before format 32", () => {
  /**
   * What an engine at `format` runs on every wake before anything else
   * (`#ensure` in both the published format 25 and the last engine before
   * lean objects, at format 31): `CREATE TABLE IF NOT EXISTS _rm_meta`, a read
   * of the format row, and a refusal when it is newer. The rows its
   * statements write are counted.
   */
  function oldEngineWakes(sql: SqlStorage, format: number): { error: unknown; written: number } {
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const counted = new Proxy(sql, {
      get(target, prop) {
        if (prop === "exec") {
          return (query: string, ...bindings: SqlStorageValue[]) => {
            const cursor = target.exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let error: unknown;
    try {
      ensureFormat(bootstrapMeta(counted), counted, DO_MIGRATIONS.slice(0, format), format);
    } catch (err) {
      error = err;
    }
    return { error, written: cursors.reduce((n, c) => n + c.rowsWritten, 0) };
  }

  it("refuses a lean object and leaves it as it was, a run object's key-value storage included", async () => {
    const e = leanEnv("old");
    const queue = queueDOName(e, "q");
    await stubOf<{ configureQueue(a: unknown): Promise<void> }>(queue).configureQueue({ env: e, queue: "q", config: {} });
    // A run parked on a token: its record and steps are in key-value storage,
    // and its `_rm_meta` is a view.
    const runId = "run_old1" as RunId;
    const run = runDOName(e, runId);
    const parked = await stubOf<{ start(a: unknown): Promise<RunSnapshot> }>(run).start({
      env: e,
      runId,
      taskId: "approval",
      payload: superjson.stringify(null),
    });
    expect(parked.status).toBe("waiting");
    for (const [name, role] of [
      [queue, "queue"],
      [run, "run"],
    ] as const) {
      for (const format of [25, LEAN_FORMAT - 1]) {
        const seen = await runInDurableObject(raw(name), async (_i, state) => {
          const sql = state.storage.sql;
          const snapshot = () => ({
            schema: sql.exec(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).toArray(),
            meta: sql.exec(`SELECT key, value FROM _rm_meta ORDER BY key`).toArray(),
            kv: [...state.storage.kv.list()],
          });
          const before = snapshot();
          const { error, written } = oldEngineWakes(sql, format);
          return { before, after: snapshot(), error, written };
        });
        const what = `${role} at format ${format}`;
        expect(seen.error, what).toBeInstanceOf(EngineFormatError);
        expect(String((seen.error as Error).message), what).toContain(`storage format is v${ENGINE_FORMAT_VERSION}`);
        expect(seen.written, what).toBe(0);
        expect(seen.after, what).toEqual(seen.before);
        expect(seen.before.kv.length > 0, what).toBe(role === "run");
      }
    }
  });

  /**
   * An engine before format 32 refuses an object in its format check, which
   * every entry point runs first, with two reads ahead of it: whether
   * `_rm_meta` exists as a table (an index, tag, queue or queue directory
   * read, which answers empty without it), and, to list a schedule
   * directory, the `do_role` row (an empty page without it). A lean object
   * of those roles has the `_rm_meta` table, and a lean directory has its
   * `do_role` row, so that engine reaches its check and refuses rather than
   * answering as if nothing were there. A run object's `_rm_meta` is a view,
   * which the first read does not find; no run method of those engines
   * makes it (checked in the engines at formats 25 and 31).
   */
  it("finds what it reads ahead of its format check on every lean object, and refuses", async () => {
    for (const role of Object.keys(EXPECTED) as DORole[]) {
      const seen = await runInDurableObject(scratch(), async (_i, state) => {
        const sql = state.storage.sql;
        createLeanLayout(sql, role);
        createStoredObject(sql, ENGINE_FORMAT_VERSION, { layout: "lean", role });
        // What the engine writes at creation besides the tables (`#create`).
        if (role === "schedowner" || role === "schedshard") {
          sql.exec(`INSERT INTO _rm_meta (key, value) VALUES ('do_role', ?)`, role);
        }
        const hasMeta =
          sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_rm_meta'`).toArray().length > 0;
        const doRole = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'do_role'`).toArray()[0]?.value;
        let refused = false;
        try {
          ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS.slice(0, LEAN_FORMAT - 1), LEAN_FORMAT - 1);
        } catch (err) {
          refused = err instanceof EngineFormatError;
        }
        return { hasMeta, doRole, refused };
      });
      expect(seen, role).toEqual({
        hasMeta: role !== "run",
        doRole: role === "schedowner" || role === "schedshard" ? role : undefined,
        refused: true,
      });
    }
  });

  it("finds an object it built with its rows as it left them after rung 32", async () => {
    const rows = await runInDurableObject(scratch(), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, LEAN_FORMAT - 1);
      for (const [key, value] of [
        ["do_env", "e"],
        ["do_role", "schedshard"],
        ["do_key", "3"],
      ]) {
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, key, value);
      }
      const read = () =>
        sql
          .exec(`SELECT key, value FROM _rm_meta WHERE key <> 'format_version' ORDER BY key`)
          .toArray();
      const before = read();
      ensureFormat(formatMeta(sql), sql, DO_MIGRATIONS);
      return { before, after: read() };
    });
    expect(rows.after).toEqual(rows.before);
  });
});

describe("objects written at format 25", () => {
  it("climb the real rungs to the current format and are used: a queue dispatches, runs finish and are listed", async () => {
    const e = `layout${++seq}v25`;
    const now = Date.now();
    const bucket = Math.floor(now / DEFAULT_INDEX_BUCKET_MS);
    const queue = "old";
    const fresh = "run_v25fresh" as RunId;
    const canceled = "run_v25canceled" as RunId;
    const listed = "run_v25listed" as RunId;

    /** Build `name` at format 25 through the real ladder, then fill it. */
    const at25 = (name: string, fill: (sql: SqlStorage) => void) =>
      runInDurableObject(raw(name), async (_i, state) => {
        const sql = state.storage.sql;
        ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, 25);
        fill(sql);
      });
    const identity = (sql: SqlStorage, role: string, key: string) => {
      for (const [k, v] of [
        ["do_env", e],
        ["do_role", role],
        ["do_key", key],
      ]) {
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, k, v);
      }
    };

    // A queue shard holding two runs waiting for admission.
    await at25(queueDOName(e, queue), (sql) => {
      identity(sql, "queue", queue);
      for (const runId of [fresh, canceled]) {
        sql.exec(
          `INSERT INTO queue_item (run_id, task_id, payload, score, state, enqueued_at)
           VALUES (?, 'simple', ?, ?, 'pending', ?)`,
          runId,
          superjson.stringify({ n: 5 }),
          now - 1_000,
          now - 1_000
        );
      }
    });
    // The first run's object exists with its name and nothing else; the
    // second holds a cancel planted before it was ever started, unnamed.
    await at25(runDOName(e, fresh), (sql) => identity(sql, "run", fresh));
    await at25(runDOName(e, canceled), (sql) =>
      sql.exec(`INSERT INTO _rm_meta (key, value) VALUES ('cancel_requested', ?)`, String(now))
    );
    // An index shard holding a run that finished before the upgrade.
    const listedShard = shardOf(listed, DEFAULT_INDEX_SHARDS);
    await at25(indexDOName(e, bucket, listedShard), (sql) => {
      identity(sql, "index", `${bucket}:${listedShard}`);
      sql.exec(
        `INSERT INTO index_run (run_id, task_id, status, queue, created_at, updated_at, started_at, finished_at)
         VALUES (?, 'simple', 'completed', ?, ?, ?, ?, ?)`,
        listed,
        queue,
        now - 5_000,
        now - 4_000,
        now - 5_000,
        now - 4_000
      );
    });

    // A new trigger on the old queue: the shard migrates and dispatches what
    // it held along with it.
    type QueueStub = { enqueue(a: unknown): Promise<{ runId: RunId }>; stats(): Promise<QueueStats> };
    const q = stubOf<QueueStub>(queueDOName(e, queue));
    const { runId: added } = await q.enqueue({ env: e, queue, taskId: "simple", payload: superjson.stringify({ n: 6 }) });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const s = await q.stats();
      if (s.pending + s.executing + s.parked === 0) break;
      if (Date.now() > deadline) throw new Error(`queue never drained: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const state = (runId: RunId) => stubOf<{ getState(): Promise<RunSnapshot> }>(runDOName(e, runId)).getState();
    expect((await state(fresh)).status).toBe("completed");
    expect(superjson.parse((await state(fresh)).output!)).toBe(10);
    expect((await state(canceled)).status).toBe("canceled");
    expect((await state(added)).status).toBe("completed");

    // Every run is listed, the one from before the upgrade included.
    const deadlineList = Date.now() + 20_000;
    let ids: string[] = [];
    for (;;) {
      const rows = await queryRuns(env.RUNMILL, { env: e, since: now - 3_600_000, until: Date.now() + 3_600_000 });
      ids = rows.map((r) => r.runId).sort();
      if (ids.length === 4 || Date.now() > deadlineList) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(ids).toEqual([added, canceled, fresh, listed].sort());

    // Each old object is at the current format, and keeps its name in the
    // three rows an older engine reads; it has no `object` row, which is what
    // makes it full.
    const ladderTables = Object.keys((await ladderShape()).tables).sort();
    for (const [name, role, key] of [
      [queueDOName(e, queue), "queue", queue],
      [runDOName(e, fresh), "run", fresh],
      [runDOName(e, canceled), "run", canceled],
      [indexDOName(e, bucket, listedShard), "index", `${bucket}:${listedShard}`],
    ] as const) {
      const meta = await stored(name);
      expect(meta.format_version, name).toBe(String(ENGINE_FORMAT_VERSION));
      expect(meta.object, name).toBeUndefined();
      // The canceled run was never named before the upgrade; its first start
      // named it, as it did before format 32.
      expect([meta.do_env, meta.do_role, meta.do_key], name).toEqual([e, role, key]);
      // Nothing was rebuilt: the old object still holds every table.
      expect((await namesIn(name)).tables, name).toEqual(ladderTables);
    }
  });
});

describe("a lean layout frozen at an earlier format", () => {
  it("is frozen for every format since lean objects exist", () => {
    for (let v = LEAN_FORMAT; v <= ENGINE_FORMAT_VERSION; v++) {
      expect(
        FROZEN_LEAN_LAYOUTS[v],
        `freeze the lean layout of format ${v} in test/fixtures/lean-layouts.ts`
      ).toBeDefined();
    }
  });

  it("migrates to exactly what a lean object of the same role is created as now, whichever lazy tables it has", async () => {
    for (const [version, frozen] of Object.entries(FROZEN_LEAN_LAYOUTS)) {
      for (const role of Object.keys(frozen.roles) as DORole[]) {
        const { eager, lazy } = frozen.roles[role]!;
        for (const present of lazySubsets(lazy)) {
          const view = frozen.metaView?.roles.includes(role) ?? false;
          const tables = [...(view ? [] : ["_rm_meta"]), ...eager, ...present];
          const old = await runInDurableObject(scratch(), async (_i, state) => {
            const sql = state.storage.sql;
            const statements = tables.map((t) => frozen.tables[t]!);
            for (const s of statements) sql.exec(s[0]!);
            for (const s of statements) for (const rest of s.slice(1)) sql.exec(rest);
            if (view) sql.exec(frozenMetaView(frozen, version, { layout: "lean", role }));
            else sql.exec(`INSERT INTO _rm_meta (key, value) VALUES ('format_version', ?)`, version);
            writeStoredObject(sql, { layout: "lean", role, env: "frozen", key: "k" });
            ensureFormat(formatMeta(sql), sql, DO_MIGRATIONS);
            // The format row moved on, a view's included, and still names the object.
            expect(metaIsView(sql), role).toBe(view);
            expect(sql.exec(`SELECT * FROM _rm_meta WHERE key = 'format_version'`).one(), role).toMatchObject({
              value: String(ENGINE_FORMAT_VERSION),
              object: JSON.stringify({ layout: "lean", role, env: "frozen", key: "k" }),
            });
            return shapeOf(sql);
          });
          const now = await runInDurableObject(scratch(), async (_i, state) => {
            const sql = state.storage.sql;
            createLeanLayout(sql, role);
            // A lazy table a later rung dropped or renamed is not one this
            // engine makes, so the shapes judge what the rung left instead
            // of this side failing to build it.
            for (const t of present) if (ROLE_TABLES[role].lazy.includes(t as LeanTable)) createLeanTable(sql, t as LeanTable);
            return shapeOf(sql);
          });
          expect(old, `${role} from format ${version} with lazy [${present.join(", ")}]`).toEqual(now);
        }
      }
    }
  });

  it("is migrated by a rung that goes through ifTable, which touches the table only where it is", async () => {
    // A rung after the current format, written the way `layout.ts` asks.
    const next = ENGINE_FORMAT_VERSION + 1;
    const rung = {
      to: next,
      describe: "a column on the log table",
      up: (sql: SqlStorage) => ifTable(sql, "logs", () => sql.exec(`ALTER TABLE logs ADD COLUMN layout_test_rung TEXT`)),
    };
    const columnsAfter = (build: (sql: SqlStorage) => void) =>
      runInDurableObject(scratch(), async (_i, state) => {
        const sql = state.storage.sql;
        build(sql);
        ensureFormat(formatMeta(sql), sql, [...DO_MIGRATIONS, rung], next);
        const tables = Object.keys(shapeOf(sql).tables);
        const logs = tables.includes("logs")
          ? sql.exec(`PRAGMA table_info(logs)`).toArray().map((c) => String(c.name))
          : undefined;
        const format = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value;
        return { logs, format };
      });
    // A run object, whose format row is a view the rung's format write replaces.
    const lean = (withLogs: boolean) => (sql: SqlStorage) => {
      createLeanLayout(sql, "run");
      if (withLogs) createLeanTable(sql, "logs");
      createStoredObject(sql, ENGINE_FORMAT_VERSION, { layout: "lean", role: "run" });
    };
    const withoutLogs = await columnsAfter(lean(false));
    expect(withoutLogs).toEqual({ logs: undefined, format: String(next) });
    const withLogs = await columnsAfter(lean(true));
    expect(withLogs.logs).toContain("layout_test_rung");
    const full = await columnsAfter((sql) => ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS));
    expect(full.logs).toContain("layout_test_rung");
    expect(full.format).toBe(String(next));
  });
});

describe("a run object frozen with its rows at an earlier format", () => {
  type RunStub = {
    getState(): Promise<RunSnapshot>;
    logs(): Promise<unknown[]>;
    resume(): Promise<unknown>;
    advanceClock(ms: number): Promise<void>;
  };

  /** Retry a call that may land on an instance a reset just dropped. */
  async function settledCall<T>(call: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i < 40; i++) {
      try {
        return await call();
      } catch (err) {
        last = err;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    throw last;
  }

  // Every rung from the frozen format on runs over rows, not only over empty
  // tables: a rung that reads a row the layout lacks, fails only on data,
  // renames the identity or drops a table's rows shows here.
  for (const [version, frozen] of Object.entries(FROZEN_RUNS)) {
    for (const layout of ["lean", "full"] as const) {
      it(`at format ${version} on the ${layout} layout opens, reads and finishes on this engine`, async () => {
        const name = `frozen-run-${version}-${layout}-${++seq}`;
        await runInDurableObject(raw(name), async (_i, state) => {
          const sql = state.storage.sql;
          const leanLayout = FROZEN_LEAN_LAYOUTS[Number(version)]!;
          const view = layout === "lean" && (leanLayout.metaView?.roles.includes("run") ?? false);
          if (layout === "lean") {
            // The tables the rows are in, as a lean object of that format
            // made them; a lazy table it never wrote to is absent.
            const tables = [...(view ? [] : ["_rm_meta"]), ...Object.keys(frozen.rows).filter((t) => t !== "_rm_meta")];
            const statements = tables.map((t) => leanLayout.tables[t]!);
            for (const st of statements) for (const each of st) sql.exec(each);
          } else {
            // The ladder's object at that format, named by its three rows.
            ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, Number(version));
            metaSet(sql, "do_env", frozen.env);
            metaSet(sql, "do_role", "run");
            metaSet(sql, "do_key", frozen.runId);
          }
          for (const [table, rows] of Object.entries(frozen.rows)) {
            for (const row of rows) {
              if (view && table === "_rm_meta") {
                // The format row is the view; every other key is in key-value storage.
                if (row.key === "format_version") {
                  sql.exec(frozenMetaView(leanLayout, String(row.value), { layout: "lean", role: "run" }));
                } else state.storage.kv.put(`meta:${String(row.key)}`, row.value);
                continue;
              }
              const cols = Object.keys(row);
              sql.exec(
                `INSERT OR REPLACE INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
                ...cols.map((c) => row[c]!)
              );
            }
          }
          for (const [key, value] of Object.entries(frozen.kv ?? {})) state.storage.kv.put(key, fromFrozenKv(value));
          // Named on the format row the frozen rows hold.
          if (layout === "lean") writeStoredObject(sql, { layout: "lean", role: "run", env: frozen.env, key: frozen.runId });
        });
        // A fresh instance, so the next call climbs the ladder as a deploy would.
        await runInDurableObject(raw(name), async (_i, state) => {
          try {
            state.abort("reset to open a frozen run");
          } catch {
            // abort() throws by design once it has scheduled the reset.
          }
        }).catch(() => {});

        const run = () => stubOf<RunStub>(name);
        const parked = await settledCall(() => run().getState());
        expect(parked.status).toBe("waiting");
        expect(parked.steps.map((e) => [e.kind, e.id, e.status])).toEqual([
          ["token", "$token:$child:run_6p97yt3zvee1wrxt78q6vr0y18", "completed"],
          ["step", "a", "completed"],
          ["step", "$spawn", "completed"],
          ["sleep", "$sleep", "pending"],
        ]);
        expect(parked.attempts?.map((a) => [a.attempt, a.error?.message])).toEqual([
          [1, "first attempt fails"],
          [2, undefined],
        ]);
        expect(parked.metadata).toEqual({ events: superjson.stringify(["child"]), stage: superjson.stringify("a") });
        expect((await run().logs()).length).toBe(3);
        const format = await runInDurableObject(raw(name), async (_i, state) =>
          state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
        );
        expect(format).toBe(String(ENGINE_FORMAT_VERSION));

        await run().advanceClock(3_600_000 + 1_000);
        await settledCall(() => run().resume());
        const deadline = Date.now() + 15_000;
        let done = await run().getState();
        while (done.status !== "completed" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
          done = await run().getState();
        }
        expect(done.status).toBe("completed");
        expect(superjson.parse(done.output!)).toBe("ab8");
        expect(await run().logs()).toHaveLength(5);
      });
    }
  }
});

/** A frozen layout's `_rm_meta` view, for an object at `format`. */
function frozenMetaView(
  frozen: { metaView?: { statement: string } },
  format: string,
  object: { layout: "lean"; role: DORole }
): string {
  const literal = (t: string) => `'${t.replace(/'/g, "''")}'`;
  return frozen
    .metaView!.statement.replace("{format}", literal(format))
    .replace("{object}", literal(JSON.stringify(object)));
}

/** A frozen key-value entry as stored: `{ $utf8 }` is that text's bytes. */
function fromFrozenKv(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0]![0] === "$utf8") return new TextEncoder().encode(String(entries[0]![1]));
    return Object.fromEntries(entries.map(([k, v]) => [k, fromFrozenKv(v)]));
  }
  return Array.isArray(value) ? value.map(fromFrozenKv) : value;
}

/**
 * The lazy tables a lean object may hold: none, all, each alone, and all
 * but each. A rung guarded by one lazy table that touches another fails on
 * an object holding only the first, or leaves the second behind on an
 * object holding only that one; these are the objects that show it.
 */
function lazySubsets(lazy: string[]): string[][] {
  const subsets = [[], lazy, ...lazy.map((t) => [t]), ...lazy.map((t) => lazy.filter((u) => u !== t))];
  const seen = new Set<string>();
  return subsets.filter((sub) => {
    const id = [...sub].sort().join(",");
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

describe("an order that came from rowid", () => {
  type RunStub = { start(a: unknown): Promise<RunSnapshot>; getState(): Promise<RunSnapshot> };

  async function settled(run: RunStub): Promise<RunSnapshot> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const s = await run.getState();
      if (s.status === "completed" || s.status === "failed") return s;
      if (Date.now() > deadline) throw new Error(`run never settled: ${s.status}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("lists a run's child waits in the order the children were triggered, on either layout", async () => {
    const e = `layout${++seq}order`;
    const runId = "run_orderchildren" as RunId;
    const run = stubOf<RunStub>(runDOName(e, runId));
    const rows = [1, 2, 3, 4, 5, 6];
    await run.start({ env: e, runId, taskId: "import-csv", payload: superjson.stringify({ rows }) });
    expect((await settled(run)).status).toBe("completed");
    // A child's wait is created before it is awaited and has no call
    // position (`seq` -1). Passes can create several in one millisecond;
    // make every one of them tie on time, as they then do.
    await runInDurableObject(raw(runDOName(e, runId)), async (_i, state) => {
      for (const step of readSteps(state)) {
        if (step.seq < 0) {
          editStep(state, step.key, (m) => {
            m.createdAt = 1000;
          });
        }
      }
    });
    const waits = (await run.getState()).steps.filter((s) => s.kind === "token" && s.tokenId?.startsWith("$child:"));
    const outputs = waits.map((s) => (superjson.parse(s.result!) as { output: number }).output);
    expect(outputs).toEqual(rows.map((r) => r * 100));
  });

  it("gives a run's metadata keys in sorted order, on either layout", async () => {
    const e = `layout${++seq}meta`;
    const runId = "run_ordermeta" as RunId;
    const run = stubOf<RunStub>(runDOName(e, runId));
    // The task sets "progress" before it appends to "events".
    await run.start({ env: e, runId, taskId: "observant", payload: superjson.stringify(null) });
    expect(Object.keys((await settled(run)).metadata ?? {})).toEqual(["events", "progress"]);
  });
});
