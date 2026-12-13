import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  bootstrapMeta,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  EngineError,
  MIGRATIONS,
  type FormatMeta,
  type Migration,
} from "../src/index";

function memMeta(
  initial: number | null = null
): FormatMeta & { version: number | null; writes: number[] } {
  return {
    version: initial,
    writes: [],
    getFormatVersion() {
      return this.version;
    },
    setFormatVersion(v: number) {
      this.version = v;
      this.writes.push(v);
    },
  };
}

/**
 * A transaction that rolls `meta` back when its body throws, the way the
 * object's `transactionSync` rolls back the version row with the rest.
 */
function rollingBack(meta: { version: number | null }): {
  transaction: (apply: () => void) => void;
  count: () => number;
} {
  let count = 0;
  return {
    transaction: (apply) => {
      count++;
      const saved = meta.version;
      try {
        apply();
      } catch (err) {
        meta.version = saved;
        throw err;
      }
    },
    count: () => count,
  };
}

describe("ensureFormat migration sequence", () => {
  const ladder = (applied: number[]): Migration<null>[] => [
    { to: 1, describe: "init", up: () => applied.push(1) },
    { to: 2, describe: "add col", up: () => applied.push(2) },
    { to: 3, describe: "backfill", up: () => applied.push(3) },
  ];

  it("applies every migration on fresh storage, in one transaction with one version write", () => {
    const applied: number[] = [];
    const meta = memMeta(null);
    const tx = rollingBack(meta);
    expect(ensureFormat(meta, null, ladder(applied), 3, tx.transaction)).toBe(3);
    expect(applied).toEqual([1, 2, 3]);
    expect(meta.version).toBe(3);
    expect(meta.writes).toEqual([3]);
    expect(tx.count()).toBe(1);
  });

  it("keeps one transaction and one version write per migration on stored data", () => {
    const applied: number[] = [];
    const meta = memMeta(1);
    const tx = rollingBack(meta);
    expect(ensureFormat(meta, null, ladder(applied), 3, tx.transaction)).toBe(3);
    expect(applied).toEqual([2, 3]);
    expect(meta.writes).toEqual([2, 3]);
    expect(tx.count()).toBe(2);
  });

  it("applies only migrations newer than the stored version", () => {
    const applied: number[] = [];
    const meta = memMeta(1);
    ensureFormat(meta, null, ladder(applied), 3);
    expect(applied).toEqual([2, 3]);
  });

  it("is a no-op when already current", () => {
    const applied: number[] = [];
    const meta = memMeta(3);
    ensureFormat(meta, null, ladder(applied), 3);
    expect(applied).toEqual([]);
  });

  it("rejects storage written by a newer engine version", () => {
    const meta = memMeta(7);
    expect(() => ensureFormat(meta, null, ladder([]), 3)).toThrow(EngineError);
    expect(meta.version).toBe(7); // untouched
  });

  it("rejects a migration sequence with a version gap", () => {
    const broken: Migration<null>[] = [
      { to: 1, describe: "init", up: () => {} },
      { to: 2, describe: "add col", up: () => {} },
      { to: 4, describe: "skipped v3!", up: () => {} },
    ];
    const stored = memMeta(1);
    expect(() => ensureFormat(stored, null, broken, 4, rollingBack(stored).transaction)).toThrow(
      EngineError
    );
    expect(stored.version).toBe(2); // stopped at the last completed step
    // A fresh object's ladder is one transaction, so nothing of it is kept.
    const fresh = memMeta(null);
    expect(() => ensureFormat(fresh, null, broken, 4, rollingBack(fresh).transaction)).toThrow(
      EngineError
    );
    expect(fresh.version).toBeNull();
  });

  it("resumes after the last migration completed before a crash", () => {
    const applied: number[] = [];
    let failOnce = true;
    const flaky: Migration<null>[] = [
      { to: 1, describe: "init", up: () => applied.push(1) },
      { to: 2, describe: "add col", up: () => applied.push(2) },
      {
        to: 3,
        describe: "flaky",
        up: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("crash");
          }
          applied.push(3);
        },
      },
    ];
    // Stored data at v1: each rung is its own transaction.
    const meta = memMeta(1);
    const tx = rollingBack(meta);
    expect(() => ensureFormat(meta, null, flaky, 3, tx.transaction)).toThrow("crash");
    expect(meta.version).toBe(2);
    ensureFormat(meta, null, flaky, 3, tx.transaction); // next wake
    expect(applied).toEqual([2, 3]);
    expect(meta.version).toBe(3);
  });

  it("starts a fresh object over after a crash, since nothing of its ladder was kept", () => {
    const applied: number[] = [];
    let failOnce = true;
    const flaky: Migration<null>[] = [
      { to: 1, describe: "init", up: () => applied.push(1) },
      {
        to: 2,
        describe: "flaky",
        up: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("crash");
          }
          applied.push(2);
        },
      },
    ];
    const meta = memMeta(null);
    const tx = rollingBack(meta);
    expect(() => ensureFormat(meta, null, flaky, 2, tx.transaction)).toThrow("crash");
    expect(meta.version).toBeNull();
    ensureFormat(meta, null, flaky, 2, tx.transaction);
    expect(applied).toEqual([1, 1, 2]);
    expect(meta.writes).toEqual([2]);
  });
});

