/**
 * The lean layout of each format since lean objects exist, frozen: what a
 * lean object created at that format holds. Never edit the entry of a
 * released format. (Format 32 is not released yet; its queue entries were
 * reshaped in place before release, see `layout.ts`.) A format
 * that changes the lean layout (a rung after 32 that touches a table) adds
 * its own entry, copied from `LEAN_TABLES` and `ROLE_TABLES` once the rung
 * is written; `layout.test.ts` requires an entry for the current format and
 * migrates every entry to it.
 *
 * Each table lists its statements in order: the table, then its indexes and
 * triggers.
 */
import type { DORole } from "../../src/do/naming";

export interface FrozenLeanLayout {
  tables: Record<string, string[]>;
  roles: Partial<Record<DORole, { eager: string[]; lazy: string[] }>>;
}

const V32_TABLES: Record<string, string[]> = {
  _rm_meta: [
    "CREATE TABLE IF NOT EXISTS _rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
  ],
  run: [
    "CREATE TABLE IF NOT EXISTS run ( id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, output TEXT, error TEXT, run_attempts INTEGER NOT NULL DEFAULT 0, run_format INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, tags TEXT, dequeued_at INTEGER, started_at INTEGER, finished_at INTEGER, info TEXT, pass INTEGER, pass_lease TEXT, dispatch_lease INTEGER, attempt TEXT, version TEXT, duties TEXT, prune_at INTEGER, index_state TEXT, pass_log TEXT ) WITHOUT ROWID",
  ],
  memo: [
    "CREATE TABLE IF NOT EXISTS memo ( key TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, result TEXT, error TEXT, resume_at INTEGER, token_id TEXT, aborted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, body_attempt INTEGER, span TEXT, took TEXT, token_reg INTEGER ) WITHOUT ROWID",
  ],
  run_attempt: [
    "CREATE TABLE IF NOT EXISTS run_attempt ( attempt INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, error TEXT )",
  ],
  run_span: [
    "CREATE TABLE IF NOT EXISTS run_span ( seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, memo_key TEXT NOT NULL, name TEXT NOT NULL, execution INTEGER NOT NULL, attempt INTEGER NOT NULL, pass INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, error TEXT, child_run_id TEXT, resume_at INTEGER, token_id TEXT )",
    "CREATE UNIQUE INDEX IF NOT EXISTS run_span_memo ON run_span (memo_key, execution)",
  ],
  run_version: [
    "CREATE TABLE IF NOT EXISTS run_version ( pass INTEGER PRIMARY KEY, version TEXT, tag TEXT, source TEXT, app TEXT, at INTEGER NOT NULL )",
  ],
  logs: [
    "CREATE TABLE IF NOT EXISTS logs ( seq INTEGER PRIMARY KEY, pass INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, data TEXT, at INTEGER NOT NULL )",
  ],
  run_metadata: [
    "CREATE TABLE IF NOT EXISTS run_metadata ( key TEXT PRIMARY KEY, value TEXT NOT NULL ) WITHOUT ROWID",
  ],
  stream_chunk: [
    "CREATE TABLE IF NOT EXISTS stream_chunk ( stream TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (stream, idx) ) WITHOUT ROWID",
  ],
  run_child: [
    "CREATE TABLE IF NOT EXISTS run_child ( run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, created_at INTEGER NOT NULL, waited INTEGER NOT NULL DEFAULT 0 ) WITHOUT ROWID",
  ],
  run_session: [
    "CREATE TABLE IF NOT EXISTS run_session ( pass INTEGER PRIMARY KEY, attempt INTEGER NOT NULL, ticket TEXT NOT NULL, app TEXT NOT NULL, app_url TEXT NOT NULL, deployment_id TEXT, region TEXT, state TEXT NOT NULL, dispatched_at INTEGER NOT NULL, attached_at INTEGER, last_seen_at INTEGER NOT NULL, ended_at INTEGER, error TEXT, instance TEXT )",
  ],
  run_drift: [
    "CREATE TABLE IF NOT EXISTS run_drift ( seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, step_ids TEXT NOT NULL, count INTEGER NOT NULL, pass INTEGER NOT NULL, last_pass INTEGER NOT NULL, version TEXT, previous_version TEXT, at INTEGER NOT NULL )",
  ],
  kept_completion: [
    "CREATE TABLE IF NOT EXISTS kept_completion ( token_id TEXT PRIMARY KEY, result TEXT NOT NULL, kept_at INTEGER NOT NULL )",
  ],
  queue_item: [
    "CREATE TABLE IF NOT EXISTS queue_item ( run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, payload TEXT, score INTEGER NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL DEFAULT 0, parent TEXT, leased_at INTEGER, enqueued_at INTEGER NOT NULL, tags TEXT, replay_of TEXT, concurrency_key TEXT, parent_run_id TEXT, root_run_id TEXT, batch_id TEXT, batch_settle INTEGER, resume_at INTEGER, dispatch_ack INTEGER NOT NULL DEFAULT 0, pending_version INTEGER, code_version TEXT, code_tag TEXT, drifted INTEGER, parked_at INTEGER, token_at INTEGER, metered INTEGER, dispatch_lease INTEGER, schedule_tick TEXT, seq INTEGER ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS queue_item_lane ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending'",
    "CREATE INDEX IF NOT EXISTS queue_item_resumable ON queue_item (concurrency_key, score, dispatch_ack, leased_at, seq) WHERE state = 'pending' AND started = 1 AND metered IS NULL",
    "CREATE INDEX IF NOT EXISTS queue_item_due ON queue_item (score, seq) WHERE state = 'pending'",
    "CREATE INDEX IF NOT EXISTS queue_item_lease ON queue_item (dispatch_ack, leased_at) WHERE state = 'executing'",
    "CREATE INDEX IF NOT EXISTS queue_item_executing ON queue_item (concurrency_key) WHERE state = 'executing'",
    "CREATE INDEX IF NOT EXISTS queue_item_park ON queue_item (resume_at) WHERE state = 'parked'",
    "CREATE INDEX IF NOT EXISTS queue_item_pending_version ON queue_item (task_id) WHERE pending_version = 1",
    "CREATE INDEX IF NOT EXISTS queue_item_metered ON queue_item (task_id) WHERE metered = 1",
    "CREATE TRIGGER IF NOT EXISTS queue_lane_insert AFTER INSERT ON queue_item WHEN NEW.state IN ('pending', 'executing') BEGIN UPDATE queue_lane SET executing = executing + (NEW.state = 'executing'), head = CASE WHEN NEW.state = 'pending' AND (head IS NULL OR NEW.score < head) THEN NEW.score ELSE head END, rhead = CASE WHEN NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL AND (rhead IS NULL OR NEW.score < rhead) THEN NEW.score ELSE rhead END WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END) AND (NEW.state = 'executing' OR (NEW.state = 'pending' AND (head IS NULL OR NEW.score < head)) OR (NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL AND (rhead IS NULL OR NEW.score < rhead))); INSERT INTO queue_lane (lane, executing, head, rhead) SELECT (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END), (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS NEW.concurrency_key LIMIT 2)), CASE WHEN NEW.state = 'pending' THEN NEW.score END, CASE WHEN NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL THEN NEW.score END WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END)) AND (NEW.state = 'pending' OR (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS NEW.concurrency_key LIMIT 2)) >= 2); END",
    "CREATE TRIGGER IF NOT EXISTS queue_lane_delete AFTER DELETE ON queue_item WHEN OLD.state IN ('pending', 'executing') BEGIN DELETE FROM queue_lane WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND executing + (-(OLD.state = 'executing')) < 2 AND CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) IS NULL ELSE head IS NULL END; UPDATE queue_lane SET executing = executing + (-(OLD.state = 'executing')), head = CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) ELSE head END, rhead = CASE WHEN (OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND (-(OLD.state = 'executing')) <> 0; UPDATE queue_lane SET head = CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) ELSE head END, rhead = CASE WHEN (OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND (-(OLD.state = 'executing')) = 0 AND ((OLD.state = 'pending' AND head IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key)) OR ((OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) AND rhead IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key))); INSERT INTO queue_lane (lane, executing, head, rhead) SELECT (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END), (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS OLD.concurrency_key LIMIT 2)), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END)) AND ((SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) IS NOT NULL OR (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS OLD.concurrency_key LIMIT 2)) >= 2); END",
    "CREATE TRIGGER IF NOT EXISTS queue_lane_update AFTER UPDATE OF state, score, concurrency_key, started, metered ON queue_item WHEN (OLD.state IN ('pending', 'executing') OR NEW.state IN ('pending', 'executing')) AND (OLD.state IS NOT NEW.state OR OLD.score IS NOT NEW.score OR OLD.concurrency_key IS NOT NEW.concurrency_key OR OLD.started IS NOT NEW.started OR OLD.metered IS NOT NEW.metered) BEGIN DELETE FROM queue_lane WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END) AND executing + ((NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)) < 2 AND CASE WHEN (OLD.state = 'pending' OR NEW.state = 'pending') THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key) IS NULL ELSE head IS NULL END; UPDATE queue_lane SET executing = executing + ((NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)), head = CASE WHEN (OLD.state = 'pending' OR NEW.state = 'pending') THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key) ELSE head END, rhead = CASE WHEN ((OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) OR (NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL)) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS NEW.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END) AND ((NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)) <> 0; UPDATE queue_lane SET head = CASE WHEN (OLD.state = 'pending' OR NEW.state = 'pending') THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key) ELSE head END, rhead = CASE WHEN ((OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) OR (NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL)) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS NEW.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END) AND ((NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)) = 0 AND (((OLD.state = 'pending' OR NEW.state = 'pending') AND head IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key)) OR (((OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) OR (NEW.state = 'pending' AND NEW.started = 1 AND NEW.metered IS NULL)) AND rhead IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS NEW.concurrency_key))); INSERT INTO queue_lane (lane, executing, head, rhead) SELECT (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END), (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS NEW.concurrency_key LIMIT 2)), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS NEW.concurrency_key) WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = (CASE WHEN NEW.concurrency_key IS NULL THEN '' ELSE '.' || NEW.concurrency_key END)) AND ((SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS NEW.concurrency_key) IS NOT NULL OR (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS NEW.concurrency_key LIMIT 2)) >= 2); END",
    "CREATE TRIGGER IF NOT EXISTS queue_lane_move AFTER UPDATE OF concurrency_key ON queue_item WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NEW.concurrency_key BEGIN DELETE FROM queue_lane WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND executing + (-(OLD.state = 'executing')) < 2 AND CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) IS NULL ELSE head IS NULL END; UPDATE queue_lane SET executing = executing + (-(OLD.state = 'executing')), head = CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) ELSE head END, rhead = CASE WHEN (OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND (-(OLD.state = 'executing')) <> 0; UPDATE queue_lane SET head = CASE WHEN OLD.state = 'pending' THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) ELSE head END, rhead = CASE WHEN (OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) THEN (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) ELSE rhead END WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END) AND (-(OLD.state = 'executing')) = 0 AND ((OLD.state = 'pending' AND head IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key)) OR ((OLD.state = 'pending' AND OLD.started = 1 AND OLD.metered IS NULL) AND rhead IS NOT (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key))); INSERT INTO queue_lane (lane, executing, head, rhead) SELECT (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END), (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS OLD.concurrency_key LIMIT 2)), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key), (SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND started = 1 AND metered IS NULL AND concurrency_key IS OLD.concurrency_key) WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = (CASE WHEN OLD.concurrency_key IS NULL THEN '' ELSE '.' || OLD.concurrency_key END)) AND ((SELECT MIN(score) FROM queue_item WHERE state = 'pending' AND concurrency_key IS OLD.concurrency_key) IS NOT NULL OR (SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing WHERE state = 'executing' AND concurrency_key IS OLD.concurrency_key LIMIT 2)) >= 2); END",
  ],
  queue_lane: [
    "CREATE TABLE IF NOT EXISTS queue_lane ( lane TEXT NOT NULL PRIMARY KEY, executing INTEGER NOT NULL, head INTEGER, rhead INTEGER ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS queue_lane_due ON queue_lane (executing, head) WHERE head IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS queue_lane_resumable ON queue_lane (executing, rhead) WHERE rhead IS NOT NULL",
  ],
  idem: [
    "CREATE TABLE IF NOT EXISTS idem ( key TEXT PRIMARY KEY, run_id TEXT NOT NULL, expires_at INTEGER NOT NULL ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS idem_run ON idem (run_id)",
    "CREATE INDEX IF NOT EXISTS idem_expiry ON idem (expires_at)",
  ],
  queue_depth: [
    "CREATE TABLE IF NOT EXISTS queue_depth ( at INTEGER PRIMARY KEY, pending INTEGER NOT NULL, executing INTEGER NOT NULL )",
  ],
  index_run: [
    "CREATE TABLE IF NOT EXISTS index_run ( run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, queue TEXT, error_name TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, parent_run_id TEXT, concurrency_key TEXT, schedule_key TEXT, tags TEXT, attempts INTEGER, batch_key TEXT, drifted INTEGER, code_version TEXT, code_tag TEXT ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS index_run_updated ON index_run (updated_at)",
    "CREATE INDEX IF NOT EXISTS index_run_expiry ON index_run (status, updated_at) WHERE status IN ('completed', 'canceled', 'failed')",
    "CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, updated_at) WHERE schedule_key IS NOT NULL",
  ],
  queue_dir: [
    "CREATE TABLE IF NOT EXISTS queue_dir ( shard_key TEXT PRIMARY KEY, added_at INTEGER NOT NULL ) WITHOUT ROWID",
  ],
  token_result: [
    "CREATE TABLE IF NOT EXISTS token_result ( key TEXT PRIMARY KEY, result TEXT NOT NULL, completed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL ) WITHOUT ROWID",
  ],
  token_directory: [
    "CREATE TABLE IF NOT EXISTS token_directory ( token_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, timeout_at INTEGER, updated_at INTEGER NOT NULL ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS token_directory_created ON token_directory (created_at)",
  ],
  alert_group: [
    "CREATE TABLE IF NOT EXISTS alert_group ( key TEXT PRIMARY KEY, rule_idx INTEGER NOT NULL, window_start INTEGER NOT NULL, suppressed INTEGER NOT NULL, last_event TEXT NOT NULL, digest_at INTEGER NOT NULL, acked INTEGER DEFAULT 0, snoozed_until INTEGER ) WITHOUT ROWID",
  ],
  alert_activity: [
    "CREATE TABLE IF NOT EXISTS alert_activity ( seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, event_type TEXT NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL, detail TEXT )",
  ],
  alert_outbox: [
    "CREATE TABLE IF NOT EXISTS alert_outbox ( seq INTEGER PRIMARY KEY AUTOINCREMENT, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL, channel TEXT NOT NULL, delivery TEXT NOT NULL )",
  ],
  schedule_registry: [
    "CREATE TABLE IF NOT EXISTS schedule_registry ( key TEXT PRIMARY KEY, task_id TEXT, next_tick INTEGER NOT NULL, updated_at INTEGER NOT NULL, due_at INTEGER, version INTEGER ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS schedule_registry_due ON schedule_registry (due_at)",
  ],
  sched_dir: [
    "CREATE TABLE IF NOT EXISTS sched_dir ( task_id TEXT NOT NULL, schedule_id TEXT NOT NULL, external_id TEXT, active INTEGER NOT NULL, cron TEXT, every_ms INTEGER, timezone TEXT, anchor INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (task_id, schedule_id) ) WITHOUT ROWID",
  ],
  sched_dir_gone: [
    "CREATE TABLE IF NOT EXISTS sched_dir_gone ( task_id TEXT NOT NULL, schedule_id TEXT NOT NULL, version INTEGER NOT NULL, gone_at INTEGER NOT NULL, PRIMARY KEY (task_id, schedule_id) ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS sched_dir_gone_at ON sched_dir_gone (gone_at)",
  ],
  batch_meta: [
    "CREATE TABLE IF NOT EXISTS batch_meta ( batch_id TEXT PRIMARY KEY, parent_run_id TEXT, parent_env TEXT, parent_token TEXT, root_run_id TEXT, sealed INTEGER NOT NULL DEFAULT 0, total INTEGER, appended INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, canceled INTEGER NOT NULL DEFAULT 0, canceling INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0, notify_attempts INTEGER NOT NULL DEFAULT 0, cancel_sweeps INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, settled_at INTEGER, reconcile_attempts INTEGER NOT NULL DEFAULT 0, reconcile_cursor INTEGER NOT NULL DEFAULT 0 ) WITHOUT ROWID",
  ],
  batch_member: [
    "CREATE TABLE IF NOT EXISTS batch_member ( ordinal INTEGER PRIMARY KEY, task_id TEXT NOT NULL, payload TEXT NOT NULL, options TEXT, state TEXT NOT NULL, run_id TEXT, ok INTEGER, output TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, create_attempts INTEGER NOT NULL DEFAULT 0 )",
    "CREATE INDEX IF NOT EXISTS batch_member_state ON batch_member (state, ordinal)",
    "CREATE INDEX IF NOT EXISTS batch_member_run ON batch_member (run_id)",
  ],
  batch_directory: [
    "CREATE TABLE IF NOT EXISTS batch_directory ( batch_id TEXT PRIMARY KEY, parent_run_id TEXT, status TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, canceled INTEGER NOT NULL DEFAULT 0, tasks TEXT, more_tasks INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, settled_at INTEGER ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS batch_directory_created ON batch_directory (created_at)",
  ],
  bulk_meta: [
    "CREATE TABLE IF NOT EXISTS bulk_meta ( bulk_id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, source TEXT NOT NULL, filter TEXT, status TEXT NOT NULL, matched INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, resolve_since INTEGER, resolve_until INTEGER, resolve_bucket INTEGER, resolve_shard INTEGER, resolve_cursor TEXT, aborting INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER ) WITHOUT ROWID",
  ],
  bulk_member: [
    "CREATE TABLE IF NOT EXISTS bulk_member ( ordinal INTEGER PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT, state TEXT NOT NULL, outcome TEXT, reason TEXT, error TEXT, created_run_id TEXT, updated_at INTEGER NOT NULL, detail TEXT )",
    "CREATE UNIQUE INDEX IF NOT EXISTS bulk_member_run ON bulk_member (run_id)",
    "CREATE INDEX IF NOT EXISTS bulk_member_state ON bulk_member (state, ordinal)",
  ],
  bulk_directory: [
    "CREATE TABLE IF NOT EXISTS bulk_directory ( bulk_id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, status TEXT NOT NULL, matched INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS bulk_directory_created ON bulk_directory (created_at)",
  ],
  destroy_meta: [
    "CREATE TABLE IF NOT EXISTS destroy_meta ( id INTEGER PRIMARY KEY CHECK (id = 1), destroy_id TEXT NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL, since_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL, first_bucket INTEGER NOT NULL, last_bucket INTEGER NOT NULL, cursor_bucket INTEGER NOT NULL, cursor_shard INTEGER NOT NULL, cursor_run TEXT, matched INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 0, queues INTEGER NOT NULL DEFAULT 0, schedules INTEGER NOT NULL DEFAULT 0, tags INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, index_buckets INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL DEFAULT 0, bulks INTEGER NOT NULL DEFAULT 0, ticks INTEGER NOT NULL DEFAULT 0, error TEXT, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER )",
  ],
  destroy_target: [
    "CREATE TABLE IF NOT EXISTS destroy_target ( kind TEXT NOT NULL, key TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, key) ) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS destroy_target_todo ON destroy_target (kind, done)",
  ],
  app_registry: [
    "CREATE TABLE IF NOT EXISTS app_registry ( name TEXT PRIMARY KEY, url TEXT NOT NULL, deployment_id TEXT, branch TEXT, sdk TEXT, manifest TEXT NOT NULL, bypass TEXT, registered_at INTEGER NOT NULL, updated_at INTEGER NOT NULL ) WITHOUT ROWID",
  ],
  pool_instance: [
    "CREATE TABLE IF NOT EXISTS pool_instance ( instance TEXT PRIMARY KEY, app TEXT NOT NULL, capacity INTEGER NOT NULL, tasks TEXT NOT NULL, sdk TEXT, connected_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL )",
  ],
  pool_assignment: [
    "CREATE TABLE IF NOT EXISTS pool_assignment ( run_id TEXT PRIMARY KEY, instance TEXT NOT NULL, pass INTEGER NOT NULL, assigned_at INTEGER NOT NULL ) WITHOUT ROWID",
  ],
  pool_waiting: [
    "CREATE TABLE IF NOT EXISTS pool_waiting ( run_id TEXT PRIMARY KEY, pass INTEGER NOT NULL, ticket TEXT NOT NULL, task_id TEXT NOT NULL, queued_at INTEGER NOT NULL ) WITHOUT ROWID",
  ],
};

