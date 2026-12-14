import type { Migration, FormatMeta } from "../storage/format";

/**
 * Durable Object storage migrations: the rungs an object of any role but the
 * run's climbs from the format it was created at to `ENGINE_FORMAT_VERSION`.
 * None yet: every object is created at format 1, in the layout of
 * `layout.ts`.
 *
 * Writing a rung: it produces `ENGINE_FORMAT_VERSION + 1`, which the format
 * constant then becomes. An object has only its role's eager tables and the
 * lazy ones it has used, in any combination, so a rung goes through `ifTable`
 * (`layout.ts`) once per table it touches (never one guard for two tables),
 * and the table's entry in `TABLES` is changed to the shape the rung
 * produces, because new objects (and lazy tables created later) are built
 * from it. A run object keeps its storage in key-value pairs and climbs no
 * rungs (see `RUN_KEY` in `run-store.ts`). Never rewrite or delete a rung
 * once it is released.
 */
export const DO_MIGRATIONS: Migration<SqlStorage>[] = [];

/** The format version of an object whose `_rm_meta` exists. */
export function formatMeta(sql: SqlStorage): FormatMeta {
  return {
    getFormatVersion() {
      const v = metaGet(sql, "format_version");
      return v === undefined ? null : Number(v);
    },
    setFormatVersion(version: number) {
      metaSet(sql, "format_version", String(version));
    },
  };
}

export function metaGet(sql: SqlStorage, key: string): string | undefined {
  const rows = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray();
  return rows.length ? String(rows[0]!.value) : undefined;
}

export function metaSet(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    `INSERT INTO _rm_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value
  );
}

