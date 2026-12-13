import { EngineError, EngineFormatError, FORMAT_REFUSAL_CODE } from "../errors";

/**
 * Current Durable Object storage format. Increase it whenever the schema
 * changes. Each object applies pending migrations on its next wake.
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
 *   `_rm_meta` table, and climbs `MIGRATIONS`.
 *
 * An object with neither holds nothing.
 */
export const ENGINE_FORMAT_VERSION = 32;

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

/** Ordered migrations. Never rewrite or delete a released entry. */
export const MIGRATIONS: Migration[] = [
  { to: 1, describe: "initial schema", up: () => {} },
  { to: 2, describe: "tags on runs and queue items", up: () => {} },
  { to: 3, describe: "persisted run streams", up: () => {} },
  { to: 4, describe: "alert hub tables", up: () => {} },
  { to: 5, describe: "replay source on queue items", up: () => {} },
  { to: 6, describe: "concurrency key on queue items", up: () => {} },
  { to: 7, describe: "alert acknowledgement, delivery outbox, and schedule registry", up: () => {} },
  { to: 8, describe: "buffered waitpoint completions on token directories", up: () => {} },
  { to: 9, describe: "run lifecycle timestamps, attempt records, spans, and children", up: () => {} },
  { to: 10, describe: "index row duration stamps and queue depth samples", up: () => {} },
  { to: 11, describe: "index row parentage, lane, and schedule origin", up: () => {} },
  { to: 12, describe: "index row tags and attempt count", up: () => {} },
  { to: 13, describe: "waitpoint token directory", up: () => {} },
  { to: 14, describe: "batch grouping on queue items and index rows", up: () => {} },
  { to: 15, describe: "batch objects, their members, and batch-settled queue items", up: () => {} },
  { to: 16, describe: "bulk actions, their members, and the bulk directory", up: () => {} },
  { to: 17, describe: "the batch directory", up: () => {} },
  { to: 18, describe: "per-member batch create attempts", up: () => {} },
  { to: 19, describe: "parked resume times and the batch reconcile cursor", up: () => {} },
  {
    to: 20,
    describe: "dispatch acknowledgement, bulk member detail, and the environment destroyer",
    up: () => {},
  },
  { to: 21, describe: "app-hosted passes: run sessions and the app registry", up: () => {} },
  { to: 22, describe: "connected runners: the pool and the instance on a session", up: () => {} },
  { to: 23, describe: "code versions per pass and replay drift findings", up: () => {} },
  {
    to: 24,
    describe: "the code version tag, pending-version recovery, the queue directory and memo body attempts",
    up: () => {},
  },
  { to: 25, describe: "rate tokens of runs put back in line for a returning task", up: () => {} },
  {
    to: 26,
    describe: "indexes for bounded index cleanup, idempotency lookups and expiry, and lane admission",
    up: () => {},
  },
  { to: 27, describe: "child and batch completions kept for a wait not registered yet", up: () => {} },
  { to: 28, describe: "the dispatch lease a queue item is executing under", up: () => {} },
  { to: 29, describe: "dynamic schedule directories and the schedule tick on queue items", up: () => {} },
  { to: 30, describe: "a record per queue lane, kept by triggers, for admission", up: () => {} },
  { to: 31, describe: "an indexed deadline on the alert hub's schedule registry", up: () => {} },
  { to: 32, describe: "new objects are lean; an object the ladder built keeps its layout and its rows", up: () => {} },
];

/**
 * Migrate a Durable Object's storage to `target` on its first access per wake.
 * Reject storage written by a newer engine version without changing it.
 *
 * On stored data, each rung runs with its version bump inside one
 * transaction. (A fresh object, with no version yet, runs the whole ladder in
 * one transaction and writes its version once.) A migration is
 * not reentrant: `ALTER TABLE ... ADD COLUMN` fails on a column that already
 * exists. So if a rung's statements landed and the version bump then threw, the
 * next wake would replay that rung and die on a duplicate column, and it would
 * die that way every wake after: the object would be permanently unreachable,
 * because every entry point migrates first. Applying the rung and recording it
 * together means a fault leaves the object exactly one version behind, which is
 * the state the ladder already knows how to resume from.
 */
export function ensureFormat<DB>(
  meta: FormatMeta,
  db: DB,
  migrations: Migration<DB>[] = MIGRATIONS as Migration<DB>[],
  target: number = ENGINE_FORMAT_VERSION,
  transaction: FormatTransaction = runDirectly
): number {
  const stored = meta.getFormatVersion();
  const current = stored ?? 0;
  if (current > target) {
    throw new EngineFormatError(
      `[${FORMAT_REFUSAL_CODE}] storage format is v${current}, but this engine only ` +
        `understands v${target}. Refusing to touch it. Upgrade the runmill package or ` +
        `redeploy the newer version.`
    );
  }
  // A fresh object has nothing a rung could leave half done, so its whole
  // ladder is one transaction with one version write, rather than a write
  // per rung on every object ever created. A fault rolls all of it back and
  // the next wake starts the fresh object over.
  if (stored === null) {
    transaction(() => {
      const reached = climb(0, db, migrations, target, (up) => up());
      meta.setFormatVersion(reached);
    });
    return target;
  }
  return climb(current, db, migrations, target, (up, to) =>
    transaction(() => {
      up();
      meta.setFormatVersion(to);
    })
  );
}

/** Apply the rungs from `from` to `target` in order, each through `step`. */
function climb<DB>(
  from: number,
  db: DB,
  migrations: Migration<DB>[],
  target: number,
  step: (up: () => void, to: number) => void
): number {
  let version = from;
  for (const m of migrations) {
    if (m.to <= version) continue;
    if (m.to > target) break;
    if (m.to !== version + 1) {
      throw new EngineError(
        `migration sequence is broken: at v${version}, next migration produces v${m.to}`
      );
    }
    step(() => m.up(db), m.to);
    version = m.to;
  }
  if (version !== target) {
    throw new EngineError(`migration sequence is incomplete: reached v${version}, need v${target}`);
  }
  return version;
}
