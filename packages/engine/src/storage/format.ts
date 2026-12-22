import { EngineError, EngineFormatError, FORMAT_REFUSAL_CODE } from "../errors";

/**
 * Current Durable Object storage format. Raise it whenever how an object
 * stores anything changes, with a rung (see `DO_MIGRATIONS` in
 * `do/schema.ts`) that takes an object from the format before to it. Each
 * object applies the rungs it lacks on its next wake.
 *
 * Where an object keeps it depends on its role, and is read before anything
 * else on it:
 *
 * - A run object keeps it in the `format` field of its key-value `run` key,
 *   which a run object that holds anything has (see `RUN_KEY` in
 *   `run-store.ts`). Run objects have no rungs yet: one at a newer format is
 *   refused, and one at an older format is not opened either, so raising
 *   this number needs a way for run objects to climb too (see `#ensure` in
 *   `runmill.ts`).
 * - Every other object keeps it in the `format_version` row of its
 *   `_rm_meta` table, and climbs `DO_MIGRATIONS`.
 *
 * An object with neither holds nothing. An engine that finds a format above
 * its own refuses the object without writing to it (see `ensureFormat`).
 */
export const ENGINE_FORMAT_VERSION = 1;

/*
 * One exception to "raise it whenever how an object stores anything
 * changes": `queue_item.initiator` (auth P5, #53). It is a nullable column
 * that only a newer engine writes and reads, and an older one never names
 * (its INSERTs list their columns, and it reads rows by name), so both read
 * the table either way. A shard created before it gains it by
 * `ALTER TABLE ... ADD COLUMN` on the first item that carries one, outside
 * any transaction (`#initiatorColumn` in `do/runmill.ts`); `TABLES` carries
 * it for new shards. It took no format of its own because raising this
 * number would also need run objects to climb, which they can't yet.
 *
 * The next rung that touches `queue_item` must therefore add `initiator`
 * when it is missing (`ifTable`, then a check of the table's columns), so
 * every shard at that format has it, and `#initiatorColumn` can go.
 */

/**
 * Run behavior version stored when a run is created. Only one value has ever
 * existed and nothing dispatches on it yet: it is room for a future engine to
 * tell runs apart, not a pin. A run's task code is never pinned either; every
 * pass runs the code that is deployed when it starts, which the run records
 * per pass (see `run_version`).
 */
export const RUN_FORMAT = 1;

export interface FormatMeta {
  getFormatVersion(): number | null;
  setFormatVersion(version: number): void;
}

export interface Migration<DB = unknown> {
  /** Version this migration produces. Migrations stay ordered and append-only. */
  to: number;
  describe: string;
  /** Runs synchronously, wrapped in a transaction by `ensureFormat`. */
  up(db: DB): void;
}

/**
 * Runs one migration and its version bump as a unit. The Durable Object passes
 * `ctx.storage.transactionSync`; a caller with no storage of its own (the
 * format tests) passes nothing and gets the plain call.
 */
export type FormatTransaction = (apply: () => void) => void;

const runDirectly: FormatTransaction = (apply) => apply();

/**
 * Refuse storage written by a newer engine: `stored` above `target`. Nothing
 * is read past the format and nothing is written, so the object is left as
 * the newer engine wrote it, for that engine to open again once it is
 * deployed.
 */
export function refuseNewerFormat(stored: number, target: number = ENGINE_FORMAT_VERSION): void {
  if (stored > target) {
    throw new EngineFormatError(
      `[${FORMAT_REFUSAL_CODE}] storage format is v${stored}, but this engine only ` +
        `understands v${target}. Refusing to touch it. Upgrade the runmill package or ` +
        `redeploy the newer version.`
    );
  }
}

/**
 * Migrate a Durable Object's stored data to `target` on its first access per
 * wake. Reject storage written by a newer engine version without changing it
 * (`refuseNewerFormat`). An object is created at the current format (see
 * `createStoredObject` in `do/layout.ts`), so `meta` always holds a version.
 *
 * Each rung runs with its version bump inside one transaction. A migration is
 * not reentrant: `ALTER TABLE ... ADD COLUMN` fails on a column that already
 * exists. So if a rung's statements landed and the version bump then threw, the
 * next wake would replay that rung and die on a duplicate column, and it would
 * die that way every wake after: the object would be permanently unreachable,
 * because every entry point migrates first. Applying the rung and recording it
 * together means a fault leaves the object exactly one version behind, which is
 * the state the rungs already know how to resume from.
 */
export function ensureFormat<DB>(
  meta: FormatMeta,
  db: DB,
  migrations: Migration<DB>[],
  target: number = ENGINE_FORMAT_VERSION,
  transaction: FormatTransaction = runDirectly
): number {
  const stored = meta.getFormatVersion();
  if (stored === null) throw new EngineError("this object holds no storage format version");
  refuseNewerFormat(stored, target);
  let version = stored;
  for (const m of migrations) {
    if (m.to <= version) continue;
    if (m.to > target) break;
    if (m.to !== version + 1) {
      throw new EngineError(
        `migration sequence is broken: at v${version}, next migration produces v${m.to}`
      );
    }
    transaction(() => {
      m.up(db);
      meta.setFormatVersion(m.to);
    });
    version = m.to;
  }
  if (version !== target) {
    throw new EngineError(`migration sequence is incomplete: reached v${version}, need v${target}`);
  }
  return version;
}