describe("Durable Object migration ladder", () => {
  /** Records statements instead of running them, so no workerd storage is needed. */
  function recorder(): { sql: SqlStorage; statements: string[] } {
    const statements: string[] = [];
    const sql = {
      exec(statement: string) {
        statements.push(statement.replace(/\s+/g, " ").trim());
        return { toArray: () => [] };
      },
    };
    return { sql: sql as unknown as SqlStorage, statements };
  }

  it("stays contiguous and matches the engine format version", () => {
    expect(DO_MIGRATIONS.map((m) => m.to)).toEqual(
      Array.from({ length: ENGINE_FORMAT_VERSION }, (_, i) => i + 1)
    );
    expect(MIGRATIONS.map((m) => m.to)).toEqual(DO_MIGRATIONS.map((m) => m.to));
  });

  it("builds every table on fresh storage", () => {
    const { sql, statements } = recorder();
    expect(ensureFormat(memMeta(null), sql, DO_MIGRATIONS)).toBe(ENGINE_FORMAT_VERSION);
    const created = statements.filter((s) => s.startsWith("CREATE TABLE"));
    for (const table of [
      "run",
      "memo",
      "run_attempt",
      "run_span",
      "run_child",
      "batch_meta",
      "batch_member",
      "bulk_meta",
      "bulk_member",
      "bulk_directory",
    ]) {
      expect(created.some((s) => s.includes(`CREATE TABLE IF NOT EXISTS ${table} (`))).toBe(true);
    }
  });

  it("applies only v9 to storage already at v8", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(8);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 9)).toBe(9);
    expect(statements.filter((s) => s.startsWith("ALTER TABLE run ADD COLUMN"))).toEqual([
      "ALTER TABLE run ADD COLUMN dequeued_at INTEGER",
      "ALTER TABLE run ADD COLUMN started_at INTEGER",
      "ALTER TABLE run ADD COLUMN finished_at INTEGER",
    ]);
    // Nothing from an earlier migration runs again.
    expect(statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS memo"))).toBe(false);
    expect(statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS run_span"))).toBe(true);
  });

  it("applies only v10 to storage already at v9", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(9);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 10)).toBe(10);
    expect(statements.filter((s) => s.startsWith("ALTER TABLE index_run ADD COLUMN"))).toEqual([
      "ALTER TABLE index_run ADD COLUMN started_at INTEGER",
      "ALTER TABLE index_run ADD COLUMN finished_at INTEGER",
    ]);
    expect(statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS queue_depth ("))).toBe(
      true
    );
    expect(statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS run_span"))).toBe(false);
  });

  it("applies only v11 to storage already at v10", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(10);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 11)).toBe(11);
    expect(statements).toEqual([
      "ALTER TABLE index_run ADD COLUMN parent_run_id TEXT",
      "ALTER TABLE index_run ADD COLUMN concurrency_key TEXT",
      "ALTER TABLE index_run ADD COLUMN schedule_key TEXT",
      "ALTER TABLE queue_item ADD COLUMN parent_run_id TEXT",
      "ALTER TABLE queue_item ADD COLUMN root_run_id TEXT",
    ]);
  });

  it("applies only v12 to storage already at v11", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(11);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 12)).toBe(12);
    expect(statements).toEqual([
      "ALTER TABLE index_run ADD COLUMN tags TEXT",
      "ALTER TABLE index_run ADD COLUMN attempts INTEGER",
    ]);
  });

  it("applies only v13 to storage already at v12", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(12);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 13)).toBe(13);
    expect(statements.map((s) => s.replace(/\s+/g, " ").trim())).toEqual([
      "CREATE TABLE IF NOT EXISTS token_directory ( token_id TEXT PRIMARY KEY, run_id TEXT, " +
        "task_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, timeout_at INTEGER, " +
        "updated_at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS token_directory_created ON token_directory (created_at)",
    ]);
  });

  it("applies only v14 to storage already at v13", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(13);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 14)).toBe(14);
    expect(statements).toEqual([
      "ALTER TABLE queue_item ADD COLUMN batch_id TEXT",
      "ALTER TABLE index_run ADD COLUMN batch_key TEXT",
    ]);
  });

  it("applies only v15 to storage already at v14", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(14);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 15)).toBe(15);
    expect(statements).toEqual([
      "CREATE TABLE IF NOT EXISTS batch_meta ( batch_id TEXT PRIMARY KEY, parent_run_id TEXT, " +
        "parent_env TEXT, parent_token TEXT, root_run_id TEXT, sealed INTEGER NOT NULL DEFAULT 0, " +
        "total INTEGER, appended INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0, " +
        "settled INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0, " +
        "failed INTEGER NOT NULL DEFAULT 0, canceled INTEGER NOT NULL DEFAULT 0, " +
        "canceling INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0, " +
        "notify_attempts INTEGER NOT NULL DEFAULT 0, cancel_sweeps INTEGER NOT NULL DEFAULT 0, " +
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, settled_at INTEGER )",
      "CREATE TABLE IF NOT EXISTS batch_member ( ordinal INTEGER PRIMARY KEY, task_id TEXT NOT NULL, " +
        "payload TEXT NOT NULL, options TEXT, state TEXT NOT NULL, run_id TEXT, ok INTEGER, " +
        "output TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS batch_member_state ON batch_member (state, ordinal)",
      "CREATE INDEX IF NOT EXISTS batch_member_run ON batch_member (run_id)",
      "ALTER TABLE queue_item ADD COLUMN batch_settle INTEGER",
    ]);
  });

  it("applies only v16 to storage already at v15", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(15);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 16)).toBe(16);
    expect(statements).toEqual([
      "CREATE TABLE IF NOT EXISTS bulk_meta ( bulk_id TEXT PRIMARY KEY, kind TEXT NOT NULL, " +
        "name TEXT, source TEXT NOT NULL, filter TEXT, status TEXT NOT NULL, " +
        "matched INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, " +
        "skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, " +
        "resolve_since INTEGER, resolve_until INTEGER, resolve_bucket INTEGER, " +
        "resolve_shard INTEGER, resolve_cursor TEXT, aborting INTEGER NOT NULL DEFAULT 0, " +
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER )",
      "CREATE TABLE IF NOT EXISTS bulk_member ( ordinal INTEGER PRIMARY KEY, run_id TEXT NOT NULL, " +
        "task_id TEXT, state TEXT NOT NULL, outcome TEXT, reason TEXT, error TEXT, " +
        "created_run_id TEXT, updated_at INTEGER NOT NULL )",
      "CREATE UNIQUE INDEX IF NOT EXISTS bulk_member_run ON bulk_member (run_id)",
      "CREATE INDEX IF NOT EXISTS bulk_member_state ON bulk_member (state, ordinal)",
      "CREATE TABLE IF NOT EXISTS bulk_directory ( bulk_id TEXT PRIMARY KEY, kind TEXT NOT NULL, " +
        "name TEXT, status TEXT NOT NULL, matched INTEGER NOT NULL DEFAULT 0, " +
        "done INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, " +
        "failed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, " +
        "updated_at INTEGER NOT NULL )",
      "CREATE INDEX IF NOT EXISTS bulk_directory_created ON bulk_directory (created_at)",
    ]);
    // A bulk action is its own entity, so v16 leaves every earlier table alone.
    expect(statements.some((s) => s.startsWith("ALTER TABLE"))).toBe(false);
  });

  it("applies only v17 to storage already at v16", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(16);
    // Stopped at 17 on purpose. This case is about what one rung does, so it
    // names the rung rather than riding whatever the newest version happens to
    // be; the rung after it has a case of its own below.
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 17)).toBe(17);
    expect(statements).toEqual([
      "CREATE TABLE IF NOT EXISTS batch_directory ( batch_id TEXT PRIMARY KEY, " +
        "parent_run_id TEXT, status TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, " +
        "created INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, " +
        "succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, " +
        "canceled INTEGER NOT NULL DEFAULT 0, tasks TEXT, " +
        "more_tasks INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, " +
        "updated_at INTEGER NOT NULL, settled_at INTEGER )",
      "CREATE INDEX IF NOT EXISTS batch_directory_created ON batch_directory (created_at)",
    ]);
    // The batch directory is a table of its own, so v17 touches nothing that
    // came before it.
    expect(statements.some((s) => s.startsWith("ALTER TABLE"))).toBe(false);
  });

  it("applies only v18 to storage already at v17", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(17);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 18)).toBe(18);
    // One column on the member table. A batch that was mid-create when the
    // upgrade landed reads zero attempts for every member it still owes, which
    // is what a member that has never been tried holds anyway.
    expect(statements).toEqual([
      "ALTER TABLE batch_member ADD COLUMN create_attempts INTEGER NOT NULL DEFAULT 0",
    ]);
  });

  it("applies only v19 to storage already at v18", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(18);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 19)).toBe(19);
    // Two watchdogs' worth of state, and the first index this schema has ever
    // put on `queue_item`. A run parked before the upgrade keeps a NULL resume
    // time, which leaves it exactly where it was: outside the sweep, waiting on
    // its own alarm. A batch sealed before the upgrade starts its reconcile
    // ladder at zero, which is where a batch that has never reconciled sits.
    expect(statements).toEqual([
      "ALTER TABLE queue_item ADD COLUMN resume_at INTEGER",
      "CREATE INDEX IF NOT EXISTS queue_item_parked ON queue_item (state, resume_at)",
      "ALTER TABLE batch_meta ADD COLUMN reconcile_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE batch_meta ADD COLUMN reconcile_cursor INTEGER NOT NULL DEFAULT 0",
    ]);
    // The rung adds no tables, so a store at v18 keeps every table it had.
    expect(statements.some((s) => s.startsWith("CREATE TABLE"))).toBe(false);
  });

  it("applies only v26 to storage already at v25", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(25);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 26)).toBe(26);
    // Indexes only, every one guarded: no table or column changes and no
    // rows rewritten, so a store at v25 keeps all it holds. Partial where only
    // some rows are ever looked up that way.
    expect(statements).toEqual([
      "CREATE INDEX IF NOT EXISTS index_run_updated ON index_run (updated_at)",
      "CREATE INDEX IF NOT EXISTS index_run_expiry ON index_run (status, updated_at) WHERE status IN ('completed', 'canceled', 'failed')",
      "CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, updated_at) WHERE schedule_key IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idem_run ON idem (run_id)",
      "CREATE INDEX IF NOT EXISTS idem_expiry ON idem (expires_at)",
      "CREATE INDEX IF NOT EXISTS queue_item_lane ON queue_item (concurrency_key, score, dispatch_ack, leased_at) WHERE state = 'pending'",
      "CREATE INDEX IF NOT EXISTS queue_item_resumable ON queue_item (concurrency_key, score, dispatch_ack, leased_at) WHERE state = 'pending' AND started = 1 AND metered IS NULL",
      "CREATE INDEX IF NOT EXISTS queue_item_due ON queue_item (score) WHERE state = 'pending'",
    ]);
  });

  it("applies only v28 to storage already at v27", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(27);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 28)).toBe(28);
    // One nullable column on the queue item. An item admitted before the
    // upgrade holds no lease, which accepts any release as before, until its
    // next admission or grant gives it one.
    expect(statements).toEqual(["ALTER TABLE queue_item ADD COLUMN dispatch_lease INTEGER"]);
  });

  it("applies only v30 to storage already at v29", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(29);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 30)).toBe(30);
    // A new table and its two indexes, the records of the items already
    // queued in one statement, the triggers that keep them, the index the
    // shard's check of the records counts executing items through, and the
    // time of that check, a full interval out for a shard that holds items.
    // No column of `queue_item` changes.
    expect(statements.map((s) => s.split(" ").slice(0, 6).join(" "))).toEqual([
      "CREATE TABLE IF NOT EXISTS queue_lane",
      "CREATE INDEX IF NOT EXISTS queue_lane_due",
      "CREATE INDEX IF NOT EXISTS queue_lane_resumable",
      "INSERT OR REPLACE INTO queue_lane (lane,",
      "CREATE TRIGGER IF NOT EXISTS queue_lane_insert",
      "CREATE TRIGGER IF NOT EXISTS queue_lane_delete",
      "CREATE TRIGGER IF NOT EXISTS queue_lane_update",
      "CREATE TRIGGER IF NOT EXISTS queue_lane_move",
      "CREATE INDEX IF NOT EXISTS queue_item_executing",
      "INSERT OR REPLACE INTO _rm_meta (key,",
    ]);
    expect(statements.some((s) => /ALTER TABLE queue_item/.test(s))).toBe(false);
  });

  it("applies only v31 to storage already at v30", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(30);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS, 31)).toBe(31);
    // A deadline column on the hub's schedule registry, filled in for the
    // rows already there, and its index, and a version column. Nothing else
    // changes.
    expect(statements.map((s) => s.split(" ").slice(0, 6).join(" "))).toEqual([
      "ALTER TABLE schedule_registry ADD COLUMN due_at",
      "UPDATE schedule_registry SET due_at = next_tick",
      "CREATE INDEX IF NOT EXISTS schedule_registry_due",
      "ALTER TABLE schedule_registry ADD COLUMN version",
    ]);
  });

  it("carries a v8 store through every later step in order", () => {
    const { sql, statements } = recorder();
    const meta = memMeta(8);
    expect(ensureFormat(meta, sql, DO_MIGRATIONS)).toBe(ENGINE_FORMAT_VERSION);
    // v9 builds the span tables, v10 stamps the index rows, v11 adds the
    // parentage and origin columns, v12 the tags and attempt count, v14 the
    // batch key, v23 the drift flag and code version, v24 the version tag,
    // v32 the time each run was first listed. Order matters: each alters a table v1 created and an earlier step
    // extended.
    const alters = statements.filter((s) => s.startsWith("ALTER TABLE index_run ADD COLUMN"));
    expect(alters).toEqual([
      "ALTER TABLE index_run ADD COLUMN started_at INTEGER",
      "ALTER TABLE index_run ADD COLUMN finished_at INTEGER",
      "ALTER TABLE index_run ADD COLUMN parent_run_id TEXT",
      "ALTER TABLE index_run ADD COLUMN concurrency_key TEXT",
      "ALTER TABLE index_run ADD COLUMN schedule_key TEXT",
      "ALTER TABLE index_run ADD COLUMN tags TEXT",
      "ALTER TABLE index_run ADD COLUMN attempts INTEGER",
      "ALTER TABLE index_run ADD COLUMN batch_key TEXT",
      "ALTER TABLE index_run ADD COLUMN drifted INTEGER",
      "ALTER TABLE index_run ADD COLUMN code_version TEXT",
      "ALTER TABLE index_run ADD COLUMN code_tag TEXT",
      "ALTER TABLE index_run ADD COLUMN listed_at INTEGER",
    ]);
    expect(statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS run_span"))).toBe(true);
  });
});

