import type { DORole } from "./naming";
import { LANE_TRIGGERS } from "./lanes";
import { EngineError } from "../errors";

/**
 * The storage layout of each role.
 *
 * An object holds only the tables its role uses, each written directly in its
 * current shape, keyed `WITHOUT ROWID` where nothing reads rowid order, and
 * without `AUTOINCREMENT` where nothing needs an id never handed out twice.
 * Tables a role rarely needs are created the first time something writes to
 * them (`lazy`). An object records its role and its name on its format row
 * when it is created, in the `object` column (see `StoredObject`).
 *
 * A run object has no `_rm_meta` at all: its format and its name are fields
 * of its run record, and its run, its steps and its other `_rm_meta` keys are
 * in the object's key-value storage (see `run-store.ts`, which states the rule
 * a run object's format follows). `StoredObject`, `createStoredObject` and
 * `writeStoredObject` are for every other role.
 *
 * How a later format changes a table is in `schema.ts` (`DO_MIGRATIONS`).
 */

/**
 * What an object is: its role, and its name once something named it. An
 * object records this on its format row (`_rm_meta` key `format_version`,
 * column `object`) when it is created, so a new object writes one row of
 * bookkeeping, not two. It may lack a name when it was created by a call that
 * knows the role but not the name (a cancel before the run's first start, a
 * pause of a queue nothing has enqueued on yet).
 *
 * The format itself is the row's `value`, read by `SELECT value ... WHERE key
 * = 'format_version'`, which the `object` column does not change: an engine
 * reads it before anything else, and refuses the object without writing when
 * it is newer than the engine (see `ensureFormat`).
 */
export interface StoredObject {
  role: DORole;
  env?: string;
  key?: string;
}

/** The `_rm_meta` key of the format row, which an object's identity rides on. */
export const FORMAT_META_KEY = "format_version";

/** The object a format row read with `SELECT *` describes: undefined when there is no such row. */
export function storedObjectOf(formatRow: Record<string, SqlStorageValue> | undefined): StoredObject | undefined {
  const raw = formatRow?.object;
  if (raw === undefined || raw === null) return undefined;
  return JSON.parse(String(raw)) as StoredObject;
}

export function readStoredObject(sql: SqlStorage): StoredObject | undefined {
  return storedObjectOf(sql.exec(`SELECT * FROM _rm_meta WHERE key = ?`, FORMAT_META_KEY).toArray()[0]);
}

/** Only the fields that are set, in a fixed order, so the value stays short. */
function storedObjectJson(o: StoredObject): string {
  const value: StoredObject = { role: o.role };
  if (o.env !== undefined) value.env = o.env;
  if (o.key !== undefined) value.key = o.key;
  return JSON.stringify(value);
}

/** A new object's format row, with what it is: one row. Not for a run object. */
export function createStoredObject(sql: SqlStorage, format: number, o: StoredObject): void {
  sql.exec(
    `INSERT INTO _rm_meta (key, value, object) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, object = excluded.object`,
    FORMAT_META_KEY,
    String(format),
    storedObjectJson(o)
  );
}

/** Record an object's name on the format row it was created with. */
export function writeStoredObject(sql: SqlStorage, o: StoredObject): void {
  const changed = sql
    .exec(`UPDATE _rm_meta SET object = ? WHERE key = ? RETURNING key`, storedObjectJson(o), FORMAT_META_KEY)
    .toArray().length;
  if (changed === 0) throw new EngineError("an object is named on its format row, and this object has none");
}

interface TableDef {
  /** `CREATE TABLE IF NOT EXISTS`, in the table's current shape. */
  table: string;
  indexes?: readonly string[];
  triggers?: readonly string[];
}

/**
 * Every table in its current shape. A table whose primary key is text or
 * several columns is `WITHOUT ROWID`, so a row is one b-tree entry instead of a row plus a primary key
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
 * Each secondary index serves a query of the role that owns its table.
 */

/**
 * The hub's code-defined schedule keys, for a reconcile's listing of them
 * (`listSchedules` with `codeDefined`). A code-defined (or app) schedule's
 * key is its task id; a dynamic one's is `<task id>::<id>`. Partial, so a
 * dynamic schedule's registration writes nothing to it, and a lease renewal
 * changes neither column, so only a schedule's first registration writes
 * its row. A hub created before it has the index made by its first such
 * listing, which reads the registry once.
 */
