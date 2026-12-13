import type { DORole } from "./naming";
import { LEAN_LANE_TRIGGERS } from "./lanes";
import { EngineError } from "../errors";

/**
 * Storage layouts.
 *
 * An object created by the migration ladder (formats 1 to 31) holds every
 * table of every role: about 180 rows of schema before it stores anything,
 * which on a run object was most of what a whole run wrote. From format 32 a
 * new object is created in its *lean* layout instead: only the tables its
 * role uses, each written directly in its current shape, keyed `WITHOUT
 * ROWID` where nothing reads rowid order, and without `AUTOINCREMENT` where
 * nothing needs an id never handed out twice. Tables a role rarely needs are
 * created the first time something writes to them (`lazy`).
 *
 * Objects the ladder created keep their *full* layout forever, and their
 * rows as they were: nothing is rebuilt, and their name stays in the `do_*`
 * rows an engine before format 32 reads. Rung 32 only moves their format
 * number, so such an engine refuses them. A lean object records `lean`, its
 * role and its name on its format row when it is created, in the `object`
 * column only a lean `_rm_meta` has (see `StoredObject`); an object whose
 * format row has no such column, or none set, is full. The engine never
 * infers a layout from the tables it finds.
 *
 * A lean run object has no `_rm_meta` table: its record, its steps and its
 * `_rm_meta` keys are in the object's key-value storage (see `run-store.ts`),
 * which costs nothing to create, and `_rm_meta` is a view whose one row is
 * the format row (`META_VIEW_ROLES`). An engine before format 32 opens every
 * object with `CREATE TABLE IF NOT EXISTS _rm_meta`, which a view of that
 * name satisfies, and reads its format from it, so it refuses a run object
 * as it refuses every other lean object, without writing. The view's one
 * row is its definition: a new format, or a name given later, replaces it
 * (`writeStoredObject`, `formatMeta` in `schema.ts`).
 *
 * This module imports nothing from the ladder (`schema.ts`), so rungs can
 * import `ifTable` from it.
 *
 * Writing a rung after 32: it runs on both kinds of object. A full object has
 * every table; a lean one has only its role's eager tables and the lazy ones
 * it has used, in any combination. So a rung goes through `ifTable` once per
 * table it touches (never one guard for two tables), and the table's entry in
 * `LEAN_TABLES` is changed to the shape the rung produces, because new
 * objects (and lazy tables created later) are built from it. Then freeze the
 * new lean layout in `test/fixtures/lean-layouts.ts`. `test/layout.test.ts`
 * holds a rung to all of that: every lean table must match the ladder's shape
 * column for column, and each frozen lean layout of an earlier format, with
 * no lazy tables, all of them, each alone and all but each, migrated to the
 * current format must equal a lean object created now with the same tables.
 */

/** The first format whose new objects are lean. */
export const LEAN_FORMAT = 32;

export type StorageLayout = "full" | "lean";

/**
 * What an object is: its layout, and its name once something named it. A
 * lean object records this on its format row (`_rm_meta` key
 * `format_version`, column `object`) when it is created, with its role, so
 * a new object writes one row of bookkeeping, not two. It may lack a name
 * when it was created by a call that knows the role but not the name (a
 * cancel before the run's first start, a pause of a queue nothing has
 * enqueued on yet). An object the ladder built has no `object` column: it
 * is full, and its name is in the `do_env`, `do_role` and `do_key` rows,
 * where an engine before format 32 reads it.
 *
 * An engine before format 32 reads the format row by `SELECT value ... WHERE
 * key = 'format_version'`, which the extra column does not change, so it
 * still finds format 32 there and refuses the object without writing.
 */
export interface StoredObject {
  layout: StorageLayout;
  role?: DORole;
  env?: string;
  key?: string;
}

/** The `_rm_meta` key of the format row, which a lean object's identity rides on. */
export const FORMAT_META_KEY = "format_version";

