/**
 * Dynamic schedule directories: the storage behind `schedules.list`.
 *
 * Every dynamic schedule has a row on two kinds of object. One `schedowner`
 * object per `externalId` lists that owner's schedules, so "this user's
 * schedules" is a read of one object. A fixed set of `schedshard` objects,
 * picked by hashing the schedule's key, lists every schedule, so "everything"
 * and "one task" are a read of each shard merged by key.
 *
 * The schedule object is the only writer of its rows. It sends the whole row
 * with its own version every time, and keeps sending until the write lands
 * (see the schedule role in `runmill.ts`), so a row here is never patched, only
 * replaced by a newer one. Writes can still arrive late or twice: a retry can
 * overtake the attempt it retried. The version is what puts them back in
 * order. A write older than the row it meets is dropped, and a removal leaves
 * a tombstone for a while so that an older write arriving after it cannot
 * bring the row back.
 *
 * A row changes only when the schedule is created, changed, paused, resumed or
 * deleted. A tick writes nothing here: the next run time a listing shows is
 * worked out when it is read, from the recurrence and the time the schedule
 * was last configured or resumed.
 *
 * Every statement is a primary key lookup or a range of the primary key with a
 * limit, so no write and no page costs more than the rows it returns.
 */
import { Cron } from "croner";
import { EngineError } from "../errors";

/** The tick a run was created for, as the schedule enqueued it. Epoch ms. */
export interface ScheduleTick {
  /** Schedule id: the dynamic schedule's `id`, or a code-defined schedule's task id. */
  id: string;
  /**
   * The schedule's key, which a runs listing's schedule filter matches: a
   * code-defined schedule's id, or `<task id>::<id>` for a dynamic one.
   * Absent on a tick a schedule enqueued before ticks carried it.
   */
  key?: string;
  /** Owner label of a dynamic schedule, when it has one. */
  externalId?: string;
  /** The tick this run is for. */
  scheduledAt: number;
  /** The tick before it that fired. Absent on a schedule's first run. */
  lastScheduledAt?: number;
  timezone?: string;
}

/** One directory row as the schedule object sends it. */
export interface ScheduleDirEntry {
  taskId: string;
  id: string;
  externalId?: string;
  active: boolean;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  /** When the schedule was last configured or resumed. Interval ticks count from it. */
  anchor: number;
  createdAt: number;
  updatedAt: number;
  version: number;
}

/** One dynamic schedule as a listing reports it. */
export interface ScheduleDirRow {
  id: string;
  taskId: string;
  externalId?: string;
  active: boolean;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  /** When the schedule was last configured or resumed; see `scheduleDirNextRun`. */
  anchor: number;
  createdAt: number;
  updatedAt: number;
}

/** Position in a listing: the last row a page returned. */
export interface ScheduleDirCursor {
  taskId: string;
  id: string;
}

/** Rows a directory page returns when the caller names no limit. */
export const SCHEDULE_LIST_LIMIT_DEFAULT = 100;
/** Most rows one directory page may return. */
export const SCHEDULE_LIST_LIMIT_MAX = 500;
/**
 * How long a removal's tombstone is kept. A write that predates a removal and
 * arrives this much later than it would bring the row back; nothing in the
 * engine holds a directory write for anything like this long.
 */
export const SCHEDULE_DIR_GONE_MS = 7 * 86_400_000;
/** Tombstones past their time pruned by one write. */
const GONE_PRUNE_PER_WRITE = 8;

/**
 * Next tick strictly after `from`. A cron schedule follows its expression in
 * its time zone; an interval schedule ticks at whole intervals from its anchor.
 *
 * Around a daylight-saving change the cron library decides what a local time
 * that happens twice, or not at all, means (see `test/schedule-dst.test.ts`).
 * Whatever it decides, the answer here is after `from`: a tick at or before
 * the time asked about would fire at once for a time before the question, and
 * report the ticks before it as missed. A library answer that is not is asked
 * again from a little later, and refused if that does not help either.
 */
