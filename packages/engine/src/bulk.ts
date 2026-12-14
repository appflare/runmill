/**
 * A bulk action is an operator operation over runs that already exist: replay
 * everything that failed in the last hour, cancel the twelve runs selected in
 * the dashboard. Each action has an object of its own,
 * `${env}:bulk:<bulkId>`, which resolves its targets, drains them on its own
 * alarm, and records one outcome per target.
 *
 * A bulk action is not a batch. A batch is runs created together by code and
 * has a waiting parent; a bulk replay mints ordinary runs and wakes nobody.
 * The two stay separate on purpose, so neither concept has to carry the
 * other's semantics.
 *
 * These types are the wire shapes shared by the bulk object, the SDK, the
 * HTTP handler, and the browser client. They live in their own module so
 * `do/runmill.ts` and the read planes can name them without an import cycle.
 */
import type { BatchId, BulkId, RunId } from "./id";
import type { RunStatus } from "./do/model";

/**
 * Index objects one resolve tick scans. Each unit is one paged read of one
 * bucket-shard target, so a tick costs a bounded number of sub-requests
 * whatever time range the filter covers. This is pacing, not a cap: a wider
 * range costs more ticks, never a bigger tick.
 */
export const BULK_RESOLVE_SLICE = 8;

/** Rows one index scan returns per target before the cursor advances. */
export const BULK_SCAN_PAGE = 500;

/**
 * Members one act tick works through. The loop re-arms while members remain,
 * so action size costs ticks rather than one long call.
 */
export const BULK_ACT_CHUNK = 100;

/**
 * Targets one act tick has out at once. A target is one call (a cancel) or
 * two in a row (a replay's read of its source and its enqueue), and on
 * Cloudflare each took about a quarter of a second end to end, so one at a
 * time held an action to about four targets a second however fast the
 * objects it called were.
 *
 * The bound sets the rate, and three things set the bound:
 *
 * - **The tick's subrequests do not depend on it.** A tick makes at most
 *   `BULK_ACT_CHUNK` targets' calls, each in the three-attempt retry, so a
 *   replay tick's worst case is 600 calls whatever the bound, inside the
 *   1,000 an invocation may make on the Free plan (see `BULK_ACT_MAX`).
 * - **The tick's length does.** At a quarter of a second a target, 100
 *   targets one at a time held the object in one alarm for 25 seconds. At 16
 *   it is seven rounds, about two seconds, inside the five a tick is allowed
 *   (`BULK_TICK_MS`).
 * - **The objects it calls take the burst.** A replay's targets mostly land
 *   on one task's queue shards, and a shard is single threaded: 16 enqueues
 *   at once is 16 short admissions in a row on a shard measured to accept
 *   250 to 300 triggers a second, which leaves it room for the runs it is
 *   already serving. A cancel's calls go to run objects, one each.
 *
 * At the measured latency that is about 60 targets a second: 10,000 in
 * under three minutes.
 */
export const BULK_ACT_CONCURRENCY = 16;

/**
 * The most `actChunk` may be. A replay target is up to two Durable Object
 * calls, each in the three-attempt retry, so six subrequests at worst, and the
 * tick's directory write can take three more. The limit it is sized for is the
 * Workers Free plan's 1,000 calls to internal services per invocation (the
 * Paid plan's default is 10,000): 166 targets is the most a tick can act on
 * and stay inside it when every call is retried. `actConcurrency` needs no
 * bound of its own, since a tick never has more targets out than its chunk.
 */
export const BULK_ACT_MAX = 166;

/**
 * Wall clock a tick may spend before it stops taking new targets. Those
 * already out finish, and the rest wait for the next tick, which follows at
 * once. The environment destroyer holds its ticks to the same five seconds,
 * for the reason it gives (`DESTROY_TICK_MS`): an invocation held open for
 * tens of seconds was reset out from under itself on Cloudflare.
 */
export const BULK_TICK_MS = 5_000;

/**
 * How long one target's call may keep failing with a transient error (one
 * `isRetryableDOError` or `isOverloadedDOError` accepts) before the target is
 * recorded `failed`, measured from the first failure of that target.
 *
 * A transient fault on the far side is not the target's outcome. The target
 * stays pending, the tick takes no new targets, and the action waits, so a
 * callee in trouble sees the action slow down instead of having the action's
 * list burned against it. The action keeps which target is blocking it and
 * since when (see `BulkRetrying`), and nothing else: the wait before the next
 * tick is the time it has been blocked, held between `BULK_RETRY_WAIT_MIN_MS`
 * and `BULK_RETRY_WAIT_MAX_MS`, which doubles it from a second up to a minute.
 * A tick in which that target goes through, or in which a different target is
 * the one failing, starts the clock again. So a target is given up on only
 * once it has itself been failing for four minutes, about eleven attempts
 * (at 0, 1, 2, 4, 8, 16, 32, 64, 124, 184 and 244 seconds), and an extra
 * tick, a kick or a confirm, is one more attempt now that cannot bring the
 * give-up forward. A callee that is down for good costs the action one target
 * per four minutes.
 */
