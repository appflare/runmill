import type { BatchId, RunId } from "../id";
import { EngineError, IndexWindowTooWideError } from "../errors";
import { hashStepId } from "../hash";
import { retryDOCall } from "../retry-call";
import { indexDOName } from "../do/naming";
import type { RunStatus } from "../do/model";

/**
 * Run status queries use sharded index Durable Objects. Each object is keyed
 * by environment, time bucket, and a shard derived from the run id; a run's
 * row lives in the bucket of its creation time, and stays there as the run
 * changes. Run objects write the rows, and queries merge results from every
 * matching bucket and shard. This path does not use D1.
 *
 * An engine before storage format 32 kept a run's row in the bucket of the
 * run's last update instead. Such a row stays where it is: its run keeps
 * writing to that bucket (`index_state.at`), and a run that finished never
 * writes again. A listing therefore orders by bucket first, and a row in a
 * bucket other than its creation time's lists with the bucket that holds it,
 * after that bucket's own rows (see `queryRunsPage`).
 */

export const DEFAULT_INDEX_SHARDS = 4;
export const DEFAULT_INDEX_BUCKET_MS = 3_600_000; // 1h buckets

/**
 * The read budget: the most index objects one request reads.
 *
 * Every index object read is a Durable Object call, and every Durable Object
 * call is a subrequest of the Workers invocation making it. The Workers Free
 * plan allows 1,000 subrequests to Cloudflare's own services per invocation;
 * the Paid plan allows 10,000 by default, and `limits.subrequests` in the
 * Wrangler configuration can lower that. 1,000 is the lowest of these that a
 * listing can depend on, and a listing does not get all of it: each target
 * goes through `retryDOCall`, whose retries are new subrequests, and the
 * request that lists runs makes a few calls of its own (auth, a tag or run
 * read). 800 leaves 200 for those.
 *
 * A listing of any window reads at most this many objects per request, newest
 * bucket first, and hands back a cursor for the rest when it runs out (see
 * `queryRunsPage`). It is a ceiling, not the usual cost: a listing stops as
 * soon as the newest buckets fill the page. The metrics plane reads its whole
 * window at once and is held to the same figure (see `indexTargets`).
 *
 * An account on the Paid plan has ten times the room, and
 * `index.maxQueryTargets` raises the budget for it, up to
 * `MAX_QUERY_TARGETS_LIMIT`: half of the Paid plan's default.
 */
export const MAX_QUERY_TARGETS = 800;
export const MAX_QUERY_TARGETS_LIMIT = 5_000;

function queryTargetsOf(config: IndexConfig): number {
  return config.maxQueryTargets ?? MAX_QUERY_TARGETS;
}