export const SCHEDULE_REGISTRY_CODE_INDEX = `CREATE INDEX IF NOT EXISTS schedule_registry_code ON schedule_registry (key) WHERE key = task_id`;

export const TABLES = {
  // `object` is set on the format row only: see `StoredObject`.
  _rm_meta: {
    table: `CREATE TABLE IF NOT EXISTS _rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, object TEXT) WITHOUT ROWID`,
  },

  // Run objects. A run's record and its steps are not here: see
  // `run-store.ts`.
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

  // Queue shards, shaped for what one run writes there:
  //
  // - `queue_item` is keyed without rowid, so an item is one b-tree entry,
  //   and `seq` stands in for the rowid as admission's last tie-break (the
  //   order items arrived in among equal scores).
  // - Each state has its own partial indexes and nothing else, so an item
  //   enters an index when it enters a state and leaves it for free (SQLite
  //   bills an index entry it inserts, not one it removes). An item of the
  //   default lane (no concurrency key) is in one index while it waits,
  //   `queue_item_lane` (two once its run has run a pass and spends no rate
  //   token, `queue_item_resumable` too), one while it executes,
  //   `queue_item_lease`, and one while parked, `queue_item_park`. A keyed
  //   item waiting or executing is in one more, `queue_item_due` or
  //   `queue_item_executing`, which find its lane among many. A run admitted
  //   as it is enqueued is never in a waiting index.
  // - A keyed lane has a record only while it has a waiting item or two or
  //   more executing (`LANE_TRIGGERS`), so a quiet lane writes none; the
  //   default lane never has one.
  // - `initiator` is who started the run through a request (see
  //   `StoredInitiator`), set only on such an item. It arrived after format 1,
  //   so a shard created before it gains the column the first time it is
  //   handed an item that carries one (`#initiatorColumn`); an item without
  //   one is written as before. Both an older and a newer engine read the
  //   table either way, so it needs no format of its own.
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
      seq INTEGER NOT NULL,
      idem_key TEXT,
      initiator TEXT
    ) WITHOUT ROWID`,
    indexes: [
      // Waiting items. Admission: a lane's head and the resumable head, each
      // in admission order (`seq` last, for the rowid). The default lane is
      // the run of entries with no key, so its due head, its next wake and
      // its arrivals at one score are seeks here too.
      `CREATE INDEX IF NOT EXISTS queue_item_lane
         ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq)
         WHERE state = 'pending'`,
      `CREATE INDEX IF NOT EXISTS queue_item_resumable
         ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq)
         WHERE state = 'pending' AND started = 1 AND metered IS NULL`,
      // Keyed waiting items by score alone: the next due item across keyed
      // lanes, which the lane index can only give a lane at a time.
      `CREATE INDEX IF NOT EXISTS queue_item_due ON queue_item (score, seq)
         WHERE state = 'pending' AND concurrency_key IS NOT NULL`,
      // Executing items. The lease watchdog and the lost-dispatch sweep, by
      // lease time, in two runs: the default lane's items (no key) and the
      // keyed ones. The first run is the default lane's executing items, which
      // admission counts (see `admitDue`); the watchdog seeks both (see
      // `LEASES`). An item's key never changes, so the split costs nothing.
      `CREATE INDEX IF NOT EXISTS queue_item_lease
         ON queue_item ((concurrency_key IS NULL), dispatch_ack, leased_at)
         WHERE state = 'executing'`,
      // Each keyed lane's executing items, which the lane records and their
      // check count.
      `CREATE INDEX IF NOT EXISTS queue_item_executing ON queue_item (concurrency_key)
         WHERE state = 'executing' AND concurrency_key IS NOT NULL`,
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
    triggers: LANE_TRIGGERS,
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
      // The bounded purge of expired keys. (No index by run id: a shard
      // keeps the key a run was admitted under on its item,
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
    // Keyed by when the run was first listed (`listed_at`, see the run's
    // `index_state`), then run id: a listing reads newest listed first, and
    // so does the metrics sample, straight off the primary key. A run's row is
    // written where it was first put and only its other columns change, so
    // a write costs the row and nothing else. A run id alone does not give
    // that order: the id of a child run is a hash (see `deriveChildRunId`).
    // A run's listing time never changes, and every write carries it, so
    // the run finds its row by the pair, and only the run deletes it (see
    // `#wipeRun`). There is no index by update time or of finished rows:
    // each would cost a row on every write, or on every finish.
    table: `CREATE TABLE IF NOT EXISTS index_run (
      run_id TEXT NOT NULL,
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
      code_tag TEXT,
      listed_at INTEGER NOT NULL,
      prune_at INTEGER,
      PRIMARY KEY (listed_at, run_id)
    ) WITHOUT ROWID`,
    indexes: [
      // The runs of one schedule, newest listed first; only rows a schedule
      // started. Written once, with the row: neither column ever changes.
      `CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, listed_at, run_id)
         WHERE schedule_key IS NOT NULL`,
    ],
  },

  queue_dir: {
    table: `CREATE TABLE IF NOT EXISTS queue_dir (
      shard_key TEXT PRIMARY KEY,
      added_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
  },
  // Every index object of the environment, by bucket and shard, in the order
  // a destroy walks them, with when it last joined: an object joins again
  // when it creates its storage again.
  index_dir: {
    table: `CREATE TABLE IF NOT EXISTS index_dir (
      bucket INTEGER NOT NULL,
      shard INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (bucket, shard)
    ) WITHOUT ROWID`,
  },

  // Waitpoint tokens and their directory. The directory has no index by
  // `created_at`: it holds at most
  // `WAITPOINT_DIRECTORY_CAP` (2,000) rows, so a listing or a trim sorts at
  // most that many rows read, and an index would cost a row written for
  // every token that parks a run.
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
      task_id TEXT NOT NULL,
      next_tick INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      version INTEGER NOT NULL
    ) WITHOUT ROWID`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS schedule_registry_due ON schedule_registry (due_at)`,
      SCHEDULE_REGISTRY_CODE_INDEX,
    ],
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

  // The audit log: one row per entry, `seq` its order in the environment
  // (and its rowid). `entry` is the whole entry as JSON; the columns beside
  // it are what a listing filters on. The two indexes make listing by target
  // (a run's activity) and by actor seeks, and are two of the three rows an
  // append writes. Rows are only ever deleted from the low end, by age, so
  // the `seq` range is contiguous and its ends say how many rows there are.
  audit_entry: {
    table: `CREATE TABLE IF NOT EXISTS audit_entry (
      seq INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      entry TEXT NOT NULL
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS audit_entry_target ON audit_entry (target, seq)`,
      `CREATE INDEX IF NOT EXISTS audit_entry_actor ON audit_entry (actor, seq)`,
    ],
  },

  // The sign-in hub: sessions and links, keyed by the SHA-256 of their
  // secret. `id` is what a person lists and revokes; `grp` is what "sign out
  // everywhere" ends together.
  auth_session: {
    table: `CREATE TABLE IF NOT EXISTS auth_session (
      hash TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      principal TEXT NOT NULL,
      grp TEXT NOT NULL,
      basis TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      idle_ms INTEGER,
      idle_until INTEGER,
      session_until INTEGER,
      user_agent TEXT
    ) WITHOUT ROWID`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS auth_session_id ON auth_session (id)`,
      `CREATE INDEX IF NOT EXISTS auth_session_grp ON auth_session (grp)`,
    ],
  },

  // Admin keys (`rmk_`), keyed by the SHA-256 of the key, which the hub never
  // sees. A revoked key keeps its row, so its id is never handed out again.
  auth_key: {
    table: `CREATE TABLE IF NOT EXISTS auth_key (
      hash TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_by TEXT
    ) WITHOUT ROWID`,
    indexes: [`CREATE UNIQUE INDEX IF NOT EXISTS auth_key_id ON auth_key (id)`],
  },

  // What a key holds beyond its role, from the release that brought keys
  // below admin: its app grants (JSON, `"*"` or a list of names), its expiry
  // and when it was last used. A key created before has no row here: no
  // grants beyond its role, no expiry, never seen used.
  auth_key_scope: {
    table: `CREATE TABLE IF NOT EXISTS auth_key_scope (
      hash TEXT PRIMARY KEY,
      apps TEXT,
      expires_at INTEGER,
      last_used_at INTEGER
    ) WITHOUT ROWID`,
  },

  // The Cloudflare-login bootstrap's closure: one row, written once and never
  // deleted, so nothing reopens Cloudflare login.
  auth_bootstrap: {
    table: `CREATE TABLE IF NOT EXISTS auth_bootstrap (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      closed_at INTEGER NOT NULL,
      closed_by TEXT NOT NULL,
      reason TEXT NOT NULL
    )`,
  },

  // The CLI session each sign-in link it minted stands on, so revoking that
  // one session voids its links too.
  auth_link: {
    table: `CREATE TABLE IF NOT EXISTS auth_link (
      hash TEXT PRIMARY KEY,
      parent TEXT NOT NULL
    ) WITHOUT ROWID`,
  },

  // Cloudflare-login verifiers already spent, by the SHA-256 of the verifier,
  // until no entry for them could be accepted any more.
  auth_spent: {
    table: `CREATE TABLE IF NOT EXISTS auth_spent (
      hash TEXT PRIMARY KEY,
      until INTEGER NOT NULL
    ) WITHOUT ROWID`,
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
  // Which app owns each queue an app uses or declares settings for, from
  // the first registration that met the queue unowned. A queue the Worker
  // owns (its configuration names it, or one of its tasks runs on it) has no
  // row here. Lazy: a hub from before ownership was recorded fills it from
  // its registry on its next registration.
  app_queue_owner: {
    table: `CREATE TABLE IF NOT EXISTS app_queue_owner (
      queue TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      since INTEGER NOT NULL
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

export type TableName = keyof typeof TABLES;

/**
 * The tables of each role. `eager` ones are created with the object; `lazy`
 * ones by the first write that needs them (and a read before that answers
 * as an empty table would). `_rm_meta` is every role's but the run's, and
 * always eager.
 */
export const ROLE_TABLES: Record<DORole, { eager: readonly TableName[]; lazy: readonly TableName[] }> = {
  // A run's record, its steps and its `_rm_meta` keys are in key-value
  // storage (see `run-store.ts`), so a new run object creates no table.
  // These are features a run may not use: earlier body attempts,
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
  indexdir: { eager: ["index_dir"], lazy: [] },
  // A token object keeps its waiters and the completions no waiting run took
  // in `_rm_meta`.
  token: { eager: [], lazy: [] },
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
  apps: { eager: ["app_registry"], lazy: ["app_queue_owner"] },
  pool: { eager: ["pool_instance", "pool_assignment", "pool_waiting"], lazy: [] },
  // Keys, their scopes, the bootstrap's closure and spent verifiers arrived
  // after the hub itself, so a hub created before them gains each on its
  // first write.
  auth: { eager: ["auth_session"], lazy: ["auth_key", "auth_key_scope", "auth_bootstrap", "auth_spent", "auth_link"] },
  audit: { eager: ["audit_entry"], lazy: [] },
};

/** Create one table in its current shape, with its indexes and triggers. */
export function createTable(sql: SqlStorage, table: TableName): void {
  const def: TableDef = TABLES[table];
  sql.exec(def.table);
  for (const statement of def.indexes ?? []) sql.exec(statement);
  for (const statement of def.triggers ?? []) sql.exec(statement);
}

/**
 * Create a new object's layout for `role`: `_rm_meta` and the role's
 * eager tables. The caller writes the format row (`createStoredObject`). A
 * run object has none: it creates its lazy tables as it needs them.
 */
export function createLayout(sql: SqlStorage, role: DORole): void {
  if (role === "run") throw new EngineError("a run object has no SQL layout to create (see `run-store.ts`)");
  createTable(sql, "_rm_meta");
  // Tables first, then the triggers that write from one to another.
  const tables = ROLE_TABLES[role].eager;
  for (const t of tables) sql.exec((TABLES[t] as TableDef).table);
  for (const t of tables) for (const s of (TABLES[t] as TableDef).indexes ?? []) sql.exec(s);
  for (const t of tables) for (const s of (TABLES[t] as TableDef).triggers ?? []) sql.exec(s);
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
 * For a rung (see `DO_MIGRATIONS`): run `apply` when this object has
 * `table`. An object has only its role's tables, and a lazy table only once
 * it was first written. A lazy table created after the rung is built from
 * `TABLES`, which must already carry what the rung does.
 */
export function ifTable(sql: SqlStorage, table: TableName, apply: () => void): void {
  const found = sql
    .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, table)
    .toArray().length;
  if (found > 0) apply();
}