const V32_ROLES: FrozenLeanLayout["roles"] = {
  run: { eager: ["run"], lazy: ["memo","run_attempt","run_span","run_version","logs","run_metadata","stream_chunk","run_child","run_session","run_drift","kept_completion"] },
  queue: { eager: ["queue_lane","queue_item","idem","queue_depth"], lazy: [] },
  index: { eager: ["index_run"], lazy: [] },
  tag: { eager: ["index_run"], lazy: [] },
  queuedir: { eager: ["queue_dir"], lazy: [] },
  token: { eager: [], lazy: ["token_result"] },
  tokendir: { eager: ["token_directory"], lazy: [] },
  schedule: { eager: [], lazy: [] },
  schedowner: { eager: ["sched_dir","sched_dir_gone"], lazy: [] },
  schedshard: { eager: ["sched_dir","sched_dir_gone"], lazy: [] },
  alert: { eager: ["alert_group","alert_activity","alert_outbox","schedule_registry"], lazy: [] },
  batch: { eager: ["batch_meta","batch_member"], lazy: [] },
  batchdir: { eager: ["batch_directory"], lazy: [] },
  bulk: { eager: ["bulk_meta","bulk_member"], lazy: [] },
  bulkdir: { eager: ["bulk_directory"], lazy: [] },
  destroyer: { eager: ["destroy_meta","destroy_target"], lazy: [] },
  apps: { eager: ["app_registry"], lazy: [] },
  pool: { eager: ["pool_instance","pool_assignment","pool_waiting"], lazy: [] },
};

export const FROZEN_LEAN_LAYOUTS: Record<number, FrozenLeanLayout> = {
  32: { tables: V32_TABLES, roles: V32_ROLES },
};