/**
 * The object a format row read with `SELECT *` describes: undefined for a
 * full object (no `object` column) and for an object with no format row.
 */
export function storedObjectOf(formatRow: Record<string, SqlStorageValue> | undefined): StoredObject | undefined {
  const raw = formatRow?.object;
  if (raw === undefined || raw === null) return undefined;
  return JSON.parse(String(raw)) as StoredObject;
}

export function readStoredObject(sql: SqlStorage): StoredObject | undefined {
  return storedObjectOf(sql.exec(`SELECT * FROM _rm_meta WHERE key = ?`, FORMAT_META_KEY).toArray()[0]);
}

/**
 * Roles whose lean objects keep `_rm_meta` as a view (see the header): their
 * data, `_rm_meta` keys included, is in key-value storage.
 */
export const META_VIEW_ROLES: readonly DORole[] = ["run"];

/** Whether an object keeps `_rm_meta` as a view and its keys in key-value storage. */
export function keepsMetaInKv(o: StoredObject | undefined): boolean {
  return o?.layout === "lean" && o.role !== undefined && META_VIEW_ROLES.includes(o.role);
}

/** Whether this object's `_rm_meta` is the view a lean run object has. */
export function metaIsView(sql: SqlStorage): boolean {
  return sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = '_rm_meta'`).toArray().length > 0;
}

/** A text value as an SQL literal: the view's row is written into its definition. */
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Create `_rm_meta` as a view whose one row is the format row, or replace
 * the one there: two rows written, for the schema entry and its definition.
 */
function writeMetaView(sql: SqlStorage, format: string, object: string): void {
  sql.exec(`DROP VIEW IF EXISTS _rm_meta`);
  sql.exec(
    `CREATE VIEW _rm_meta (key, value, object) AS SELECT ${literal(FORMAT_META_KEY)}, ${literal(format)}, ${literal(object)}`
  );
}

/** Move the format on a view's row, keeping what the row says the object is. */
export function setViewFormat(sql: SqlStorage, format: number): void {
  const row = sql.exec(`SELECT object FROM _rm_meta WHERE key = ?`, FORMAT_META_KEY).toArray()[0];
  if (row?.object === undefined || row.object === null) {
    throw new EngineError("an object whose `_rm_meta` is a view has no format row naming it");
  }
  writeMetaView(sql, String(format), String(row.object));
}

/** Only the fields that are set, in a fixed order, so the value stays short. */
function storedObjectJson(o: StoredObject): string {
  const value: StoredObject = { layout: o.layout };
  if (o.role !== undefined) value.role = o.role;
  if (o.env !== undefined) value.env = o.env;
  if (o.key !== undefined) value.key = o.key;
  return JSON.stringify(value);
}

/**
 * A new lean object's format row, with what it is: one row, or on an object
 * that keeps `_rm_meta` as a view, the view that is that row.
 */
export function createStoredObject(sql: SqlStorage, format: number, o: StoredObject): void {
  if (keepsMetaInKv(o)) {
    writeMetaView(sql, String(format), storedObjectJson(o));
    return;
  }
  sql.exec(
    `INSERT INTO _rm_meta (key, value, object) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, object = excluded.object`,
    FORMAT_META_KEY,
    String(format),
    storedObjectJson(o)
  );
}

/** Record a lean object's name on the format row it was created with. */
export function writeStoredObject(sql: SqlStorage, o: StoredObject): void {
  if (keepsMetaInKv(o)) {
    const format = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, FORMAT_META_KEY).toArray()[0]?.value;
    if (format === undefined) throw new EngineError("a lean object is named on its format row, and this object has none");
    writeMetaView(sql, String(format), storedObjectJson(o));
    return;
  }
  const changed = sql
    .exec(`UPDATE _rm_meta SET object = ? WHERE key = ? RETURNING key`, storedObjectJson(o), FORMAT_META_KEY)
    .toArray().length;
  if (changed === 0) throw new EngineError("a lean object is named on its format row, and this object has none");
}

interface TableDef {
  /** `CREATE TABLE IF NOT EXISTS`, in the shape the ladder's rungs leave it in. */
  table: string;
  indexes?: readonly string[];
  triggers?: readonly string[];
}

/**
 * Every table in its current shape. Columns are in the order the ladder
 * leaves them (its `ALTER`s append), so `SELECT *` reads alike on both
 * layouts. A table whose primary key is text or several columns is `WITHOUT
 * ROWID`, so a row is one b-tree entry instead of a row plus a primary key
 * entry, except where code reads rowid order:
 *
 * - `kept_completion`: applied oldest first by `kept_at, rowid`.
 * - `pool_instance`: listed, and placement ties broken, in connection order.
 *
 * `AUTOINCREMENT` is gone wherever ids may be reused, which is everywhere
 * the only deletes are trims of the oldest rows (`logs`, `run_span`,
 * `alert_activity`) or none (`run_drift`): the next id is the highest one
 * left plus one, and the highest is never what a trim removes. It stays on
 * `alert_outbox`, whose rows are deleted by id after an await: two drains can
 * hold the same row, and an id handed out again in between would let the
 * slower one delete or reschedule a newer delivery.
 *
 * Secondary indexes are the ladder's, all of them: each serves a query of
 * the role that owns its table (see the rung that created it).
 */
export const LEAN_TABLES = {
  // `object` is set on the format row only: see `StoredObject`.
  _rm_meta: {
    table: `CREATE TABLE IF NOT EXISTS _rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, object TEXT) WITHOUT ROWID`,
  },

  // Run objects. A run's record and its steps are not here: see
  // `run-store.ts`. A full object keeps the ladder's `run` and `memo`, empty
  // once its run moved out of them.
  run_attempt: {
    table: `CREATE TABLE IF NOT EXISTS run_attempt (
      attempt INTEGER PRIMARY KEY,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      error TEXT
    )`,
  },
  run_span: {
    table: `CREATE TABLE IF NOT EXISTS run_span (
      seq INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      memo_key TEXT NOT NULL,
      name TEXT NOT NULL,
      execution INTEGER NOT NULL,
      attempt INTEGER NOT NULL,
      pass INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT NOT NULL,
      error TEXT,
      child_run_id TEXT,
      resume_at INTEGER,
      token_id TEXT
    )`,
    // The upsert of a span names this as its conflict target.
    indexes: [`CREATE UNIQUE INDEX IF NOT EXISTS run_span_memo ON run_span (memo_key, execution)`],
  },
  run_version: {
    table: `CREATE TABLE IF NOT EXISTS run_version (
      pass INTEGER PRIMARY KEY,
      version TEXT,
      tag TEXT,
      source TEXT,
      app TEXT,
      at INTEGER NOT NULL
    )`,
  },
  logs: {
    table: `CREATE TABLE IF NOT EXISTS logs (
      seq INTEGER PRIMARY KEY,
      pass INTEGER NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      data TEXT,
      at INTEGER NOT NULL
    )`,
  },
  run_metadata: {
    table: `CREATE TABLE IF NOT EXISTS run_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID`,
  },
  stream_chunk: {
    table: `CREATE TABLE IF NOT EXISTS stream_chunk (
      stream TEXT NOT NULL,
      idx INTEGER NOT NULL,
      data TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (stream, idx)
    ) WITHOUT ROWID`,
  },
  run_child: {
    table: `CREATE TABLE IF NOT EXISTS run_child (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      waited INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
  },
  run_session: {
    table: `CREATE TABLE IF NOT EXISTS run_session (
      pass INTEGER PRIMARY KEY,
      attempt INTEGER NOT NULL,
      ticket TEXT NOT NULL,
      app TEXT NOT NULL,
      app_url TEXT NOT NULL,
      deployment_id TEXT,
      region TEXT,
      state TEXT NOT NULL,
      dispatched_at INTEGER NOT NULL,
      attached_at INTEGER,
      last_seen_at INTEGER NOT NULL,
      ended_at INTEGER,
      error TEXT,
      instance TEXT
    )`,
  },
  run_drift: {
    table: `CREATE TABLE IF NOT EXISTS run_drift (
      seq INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      step_ids TEXT NOT NULL,
      count INTEGER NOT NULL,
      pass INTEGER NOT NULL,
      last_pass INTEGER NOT NULL,
      version TEXT,
      previous_version TEXT,
      at INTEGER NOT NULL
    )`,
  },
  kept_completion: {
    table: `CREATE TABLE IF NOT EXISTS kept_completion (
      token_id TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      kept_at INTEGER NOT NULL
    )`,
  },

  // Queue shards. A lean shard is shaped for what one run writes there, and
  // differs from the ladder's in three ways, all of them read through
  // `queue-shape.ts` so the rest of the engine does not tell the two apart:
  //
  // - `queue_item` is keyed without rowid, so an item is one b-tree entry,
  //   and `seq` stands in for the rowid as admission's last tie-break (the
  //   order items arrived in among equal scores).
  // - Each state has its own partial indexes and nothing else, so an item
  //   enters an index when it enters a state and leaves it for free (SQLite
  //   bills an index entry it inserts, not one it removes). A run admitted
  //   as it is enqueued is in two indexes, `queue_item_lease` and
  //   `queue_item_executing`, and never in a waiting one.
  // - A lane has a record only while it has a waiting item or two or more
  //   executing (`LEAN_LANE_TRIGGERS`), so a quiet lane writes none.
  queue_item: {
    table: `CREATE TABLE IF NOT EXISTS queue_item (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      payload TEXT,
      score INTEGER NOT NULL,
      state TEXT NOT NULL,
      started INTEGER NOT NULL DEFAULT 0,
      parent TEXT,
      leased_at INTEGER,
      enqueued_at INTEGER NOT NULL,
      tags TEXT,
      replay_of TEXT,
      concurrency_key TEXT,
      parent_run_id TEXT,
      root_run_id TEXT,
      batch_id TEXT,
      batch_settle INTEGER,
      resume_at INTEGER,
      dispatch_ack INTEGER NOT NULL DEFAULT 0,
      pending_version INTEGER,
      code_version TEXT,
      code_tag TEXT,
      drifted INTEGER,
      parked_at INTEGER,
      token_at INTEGER,
      metered INTEGER,
      dispatch_lease INTEGER,
      schedule_tick TEXT,
      seq INTEGER,
      idem_key TEXT
    ) WITHOUT ROWID`,
    indexes: [
      // Waiting items. Admission: a lane's head, the resumable head, and the
      // next due item, each in admission order (`seq` last, for the rowid).
      `CREATE INDEX IF NOT EXISTS queue_item_lane
         ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq)
         WHERE state = 'pending'`,
      `CREATE INDEX IF NOT EXISTS queue_item_resumable
         ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq)
         WHERE state = 'pending' AND started = 1 AND metered IS NULL`,
      `CREATE INDEX IF NOT EXISTS queue_item_due ON queue_item (score, seq)
         WHERE state = 'pending'`,
      // Executing items. The lease watchdog and the lost-dispatch sweep, by
      // lease time; and each lane's executing items, which the lane records
      // and their check count.
      `CREATE INDEX IF NOT EXISTS queue_item_lease ON queue_item (dispatch_ack, leased_at)
         WHERE state = 'executing'`,
      `CREATE INDEX IF NOT EXISTS queue_item_executing ON queue_item (concurrency_key)
         WHERE state = 'executing'`,
      // Parked items. The parked sweep, by resume time, and the parked count.
      `CREATE INDEX IF NOT EXISTS queue_item_park ON queue_item (resume_at)
         WHERE state = 'parked'`,
      // The pending-version check, and whether a task put back in line still
      // has a metered run; an ordinary item writes nothing to either.
      `CREATE INDEX IF NOT EXISTS queue_item_pending_version ON queue_item (task_id)
         WHERE pending_version = 1`,
      `CREATE INDEX IF NOT EXISTS queue_item_metered ON queue_item (task_id)
         WHERE metered = 1`,
    ],
    triggers: LEAN_LANE_TRIGGERS,
  },
  queue_lane: {
    table: `CREATE TABLE IF NOT EXISTS queue_lane (
      lane TEXT NOT NULL PRIMARY KEY,
      executing INTEGER NOT NULL,
      head INTEGER,
      rhead INTEGER
    ) WITHOUT ROWID`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS queue_lane_due ON queue_lane (executing, head) WHERE head IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS queue_lane_resumable ON queue_lane (executing, rhead) WHERE rhead IS NOT NULL`,
    ],
  },
  idem: {
    table: `CREATE TABLE IF NOT EXISTS idem (
      key TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
    indexes: [
      // The bounded purge of expired keys. (No index by run id: a lean
      // shard keeps the key a run was admitted under on its item,
      // `queue_item.idem_key`.)
      `CREATE INDEX IF NOT EXISTS idem_expiry ON idem (expires_at)`,
    ],
  },
  queue_depth: {
    table: `CREATE TABLE IF NOT EXISTS queue_depth (
      at INTEGER PRIMARY KEY,
      pending INTEGER NOT NULL,
      executing INTEGER NOT NULL
    )`,
  },

  // Index shards and tag objects.
  index_run: {
    table: `CREATE TABLE IF NOT EXISTS index_run (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      queue TEXT,
      error_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      parent_run_id TEXT,
      concurrency_key TEXT,
      schedule_key TEXT,
      tags TEXT,
      attempts INTEGER,
      batch_key TEXT,
      drifted INTEGER,
      code_version TEXT,
      code_tag TEXT
    ) WITHOUT ROWID`,
    indexes: [
      // Listings, the metrics sample, and the retention cleanup's walk (see
      // `#pruneByWalk`), in `updated_at` order. The ladder's
      // `index_run_expiry` is not here: it cost a row each time a run
      // finished, and the walk reads each row about once instead.
      `CREATE INDEX IF NOT EXISTS index_run_updated ON index_run (updated_at)`,
      // The runs of one schedule; only rows a schedule started.
      `CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, updated_at)
         WHERE schedule_key IS NOT NULL`,
    ],
  },

  queue_dir: {
    table: `CREATE TABLE IF NOT EXISTS queue_dir (
      shard_key TEXT PRIMARY KEY,
      added_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },

  // Waitpoint tokens and their directory. The directory has no index by
  // `created_at`, which the ladder's has: it holds at most
  // `WAITPOINT_DIRECTORY_CAP` (2,000) rows, so a listing or a trim sorts at
  // most that many rows read, and an index would cost a row written for
  // every token that parks a run.
  token_result: {
    table: `CREATE TABLE IF NOT EXISTS token_result (
      key TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      completed_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },
  token_directory: {
    table: `CREATE TABLE IF NOT EXISTS token_directory (
      token_id TEXT PRIMARY KEY,
      run_id TEXT,
      task_id TEXT,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      timeout_at INTEGER,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },

  // The alert hub.
  alert_group: {
    table: `CREATE TABLE IF NOT EXISTS alert_group (
      key TEXT PRIMARY KEY,
      rule_idx INTEGER NOT NULL,
      window_start INTEGER NOT NULL,
      suppressed INTEGER NOT NULL,
      last_event TEXT NOT NULL,
      digest_at INTEGER NOT NULL,
      acked INTEGER DEFAULT 0,
      snoozed_until INTEGER
    ) WITHOUT ROWID`,
  },
  alert_activity: {
    table: `CREATE TABLE IF NOT EXISTS alert_activity (
      seq INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      event_type TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT
    )`,
  },
  alert_outbox: {
    table: `CREATE TABLE IF NOT EXISTS alert_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      channel TEXT NOT NULL,
      delivery TEXT NOT NULL
    )`,
  },
  schedule_registry: {
    table: `CREATE TABLE IF NOT EXISTS schedule_registry (
      key TEXT PRIMARY KEY,
      task_id TEXT,
      next_tick INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      due_at INTEGER,
      version INTEGER
    ) WITHOUT ROWID`,
    indexes: [`CREATE INDEX IF NOT EXISTS schedule_registry_due ON schedule_registry (due_at)`],
  },

  // Dynamic schedule directories.
  sched_dir: {
    table: `CREATE TABLE IF NOT EXISTS sched_dir (
      task_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      external_id TEXT,
      active INTEGER NOT NULL,
      cron TEXT,
      every_ms INTEGER,
      timezone TEXT,
      anchor INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      version INTEGER NOT NULL,
      PRIMARY KEY (task_id, schedule_id)
    ) WITHOUT ROWID`,
  },
  sched_dir_gone: {
    table: `CREATE TABLE IF NOT EXISTS sched_dir_gone (
      task_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      gone_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, schedule_id)
    ) WITHOUT ROWID`,
    indexes: [`CREATE INDEX IF NOT EXISTS sched_dir_gone_at ON sched_dir_gone (gone_at)`],
  },

  // Batches and their directory.
  batch_meta: {
    table: `CREATE TABLE IF NOT EXISTS batch_meta (
      batch_id TEXT PRIMARY KEY,
      parent_run_id TEXT,
      parent_env TEXT,
      parent_token TEXT,
      root_run_id TEXT,
      sealed INTEGER NOT NULL DEFAULT 0,
      total INTEGER,
      appended INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL DEFAULT 0,
      settled INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      canceled INTEGER NOT NULL DEFAULT 0,
      canceling INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0,
      notify_attempts INTEGER NOT NULL DEFAULT 0,
      cancel_sweeps INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      settled_at INTEGER,
      reconcile_attempts INTEGER NOT NULL DEFAULT 0,
      reconcile_cursor INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`,
  },
  batch_member: {
    table: `CREATE TABLE IF NOT EXISTS batch_member (
      ordinal INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      options TEXT,
      state TEXT NOT NULL,
      run_id TEXT,
      ok INTEGER,
      output TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      create_attempts INTEGER NOT NULL DEFAULT 0
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS batch_member_state ON batch_member (state, ordinal)`,
      `CREATE INDEX IF NOT EXISTS batch_member_run ON batch_member (run_id)`,
    ],
  },
  batch_directory: {
    table: `CREATE TABLE IF NOT EXISTS batch_directory (
      batch_id TEXT PRIMARY KEY,
      parent_run_id TEXT,
      status TEXT NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL DEFAULT 0,
      settled INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      canceled INTEGER NOT NULL DEFAULT 0,
      tasks TEXT,
      more_tasks INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      settled_at INTEGER
    ) WITHOUT ROWID`,
    indexes: [`CREATE INDEX IF NOT EXISTS batch_directory_created ON batch_directory (created_at)`],
  },

  // Bulk actions and their directory.
  bulk_meta: {
    table: `CREATE TABLE IF NOT EXISTS bulk_meta (
      bulk_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT,
      source TEXT NOT NULL,
      filter TEXT,
      status TEXT NOT NULL,
      matched INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      resolve_since INTEGER,
      resolve_until INTEGER,
      resolve_bucket INTEGER,
      resolve_shard INTEGER,
      resolve_cursor TEXT,
      aborting INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    ) WITHOUT ROWID`,
  },
  bulk_member: {
    table: `CREATE TABLE IF NOT EXISTS bulk_member (
      ordinal INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL,
      task_id TEXT,
      state TEXT NOT NULL,
      outcome TEXT,
      reason TEXT,
      error TEXT,
      created_run_id TEXT,
      updated_at INTEGER NOT NULL,
      detail TEXT
    )`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS bulk_member_run ON bulk_member (run_id)`,
      `CREATE INDEX IF NOT EXISTS bulk_member_state ON bulk_member (state, ordinal)`,
    ],
  },
  bulk_directory: {
    table: `CREATE TABLE IF NOT EXISTS bulk_directory (
      bulk_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT,
      status TEXT NOT NULL,
      matched INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
    indexes: [`CREATE INDEX IF NOT EXISTS bulk_directory_created ON bulk_directory (created_at)`],
  },

  // The environment destroyer.
  destroy_meta: {
    table: `CREATE TABLE IF NOT EXISTS destroy_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      destroy_id TEXT NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      since_ms INTEGER NOT NULL,
      until_ms INTEGER NOT NULL,
      first_bucket INTEGER NOT NULL,
      last_bucket INTEGER NOT NULL,
      cursor_bucket INTEGER NOT NULL,
      cursor_shard INTEGER NOT NULL,
      cursor_run TEXT,
      matched INTEGER NOT NULL DEFAULT 0,
      runs INTEGER NOT NULL DEFAULT 0,
      queues INTEGER NOT NULL DEFAULT 0,
      schedules INTEGER NOT NULL DEFAULT 0,
      tags INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      index_buckets INTEGER NOT NULL DEFAULT 0,
      batches INTEGER NOT NULL DEFAULT 0,
      bulks INTEGER NOT NULL DEFAULT 0,
      ticks INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    )`,
  },
  destroy_target: {
    table: `CREATE TABLE IF NOT EXISTS destroy_target (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, key)
    ) WITHOUT ROWID`,
    indexes: [`CREATE INDEX IF NOT EXISTS destroy_target_todo ON destroy_target (kind, done)`],
  },

  // App-hosted and connected runners.
  app_registry: {
    table: `CREATE TABLE IF NOT EXISTS app_registry (
      name TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      deployment_id TEXT,
      branch TEXT,
      sdk TEXT,
      manifest TEXT NOT NULL,
      bypass TEXT,
      registered_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },
  // The pool lists its instances in the order they connected, and placement
  // breaks ties between equally loaded runners by that order, so the
  // instance table keeps its rowid.
  pool_instance: {
    table: `CREATE TABLE IF NOT EXISTS pool_instance (
      instance TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      capacity INTEGER NOT NULL,
      tasks TEXT NOT NULL,
      sdk TEXT,
      connected_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    )`,
  },
  pool_assignment: {
    table: `CREATE TABLE IF NOT EXISTS pool_assignment (
      run_id TEXT PRIMARY KEY,
      instance TEXT NOT NULL,
      pass INTEGER NOT NULL,
      assigned_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },
  pool_waiting: {
    table: `CREATE TABLE IF NOT EXISTS pool_waiting (
      run_id TEXT PRIMARY KEY,
      pass INTEGER NOT NULL,
      ticket TEXT NOT NULL,
      task_id TEXT NOT NULL,
      queued_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },
} as const satisfies Record<string, TableDef>;

