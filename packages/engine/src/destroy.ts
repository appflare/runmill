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
   * Index objects wiped: every bucket and shard whose hour the window covers,
   * and one at the window's edge that is left with no row.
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
