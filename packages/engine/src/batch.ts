/**
 * A batch is the set of runs one call created together, with an object of its
 * own: the caller streams member specs to
 * `${env}:batch:<batchId>`, seals it, and the batch object creates the children
 * from its own alarm loop and collects their outcomes.
 *
 * These types are the wire shapes shared by the batch object, the replay
 * executor, the SDK, and the HTTP handler. They live in their own module so
 * `replay/types.ts` and `do/runmill.ts` can both name them without forming an
 * import cycle.
 */
import type { BatchId, RunId } from "./id";
import type { Role } from "./redact";

/**
 * Members one append RPC carries. The number is the only enforced batch limit:
 * there is no cap on how many members a batch may hold, and the SDK chunks
 * larger calls into several appends so a caller never sees this number.
 */
export const BATCH_APPEND_CHUNK = 1_000;

/**
 * Members the batch object enqueues per alarm tick. The loop re-arms while
 * members remain, so batch size costs ticks rather than one long call.
 */
export const BATCH_CREATE_CHUNK = 100;

/** Outcome rows one page returns when the caller names no limit. */
export const BATCH_OUTCOME_PAGE = 100;

/** Ceiling on a caller-supplied outcome page size. */
export const BATCH_OUTCOME_PAGE_MAX = 1_000;

/** Directory rows one listing returns when the caller names no limit. */
export const DEFAULT_BATCH_LIST_LIMIT = 100;

/** Ceiling on a caller-supplied listing size. */
export const MAX_BATCH_LIST_LIMIT = 500;

/**
 * Rows the environment's batch directory keeps. Past this, registering drops
 * the oldest, so the listing is the newest batches rather than all of them.
 * Nothing on the creation or settlement path reads the directory, so a dropped
 * row costs a line in a listing and nothing else.
 */
export const BATCH_DIRECTORY_CAP = 2_000;

/**
 * Lifecycle of one member row.
 *
 * `pending-create` is a member the batch object has not enqueued yet,
 * `created` one whose child run exists, `settled` one whose child reached a
 * terminal state, and `failed-create` one whose enqueue failed permanently.
 * A `failed-create` member counts as failed and never stalls its siblings.
 */
export type BatchMemberState = "pending-create" | "created" | "settled" | "failed-create";

/** Trigger options one member may carry, mirroring the single-run trigger. */
export interface BatchMemberOptions {
  /** Labels used for filtering and subscriptions. */
  tags?: string[];
  /** Milliseconds before the member may start. */
  delay?: number;
  /** Virtual time shift. Higher values dispatch sooner. */
  priority?: number;
  /** Fairness lane on the member's queue. */
  concurrencyKey?: string;
  /**
   * Who started the batch through a request, as `StoredInitiator` text,
   * which the member's run keeps as its `initiator`: bytes on the member's
   * row, never a row of its own.
   */
  initiator?: string;
}

/** One member as the caller streams it to the batch object. */
export interface BatchMemberSpec {
  taskId: string;
  /**
   * SuperJSON-encoded payload. A member payload is bounded exactly like a
   * trigger payload, because the child run stores it as its own.
   */
  payload: string;
  options?: BatchMemberOptions;
}

/** Live state of one batch, as its object reports it. */
export interface BatchProgress {
  batchId: BatchId;
  /** Run that made the batch call. Absent for a batch started outside a run. */
  parentRunId?: RunId;
  /** True once the caller finished streaming members. */
  sealed: boolean;
  /** Members appended so far. Equal to `total` once sealed. */
  appended: number;
  /** Final member count. Absent until the batch is sealed. */
  total?: number;
  /** Members whose child run has been enqueued. */
  created: number;
  /** Members that reached an outcome: `succeeded + failed + canceled`. */
  settled: number;
  succeeded: number;
  failed: number;
  canceled: number;
  /** True once the batch is sealed and every member has settled. */
  done: boolean;
  /**
   * True once the waiting parent has taken the completion, or once the batch
   * has established that there is nobody to wake. A batch that is `done` but
   * not `notified` is still retrying the parent's waitpoint.
   */
  notified: boolean;
  /** Attempts made so far at completing the parent's waitpoint. */
  notifyAttempts: number;
  /** True while a parent cancellation is unwinding the batch. */
  canceling: boolean;
  createdAt: number;
  updatedAt: number;
  /** First time every member had settled. */
  settledAt?: number;
  /** Distinct member task ids, alphabetical, at most `BATCH_TASK_SAMPLE`. */
  tasks: string[];
  /** True when the batch runs more distinct tasks than `tasks` names. */
  moreTasks: boolean;
}

/**
 * What a batch call reports once every member settled. The counts are the
 * whole summary: the outcomes themselves are paged, because a batch has no
 * size limit and a settled batch is immutable, so reading a page is safe on
 * every replay pass without memoizing it.
 */
export interface BatchTotals {
  /** Batch the members belong to. */
  batchId: BatchId;
  total: number;
  succeeded: number;
  failed: number;
  canceled: number;
}