export function nextScheduleTick(
  spec: { cron?: string; everyMs?: number; timezone?: string; anchor: number },
  from: number
): number {
  if (spec.cron !== undefined) {
    const cron = new Cron(spec.cron, { timezone: spec.timezone });
    let probe = from;
    for (const step of [1_000, 60_000, 3_600_000]) {
      const next = cron.nextRun(new Date(probe));
      if (!next) throw new ScheduleEndedError(`cron "${spec.cron}" has no future run`);
      if (next.getTime() > from) return next.getTime();
      probe = Math.max(probe, next.getTime()) + step;
    }
    throw new EngineError(
      `cron "${spec.cron}"${spec.timezone ? ` in ${spec.timezone}` : ""} has no run after ${new Date(from).toISOString()}`
    );
  }
  const every = spec.everyMs!;
  const elapsed = Math.max(0, from - spec.anchor);
  return spec.anchor + (Math.floor(elapsed / every) + 1) * every;
}

/**
 * A cron with no run after the time asked about. Validation refuses every
 * expression that can end (see `validateRecurrence`), so only a schedule
 * stored before it did can meet this; its tick fires what is due and stops.
 */
export class ScheduleEndedError extends EngineError {
  override readonly name = "ScheduleEndedError";
}

/** Half a UTF-16 surrogate pair: a string with one has no UTF-8 form. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Longest `id` or `externalId` a dynamic schedule takes, in characters. */
export const SCHEDULE_ID_MAX = 256;

/**
 * Check a dynamic schedule's `id` and `externalId` before anything is stored,
 * throwing an `EngineError` that says what is wrong. `id` is non-empty, at
 * most `SCHEDULE_ID_MAX` characters, without `::` (the separator in the
 * schedule's key, `taskId::id`), without control characters or half a
 * surrogate pair, and not `.` or `..`. `externalId`, when given, is non-empty,
 * at most `SCHEDULE_ID_MAX` characters, and without half a surrogate pair.
 */
export function validateScheduleIds(
  ids: { id: unknown; externalId?: unknown },
  what: string
): void {
  const { id, externalId } = ids;
  if (typeof id !== "string" || id.length === 0) {
    throw new EngineError(`${what}: id must be a non-empty string`);
  }
  if ([...id].length > SCHEDULE_ID_MAX) {
    throw new EngineError(`${what}: id must be at most ${SCHEDULE_ID_MAX} characters (got ${[...id].length})`);
  }
  if (id.includes("::")) throw new EngineError(`${what}: id must not contain "::"`);
  if (/\p{Cc}/u.test(id)) throw new EngineError(`${what}: id must not contain control characters`);
  // An id is a path segment over HTTP. A URL drops a `.` or `..` segment,
  // and half a surrogate pair has no UTF-8 form (`encodeURIComponent` throws
  // on it), so a schedule under either could be created and never reached.
  if (id === "." || id === "..") throw new EngineError(`${what}: id must not be "." or ".."`);
  if (LONE_SURROGATE.test(id)) throw new EngineError(`${what}: id must not contain a lone surrogate`);
  if (externalId === undefined) return;
  if (typeof externalId !== "string" || externalId.length === 0) {
    throw new EngineError(`${what}: externalId must be a non-empty string`);
  }
  // A query string carries it, which turns half a surrogate pair into U+FFFD.
  if (LONE_SURROGATE.test(externalId)) {
    throw new EngineError(`${what}: externalId must not contain a lone surrogate`);
  }
  if ([...externalId].length > SCHEDULE_ID_MAX) {
    throw new EngineError(
      `${what}: externalId must be at most ${SCHEDULE_ID_MAX} characters (got ${[...externalId].length})`
    );
  }
}

/** Due ticks a wake walks one by one before it jumps to the latest. */
export const DUE_TICKS_WALKED = 1_000;