export const BULK_GIVE_UP_MS = 240_000;

/** Shortest wait before the tick after a transient fault (see `BULK_GIVE_UP_MS`). */
export const BULK_RETRY_WAIT_MIN_MS = 1_000;

/** Longest wait before the tick after a transient fault (see `BULK_GIVE_UP_MS`). */
export const BULK_RETRY_WAIT_MAX_MS = 60_000;

/**
 * The target a bulk action is waiting on: its call failed with a transient
 * error on the last tick, as it had on every tick since `since`. It is the
 * lowest pending member whose call failed, so the action cannot get past it
 * without either the call going through or the target being given up on.
 */
export interface BulkRetrying {
  /** The target's run. */
  runId: RunId;
  /** When its call first failed, in this run of failures, as epoch ms. */
  since: number;
  /** The error its last call failed with. */
  error: { name: string; message: string };
}

/**
 * Run ids a single `POST /api/bulk` body may carry. This bounds request
 * parsing and nothing else: an action has no size limit, a filter action has
 * no bound at all, and a caller with more ids than this posts several actions.
 */
export const BULK_MAX_SELECTION = 10_000;

/** Member rows one page returns when the caller names no limit. */
export const BULK_MEMBER_PAGE = 100;

/** Ceiling on a caller-supplied member page size. */
export const BULK_MEMBER_PAGE_MAX = 1_000;

/** Directory rows one listing returns when the caller names no limit. */
export const BULK_LIST_LIMIT = 100;

/** Ceiling on a caller-supplied listing size. */
export const BULK_LIST_LIMIT_MAX = 500;

/**
 * Rows the environment's bulk directory keeps. Past this, registering drops
 * the oldest, so the listing is the newest actions rather than all of them.
 * Nothing on the acting path reads the directory, so a dropped row costs a
 * line in a listing and nothing else.
 */
export const BULK_DIRECTORY_CAP = 2_000;

/**
 * Window a filter action sweeps when the filter names no time bounds. The
 * resolved bounds are recorded on the action, so the record always says what
 * it actually swept.
 */
export const BULK_DEFAULT_WINDOW_MS = 86_400_000;

/**
 * Slack added past `until` when the filter names no upper bound, so runs whose
 * object sits on a virtual clock ahead of ours are still swept. The runs list
 * widens its own window the same way.
 */
export const BULK_CLOCK_SLACK_MS = 3_600_000;

/** What a bulk action does to each run it resolved. */
export type BulkKind = "replay" | "cancel";

/**
 * Where the action's targets came from. A `selection` names its run ids up
 * front and starts acting immediately; a `filter` resolves its targets from
 * the index and pauses for a human before it acts.
 */
export type BulkSource = "selection" | "filter";

/**
 * Lifecycle of one action.
 *
 * `resolving` walks the index building a stable member snapshot,
 * `awaiting-confirmation` holds the true matched count and waits for a human,
 * `acting` drains the members, `completed` has an outcome for every member,
 * and `aborted` stopped early. Selection actions never pass through the first
 * two: their members exist at creation, so they open in `acting`.
 */
export type BulkStatus =
  | "resolving"
  | "awaiting-confirmation"
  | "acting"
  | "completed"
  | "aborted";

/** Lifecycle of one member row. `pending` is a target not acted on yet. */
export type BulkMemberState = "pending" | "done" | "skipped" | "failed";

/** What happened to one member. */
export type BulkOutcome = "done" | "skipped" | "failed";

/**
 * Why a member was skipped rather than acted on. Skipping is not failure: a
 * cancel of a run that already finished did what was asked of it, and a run id
 * with no object behind it cannot be acted on at all.
 *
 * `already-terminal` is a cancel of a run that had already settled,
 * `run-not-found` a run id no object holds (never started, vacuumed, or simply
 * wrong), and `aborted` a member the action never reached because a human
 * stopped it.
 */
export type BulkSkipReason = "already-terminal" | "run-not-found" | "aborted";

/**
 * Extra colour on a member that succeeded, for the one case where "done" is
 * true but not yet visible.
 *
 * `canceled-before-start` is a cancel that reached a run id no object had
 * started yet. The action plants a cancellation record on the run object, the
 * way the single-run cancel route does, and the first dispatch of that run
 * turns the record into a canceled run without executing the task. The target
 * is done because the cancel is committed and cannot be missed, but the run
 * does not read as canceled until its queue reaches it.
 *
 * The same detail covers a run id that never existed, a typo included. The
 * record is planted, nothing will ever redeem it, and it expires on its own.
 * An operator who wants to tell those apart reads the run, not this field.
 */
export type BulkDoneDetail = "canceled-before-start";

/**
 * The runs a filter action sweeps. It is the serializable half of `RunsQuery`:
 * the environment comes from the action's own object and there is no limit,
 * because a filter action takes every run that matches.
 *
 * `since` and `until` are inclusive `listedAt` bounds in epoch milliseconds.
 * Omitting them sweeps the last `BULK_DEFAULT_WINDOW_MS`, and whatever bounds
 * the action resolved are recorded on the record.
 */