export type LeanTable = keyof typeof LEAN_TABLES;

/**
 * The tables of each role. `eager` ones are created with the object; `lazy`
 * ones by the first write that needs them (and a read before that answers
 * as an empty table would). `_rm_meta` is every role's and always eager, a
 * view on a role in `META_VIEW_ROLES`. `run` and `memo` are no role's: only a
 * full object has them, and a run there moves out of them into key-value
 * storage when it is opened (see `run-store.ts`).
 */
export const ROLE_TABLES: Record<DORole, { eager: readonly LeanTable[]; lazy: readonly LeanTable[] }> = {
  // A run's record and its steps are in key-value storage, and its
  // `_rm_meta` is a view (see `run-store.ts`), so a new run object creates no
  // table. These are features a run may not use: earlier body attempts,
  // earlier code versions and spans a step no longer carries, logs,
  // metadata, streams, children, app sessions, drift findings, and
  // completions that arrive before their wait.
  run: {
    eager: [],
    lazy: [
      "run_attempt",
      "run_span",
      "run_version",
      "logs",
      "run_metadata",
      "stream_chunk",
      "run_child",
      "run_session",
      "run_drift",
      "kept_completion",
    ],
  },
  // `idem` holds deduplication keys, which most queues never see.
  queue: { eager: ["queue_lane", "queue_item", "queue_depth"], lazy: ["idem"] },
  index: { eager: ["index_run"], lazy: [] },
  tag: { eager: ["index_run"], lazy: [] },
  queuedir: { eager: ["queue_dir"], lazy: [] },
  // A token object keeps its waiters and the completions no waiting run took
  // in `_rm_meta`. `token_result` is where an engine before this one held a
  // completion; it is read only to move one found there.
  token: { eager: [], lazy: ["token_result"] },
  tokendir: { eager: ["token_directory"], lazy: [] },
  schedule: { eager: [], lazy: [] },
  schedowner: { eager: ["sched_dir", "sched_dir_gone"], lazy: [] },
  schedshard: { eager: ["sched_dir", "sched_dir_gone"], lazy: [] },
  alert: { eager: ["alert_group", "alert_activity", "alert_outbox", "schedule_registry"], lazy: [] },
  batch: { eager: ["batch_meta", "batch_member"], lazy: [] },
  batchdir: { eager: ["batch_directory"], lazy: [] },
  bulk: { eager: ["bulk_meta", "bulk_member"], lazy: [] },
  bulkdir: { eager: ["bulk_directory"], lazy: [] },
  destroyer: { eager: ["destroy_meta", "destroy_target"], lazy: [] },
  apps: { eager: ["app_registry"], lazy: [] },
  pool: { eager: ["pool_instance", "pool_assignment", "pool_waiting"], lazy: [] },
};

