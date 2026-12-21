/**
 * Retiring an environment is a walk over every object it owns, and that walk
 * does not fit in a request: a Worker request may make 1,000 subrequests and a
 * run costs about two.
 *
 * The walk has an object of its own, `${env}:destroyer:hub`,
 * which is the same answer batches and bulk actions already use for work whose
 * size a caller should not have to hold a request open for. The object records
 * what it has to do, does a bounded slice of it per alarm tick, and re-arms
 * while anything is left. The request that starts it returns a handle.
 *
 * One object per environment is deliberate. It makes a second destroy of an
 * environment already being destroyed return the walk in flight rather than
 * fork a second one, without any locking.
 *
 * These types are the wire shapes shared by the destroyer object, the SDK, the
 * HTTP handler, and the browser client. They live in their own module so
 * `do/runmill.ts` can name them without an import cycle, the way `bulk.ts`
 * does.
 */

/** Run ids one index scan returns per page. */
export const DESTROY_SCAN_PAGE = 200;

/**
 * Objects one tick destroys at a time.
 *
 * A tick's cost is bounded by its call budget, but its wall clock is bounded by
 * how many of those calls it makes one after another. A hundred sequential
 * object calls is twenty seconds of a tick sitting on network latency, which is
 * most of what a destroy of any size spends. Ten at a time turns that into two.
 *
 * Ten rather than a hundred because the point is to hide latency, not to hand a
 * hundred simultaneous requests to a Durable Object namespace that also has a
 * live deployment to serve. A destroy is background work and should read as
 * background work from the outside.
 */
export const DESTROY_FANOUT = 10;

/**
 * Rows an environment destroy deletes from one index or tag object per call,
 * when the object also holds rows outside the window and cannot be wiped
 * whole. Each deleted row is a billed write, so one call stays bounded and the
 * walk comes back for the rest, on the next tick if this one's calls are spent.
 */
export const DESTROY_ROWS_PER_CALL = 1_000;

/**
 * Durable Object calls one tick may make.
 *
 * This is the number that makes the whole restructure work, so it is worth
 * stating why it is what it is. A tick is a request, and a request may make
 * 1,000 subrequests. Every call is wrapped in the three-attempt retry the rest
 * of the engine uses, so a tick that met sustained transient failure could cost
 * three subrequests per call. One hundred calls leaves that worst case at 300
 * and the ordinary case at 100, both comfortably inside the ceiling. Larger
 * would buy throughput and spend the margin that keeps a tick from failing the
 * way the inline version did.
 *
 * This is the only pacing knob, and reading an index target counts against it
 * exactly like destroying an object does, because both are one subrequest. That
 * matters more than it sounds: a wide window is mostly empty buckets, and a
 * separate cap on index reads would make the walk crawl through them a fixed
 * few per tick while most of a hundred calls of budget went unused.
 */
export const DESTROY_TICK_CALLS = 100;

/**
 * Wall clock one tick may spend before it stops taking new work.
 *
 * The call budget bounds what a tick costs; this bounds how long it holds the
 * object. They are different limits and a destroy needs both. A tick that
 * spends twenty seconds waiting on a hundred object calls is a Durable Object
 * invocation that stays open for twenty seconds, and a deployed walk over
 * thirty thousand runs met exactly what that risks: `Durable Object storage
 * operation exceeded timeout which caused object to be reset`. Nothing was
 * lost, because the walk is resumable, but the walk stopped.
 *
 * Five seconds keeps an invocation short enough to stay healthy and long enough
 * that the alarm overhead between ticks stays a small fraction of the work.
 */
export const DESTROY_TICK_MS = 5_000;

/**
 * Consecutive failed ticks before a walk gives up.
 *
 * A Durable Object reset is transient and the walk is built to resume from its
 * cursor, so treating one as terminal would stop a perfectly recoverable job.
 * A walk that cannot get through a single tick twenty times running is
 * something else, and reporting that as `failed` is more useful than retrying
 * it forever. The count resets on any tick that completes.
 */
export const DESTROY_FAIL_ATTEMPTS = 20;

/** Backoff between failed ticks, by attempt. The last entry repeats. */
export const DESTROY_FAIL_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * How far back the walk reads run index buckets when the caller names no
 * window. Runs listed before it are not found and age out on retention
 * instead.
 */
export const DESTROY_DEFAULT_WINDOW = "90d";

