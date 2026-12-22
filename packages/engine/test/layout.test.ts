/**
 * Storage layouts (see `src/do/layout.ts`).
 *
 * An object holds only its role's tables, in their current shape, with the
 * rarely used ones created on first write. These tests pin what each role
 * creates and the shapes it creates them in, check the lazy tables, and hold
 * a rung to `ifTable`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  indexDOName,
  queryRuns,
  alertDOName,
  appsDOName,
  authDOName,
  batchDOName,
  poolDOName,
  queueDOName,
  runDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  shardOf,
  tagDOName,
  tokenDOName,
  type BatchId,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { formatMeta } from "../src/do/schema";
import {
  TABLES,
  ROLE_TABLES,
  createLayout,
  createTable,
  createStoredObject,
  ifTable,
  writeStoredObject,
  type TableName,
} from "../src/do/layout";
import { LANE_TRIGGERS } from "../src/do/lanes";
import type { DORole } from "../src/do/naming";
import { editStep, readSteps } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

let seq = 0;
/** A new environment for one test. */
const newEnv = (tag: string) => `layout${++seq}${tag}`;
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
          // An expression has no column name; the test names it from the SQL.
          .map((c) => (c.name === null ? "<expr>" : String(c.name))),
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

/** Every table of the catalogue (`TABLES`), created in one object. */
const catalogueShape = () =>
  runInDurableObject(scratch(), async (_i, state) => {
    const sql = state.storage.sql;
    for (const table of Object.keys(TABLES) as TableName[]) createTable(sql, table);
    return shapeOf(sql);
  });

describe("the layout's shapes", () => {
  it("give the queue item one index per state it is read in, idem and index_run no index the item or the walk replaces, and the lane triggers", async () => {
    const shape = await catalogueShape();
    const indexesOf = (table: string) =>
      Object.fromEntries(
        Object.entries(shape.indexes)
          .filter(([n, i]) => i.table === table && !n.startsWith("sqlite_autoindex_"))
          .map(([n, i]) => [n, `(${i.columns.join(", ")})${i.where ? ` WHERE ${i.where}` : ""}`])
      );
    expect(indexesOf("idem")).toEqual({ idem_expiry: "(expires_at)" });
    expect(indexesOf("token_directory")).toEqual({});
    expect(indexesOf("index_run")).toEqual({
      index_run_schedule: "(schedule_key, listed_at, run_id) WHERE schedule_key IS NOT NULL",
    });
    const indexes = indexesOf("queue_item");
    expect(indexes).toEqual({
      queue_item_lane: "(concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending'",
      queue_item_resumable:
        "(concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending' AND started = 1 AND metered IS NULL",
      queue_item_due: "(score, seq) WHERE state = 'pending' AND concurrency_key IS NOT NULL",
      queue_item_lease: "(<expr>, dispatch_ack, leased_at) WHERE state = 'executing'",
      queue_item_executing: "(concurrency_key) WHERE state = 'executing' AND concurrency_key IS NOT NULL",
      queue_item_park: "(resume_at) WHERE state = 'parked'",
      queue_item_pending_version: "(task_id) WHERE pending_version = 1",
      queue_item_metered: "(task_id) WHERE metered = 1",
    });
    // The lease index leads with whether an item is in the default lane.
    expect(squash(TABLES.queue_item.indexes!.find((i) => i.includes("queue_item_lease"))!)).toContain(
      "ON queue_item ((concurrency_key IS NULL), dispatch_ack, leased_at)"
    );
    const triggers = Object.values(shape.triggers).filter((t) => t.includes(" ON queue_item "));
    // SQLite keeps a trigger's statement without its IF NOT EXISTS.
    expect(triggers.sort()).toEqual(LANE_TRIGGERS.map((t) => squash(t).replace(" IF NOT EXISTS", "")).sort());
  });

  it("are keyed without rowid except where code reads rowid order, and keep AUTOINCREMENT only on the alert outbox", async () => {
    const shape = await catalogueShape();
    const rowidTables = Object.entries(shape.tables)
      .filter(([, t]) => !t.withoutRowid && t.columns.some((c) => c.pk > 0 && c.type !== "INTEGER"))
      .map(([n]) => n)
      .sort();
    // kept_completion: applied by `kept_at, rowid`. pool_instance: placement
    // breaks ties by connection order. (A queue item breaks admission's ties
    // by its own `seq`, not the rowid.)
    expect(rowidTables).toEqual(["kept_completion", "pool_instance"]);
    const autoincrement = Object.entries(shape.tables)
      .filter(([, t]) => t.autoincrement)
      .map(([n]) => n);
    expect(autoincrement).toEqual(["alert_outbox"]);
  });
});