/** Create one table in its current shape, with its indexes and triggers. */
export function createLeanTable(sql: SqlStorage, table: LeanTable): void {
  const def: TableDef = LEAN_TABLES[table];
  sql.exec(def.table);
  for (const statement of def.indexes ?? []) sql.exec(statement);
  for (const statement of def.triggers ?? []) sql.exec(statement);
}

/**
 * Create a new object's lean layout for `role`: `_rm_meta` and the role's
 * eager tables. The caller writes the format row (`createStoredObject`),
 * which on a role in `META_VIEW_ROLES` is all of `_rm_meta`.
 */
export function createLeanLayout(sql: SqlStorage, role: DORole): void {
  if (!META_VIEW_ROLES.includes(role)) createLeanTable(sql, "_rm_meta");
  // Tables first, then the triggers that write from one to another.
  const tables = ROLE_TABLES[role].eager;
  for (const t of tables) sql.exec((LEAN_TABLES[t] as TableDef).table);
  for (const t of tables) for (const s of (LEAN_TABLES[t] as TableDef).indexes ?? []) sql.exec(s);
  for (const t of tables) for (const s of (LEAN_TABLES[t] as TableDef).triggers ?? []) sql.exec(s);
}

/** The user tables this object has, read from the schema. */
export function presentTables(sql: SqlStorage): Set<string> {
  return new Set(
    sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .toArray()
      .map((r) => String(r.name))
      .filter((n) => !n.startsWith("_cf_") && n !== "sqlite_sequence")
  );
}

/**
 * For a rung after `LEAN_FORMAT`: run `apply` when this object has `table`.
 * A full object has every table; a lean one only its role's, and a lazy
 * table only once it was first written. A lazy table created after the rung
 * is built from `LEAN_TABLES`, which must already carry what the rung does.
 */
export function ifTable(sql: SqlStorage, table: LeanTable, apply: () => void): void {
  const found = sql
    .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, table)
    .toArray().length;
  if (found > 0) apply();
}