/** The ticks due when a schedule wakes, summed up rather than listed. */
export interface DueTicks {
  /** How many are due. Exact unless `exact` is false. */
  count: number;
  /** False for a cron more than `DUE_TICKS_WALKED` ticks behind: past those, the count is estimated from their spacing. */
  exact: boolean;
  first: number;
  /** The latest due tick, the one that fires. */
  last: number;
  /** The due tick before `last`, the latest of the ones that expire. */
  beforeLast?: number;
  /** The first tick after `now`. */
  next: number;
}

/**
 * The ticks due at `now`, from `next` (the stored next tick), however far
 * behind the schedule is: the latest fires and the rest expire. The first
 * `DUE_TICKS_WALKED` are walked one by one with `nextOf`; past those an
 * interval is counted exactly and a cron jumps to its latest run at or
 * before `now`, its count estimated from the spacing of the ones walked.
 * Undefined when nothing is due.
 */
export function dueScheduleTicks(
  spec: { cron?: string; everyMs?: number; timezone?: string; anchor: number },
  next: number,
  now: number,
  nextOf: (from: number) => number
): DueTicks | undefined {
  if (next > now) return undefined;
  const first = next;
  let count = 0;
  let last = next;
  let beforeLast: number | undefined;
  while (next <= now && count < DUE_TICKS_WALKED) {
    beforeLast = count === 0 ? undefined : last;
    last = next;
    count++;
    next = nextOf(next);
  }
  if (next > now) return { count, exact: true, first, last, beforeLast, next };
  if (spec.cron === undefined) {
    const every = spec.everyMs!;
    const more = Math.floor((now - next) / every) + 1;
    const latest = next + (more - 1) * every;
    return {
      count: count + more,
      exact: true,
      first,
      last: latest,
      beforeLast: latest - every,
      next: nextOf(latest),
    };
  }
  const cron = new Cron(spec.cron, { timezone: spec.timezone });
  const [latest, previous] = cron.previousRuns(2, new Date(now + 1)).map((d) => d.getTime());
  if (latest === undefined || latest < next) {
    // The library found nothing later than the walk: carry on from the walk.
    return { count, exact: true, first, last, beforeLast, next };
  }
  const spacing = (last - first) / Math.max(1, count - 1);
  const more = spacing > 0 ? Math.round((latest - next) / spacing) + 1 : 1;
  return {
    count: count + more,
    exact: false,
    first,
    last: latest,
    beforeLast: previous !== undefined && previous >= next ? previous : last,
    next: nextOf(latest),
  };
}

/** Runs a cron's gaps are checked over when a floor applies. */
const CRON_GAP_SAMPLE = 100;
/**
 * Where that check starts: a fixed moment rather than now, so whether an
 * expression is accepted does not depend on the day it is asked.
 */
const CRON_GAP_FROM = Date.UTC(2001, 0, 1);

/**
 * Check a schedule's recurrence before anything is stored, and throw an
 * `EngineError` that says what is wrong. Everything that stores a recurrence
 * calls this, whether the schedule is active or paused, so a paused schedule
 * cannot be stored with a recurrence that would make its resume fail.
 *
 * - Exactly one of `cron` and `everyMs` when `exactlyOne` is set (a dynamic
 *   schedule); at least one otherwise.
 * - `timezone`, when set, is an IANA time zone this runtime knows.
 * - `everyMs` is a whole number of milliseconds, at least `minIntervalMs`.
 * - `cron` parses, has no year field, fires at all, and, when `minIntervalMs`
 *   is set, never fires two runs closer together than that on its own clock.
 *   The gaps are measured between the expression's wall-clock times, as if
 *   its zone kept no daylight saving (its runs worked out in UTC), so the hour
 *   a daylight-saving change takes out of one day does not count against it:
 *   `0 0 * * *` is a day apart every day, whatever the zone. And they are
 *   checked from a fixed moment (`CRON_GAP_FROM`), not from now, so the same
 *   expression gets the same answer every day of the year. A five-field
 *   expression never fires closer than a minute apart; one with a seconds
 *   field can, and any seconds field that matches two seconds shows it within
 *   its first three runs, which is all the default floor of exactly one minute
 *   needs. Any other floor is checked over the first hundred runs: a gap that
 *   first shows up later than that is not seen. A thousand runs would cost 40
 *   to 80 ms of CPU per create.
 */