export interface BulkFilter {
  since?: number;
  until?: number;
  status?: RunStatus;
  taskId?: string;
  rootOnly?: boolean;
  concurrencyKey?: string;
  scheduleKey?: string;
  batchKey?: BatchId;
  /** Only runs a pass recorded replay drift on. */
  drifted?: boolean;
  /** Only runs whose most recent pass ran on this code version. */
  codeVersion?: string;
}

/** One bulk action as its object reports it. */
export interface BulkRecord {
  bulkId: BulkId;
  kind: BulkKind;
  /** Name a caller supplied. Absent when the action was started without one. */
  name?: string;
  /** `name`, or a generated label such as `Replay 3,241 runs`. */
  displayName: string;
  source: BulkSource;
  /** The filter a filter action resolved from. Absent for a selection. */
  filter?: BulkFilter;
  status: BulkStatus;
  /**
   * Members resolved so far. Final and stable once the action leaves
   * `resolving`, which is what makes the progress denominator trustworthy.
   */
  matched: number;
  done: number;
  skipped: number;
  failed: number;
  /** Members with no outcome yet: `matched - done - skipped - failed`. */
  pending: number;
  /** Inclusive `listedAt` bounds this action swept. Absent for a selection. */
  resolvedSince?: number;
  resolvedUntil?: number;
  createdAt: number;
  updatedAt: number;
  /** First time the action reached `completed` or `aborted`. */
  finishedAt?: number;
  /**
   * The target the action is waiting on while a callee fails transiently, and
   * since when. Absent when nothing is blocking it. While it is set the
   * action is backing off, not stuck: its alarm is armed for the next attempt
   * (see `BULK_GIVE_UP_MS`).
   */
  retrying?: BulkRetrying;
}

/** One target and what the action did to it. */
export interface BulkMemberRow {
  /** Position in the action from zero, in the order the targets were resolved. */
  ordinal: number;
  runId: RunId;
  /** Task of the target run, once the action has read it. */
  taskId?: string;
  state: BulkMemberState;
  outcome?: BulkOutcome;
  /** Machine-readable reason for a skip. */
  reason?: BulkSkipReason;
  /** Machine-readable colour on a member that succeeded. */
  detail?: BulkDoneDetail;
  /** Serialized error of a member that failed after retries. */
  error?: { name: string; message: string };
  /** Run a replay created for this target. */
  createdRunId?: RunId;
  updatedAt: number;
}

/** One page of member rows in ordinal order. */
export interface BulkMemberPage {
  members: BulkMemberRow[];
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/** Paging arguments accepted by every member reader. */
export interface BulkMemberQuery {
  /** Ordinal to resume from. Omit for the first page. */
  cursor?: number;
  /** Rows to return. Defaults to 100 and is capped at 1,000. */
  limit?: number;
}

/** One action as the environment's directory lists it. */
export interface BulkDirectoryRow {
  bulkId: BulkId;
  kind: BulkKind;
  name?: string;
  displayName: string;
  status: BulkStatus;
  matched: number;
  done: number;
  skipped: number;
  failed: number;
  createdAt: number;
  updatedAt: number;
}

/** What starting a bulk action reports, before any target has been touched. */
export interface BulkStartResult {
  bulkId: BulkId;
}

/** One action's record with a page of its members. */
export interface BulkDetail {
  bulk: BulkRecord;
  members: BulkMemberRow[];
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/**
 * Label for an action whose caller supplied no name. The count is included
 * only once it is final, so an action still resolving reads as "Replay runs"
 * rather than claiming a total it has not finished counting.
 */
export function bulkDisplayName(kind: BulkKind, matched?: number, name?: string): string {
  if (name !== undefined && name !== "") return name;
  const verb = kind === "replay" ? "Replay" : "Cancel";
  if (matched === undefined) return `${verb} runs`;
  return `${verb} ${matched.toLocaleString("en-US")} ${matched === 1 ? "run" : "runs"}`;
}

/**
 * Label for one action, applying the rule that a count is shown only once it
 * is final. Both the action's own record and its directory row read it through
 * here, so a listing and a detail view never disagree about what to call it.
 */
export function bulkLabel(row: {
  kind: BulkKind;
  name?: string;
  status: BulkStatus;
  matched: number;
}): string {
  return bulkDisplayName(row.kind, row.status === "resolving" ? undefined : row.matched, row.name);
}

/** Normalize a caller-supplied member page size. */
export function bulkMemberLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return BULK_MEMBER_PAGE;
  return Math.min(Math.max(1, Math.floor(limit)), BULK_MEMBER_PAGE_MAX);
}

/** Normalize a caller-supplied directory listing size. */
export function bulkListLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return BULK_LIST_LIMIT;
  return Math.min(Math.max(1, Math.floor(limit)), BULK_LIST_LIMIT_MAX);
}