/**
 * Where the walk is. The order is the order the phases run in, and it is the
 * ordering the inline version documented, unchanged:
 *
 * - `pausing` stops dispatch everywhere before anything is deleted.
 * - `runs` walks the index window and destroys every run it names, collecting
 *   the tags its index rows carry and the waitpoint tokens only the runs
 *   themselves know about. A run's rows stay until the phases below, so a
 *   walk cut off partway still finds every run it did not finish.
 * - `tokens` wipes the token objects that walk collected; `tags` deletes the
 *   window's rows from the tag objects, and wipes a tag object left empty.
 * - `schedules` deactivates each schedule before wiping it, so a tick that is
 *   already due cannot enqueue work into the queues wiped next.
 * - `queues` wipes the queue shards, after the runs, so nothing re-dispatched a
 *   run mid-deletion.
 * - `index` wipes the bucket-shard objects whose hour the window covers, and
 *   deletes the window's rows from those of the one or two hours the window's
 *   edges fall in, up to eight objects with four shards.
 * - `objects` wipes the alert hub last, because it holds the only enumeration
 *   of the environment's schedules, together with the waitpoint, batch, and
 *   bulk directories and the objects they list.
 *
 * `runs` and `index` visit only the index objects that can hold a row: those
 * the environment's index directory lists, and every object of the window's
 * legacy range (see `legacyIndexBounds`), which is the whole window when the
 * destroy asks for `full`. A window is thousands of buckets and most of them
 * were never written, so walking each one is what made a destroy of a small
 * environment cost thousands of object wakes.
 */
export type DestroyPhase =
  | "pausing"
  | "runs"
  | "tokens"
  | "tags"
  | "schedules"
  | "queues"
  | "index"
  | "objects"
  | "done";

/**
 * Lifecycle of one destroy. `running` is still working, `completed` reached the
 * end of `objects`, and `failed` stopped on an error it could not retry, with
 * the error and the cursor kept so the state is readable rather than lost.
 */
export type DestroyStatus = "running" | "completed" | "failed";

/** Objects wiped so far, by kind. */
export interface DestroyCounts {
  runs: number;
  /** Queue shards that held state. Every known shard is paused and wiped. */
  queues: number;
  schedules: number;
  /** Tag objects wiped: those left with no row once the window's rows went. */
  tags: number;
  /** Waitpoint token objects reached through the runs parked on them. */
  tokens: number;
  /**
   * Index objects wiped: every bucket and shard whose hour the window covers
   * that held a row, and one at the window's edge that is left with no row.
   */
  indexBuckets: number;
  batches: number;
  bulks: number;
}

/** One destroy as its object reports it. */
export interface DestroyProgress {
  environment: string;
  /** Handle for this walk. A second start while one runs returns this one. */
  destroyId: string;
  status: DestroyStatus;
  phase: DestroyPhase;
  /** Run ids the index walk has named so far. */
  matched: number;
  destroyed: DestroyCounts;
  /** Inclusive `listedAt` bounds the run walk covers. */
  since: number;
  until: number;
  /**
   * Where the walk will resume, as a human-readable position. Absent once the
   * walk is done.
   */
  cursor?: string;
  /** Alarm ticks this walk has taken. */
  ticks: number;
  /** Message of the error that stopped a failed walk. */
  error?: string;
  startedAt: number;
  updatedAt: number;
  /** First time the walk reached `completed` or `failed`. */
  finishedAt?: number;
}

/** What starting a destroy reports, before any object has been touched. */
export interface DestroyHandle {
  environment: string;
  destroyId: string;
  status: DestroyStatus;
  /** True when this call started the walk rather than joining one in flight. */
  started: boolean;
}

/** One index object, by time bucket and run-id shard. */
export interface IndexPlace {
  bucket: number;
  shard: number;
}

/** Order of two index objects in a walk: by bucket, then shard. */
export function compareIndexPlace(a: IndexPlace, b: IndexPlace): number {
  return a.bucket - b.bucket || a.shard - b.shard;
}

/** The index object a walk visits after `at`, whether or not it exists. */
export function nextIndexPlace(at: IndexPlace, shards: number): IndexPlace {
  return at.shard + 1 >= shards ? { bucket: at.bucket + 1, shard: 0 } : { bucket: at.bucket, shard: at.shard + 1 };
}

/**
 * How far past the index directory's opening an index object that never
 * joined it can still have been created: a day.
 *
 * An engine from before the directory creates index objects without joining
 * it. Once the directory has opened, the only such engine still writing is
 * one running alongside during a gradual deployment, or one rolled back to and
 * then upgraded from again. A day covers a rollout that takes hours and a
 * rollback undone the same day. It costs a destroy a day of buckets, about a
 * hundred index objects on four shards, while that day is in the window.
 */
export const INDEX_LEGACY_MARGIN_MS = 24 * 60 * 60 * 1000;

/** A span of listing times, epoch ms, inclusive at both ends. */
export interface TimeSpan {
  from: number;
  to: number;
}

/**
 * The times, inclusive, at which index objects the index directory does not
 * list can have been created, or undefined when there are none. Worked out by
 * the directory, on its own clock, the first time an environment destroy asks,
 * and kept there (see `indexDirPlan`): every destroy after that starts from
 * the same bounds, because a destroy wipes the queue directory they come from.
 * A destroy that finishes takes the part of its window it walked out of them
 * (see `withoutWalked`).
 *
 * Every index object an engine with the directory creates joins it before it
 * creates its storage. An older engine created index objects without joining,
 * and those are found the old way, by visiting every bucket and shard where
 * they can be.
 *
 * Where they can be has two bounds, and neither is a proof:
 *
 * - From the environment's first queue admission (`firstAdmittedAt`, the
 *   first join of the queue directory), less one bucket. Every run starts
 *   from a queue shard, and a shard joins the queue directory at its first
 *   dispatch, retrying every ten seconds when the join fails. An environment
 *   that ran before the queue directory existed (before December 9 2026)
 *   joined it only at its first dispatch after that release, and one that an
 *   older engine destroyed has a queue directory only from its reuse, so the
 *   older index objects of either are outside this bound. With no queue
 *   directory there is no lower bound.
 * - Up to the directory's opening (`dirOpenedAt`), or `now` when there is no
 *   directory yet, plus `INDEX_LEGACY_MARGIN_MS`. An older engine writing for
 *   longer than that after the directory opened is outside this bound.
 */
