/**
 * Read and start batches from application code.
 *
 * A batch is an object of its own: `${env}:batch:<batchId>`
 * holds its member specs, creates the child runs from its own alarm loop, and
 * collects their outcomes. `batches.get` reads that object for live progress
 * and `batches.outcomes` pages its member outcomes.
 *
 * The listing reads the environment's batch directory,
 * `${env}:batchdir:hub`, rather than grouping index rows by `batch_key`. The
 * directory is one row per batch, written best effort when the batch is sealed,
 * canceled, or settled, so a listing costs one read of one table whatever the
 * batches hold, and it says nothing about a time window: the newest batches are
 * the newest batches. Two consequences are worth stating plainly.
 *
 * - A batch whose directory writes all failed, or whose row was trimmed past
 *   the newest `BATCH_DIRECTORY_CAP`, does not appear in the listing. Opening
 *   it by id still works: the detail read asks its object, and once that is
 *   pruned too, falls back to counting its member index rows.
 * - A settled batch object is pruned on the `retention.completedRuns` period.
 *   Its directory row is not, so the batch keeps listing and keeps opening; what
 *   is gone after the prune is the per-member outcomes.
 */
import superjson from "superjson";
import {
  batchDirDOName,
  batchDirectoryRow,
  batchDirectoryStatus,
  batchDOName,
  decodeBatchOutcome,
  newBatchId,
  queryRunsPage,
  retryDOCall,
  EngineError,
  MAX_LIST_LIMIT,
  BATCH_APPEND_CHUNK,
  BATCH_TASK_SAMPLE,
  isFormatRefusal,
  isTerminalStatus,
  parseSince,
  type BatchDirectoryRow,
  type BatchId,
  type BatchMemberOutcome,
  type BatchMemberSpec,
  type BatchOutcomePage,
  type BatchOutcomePageRaw,
  type BatchProgress,
  type BatchTriggerResult,
  type SinceInput,
  type IndexRow,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import { resolveTarget } from "./env";

// Response shapes live in the engine so the Worker SDK and the browser client
// name them once. They are re-exported here because this is where a caller
// looks for them.
export type {
  BatchDirectoryRow,
  BatchDirectoryStatus,
  BatchId,
  BatchMemberOutcome,
  BatchOutcomePage,
  BatchProgress,
  BatchTriggerResult,
} from "@runmill/engine";

/**
 * Slack added to a batch's own stamps when reading its member runs. A member
 * run on a virtual clock ahead of ours writes an index row stamped in the near
 * future; the runs list widens its window the same way.
 */
const MEMBER_WINDOW_SLACK_MS = 3_600_000;

export interface BatchesListOptions {
  /** Batches to return, newest first. Defaults to 100, capped at 500. */
  limit?: number;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

export interface BatchGetOptions {
  /**
   * Member runs to return with the headline, newest listed first. Defaults
   * to 100, at most 1,000 (`MAX_LIST_LIMIT`), like a run listing. Page every
   * member with `runs.list({ batchKey })`.
   */
  runs?: number;
  /**
   * How far back to look for member runs when neither the batch's object nor a
   * directory row answers (see `BatchDetailSource`). Defaults to `"24h"`; also accepts an absolute start as a `Date` or a
   * datetime string. Ignored for every other batch, because a batch that
   * registered carries its own stamps and the window comes from those.
   */
  since?: SinceInput;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

export interface BatchOutcomesOptions {
  /** Ordinal to resume from. Omit for the first page. */
  cursor?: number;
  /** Rows to return. Defaults to 100, capped at 1,000. */
  limit?: number;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

/**
 * Where a batch detail's headline came from.
 *
 * `object` is the batch's own object, which is live. `directory` is the row the
 * batch left behind: its object has been pruned by retention, so the counters
 * are final and the member outcomes are gone. `index` is a batch for which
 * neither answered: its object was pruned and its row was never written or was
 * trimmed from the directory (which keeps the newest `BATCH_DIRECTORY_CAP`),
 * or a read of either failed. The headline was counted from the member index
 * rows in the window.
 */
export type BatchDetailSource = "object" | "directory" | "index";

/** One batch with its headline, its member runs, and its live progress. */
export interface BatchDetail {
  batch: BatchDirectoryRow;
  /** Member index rows in the window, newest listed first. */
  runs: IndexRow[];
  /** Live state from the batch object. Absent unless `source` is `object`. */
  progress?: BatchProgress;
  source: BatchDetailSource;
}

interface BatchStub {
  appendBatchMembers(args: {
    env: string;
    batchId: BatchId;
    start: number;
    members: BatchMemberSpec[];
  }): Promise<{ appended: number }>;
  sealBatch(args: { env: string; batchId: BatchId; total: number }): Promise<BatchProgress>;
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  kickBatch(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  batchOutcomes(args: {
    env: string;
    batchId: BatchId;
    cursor?: number;
    limit?: number;
  }): Promise<BatchOutcomePageRaw>;
}

interface BatchDirectoryStub {
  listBatches(args: { env: string; limit?: number }): Promise<BatchDirectoryRow[]>;
  getBatchRow(args: { env: string; batchId: BatchId }): Promise<BatchDirectoryRow | undefined>;
}

const batchStub = (ns: DurableObjectNamespace, envName: string, batchId: BatchId): BatchStub =>
  ns.get(ns.idFromName(batchDOName(envName, batchId))) as unknown as BatchStub;

const batchDirStub = (ns: DurableObjectNamespace, envName: string): BatchDirectoryStub =>
  ns.get(ns.idFromName(batchDirDOName(envName))) as unknown as BatchDirectoryStub;

/**
 * Describe a batch with neither an object nor a directory row from its member
 * index rows, which are all it has left. The counts describe
 * the rows in the window rather than the batch for all time, so a member that
 * has aged out of the index is not counted.
 */
function rowFromMembers(batchId: BatchId, rows: IndexRow[]): BatchDirectoryRow {
  const tasks = [...new Set(rows.map((row) => row.taskId))].sort();
  let succeeded = 0;
  let failed = 0;
  let canceled = 0;
  let settled = 0;
  let createdAt = Number.POSITIVE_INFINITY;
  let updatedAt = 0;
  for (const row of rows) {
    if (row.status === "completed") succeeded++;
    else if (row.status === "failed") failed++;
    else if (row.status === "canceled") canceled++;
    if (isTerminalStatus(row.status)) settled++;
    createdAt = Math.min(createdAt, row.createdAt);
    updatedAt = Math.max(updatedAt, row.updatedAt);
  }
  return {
    batchId,
    status: settled >= rows.length ? "settled" : "running",
    total: rows.length,
    created: rows.length,
    settled,
    succeeded,
    failed,
    canceled,
    tasks: tasks.slice(0, BATCH_TASK_SAMPLE),
    moreTasks: tasks.length > BATCH_TASK_SAMPLE,
    createdAt: Number.isFinite(createdAt) ? createdAt : updatedAt,
    updatedAt,
  };
}

/**
 * Stream members into a new batch object and seal it. Creation of the child
 * runs happens on the batch's own alarm, so this returns as soon as the batch
 * is sealed however many members it holds.
 *
 * The chunking is the only enforced number anywhere on the batch path, and it
 * is hidden: a caller passes the whole list and the appends are split here.
 */
export async function startBatch(
  members: BatchMemberSpec[],
  opts: { env?: unknown; chunk?: number } = {}
): Promise<BatchTriggerResult> {
  const { envName, ns } = resolveTarget(opts.env, "batch.trigger");
  const batchId = newBatchId();
  const chunk = Math.max(1, Math.floor(opts.chunk ?? BATCH_APPEND_CHUNK));
  for (let at = 0; at < members.length; at += chunk) {
    const slice = members.slice(at, at + chunk);
    await retryDOCall(() =>
      batchStub(ns, envName, batchId).appendBatchMembers({
        env: envName,
        batchId,
        start: at,
        members: slice,
      })
    );
  }
  await retryDOCall(() =>
    batchStub(ns, envName, batchId).sealBatch({ env: envName, batchId, total: members.length })
  );
  return { batchId, total: members.length };
}

export const batches = {
  /**
   * Batches in this environment, newest first, from the directory hub. The
   * directory is written best effort and capped at `BATCH_DIRECTORY_CAP` rows,
   * so treat the list as a view rather than a ledger; `batches.get` is the
   * authority on one batch.
   *
   * A row's counters are as fresh as the last status change, not as fresh as
   * the last member. A batch still creating children shows the totals it had
   * when it was sealed; open it for live numbers.
   */
  async list(opts: BatchesListOptions = {}): Promise<BatchDirectoryRow[]> {
    const { envName, ns } = resolveTarget(opts.env, "batches.list");
    return retryDOCall(() => batchDirStub(ns, envName).listBatches({ env: envName, limit: opts.limit }));
  },

  /**
   * One batch's headline, its member runs, and its live progress, or
   * `undefined` when no object, no directory row, and no member run in the
   * window carries the id.
   *
   * Three shapes come back, told apart by `source`. A live batch answers from
   * its own object. A batch whose object retention has pruned answers from its
   * directory row, with final counters and no outcomes left to page. A batch
   * with neither is counted from its member index rows inside `since`.
   */
  async get(batchId: BatchId, opts: BatchGetOptions = {}): Promise<BatchDetail | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "batches.get");
    const limit = opts.runs ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new EngineError(
        `batches.get runs must be a whole number from 1 to ${MAX_LIST_LIMIT} (got ${limit}); ` +
          `page every member with runs.list({ batchKey })`
      );
    }
    // A batch object that cannot answer falls through to the directory row,
    // which is the whole point of the row outliving the object. A version
    // refusal is not that case: the object is there and readable by a newer
    // deployment, so reporting stale directory counters as the live batch would
    // hide the skew behind numbers that look fine.
    const rethrowRefusal = (err: unknown): undefined => {
      if (isFormatRefusal(err)) throw err;
      return undefined;
    };
    const progress = await retryDOCall(() =>
      batchStub(ns, envName, batchId).batchProgress({ env: envName, batchId })
    ).catch(rethrowRefusal);
    const stored = progress
      ? undefined
      : await retryDOCall(() =>
          batchDirStub(ns, envName).getBatchRow({ env: envName, batchId })
        ).catch(rethrowRefusal);

    const headline = progress ? batchDirectoryRow(progress) : stored;
    const now = Date.now();
    // A batch that registered carries its own stamps, so the member window
    // comes from the batch rather than from a range the caller guessed at. Only
    // an unregistered batch needs one.
    const since = headline
      ? headline.createdAt - MEMBER_WINDOW_SLACK_MS
      : parseSince(opts.since ?? "24h", now);
    const until = headline
      ? (headline.settledAt ?? Math.max(headline.updatedAt, now)) + MEMBER_WINDOW_SLACK_MS
      : now + MEMBER_WINDOW_SLACK_MS;
    // One page under the read budget: a batch whose members span more than
    // that returns the newest it reached.
    const { runs } = await queryRunsPage(ns, {
      env: envName,
      since,
      until,
      batchKey: batchId,
      limit,
    }, sdkConfig().index);

    if (progress) return { batch: batchDirectoryRow(progress), runs, progress, source: "object" };
    if (stored) return { batch: stored, runs, source: "directory" };
    if (runs.length === 0) return undefined;
    return { batch: rowFromMembers(batchId, runs), runs, source: "index" };
  },

  /**
   * One page of member outcomes in ordinal order, with the outputs decoded. A
   * settled batch is immutable, so a page read once reads the same forever; a
   * batch still running returns the members that have settled so far, and a
   * batch retention has pruned returns none at all.
   */
  /**
   * Run one batch's tick now and report its live progress, or `undefined` when
   * no object carries the id.
   *
   * A batch drains and reconciles on its own alarm. This is the surface for
   * when that alarm is gone: local `wrangler dev` does not re-schedule
   * persisted alarms across a restart, so a batch that was mid-create or
   * waiting on children when the process went down keeps perfectly good state
   * and nothing to advance it. Nudging it once is enough, because the tick
   * re-arms the alarm it lost.
   *
   * Safe to call on a healthy batch: the tick is the same work the alarm does,
   * and every part of it is idempotent.
   */
  async kick(batchId: BatchId, opts: BatchGetOptions = {}): Promise<BatchProgress | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "batches.kick");
    return retryDOCall(() => batchStub(ns, envName, batchId).kickBatch({ env: envName, batchId }));
  },

  async outcomes(batchId: BatchId, opts: BatchOutcomesOptions = {}): Promise<BatchOutcomePage> {
    const page = await batchOutcomesRaw(batchId, opts);
    return {
      outcomes: page.outcomes.map((row) => decodeBatchOutcome(row, (json) => superjson.parse(json))),
      cursor: page.cursor,
    };
  },
};

/**
 * The stored page as the batch object holds it, outputs still SuperJSON
 * encoded. The HTTP route passes this through so a browser client decodes the
 * outputs itself, which is how run outputs travel over the same API.
 */
export async function batchOutcomesRaw(
  batchId: BatchId,
  opts: BatchOutcomesOptions = {}
): Promise<BatchOutcomePageRaw> {
  const { envName, ns } = resolveTarget(opts.env, "batches.outcomes");
  return retryDOCall(() =>
    batchStub(ns, envName, batchId).batchOutcomes({
      env: envName,
      batchId,
      cursor: opts.cursor,
      limit: opts.limit,
    })
  );
}

// `batchDirectoryStatus` is re-exported so a caller deriving a headline of its
// own labels a batch the way the directory does.
export { batchDirectoryStatus };