describe("the v26 rung on a store that holds rows", () => {
  it("builds its indexes over existing rows, keeps every row, and the hot reads use them", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`format-v26-${Date.now()}`));
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const meta = bootstrapMeta(sql);
      ensureFormat(meta, sql, DO_MIGRATIONS, 25);
      const count = (table: string) =>
        Number(sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0]!.n);
      state.storage.transactionSync(() => {
        for (let i = 0; i < 500; i++) {
          sql.exec(
            `INSERT INTO index_run (run_id, task_id, status, created_at, updated_at, schedule_key)
               VALUES (?, 't', ?, ?, ?, ?)`,
            `run_i${i}`,
            i % 2 ? "completed" : "running",
            i,
            i,
            i % 3 ? null : `t::s${i % 4}`
          );
          sql.exec(`INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`, `k${i}`, `run_q${i}`, i);
          sql.exec(
            `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key)
               VALUES (?, 't', 'null', ?, ?, 0, 0, ?)`,
            `run_q${i}`,
            i,
            i % 3 ? "pending" : "executing",
            i % 4 ? null : `lane${i % 5}`
          );
        }
      });
      const before = [count("index_run"), count("idem"), count("queue_item")];
      expect(ensureFormat(meta, sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION)).toBe(ENGINE_FORMAT_VERSION);
      const after = [count("index_run"), count("idem"), count("queue_item")];
      const indexes = sql
        .exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN
                 ('index_run_updated', 'index_run_listed', 'index_run_expiry', 'index_run_schedule', 'idem_run', 'idem_expiry',
                  'queue_item_lane', 'queue_item_resumable', 'queue_item_due') ORDER BY name`)
        .toArray()
        .map((r) => r.name);
      const plan = (statement: string) =>
        sql
          .exec(`EXPLAIN QUERY PLAN ${statement}`)
          .toArray()
          .map((r) => String(r.detail))
          .join("; ");
      return {
        before,
        after,
        indexes,
        listing: plan(
          `SELECT * FROM index_run WHERE listed_at >= 1 AND listed_at <= 9 ORDER BY listed_at DESC, run_id DESC LIMIT 5`
        ),
        scheduleListing: plan(
          `SELECT * FROM index_run WHERE listed_at >= 1 AND listed_at <= 900 AND schedule_key = 't::s1'
             ORDER BY listed_at DESC, run_id DESC LIMIT 5`
        ),
        keyOfRun: plan(`SELECT key FROM idem WHERE run_id = 'run_q1'`),
        freeKey: plan(`DELETE FROM idem WHERE run_id = 'run_q1'`),
      };
    });
    expect(result.after).toEqual(result.before);
    expect(result.indexes).toEqual([
      "idem_expiry",
      "idem_run",
      "index_run_expiry",
      "index_run_listed",
      "index_run_schedule",
      "queue_item_due",
      "queue_item_lane",
      "queue_item_resumable",
    ]);
    // The statements that read whole tables before v26, as they read from
    // v32: the update-order index is gone for one in listing order (an
    // object not named yet may become an index shard), and the schedule's
    // follows.
    expect(result.listing).toContain("USING INDEX index_run_listed");
    expect(result.listing).not.toContain("TEMP B-TREE");
    expect(result.scheduleListing).toContain("USING INDEX index_run_schedule");
    expect(result.scheduleListing).not.toContain("TEMP B-TREE");
    expect(result.keyOfRun).toContain("USING INDEX idem_run");
    expect(result.freeKey).toContain("USING INDEX idem_run");
  });
});