function describeMs(ms: number): string {
  for (const [unit, size] of [["hours", 3_600_000], ["minutes", 60_000], ["seconds", 1_000]] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size} ${ms === size ? unit.slice(0, -1) : unit}`;
  }
  return `${ms} ms`;
}

/**
 * Reject an index layout the readers cannot serve. A listing reads at least
 * one whole bucket, one object per shard, so `index.shards` has to fit in the
 * read budget (`index.maxQueryTargets`). Called where the layout is read at
 * startup, so such a layout fails the deploy instead of every listing.
 */
export function validateIndexConfig(config: IndexConfig = {}): void {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  if (!Number.isInteger(shards) || shards < 1) {
    throw new EngineError(`index.shards must be a whole number of at least 1 (got ${shards})`);
  }
  if (!Number.isInteger(bucketMs) || bucketMs < 1) {
    throw new EngineError(`index.bucketMs must be a whole number of milliseconds of at least 1 (got ${bucketMs})`);
  }
  const ceiling = queryTargetsOf(config);
  if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling > MAX_QUERY_TARGETS_LIMIT) {
    throw new EngineError(
      `index.maxQueryTargets must be a whole number from 1 to ${MAX_QUERY_TARGETS_LIMIT} (got ${ceiling})`
    );
  }
  if (shards > ceiling) throw shardsOverBudget(shards, ceiling, config.maxQueryTargets !== undefined);
}

function shardsOverBudget(shards: number, ceiling: number, raised: boolean): EngineError {
  return new EngineError(
    `index layout of ${shards} shards cannot be listed: a listing reads every shard of a bucket at once, ` +
      `and one request reads at most ${ceiling} index objects` +
      `${raised ? " (index.maxQueryTargets)" : ""}. Lower index.shards to at most ${ceiling}` +
      `${raised ? "" : `, or on the Workers Paid plan raise index.maxQueryTargets (up to ${MAX_QUERY_TARGETS_LIMIT})`}.`
  );
}

export interface IndexRow {
  runId: RunId;
  taskId: string;
  status: RunStatus;
  queue?: string;
  errorName?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * First replay pass. Absent for a run that never executed and for rows an
   * engine older than storage v10 wrote.
   */
  startedAt?: number;
  /**
   * First terminal status. Absent while the run is still live and for rows an
   * engine older than storage v10 wrote.
   */
  finishedAt?: number;
  /**
   * Run that triggered this one. Absent for a root run and for rows an engine
   * older than storage v11 wrote.
   */
  parentRunId?: RunId;
  /** Fairness lane the run dispatched through, when the trigger set one. */
  concurrencyKey?: string;
  /**
   * Schedule that produced this run, by schedule id. Absent for every run a
   * schedule tick did not create.
   */
  scheduleKey?: string;
  /**
   * Tags the run was triggered with. Absent for an untagged run and for rows
   * an engine older than storage v12 wrote.
   */
  tags?: string[];
  /**
   * Task body attempts the run has opened, counting one in flight. Absent for
   * rows an engine older than storage v12 wrote.
   */
  attempts?: number;
  /**
   * Batch trigger that started this run. Absent for a run no batch started and
   * for rows an engine older than storage v14 wrote.
   */
  batchKey?: BatchId;
  /**
   * True once a replay pass recorded drift: the task's code changed shape
   * under the run. Absent for a run with no drift and for rows an engine
   * older than storage v23 wrote.
   */
  drifted?: boolean;
  /**
   * Code version the run's most recent pass ran on: the Worker version id, or
   * the app's deployment id for a task an app serves. Absent when that pass
   * reported none and for rows an engine older than storage v23 wrote.
   */
  codeVersion?: string;
  /**
   * Tag of that version, when the Worker deploy set one with `--tag`. Absent
   * for an untagged version, an app deployment, and rows an engine older
   * than storage v24 wrote.
   */
  codeTag?: string;
  /**
   * Start of the index bucket that holds the row, on a row a listing
   * returns from a bucket other than the one of its `createdAt`: a row an
   * engine before storage format 32 wrote, which sits in the bucket of its
   * run's last update then. The listing puts it with that bucket, and a
   * cursor at it names that bucket (`RunsCursor.bucketAt`). Absent on every
   * other row.
   */
  bucketAt?: number;
}

export interface IndexConfig {
  shards?: number;
  bucketMs?: number;
  /**
   * The most index objects one listing may read. Defaults to
   * `MAX_QUERY_TARGETS`, which fits any Workers plan. Raise it only on the
   * Paid plan, and keep it at or under half the account's subrequest limit.
   */
  maxQueryTargets?: number;
}

export interface RunsQuery {
  env: string;
  /** Inclusive window of creation times (`createdAt`) in epoch milliseconds. */
  since: number;
  until: number;
  status?: RunStatus;
  taskId?: string;
  /**
   * Keep only runs no other run triggered. Rows an engine older than storage
   * v11 wrote carry no parentage and never match.
   */
  rootOnly?: boolean;
  /** Exact fairness lane. */
  concurrencyKey?: string;
  /** Exact schedule id that produced the run. */
  scheduleKey?: string;
  /**
   * Exact batch the run belongs to. Rows an engine older than storage v14
   * wrote carry no batch and never match.
   */
  batchKey?: BatchId;
  /**
   * Keep only runs a pass recorded drift on. Rows an engine older than storage
   * v23 wrote never match.
   */
  drifted?: boolean;
  /**
   * Exact code version of the run's most recent pass. Rows an engine older
   * than storage v23 wrote never match.
   */
  codeVersion?: string;
  limit?: number;
  /**
   * Where the previous page ended (its `next`): this page holds the rows after
   * it in listing order. A run keeps its place in that order as it changes,
   * so paging neither skips a run nor shows one twice.
   */
  after?: RunsCursor;
}

/**
 * A position in a run listing. The listing is ordered by index bucket, newest
 * first, and within a bucket newest `createdAt` first; rows that share one
 * are ordered by index shard, then run id from highest. A row sits in the
 * bucket of its `createdAt`, except one an engine before format 32 wrote (see
 * `IndexRow.bucketAt`), so this is newest created first but for those.
 *
 * With `runId`, the position is that row, and the rows after it in that
 * order follow; `bucketAt` names the bucket that holds it when that is not
 * the bucket of `createdAt`, as on the row itself. Without `runId`, the
 * position is a time, `createdAt`: the rows created before it, in the buckets
 * that start before it, follow. A page that spent its read budget before it
 * filled stops at a bucket boundary, after which that is every row of the
 * older buckets.
 */
export interface RunsCursor {
  createdAt: number;
  runId?: RunId;
  bucketAt?: number;
}

/**
 * A place in one index shard's rows, oldest created first, for a walk that
 * reads a shard to its end (see `indexScan` on the index object): the last
 * row read.
 */
export interface IndexScanCursor {
  createdAt: number;
  runId: RunId;
}

/** One page of a run listing. */
export interface RunsPage {
  runs: IndexRow[];
  /**
   * Pass as `after` for the rows after this page. Set when the page is full
   * (`limit` rows) or when the request spent its read budget before reaching
   * the start of the window, in which case the page can be short or empty
   * and the listing is not over. Absent once the window has been read to its
   * start.
   */
  next?: RunsCursor;
}

/** The most rows one listing returns (`limit`). Read more with `after`. */
export const MAX_LIST_LIMIT = 1_000;

/**
 * How far ahead of now a listing with no explicit end reads, so runs on a
 * virtual clock still show.
 */
export const LIST_LOOKAHEAD_MS = 3_600_000;

/**
 * The longest window a listing reads: a `since` further back than this from
 * the window's end is read as this far back. Any window up to it is accepted,
 * and paged through under the read budget.
 */
export const MAX_LIST_SPAN_MS = 366 * 86_400_000;

/**
 * Rows a listing holds from one wave of index reads, at most: the wave's
 * targets each return up to `limit` rows. With the 1,000-row cap that is a
 * wave of 20 targets; with the default 100 it is the wave cap below.
 */
const WAVE_ROW_BUDGET = 20_000;
/** Index objects read at once, at most. */
const MAX_WAVE_TARGETS = 128;

/**
 * Whether `row`, read from the bucket the cursor's row is in, comes after
 * `cursor` in listing order (see `RunsCursor`). Every row of an older bucket
 * does; a row of a newer one never does.
 */
export function afterCursor(row: { createdAt: number; runId: RunId }, cursor: RunsCursor, shards: number): boolean {
  if (cursor.runId === undefined || row.createdAt !== cursor.createdAt) return row.createdAt < cursor.createdAt;
  const rowShard = shardOf(row.runId, shards);
  const cursorShard = shardOf(cursor.runId, shards);
  if (rowShard !== cursorShard) return rowShard > cursorShard;
  return row.runId < cursor.runId;
}

export function shardOf(runId: RunId, shards: number): number {
  return parseInt(hashStepId(runId), 16) % shards;
}

/** One index Durable Object: a time bucket crossed with a run-id shard. */
export interface IndexTarget {
  bucket: number;
  shard: number;
}

/**
 * Every index object a time window touches, for a reader that fans out to all
 * of them at once (the metrics plane). The count is capped at the read budget,
 * and a caller with a wider window is told to narrow it instead of issuing an
 * unbounded number of subrequests. A run listing pages instead.
 */
export function indexTargets(
  since: number,
  until: number,
  shards: number,
  bucketMs: number,
  ceiling: number = MAX_QUERY_TARGETS
): IndexTarget[] {
  if (until < since) return [];
  const firstBucket = Math.floor(since / bucketMs);
  const lastBucket = Math.floor(until / bucketMs);
  const targetCount = (lastBucket - firstBucket + 1) * shards;
  if (targetCount > ceiling) {
    throw new IndexWindowTooWideError(
      `runs query spans ${targetCount} index objects (${lastBucket - firstBucket + 1} buckets of ` +
        `${describeMs(bucketMs)} on ${shards} shards), above the maximum of ${ceiling}. ` +
        `Narrow the time window (since and until) to at most ${describeMs((Math.floor(ceiling / shards) - 1) * bucketMs)}.`
    );
  }
  const targets: IndexTarget[] = [];
  for (let bucket = firstBucket; bucket <= lastBucket; bucket++) {
    for (let shard = 0; shard < shards; shard++) targets.push({ bucket, shard });
  }
  return targets;
}

interface IndexQueryStub {
  indexQuery(args: {
    env: string;
    key: string;
    since: number;
    until: number;
    status?: RunStatus;
    taskId?: string;
    rootOnly?: boolean;
    concurrencyKey?: string;
    scheduleKey?: string;
    batchKey?: BatchId;
    drifted?: boolean;
    codeVersion?: string;
    /** Rows below this point only: see `indexQuery`. */
    before?: { at: number; runId: string };
    limit: number;
  }): Promise<IndexRow[]>;
}

/**
 * One page of a run listing. Rows are sorted by `createdAt`, newest first,
 * deduplicated by run id, and trimmed to the requested limit. The runs API and
 * dashboard list views call this function from the Worker.
 *
 * Any window is accepted (up to `MAX_LIST_SPAN_MS`), and one call reads at
 * most the read budget of index objects (`MAX_QUERY_TARGETS`, or
 * `index.maxQueryTargets`). The objects are read in waves, newest bucket
 * first: two buckets, then twice as many each wave, up to `MAX_WAVE_TARGETS`
 * objects or `WAVE_ROW_BUDGET` rows (objects times `limit`), and never past
 * the budget. Between waves the listing keeps only the `limit` rows the page
 * can still use, so what it holds is bounded by the wave, not by the window.
 *
 * The order is by bucket first, newest first, then by `createdAt` within a
 * bucket. A row sits in the bucket of its own `createdAt`, so this is newest
 * created first, except for a row an older engine left in the bucket of its
 * run's last update: that row lists with the bucket that holds it, after the
 * bucket's own rows, and carries `bucketAt`. Ordering by bucket is what lets
 * the listing stop: once the kept rows fill the page, every row in an older
 * bucket sorts after all of them and cannot reach it. `next` is then the
 * last row. It also stops when the budget is spent first, with the rows found
 * so far (possibly none) and `next` at the boundary of the oldest bucket it
 * read: every bucket before that boundary is still to come, and every row of
 * the buckets at or after it is on this page. Paged to the end, the rows are
 * the ones reading every object at once gave, in the same order; the
 * differential test in `listing-waves.test.ts` holds the two side by side.
 *
 * Within a bucket, rows that share a `createdAt` keep the order reading every
 * object in (bucket, shard) order gave them: by shard, then as each object
 * returns them (by run id, highest first). `after` resumes from a row in that
 * order, inside the bucket that holds it, or from a bucket boundary.
 *
 * The window bounds `createdAt`, and only the buckets it covers are read, so
 * a row an older engine left in the bucket of a later update is found only by
 * a window that covers both its creation and that update.
 */
export async function queryRunsPage(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  config: IndexConfig = {}
): Promise<RunsPage> {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  const budget = queryTargetsOf(config);
  if (shards > budget) throw shardsOverBudget(shards, budget, config.maxQueryTargets !== undefined);
  const limit = query.limit ?? 100;
  const cursor = query.after;
  const since = Math.max(query.since, query.until - MAX_LIST_SPAN_MS);
  // A page after a bucket boundary reads nothing created at or after it. A
  // page after a row reads no bucket newer than the one holding that row,
  // and in that bucket only the rows after it (`before`); an older bucket can
  // hold a row an older engine left there that was created after the cursor's
  // row, so the window itself is not narrowed.
  const atRow = cursor?.runId !== undefined;
  const until = cursor === undefined || atRow ? query.until : Math.min(query.until, cursor.createdAt - 1);
  if (until < since) return { runs: [] };
  const cursorBucket = atRow ? Math.floor((cursor!.bucketAt ?? cursor!.createdAt) / bucketMs) : undefined;
  const firstBucket = Math.floor(since / bucketMs);
  const lastBucket = Math.min(Math.floor(until / bucketMs), cursorBucket ?? Number.POSITIVE_INFINITY);
  const cursorShard = atRow ? shardOf(cursor!.runId!, shards) : undefined;

  const read = ({ bucket, shard }: IndexTarget) =>
    retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(indexDOName(query.env, bucket, shard))
      ) as unknown as IndexQueryStub;
      return stub.indexQuery({
        env: query.env,
        key: `${bucket}:${shard}`,
        since,
        until,
        status: query.status,
        taskId: query.taskId,
        rootOnly: query.rootOnly,
        concurrencyKey: query.concurrencyKey,
        scheduleKey: query.scheduleKey,
        batchKey: query.batchKey,
        drifted: query.drifted,
        codeVersion: query.codeVersion,
        // In the cursor's bucket, a shard before the cursor's takes no row at
        // its stamp, the cursor's own takes the ones after it by run id, a
        // later shard takes them all. An older bucket takes every row.
        before:
          cursorShard === undefined || bucket !== cursorBucket
            ? undefined
            : shard < cursorShard
              ? { at: cursor!.createdAt, runId: "" }
              : shard === cursorShard
                ? { at: cursor!.createdAt, runId: cursor!.runId! }
                : { at: cursor!.createdAt + 1, runId: "" },
        limit,
      });
    });

  const waveCap = Math.max(1, Math.floor(Math.min(MAX_WAVE_TARGETS, WAVE_ROW_BUDGET / Math.max(limit, 1)) / shards));
  let kept: Ranked[] = [];
  let buckets = 2;
  let spent = 0;
  for (let hi = lastBucket; hi >= firstBucket; ) {
    const room = Math.floor((budget - spent) / shards);
    // Out of budget: everything from bucket `hi + 1` up is on this page.
    if (room === 0) return { runs: kept.map((r) => r.row), next: { createdAt: (hi + 1) * bucketMs } };
    const lo = Math.max(firstBucket, hi - Math.min(buckets, waveCap, room) + 1);
    const wave: IndexTarget[] = [];
    for (let bucket = lo; bucket <= hi; bucket++) {
      for (let shard = 0; shard < shards; shard++) wave.push({ bucket, shard });
    }
    spent += wave.length;
    const results = await Promise.all(wave.map(read));
    const ranked: Ranked[] = [];
    results.forEach((rows, w) => {
      const { bucket, shard } = wave[w]!;
      // The position this object had when every object was read in order.
      const t = (bucket - firstBucket) * shards + shard;
      rows.forEach((row, p) => {
        // An index object on older code ignores `before`.
        if (bucket === cursorBucket && !afterCursor(row, cursor!, shards)) return;
        // A row an older engine left in the bucket of a later update says
        // which bucket holds it, so a cursor at it can name that bucket.
        const listed = Math.floor(row.createdAt / bucketMs) === bucket ? row : { ...row, bucketAt: bucket * bucketMs };
        ranked.push({ row: listed, bucket, t, p });
      });
    });
    kept = topRows(kept.concat(ranked), limit);
    if (kept.length >= limit) {
      const last = kept[kept.length - 1]!.row;
      const next: RunsCursor = { createdAt: last.createdAt, runId: last.runId };
      if (last.bucketAt !== undefined) next.bucketAt = last.bucketAt;
      return { runs: kept.map((r) => r.row), next };
    }
    hi = lo - 1;
    buckets *= 2;
  }
  return { runs: kept.map((r) => r.row) };
}

/**
 * The rows of one listing page, for a caller that wants rows alone and reads
 * a window the budget covers. A page cut short by the read budget throws
 * rather than pass for the whole listing: page with `queryRunsPage` instead.
 */
export async function queryRuns(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  config: IndexConfig = {}
): Promise<IndexRow[]> {
  const page = await queryRunsPage(ns, query, config);
  if (page.next !== undefined && page.runs.length < (query.limit ?? 100)) {
    throw new EngineError(
      `runs query window is wider than one request's read budget of ${queryTargetsOf(config)} index objects; ` +
        `page through it with queryRunsPage and its next cursor`
    );
  }
  return page.runs;
}

/** A row with the place it held when every object was read in (bucket, shard) order. */
interface Ranked {
  row: IndexRow;
  /** The bucket that holds it. */
  bucket: number;
  /** Target position. */
  t: number;
  /** Position in that target's reply. */
  p: number;
}

/**
 * Newest bucket first, newest created first within it, ties as the
 * all-at-once read left them; one row per run, at most `limit`.
 */
function topRows(rows: Ranked[], limit: number): Ranked[] {
  rows.sort((a, b) => b.bucket - a.bucket || b.row.createdAt - a.row.createdAt || a.t - b.t || a.p - b.p);
  const seen = new Set<string>();
  const out: Ranked[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    if (seen.has(r.row.runId)) continue;
    seen.add(r.row.runId);
    out.push(r);
  }
  return out;
}