/** What each role's new object holds: named here, not derived from the catalogue. */
const EXPECTED: Record<DORole, { tables: string[]; indexes?: string[]; triggers?: string[]; lazy?: string[] }> = {
  // A run object has no `_rm_meta`: its format, its name and its run are
  // on its key-value `run` key (see `RUN_KEY`).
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
  index: { tables: ["_rm_meta", "index_run"], indexes: ["index_run_schedule"] },
  tag: { tables: ["_rm_meta", "index_run"], indexes: ["index_run_schedule"] },
  queuedir: { tables: ["_rm_meta", "queue_dir"] },
  indexdir: { tables: ["_rm_meta", "index_dir"] },
  token: { tables: ["_rm_meta"], lazy: [] },
  tokendir: { tables: ["_rm_meta", "token_directory"] },
  schedule: { tables: ["_rm_meta"] },
  schedowner: { tables: ["_rm_meta", "sched_dir", "sched_dir_gone"], indexes: ["sched_dir_gone_at"] },
  schedshard: { tables: ["_rm_meta", "sched_dir", "sched_dir_gone"], indexes: ["sched_dir_gone_at"] },
  alert: {
    tables: ["_rm_meta", "alert_activity", "alert_group", "alert_outbox", "schedule_registry"],
    indexes: ["schedule_registry_code", "schedule_registry_due"],
  },
  batch: { tables: ["_rm_meta", "batch_member", "batch_meta"], indexes: ["batch_member_run", "batch_member_state"] },
  batchdir: { tables: ["_rm_meta", "batch_directory"], indexes: ["batch_directory_created"] },
  bulk: { tables: ["_rm_meta", "bulk_member", "bulk_meta"], indexes: ["bulk_member_run", "bulk_member_state"] },
  bulkdir: { tables: ["_rm_meta", "bulk_directory"], indexes: ["bulk_directory_created"] },
  destroyer: { tables: ["_rm_meta", "destroy_meta", "destroy_target"], indexes: ["destroy_target_todo"] },
  apps: { tables: ["_rm_meta", "app_registry"], lazy: ["app_queue_owner"] },
  pool: { tables: ["_rm_meta", "pool_assignment", "pool_instance", "pool_waiting"] },
  auth: {
    tables: ["_rm_meta", "auth_session"],
    indexes: ["auth_session_grp", "auth_session_id"],
    lazy: ["auth_bootstrap", "auth_key", "auth_key_scope", "auth_link", "auth_spent"],
  },
  audit: {
    tables: ["_rm_meta", "audit_entry"],
    indexes: ["audit_entry_actor", "audit_entry_target"],
  },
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
 * says the object is (`_rm_meta` has that column, and no row has that
 * key).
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
        // A run object's first write is its run (see `RUN_KEY`), and the
        // layout has nothing to create for it.
        if (role === "run") {
          expect(() => createLayout(state.storage.sql, role)).toThrow(/no SQL layout/);
          return names(shapeOf(state.storage.sql));
        }
        createLayout(state.storage.sql, role);
        return names(shapeOf(state.storage.sql));
      });
      expect(shape, role).toEqual(expectedNames(role));
      expect([...ROLE_TABLES[role].lazy].sort(), role).toEqual(EXPECTED[role].lazy ?? []);
    }
  });

  it("is created by the first call that names it, with its format and identity in one row", async () => {
    const e = newEnv("roles");
    const row = (runId: RunId): IndexRow => ({
      runId,
      taskId: "simple",
      status: "completed",
      createdAt: Date.now(),
      listedAt: Date.now(),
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
            waitKey: "k",
            createdAt: Date.now(),
          }),
      ],
      [
        "auth",
        authDOName(e),
        () =>
          stubOf<{ authCreate(a: unknown): Promise<unknown> }>(authDOName(e)).authCreate({
            env: e,
            now: Date.now(),
            rows: [
              {
                hash: "h1",
                kind: "browser",
                principal: "{}",
                group: "env-key",
                basis: "{}",
                expiresAt: Date.now() + 60_000,
              },
            ],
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
      // A run object's format and name are on its run, in key-value storage.
      const kept = await runInDurableObject(raw(name), async (_i, state) => ({
        keys: [...state.storage.kv.list()].map(([k]) => k.split(":")[0]),
        run: state.storage.kv.get<Record<string, unknown>>("run"),
      }));
      expect(kept.keys.includes("run"), role).toBe(role === "run");
      if (role === "run") {
        expect(kept.run).toMatchObject({ format: ENGINE_FORMAT_VERSION, env: e, id: "run_layout1" });
        continue;
      }
      const meta = await stored(name);
      expect(meta.format_version, role).toBe(String(ENGINE_FORMAT_VERSION));
      expect(JSON.parse(meta.object!), role).toMatchObject({ role, env: e });
      // The identity is on the format row alone: no `do_` row beside it.
      expect(Object.keys(meta).filter((k) => k.startsWith("do_")), role).toEqual([]);
    }
  });

  it("is not created by a read: an index, a tag, a queue and a token answer empty and stay empty", async () => {
    const e = newEnv("reads");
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
    await stubOf<{ deleteIndexRun(id: RunId, listedAt: number): Promise<void> }>(index).deleteIndexRun("run_x" as RunId, 1);
    const tag = tagDOName(e, "red");
    expect(await stubOf<{ tagQuery(a: unknown): Promise<IndexRow[]> }>(tag).tagQuery({ env: e, key: "red" })).toEqual(
      []
    );
    await stubOf<{ deleteTagRun(id: RunId, listedAt: number): Promise<void> }>(tag).deleteTagRun("run_x" as RunId, 1);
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
    const auth = stubOf<Hub>(authDOName(e));
    expect(await auth.authLookup!({ env: e, now: Date.now(), hash: "nothing" })).toBeUndefined();
    expect(await auth.authList!({ env: e, now: Date.now() })).toEqual([]);
    expect(await auth.authRevoke!({ env: e, group: "env-key" })).toEqual({ hashes: [] });
    expect(await auth.authBootstrap!({ env: e })).toEqual({ closed: false });
    expect(await auth.authKeyList!({ env: e })).toEqual([]);
    expect(await auth.authKeyLookup!({ env: e, hash: "nothing" })).toBeUndefined();
    expect(await auth.authKeyRevoke!({ env: e, now: Date.now(), id: "k_nothing", by: "x" })).toEqual({
      revoked: false,
      hashes: [],
    });
    expect(
      await auth.authExchange!({ env: e, now: Date.now(), link: "nothing", bases: [], session: { hash: "x", expiresAt: 1 } })
    ).toBeUndefined();
    await pool.poolRelease!({ env: e, runId: "run_x" });
    const batchId = "batch_00000000000000000000000000";
    const batch = stubOf<Hub>(batchDOName(e, batchId as BatchId));
    await batch.settleBatchMember!({ env: e, batchId, runId: "run_x", ok: true });
    await expect(batch.sealBatch!({ env: e, batchId, total: 3 })).rejects.toThrow(/expected 3 members but holds 0/);

    for (const name of [
      index,
      tag,
      queue,
      alertDOName(e),
      appsDOName(e),
      poolDOName(e),
      authDOName(e),
      batchDOName(e, batchId as BatchId),
    ]) {
      expect(await namesIn(name), name).toEqual({ tables: [], indexes: [], triggers: [] });
    }
  });

  it("keeps a queue's lane records through the triggers its layout creates", async () => {
    const e = newEnv("lanes");
    // The catalogue carries the lane triggers, defined (not left undefined
    // by an import cycle).
    expect(LANE_TRIGGERS).toHaveLength(4);
    expect(TABLES.queue_item.triggers).toEqual(LANE_TRIGGERS);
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
    const e = newEnv("early");
    // A cancel before the run's first start, and a pause before any enqueue.
    const runId = "run_early1" as RunId;
    const run = stubOf<{ cancel(): Promise<unknown>; start(a: unknown): Promise<RunSnapshot> }>(runDOName(e, runId));
    await run.cancel();
    expect(await namesIn(runDOName(e, runId))).toEqual(expectedNames("run"));
    // The cancel, when to clear it and the format are the `run` key, with no
    // run (and so no name) yet (see `RUN_KEY`).
    const runKey = () =>
      runInDurableObject(raw(runDOName(e, runId)), async (_i, state) => ({
        keys: [...state.storage.kv.list()].map(([k]) => k),
        run: state.storage.kv.get<Record<string, unknown>>("run"),
      }));
    const marked = await runKey();
    expect(marked.keys).toEqual(["run"]);
    expect(Object.keys(marked.run!).sort()).toEqual(["format", "pruneAt"]);
    expect(marked.run!.format).toBe(ENGINE_FORMAT_VERSION);
    const snap = await run.start({ env: e, runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    expect(snap.status).toBe("canceled");
    const started = await runKey();
    expect(started.run).toMatchObject({ format: ENGINE_FORMAT_VERSION, env: e, id: runId, pruneAt: marked.run!.pruneAt });

    const queue = queueDOName(e, "paused");
    await stubOf<{ pauseQueue(): Promise<QueueStats> }>(queue).pauseQueue();
    expect(await namesIn(queue)).toEqual(expectedNames("queue"));
    expect(JSON.parse((await stored(queue)).object!)).toEqual({ role: "queue" });
  });
});

describe("a lazy table", () => {
  it("is absent until a run first writes to it, and reads before then answer empty without creating it", async () => {
    const e = newEnv("lazy");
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
    const e = newEnv("token");
    type TokenStub = {
      registerToken(a: unknown): Promise<{ buffered?: string }>;
      completeTokenById(a: unknown): Promise<boolean>;
    };
    const waited = tokenDOName(e, "waited");
    await stubOf<TokenStub>(waited).registerToken({ env: e, key: "waited", runId: "run_tok1", waitKey: "k", createdAt: Date.now() });
    expect((await namesIn(waited)).tables).toEqual(["_rm_meta"]);

    // A completion with nobody registered is kept in a row of `_rm_meta`.
    const early = tokenDOName(e, "early");
    await stubOf<TokenStub>(early).completeTokenById({ env: e, key: "early", resultJson: superjson.stringify(1) });
    expect((await namesIn(early)).tables).toEqual(["_rm_meta"]);
    const handed = await stubOf<TokenStub>(early).registerToken({ env: e, key: "early", runId: "run_tok2", waitKey: "k", createdAt: Date.now() });
    expect(handed.buffered).toBe(superjson.stringify(1));
  });
});

describe("a rung", () => {
  it("goes through ifTable, which touches the table only where it is", async () => {
    // A rung after the current format, written the way `schema.ts` asks.
    const next = ENGINE_FORMAT_VERSION + 1;
    const rung = {
      to: next,
      describe: "a column on the idempotency table",
      up: (sql: SqlStorage) => ifTable(sql, "idem", () => sql.exec(`ALTER TABLE idem ADD COLUMN layout_test_rung TEXT`)),
    };
    const columnsAfter = (withIdem: boolean) =>
      runInDurableObject(scratch(), async (_i, state) => {
        const sql = state.storage.sql;
        // A queue shard, whose idempotency table is lazy.
        createLayout(sql, "queue");
        if (withIdem) createTable(sql, "idem");
        createStoredObject(sql, ENGINE_FORMAT_VERSION, { role: "queue" });
        ensureFormat(formatMeta(sql), sql, [...DO_MIGRATIONS, rung], next);
        const tables = Object.keys(shapeOf(sql).tables);
        const idem = tables.includes("idem")
          ? sql.exec(`PRAGMA table_info(idem)`).toArray().map((c) => String(c.name))
          : undefined;
        const format = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value;
        return { idem, format };
      });
    expect(await columnsAfter(false)).toEqual({ idem: undefined, format: String(next) });
    const withIdem = await columnsAfter(true);
    expect(withIdem.idem).toContain("layout_test_rung");
    expect(withIdem.format).toBe(String(next));
  });
});

describe("the order of a run's child waits and metadata keys", () => {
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

  it("lists a run's child waits in the order the children were triggered", async () => {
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

  it("gives a run's metadata keys in sorted order", async () => {
    const e = `layout${++seq}meta`;
    const runId = "run_ordermeta" as RunId;
    const run = stubOf<RunStub>(runDOName(e, runId));
    // The task sets "progress" before it appends to "events".
    await run.start({ env: e, runId, taskId: "observant", payload: superjson.stringify(null) });
    expect(Object.keys((await settled(run)).metadata ?? {})).toEqual(["events", "progress"]);
  });
});