/** One member's outcome as the batch object stores it. */
export interface BatchOutcomeRow {
  /** Position in the batch from zero, matching the order the members came in. */
  ordinal: number;
  taskId: string;
  /** Child run. Absent for a member whose run could not be created. */
  runId?: RunId;
  ok: boolean;
  /** SuperJSON-encoded output of a member that completed. */
  outputJson?: string;
  error?: { name: string; message: string };
  /**
   * The member run's `dataRole` stamp, written with its outcome. Absent on a
   * row written before stamps, which goes by its task's current setting.
   */
  dataRole?: Role;
}

/** One page of stored outcome rows, as the batch object returns it. */
export interface BatchOutcomePageRaw {
  outcomes: BatchOutcomeRow[];
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/** One member's outcome with its output decoded, as a caller reads it. */
export type BatchMemberOutcome<O = unknown> = {
  ordinal: number;
  taskId: string;
  runId?: RunId;
} & ({ ok: true; output: O } | { ok: false; error: { name: string; message: string } });

/** One page of decoded outcomes. */
export interface BatchOutcomePage<O = unknown> {
  outcomes: Array<BatchMemberOutcome<O>>;
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/** Paging arguments accepted by every outcomes reader. */
export interface BatchOutcomeQuery {
  /** Ordinal to resume from. Omit for the first page. */
  cursor?: number;
  /** Rows to return. Defaults to 100 and is capped at 1,000. */
  limit?: number;
}

/**
 * A settled batch plus its paged outcomes. `outcomes` reads the batch object
 * directly rather than through the memo: a settled batch never changes, so
 * every replay pass reads the same rows.
 */
export interface BatchRunResult<O = unknown> extends BatchTotals {
  outcomes(query?: BatchOutcomeQuery): Promise<BatchOutcomePage<O>>;
}

/** What a fire-and-forget batch call reports as soon as the batch is sealed. */
export interface BatchTriggerResult {
  batchId: BatchId;
  total: number;
}

/**
 * Where one batch stands, as a single word a listing can show.
 *
 * `creating` covers both halves of getting started, streaming members in and
 * enqueueing their child runs; `running` is every member created and some still
 * live; `settled` is every member finished; `canceled` is a batch whose parent
 * was canceled, which settles like any other but did not run to completion.
 */
export type BatchDirectoryStatus = "creating" | "running" | "settled" | "canceled";

/** One batch as the environment's directory lists it. */
export interface BatchDirectoryRow {
  batchId: BatchId;
  /** Run that made the batch call. Absent for a batch started outside a run. */
  parentRunId?: RunId;
  status: BatchDirectoryStatus;
  /** Members the batch holds. Final once the batch is sealed. */
  total: number;
  /** Members whose child run has been enqueued. */
  created: number;
  /** Members that reached an outcome: `succeeded + failed + canceled`. */
  settled: number;
  succeeded: number;
  failed: number;
  canceled: number;
  /** Distinct member task ids, alphabetical, at most `BATCH_TASK_SAMPLE`. */
  tasks: string[];
  /** True when the batch runs more distinct tasks than `tasks` names. */
  moreTasks: boolean;
  createdAt: number;
  updatedAt: number;
  /** First time every member had settled. */
  settledAt?: number;
}

/**
 * Reduce live progress to the one word a listing shows. Both the batch object
 * and anything deriving a headline from progress read it through here, so a
 * listing and a detail view never disagree about what a batch is doing.
 */
export function batchDirectoryStatus(progress: {
  sealed: boolean;
  total?: number;
  created: number;
  done: boolean;
  canceling: boolean;
}): BatchDirectoryStatus {
  if (progress.done) return progress.canceling ? "canceled" : "settled";
  if (!progress.sealed) return "creating";
  return progress.created >= (progress.total ?? 0) ? "running" : "creating";
}

/** One directory row derived from one batch's live progress. */
export function batchDirectoryRow(progress: BatchProgress): BatchDirectoryRow {
  return {
    batchId: progress.batchId,
    parentRunId: progress.parentRunId,
    status: batchDirectoryStatus(progress),
    total: progress.total ?? progress.appended,
    created: progress.created,
    settled: progress.settled,
    succeeded: progress.succeeded,
    failed: progress.failed,
    canceled: progress.canceled,
    tasks: progress.tasks,
    moreTasks: progress.moreTasks,
    createdAt: progress.createdAt,
    updatedAt: progress.updatedAt,
    settledAt: progress.settledAt,
  };
}

/** Normalize a caller-supplied outcome page size. */
export function batchOutcomeLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return BATCH_OUTCOME_PAGE;
  return Math.min(Math.max(1, Math.floor(limit)), BATCH_OUTCOME_PAGE_MAX);
}

/** Normalize a caller-supplied directory listing size. */
export function batchListLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_BATCH_LIST_LIMIT;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_BATCH_LIST_LIMIT);
}

/** Decode one stored outcome row into the shape a caller reads. */
export function decodeBatchOutcome<O>(
  row: BatchOutcomeRow,
  parse: (json: string) => unknown
): BatchMemberOutcome<O> {
  const head = { ordinal: row.ordinal, taskId: row.taskId, runId: row.runId };
  if (row.ok) {
    return {
      ...head,
      ok: true,
      output: (row.outputJson === undefined ? undefined : parse(row.outputJson)) as O,
    };
  }
  return {
    ...head,
    ok: false,
    error: row.error ?? { name: "Error", message: "member failed" },
  };
}