export function validateRecurrence(
  r: { cron?: unknown; everyMs?: unknown; timezone?: unknown },
  opts: {
    what: string;
    exactlyOne?: boolean;
    minIntervalMs?: number;
    /** A change that may leave the recurrence as it is: neither is fine, both is not. */
    partial?: boolean;
  }
): void {
  const { what } = opts;
  const hasCron = r.cron !== undefined;
  const hasEvery = r.everyMs !== undefined;
  if (opts.partial ? hasCron && hasEvery : opts.exactlyOne ? hasCron === hasEvery : !hasCron && !hasEvery) {
    throw new EngineError(`${what}: pass exactly one of cron or every`);
  }
  if (r.timezone !== undefined) {
    if (typeof r.timezone !== "string" || r.timezone === "") {
      throw new EngineError(`${what}: timezone must be a non-empty string`);
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: r.timezone });
    } catch {
      throw new EngineError(`${what}: unknown time zone "${r.timezone}"`);
    }
  }
  // A change that keeps the recurrence has only its time zone to check.
  if (!hasCron && !hasEvery) return;
  const floor = opts.minIntervalMs;
  if (hasEvery && !hasCron) {
    const every = r.everyMs;
    if (typeof every !== "number" || !Number.isSafeInteger(every) || every < 1) {
      throw new EngineError(`${what}: every must be a whole number of milliseconds, at least 1 (got ${String(every)})`);
    }
    if (floor !== undefined && every < floor) {
      throw new EngineError(
        `${what}: every must be at least ${floor} ms (got ${every} ms). ` +
          `Set schedules.minInterval on createRunmill to change the floor; it cannot go below 1s.`
      );
    }
    return;
  }
  if (typeof r.cron !== "string" || r.cron.trim() === "") {
    throw new EngineError(`${what}: cron must be a non-empty string`);
  }
  // A seventh field is a year, which is how an expression stops recurring.
  // A schedule recurs: a schedule whose last run has passed would hold a
  // lease, an alarm and a directory row for nothing, so the year is refused.
  if (r.cron.trim().split(/\s+/).length >= 7) {
    throw new EngineError(
      `${what}: cron "${r.cron}" has a year field. A schedule recurs and cannot end; ` +
        `for a one-off run, trigger the task with a \`delay\` instead.`
    );
  }
  let cron: Cron;
  try {
    // Parsed in its zone to check the expression and the zone together, but
    // its runs are worked out in UTC: see the function's comment.
    new Cron(r.cron, { timezone: r.timezone as string | undefined });
    cron = new Cron(r.cron, { timezone: "UTC" });
  } catch (err) {
    throw new EngineError(
      `${what}: invalid cron "${r.cron}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const sample = floor === undefined ? 1 : floor === 60_000 ? 3 : CRON_GAP_SAMPLE;
  let runs: Date[];
  try {
    runs = cron.nextRuns(sample, new Date(CRON_GAP_FROM));
  } catch (err) {
    throw new EngineError(
      `${what}: invalid cron "${r.cron}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (runs.length === 0) throw new EngineError(`${what}: cron "${r.cron}" never fires`);
  if (floor === undefined) return;
  for (let i = 1; i < runs.length; i++) {
    const gap = runs[i]!.getTime() - runs[i - 1]!.getTime();
    if (gap < floor) {
      throw new EngineError(
        `${what}: cron "${r.cron}" fires ${gap} ms apart on its own clock, ` +
          `closer than the ${floor} ms floor. Set schedules.minInterval on createRunmill to change it.`
      );
    }
  }
}

/**
 * A directory's answer to a write. `stale` marks one refused because the
 * directory holds a strictly newer version; a write at the version it already
 * holds (a retry whose answer was lost) is refused without it.
 */
export interface ScheduleDirAnswer {
  applied: boolean;
  stale?: true;
}

/** Refuse a write at `version` when the directory holds `held`, or undefined to let it through. */
function refusal(held: number | undefined, version: number): ScheduleDirAnswer | undefined {
  if (held === undefined || held < version) return undefined;
  return held > version ? { applied: false, stale: true } : { applied: false };
}

/**
 * Write a row unless this directory already holds the same schedule at the
 * same or a newer version, or removed it at one. The caller runs it inside
 * one transaction.
 */
export function scheduleDirPut(sql: SqlStorage, entry: ScheduleDirEntry, now: number): ScheduleDirAnswer {
  const gone = versionOf(sql, "sched_dir_gone", entry.taskId, entry.id);
  const current = versionOf(sql, "sched_dir", entry.taskId, entry.id);
  const refused = refusal(gone, entry.version) ?? refusal(current, entry.version);
  if (refused) return refused;
  sql.exec(
    `INSERT INTO sched_dir (task_id, schedule_id, external_id, active, cron, every_ms, timezone, anchor, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(task_id, schedule_id) DO UPDATE SET
       external_id = excluded.external_id,
       active = excluded.active,
       cron = excluded.cron,
       every_ms = excluded.every_ms,
       timezone = excluded.timezone,
       anchor = excluded.anchor,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       version = excluded.version`,
    entry.taskId,
    entry.id,
    entry.externalId ?? null,
    entry.active ? 1 : 0,
    entry.cron ?? null,
    entry.everyMs ?? null,
    entry.timezone ?? null,
    entry.anchor,
    entry.createdAt,
    entry.updatedAt,
    entry.version
  );
  if (gone !== undefined) {
    sql.exec(
      `DELETE FROM sched_dir_gone WHERE task_id = ? AND schedule_id = ?`,
      entry.taskId,
      entry.id
    );
  }
  pruneGone(sql, now);
  return { applied: true };
}

/**
 * Remove a row unless the directory holds it at a newer version than the
 * removal, and remember the removal so an older write cannot undo it. The
 * caller runs it inside one transaction.
 */
export function scheduleDirRemove(
  sql: SqlStorage,
  args: { taskId: string; id: string; version: number },
  now: number
): ScheduleDirAnswer {
  const current = versionOf(sql, "sched_dir", args.taskId, args.id);
  if (current !== undefined && current > args.version) return { applied: false, stale: true };
  const gone = versionOf(sql, "sched_dir_gone", args.taskId, args.id);
  const refused = refusal(gone, args.version);
  if (refused) return refused;
  if (current !== undefined) {
    sql.exec(
      `DELETE FROM sched_dir WHERE task_id = ? AND schedule_id = ?`,
      args.taskId,
      args.id
    );
  }
  sql.exec(
    `INSERT INTO sched_dir_gone (task_id, schedule_id, version, gone_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(task_id, schedule_id) DO UPDATE SET
       version = excluded.version,
       gone_at = excluded.gone_at`,
    args.taskId,
    args.id,
    args.version,
    now
  );
  pruneGone(sql, now);
  return { applied: true };
}

/**
 * One page of the directory in key order, after `after`, optionally within
 * one task. Rows carry no next run: a listing of everything reads one page
 * from each of sixteen shards and keeps one of them, so the next run is worked
 * out once, for the rows the merged page returns (`scheduleDirNextRun`).
 */
export function scheduleDirPage(
  sql: SqlStorage,
  args: { taskId?: string; after?: ScheduleDirCursor; limit: number }
): ScheduleDirRow[] {
  return scheduleDirQuery(sql, args)
    .toArray()
    .map((raw) => toRow(raw as Record<string, unknown>));
}

/**
 * A listed schedule's next tick after `now`, the same answer its object
 * holds. Undefined while paused, and for a cron that never fires again.
 */
export function scheduleDirNextRun(row: ScheduleDirRow, now: number): number | undefined {
  if (!row.active) return undefined;
  try {
    return nextScheduleTick(row, now);
  } catch {
    return undefined;
  }
}

/**
 * The statement behind `scheduleDirPage`, exposed so a test can read its
 * query plan. Each shape is a range of the primary key with a limit.
 */
export function scheduleDirStatement(args: {
  taskId?: string;
  after?: ScheduleDirCursor;
  limit: number;
}): { sql: string; params: unknown[] } {
  const limit = clampLimit(args.limit);
  if (args.taskId !== undefined) {
    // Within one task the order is the schedule id alone. A cursor from
    // another task has nothing left in this one when it sorts after it, and
    // starts this task from the top when it sorts before it.
    let after = "";
    let inclusive = true;
    if (args.after !== undefined) {
      const c = compareKeys(args.after.taskId, args.taskId);
      if (c > 0) return { sql: `SELECT * FROM sched_dir WHERE 0 LIMIT 0`, params: [] };
      if (c === 0) {
        after = args.after.id;
        inclusive = false;
      }
    }
    return {
      sql: `SELECT * FROM sched_dir WHERE task_id = ? AND schedule_id ${inclusive ? ">=" : ">"} ?
            ORDER BY task_id, schedule_id LIMIT ?`,
      params: [args.taskId, after, limit],
    };
  }
  if (args.after === undefined) {
    return {
      sql: `SELECT * FROM sched_dir ORDER BY task_id, schedule_id LIMIT ?`,
      params: [limit],
    };
  }
  return {
    sql: `SELECT * FROM sched_dir WHERE (task_id, schedule_id) > (?, ?)
          ORDER BY task_id, schedule_id LIMIT ?`,
    params: [args.after.taskId, args.after.id, limit],
  };
}

function scheduleDirQuery(
  sql: SqlStorage,
  args: { taskId?: string; after?: ScheduleDirCursor; limit: number }
) {
  const stmt = scheduleDirStatement(args);
  return sql.exec(stmt.sql, ...stmt.params);
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return SCHEDULE_LIST_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new EngineError(`limit must be a positive integer (got ${limit})`);
  }
  // One past the public maximum, so a caller merging pages can ask for one
  // row more than it returns and learn whether another page follows.
  return Math.min(limit, SCHEDULE_LIST_LIMIT_MAX + 1);
}