export function legacyIndexBounds(args: {
  bucketMs: number;
  now: number;
  firstAdmittedAt?: number;
  dirOpenedAt?: number;
}): TimeSpan | undefined {
  const from = args.firstAdmittedAt === undefined ? 0 : args.firstAdmittedAt - args.bucketMs;
  const to = (args.dirOpenedAt ?? args.now) + INDEX_LEGACY_MARGIN_MS;
  return from <= to ? { from, to } : undefined;
}

/**
 * The legacy bounds left once a finished destroy has walked `walked`: every
 * index object of the bounds inside it was visited and emptied of the
 * window's rows, so nothing there is left to find. The two ends stay in, as
 * the bucket each falls in may keep rows listed outside the window.
 *
 * The caller passes a walked span that ends a bucket before the walk planned,
 * not at the window's end: an older engine still running can list a run
 * after the walk passed its hour, and the next destroy has to look there.
 */
export function withoutWalked(bounds: TimeSpan[], walked: TimeSpan): TimeSpan[] {
  if (walked.to <= walked.from) return bounds;
  const left: TimeSpan[] = [];
  for (const b of bounds) {
    if (b.to < walked.from || b.from > walked.to) {
      left.push(b);
      continue;
    }
    if (b.from <= walked.from) left.push({ from: b.from, to: walked.from });
    if (walked.to <= b.to) left.push({ from: walked.to, to: b.to });
  }
  return left;
}

/**
 * The bucket ranges of a destroy's window, inclusive, in order, that the walk
 * visits whole because an index object there may not be on the index
 * directory: those of `bounds` (see `legacyIndexBounds`), or the whole window
 * for a `full` destroy.
 */
export function legacyIndexRange(args: {
  firstBucket: number;
  lastBucket: number;
  bucketMs: number;
  bounds?: TimeSpan[];
  full?: boolean;
}): Array<[number, number]> {
  if (args.full) return [[args.firstBucket, args.lastBucket]];
  const ranges = (args.bounds ?? [])
    .map((b): [number, number] => [
      Math.max(args.firstBucket, Math.floor(b.from / args.bucketMs)),
      Math.min(args.lastBucket, Math.floor(b.to / args.bucketMs)),
    ])
    .filter(([lo, hi]) => lo <= hi)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/**
 * The next index objects a destroy visits from `from` on, in walk order: the
 * union of a page of the directory (`listed`, every listed object from `from`
 * on, up to the window's end, or the first `limit` of them) and every object
 * of the legacy ranges (see `legacyIndexRange`). At most `limit`.
 *
 * `end` is true when nothing comes after the returned objects. Otherwise the
 * next call starts after the last one: a page is cut where either source was
 * cut, so no object either one would have returned is stepped over.
 */
export function indexWalkPage(args: {
  from: IndexPlace;
  listed: IndexPlace[];
  limit: number;
  shards: number;
  lastBucket: number;
  legacy?: Array<[number, number]>;
}): { places: IndexPlace[]; end: boolean } {
  const { from, limit, shards } = args;
  const listedEnd = args.listed.length < limit;
  // One more than a page, to tell a range that ends here from one cut here.
  const legacy: IndexPlace[] = [];
  ranges: for (const [lo, hi] of args.legacy ?? []) {
    const top = Math.min(hi, args.lastBucket);
    const start = compareIndexPlace(from, { bucket: lo, shard: 0 }) < 0 ? { bucket: lo, shard: 0 } : from;
    for (let at = start; at.bucket <= top; at = nextIndexPlace(at, shards)) {
      legacy.push(at);
      if (legacy.length > limit) break ranges;
    }
  }
  const legacyEnd = legacy.length <= limit;
  legacy.length = Math.min(legacy.length, limit);
  const merged = [...args.listed, ...legacy].sort(compareIndexPlace);
  const unique = merged.filter((p, i) => i === 0 || compareIndexPlace(p, merged[i - 1]!) !== 0);
  // Past the last object a cut source returned, the other may have objects
  // the cut one has not been asked for yet.
  const bounds: IndexPlace[] = [];
  if (!listedEnd) bounds.push(args.listed[args.listed.length - 1]!);
  if (!legacyEnd) bounds.push(legacy[legacy.length - 1]!);
  const bound = bounds.sort(compareIndexPlace)[0];
  const kept = (bound === undefined ? unique : unique.filter((p) => compareIndexPlace(p, bound) <= 0)).slice(0, limit);
  return { places: kept, end: bound === undefined && unique.length <= limit };
}
