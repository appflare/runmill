/**
 * Put a run object back the way an engine at an earlier format left it.
 * Format 32 keeps the run's record and steps in key-value storage; they go
 * back to the SQL `run` and `memo` tables first.
 *
 * The object is rebuilt through the real rungs to `format`, and what the run
 * stores now is written back in that format's shape: rows of tables and
 * columns the format has, and what format 32 moved onto the run's rows (its
 * start facts and bookkeeping, its current attempt and code version, its
 * step spans) back where an engine before 32 kept it. Tables and columns of
 * later rungs are gone, and the format stamp says `format`. Built this way,
 * it holds for whatever rungs come after.
 */
import { bootstrapMeta, DO_MIGRATIONS, ensureFormat } from "../src/index";
import { takeRunAsSqlRows } from "./fixtures/run-record";

type Row = Record<string, SqlStorageValue>;

/** The `_rm_meta` keys format 32 moved onto the run row as `info`. */
const RUN_INFO_KEYS = [
  "queue_name",
  "parent",
  "idem_key",
  "replay_of",
  "concurrency_key",
  "schedule_key",
  "schedule_tick",
  "parent_run_id",
  "root_run_id",
  "batch_id",
  "batch_settle",
];

export function rebuildAtFormat(state: DurableObjectState, format: number): void {
  if (format >= 32) throw new Error("rebuildAtFormat is for formats before 32");
  const sql = state.storage.sql;
  const names = (type: string) =>
    sql
      .exec(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'`, type)
      .toArray()
      .map((r) => String(r.name));
  const kept = new Map(names("table").map((t) => [t, sql.exec(`SELECT * FROM "${t}"`).toArray() as Row[]]));
  // Format 32 keeps the run itself in key-value storage.
  const moved = takeRunAsSqlRows(state);
  kept.set("run", [...(kept.get("run") ?? []), ...moved.run]);
  kept.set("memo", [...(kept.get("memo") ?? []), ...moved.memo]);
  kept.set("_rm_meta", [...(kept.get("_rm_meta") ?? []), ...moved.meta]);
  for (const view of names("view")) sql.exec(`DROP VIEW "${view}"`);
  for (const [table, rows] of legacyRows(kept)) kept.set(table, [...(kept.get(table) ?? []), ...rows]);
  for (const trigger of names("trigger")) sql.exec(`DROP TRIGGER "${trigger}"`);
  for (const table of names("table")) sql.exec(`DROP TABLE "${table}"`);
  ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, format);
  for (const table of names("table")) {
    const columns = new Set(sql.exec(`PRAGMA table_info("${table}")`).toArray().map((c) => String(c.name)));
    for (const row of kept.get(table) ?? []) {
      if (table === "_rm_meta" && row.key === "format_version") continue;
      const cols = Object.keys(row).filter((c) => columns.has(c) && row[c] !== undefined);
      sql.exec(
        `INSERT OR REPLACE INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")})
         VALUES (${cols.map(() => "?").join(", ")})`,
        ...cols.map((c) => row[c]!)
      );
    }
  }
}

/** What format 32 keeps on the run's rows, as rows of the tables an engine before it kept it in. */
function legacyRows(kept: Map<string, Row[]>): Map<string, Row[]> {
  const out = new Map<string, Row[]>([
    ["_rm_meta", []],
    ["run_attempt", []],
    ["run_version", []],
    ["run_span", []],
  ]);
  const run = kept.get("run")?.[0];
  if (run === undefined) return out;
  const json = (v: SqlStorageValue | undefined) =>
    v === null || v === undefined ? undefined : (JSON.parse(String(v)) as Record<string, unknown>);
  const meta = (key: string, value: unknown) => {
    if (value !== undefined && value !== null) out.get("_rm_meta")!.push({ key, value: String(value) });
  };
  const info = json(run.info) ?? {};
  for (const key of RUN_INFO_KEYS) meta(key, info[key]);
  meta("pass_count", run.pass);
  meta("pass_lease", run.pass_lease);
  meta("dispatch_lease", run.dispatch_lease);
  meta("duties", run.duties);
  meta("prune_at", run.prune_at);
  meta("index_stamp", run.updated_at);
  const index = json(run.index_state) ?? {};
  meta("index_at", index.at);
  if (Array.isArray(index.old) && index.old.length > 0) meta("index_old", JSON.stringify(index.old));
  meta("index_landed", index.landed);
  const attempt = json(run.attempt);
  if (attempt !== undefined) out.get("run_attempt")!.push(attempt as Row);
  const version = json(run.version);
  if (version !== undefined) out.get("run_version")!.push(version as Row);
  for (const memo of kept.get("memo") ?? []) {
    // A token wait's delivery and registration, as keys of their own.
    if (memo.took !== null && memo.took !== undefined) meta(`token_took:${String(memo.took)}`, memo.key);
    if (memo.token_reg !== null && memo.token_reg !== undefined) meta(`token_reg:${String(memo.key)}`, memo.token_id);
    const span = json(memo.span);
    if (span === undefined) continue;
    const tokenId = memo.token_id === null ? undefined : String(memo.token_id);
    const kind = memo.kind === "step" ? "step" : tokenId?.startsWith("$child:") ? "child" : "wait";
    out.get("run_span")!.push({
      ...(span as Row),
      kind,
      memo_key: memo.key!,
      name: memo.id!,
      child_run_id: kind === "child" ? tokenId!.slice("$child:".length) : null,
      token_id: kind === "step" ? null : (tokenId ?? null),
    });
  }
  return out;
}