/**
 * Order two keys the way SQLite orders TEXT: by UTF-8 bytes, which is code
 * point order. JavaScript's `<` compares UTF-16 code units and disagrees for
 * characters past U+FFFF, which would break a merge of pages SQLite sorted.
 */
export function compareKeys(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

/** Listing order: task id, then schedule id. */
export function compareCursor(a: ScheduleDirCursor, b: ScheduleDirCursor): number {
  return compareKeys(a.taskId, b.taskId) || compareKeys(a.id, b.id);
}

function versionOf(
  sql: SqlStorage,
  table: "sched_dir" | "sched_dir_gone",
  taskId: string,
  id: string
): number | undefined {
  const row = sql
    .exec(`SELECT version FROM ${table} WHERE task_id = ? AND schedule_id = ?`, taskId, id)
    .toArray()[0] as { version: number } | undefined;
  return row === undefined ? undefined : Number(row.version);
}

/**
 * Removals past their keep, oldest first, a few per write. Picked by key
 * rather than rowid: the table is kept without one.
 */
function pruneGone(sql: SqlStorage, now: number): void {
  sql.exec(
    `DELETE FROM sched_dir_gone WHERE (task_id, schedule_id) IN
       (SELECT task_id, schedule_id FROM sched_dir_gone WHERE gone_at < ? ORDER BY gone_at LIMIT ?)`,
    now - SCHEDULE_DIR_GONE_MS,
    GONE_PRUNE_PER_WRITE
  );
}

function toRow(r: Record<string, unknown>): ScheduleDirRow {
  return {
    id: String(r.schedule_id),
    taskId: String(r.task_id),
    externalId: r.external_id === null ? undefined : String(r.external_id),
    active: Number(r.active) === 1,
    cron: r.cron === null ? undefined : String(r.cron),
    everyMs: r.every_ms === null ? undefined : Number(r.every_ms),
    timezone: r.timezone === null ? undefined : String(r.timezone),
    anchor: Number(r.anchor),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
