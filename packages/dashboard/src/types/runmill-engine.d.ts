/**
 * Dashboard-only type stubs for `@runmill/engine`. Resolving the engine
 * barrel during type checking would load Worker runtime modules into a DOM
 * program. Vite uses the real package at build time.
 *
 * Keep these types in sync with:
 *   packages/engine/src/id.ts             (RunId, WaitpointId, BatchId)
 *   packages/engine/src/replay/types.ts   (MemoEntry, StepKind)
 *   packages/engine/src/read/index-plane.ts (IndexRow)
 *   packages/engine/src/read/metrics-plane.ts (metrics shapes)
 *  *   packages/engine/src/batch.ts          (batch object shapes)
 *   packages/engine/src/bulk.ts           (bulk action shapes)
 *   packages/engine/src/serialize.ts      (SerializedError)
 *   packages/engine/src/do/model.ts       (RunStatus)
 *   packages/engine/src/do/runmill.ts     (RunSnapshot, LogLine, WaitpointRow)
 *   packages/engine/src/do/trace.ts       (RunTrace and its parts, RunAttemptRecord)
 *   packages/engine/src/version.ts        (CodeVersion, RunCodeVersions, RunVersionChange)
 */
/** Who may do what, lowest first. See packages/engine/src/redact.ts. */
export type Role = "viewer" | "operator" | "admin";

export type RunId = `run_${string}`;
export type WaitpointId = `wpt_${string}`;
export type BatchId = `batch_${string}`;
export type BulkId = `bulk_${string}`;
export declare function isRunId(value: string): value is RunId;
export declare function isWaitpointId(value: string): value is WaitpointId;
export declare function isBatchId(value: string): value is BatchId;
export declare function isBulkId(value: string): value is BulkId;

export type RunStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "canceled"
  | "pending-version";

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export type StepKind = "step" | "sleep" | "token";

export interface MemoEntry {
  key: string;
  id: string;
  kind: StepKind;
  seq: number;
  status: "completed" | "failed" | "pending";
  attempts: number;
  result?: string;
  error?: SerializedError;
  resumeAt?: number;
  tokenId?: string;
  aborted: boolean;
  /** A `once` step's attempt start, kept on an attempt whose outcome is unknown. */
  startedAt?: number;
  /** Which app pass made that start. */
  startId?: string;
  createdAt: number;
  /** Body attempt count when the entry was created. Absent reads as 0. */
  bodyAttempt?: number;
}

/** One task body attempt of a run. Step retries stay inside one attempt. */
export interface RunAttemptRecord {
  /** Attempt number, starting at 1. */
  attempt: number;
  startedAt: number;
  /** Unset while the attempt is running or parked. */
  endedAt?: number;
  /** Error that ended the attempt. Unset for the attempt that finished the run. */
  error?: SerializedError;
}

/** Retry policy with the engine defaults filled in. */
export interface ResolvedRetry {
  maxAttempts: number;
  backoff: "exponential" | "fixed";
  minDelayMs: number;
  maxDelayMs: number;
}

/** Full run state, as `getState()` and `GET /api/runs/:id` return it. */
export interface RunSnapshot {
  id: RunId;
  taskId: string;
  status: RunStatus;
  /** SuperJSON-encoded trigger payload, resolved like `output`. */
  payloadJson: string;
  /** SuperJSON-encoded output (completed only). */
  output?: string;
  error?: SerializedError;
  runAttempts: number;
  steps: MemoEntry[];
  /** SuperJSON-encoded values by key (metadata.set/append). */
  metadata: Record<string, string>;
  tags: string[];
  /** Persisted stream chunks by name, in order (replayed-then-live). */
  streams: Record<string, string[]>;
  /** Run this one replays, set when the run was started by `runs.replay`. */
  replayOf?: RunId;
  /** Fairness lane the run dispatched through, when one was set. */
  concurrencyKey?: string;
  /** Deduplication key the trigger supplied. Internal keys are not reported. */
  idempotencyKey?: string;
  /** Queue the run dispatched through, without its shard suffix. */
  queueName?: string;
  /** Retry policy of the deployed task. Absent when the task is gone. */
  retry?: ResolvedRetry;
  /** Run that triggered this one. Absent for a root run. */
  parentRunId?: RunId;
  /** Top of the parent chain. A root run reports itself. */
  rootRunId?: RunId;
  /** Batch trigger that started this run. Absent when none did. */
  batchId?: BatchId;
  /** Trigger time: when the queue accepted the item. */
  createdAt: number;
  /** Queue admission, ahead of the first replay pass. */
  dequeuedAt?: number;
  /** First replay pass. Unset for a run that never executed. */
  startedAt?: number;
  /** First time the run reached a terminal status. */
  finishedAt?: number;
  /** One record per task body attempt, oldest first. */
  attempts: RunAttemptRecord[];
  /** Code the run's passes ran on. Absent when no pass reported a version. */
  version?: RunCodeVersions;
  /** Replay drift findings, oldest first. Absent for a run with none. */
  drift?: RunDriftRecord[];
  /** Where a `pending-version` run stands. Absent for every other status. */
  pendingVersion?: RunPendingVersionInfo;
  /** Passes that ended without settling, oldest first. Absent for a run with none. */
  interrupted?: RunInterruptedPass[];
  /** The lowest role that sees this run's data, stamped when it was created. */
  dataRole?: Role;
  /**
   * Set when the signed-in role is below the run's `dataRole`: the fields the
   * server withheld (`payload`, `output`, `error.message`, `metadata`, ...),
   * which are absent here. See packages/engine/src/redact.ts.
   */
  redacted?: string[];
  /** For a redacted run: the metadata keys, without values. */
  metadataKeys?: string[];
  /** For a redacted run: how many chunks each stream holds. */
  streamChunks?: Record<string, number>;
}

/** Where a `pending-version` run stands. */
export interface RunPendingVersionInfo {
  /** When the run first found its task missing, in epoch milliseconds. */
  since: number;
}

/** Which deployed code a pass ran on: the Worker's version, or an app's deployment. */
export interface CodeVersion {
  id: string;
  tag?: string;
  source: "worker" | "app";
  app?: string;
}

/** One point where a run's code changed between passes. */
export interface RunVersionChange {
  /** First pass that ran on this code. */
  pass: number;
  at: number;
  /** Absent when that pass reported no version. */
  version?: CodeVersion;
}

export interface RunCodeVersions {
  /** Version of the first pass. Absent when it reported none. */
  started?: CodeVersion;
  /** Version of the most recent pass. Absent when it reported none. */
  latest?: CodeVersion;
  history: RunVersionChange[];
}

export type ReplayDriftKind = "reordered" | "missing";

/** One drift finding: evidence the task's code changed shape under the run. */
export interface RunDriftRecord {
  kind: ReplayDriftKind;
  stepIds: string[];
  count: number;
  /** Pass that first saw it. */
  pass: number;
  /** Latest pass that saw it again. */
  lastPass: number;
  at: number;
  version?: CodeVersion;
  previousVersion?: CodeVersion;
}

export interface IndexRow {
  runId: RunId;
  taskId: string;
  status: RunStatus;
  queue?: string;
  errorName?: string;
  createdAt: number;
  /** When the run first entered the listing; the order of a listing. */
  listedAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Run that triggered this one. Absent for a root run. */
  parentRunId?: RunId;
  /** Fairness lane the run dispatched through. */
  concurrencyKey?: string;
  /** Schedule that produced the run, by schedule id. */
  scheduleKey?: string;
  /** Batch that started the run. Absent for a run no batch started. */
  batchKey?: BatchId;
  /** Tags the run carries. Absent for an untagged run. */
  tags?: string[];
  /** Task body attempts opened, counting one in flight. */
  attempts?: number;
  /** True once a pass recorded replay drift. Absent otherwise. */
  drifted?: boolean;
  /** Code version of the most recent pass. Absent when none was reported. */
  codeVersion?: string;
  /** Tag of that version. Absent when the deploy set none. */
  codeTag?: string;
}

export type MetricsRange = "6h" | "12h" | "24h";

export interface RunsSeriesPoint {
  at: number;
  counts: Record<RunStatus, number>;
  total: number;
}

export interface TaskDurationStats {
  taskId: string;
  runs: number;
  sampled: number;
  p50?: number;
  p95?: number;
}

export interface RunsMetrics {
  range: MetricsRange;
  since: number;
  until: number;
  bucketMs: number;
  series: RunsSeriesPoint[];
  totals: Record<RunStatus, number>;
  tasks: TaskDurationStats[];
  sampleCap: number;
  truncated: boolean;
}

export interface QueueDepthPoint {
  at: number;
  pending: number;
  executing: number;
}

export interface QueueDepthSeries {
  name: string;
  shards: number;
  points: QueueDepthPoint[];
}

export interface QueuesMetrics {
  range: MetricsRange;
  since: number;
  until: number;
  bucketMs: number;
  queues: QueueDepthSeries[];
}

/**
 * Where one batch stands, as a single word a listing can show. `creating`
 * covers streaming members in and enqueueing their child runs, `running` is
 * every member created with some still live, `settled` is every member
 * finished, and `canceled` is a batch whose parent was canceled.
 */
export type BatchDirectoryStatus = "creating" | "running" | "settled" | "canceled";

/**
 * One batch as the environment's directory lists it, which is what
 * `GET /api/batches` returns. The counters are as of the batch's last status
 * change rather than its last member: a batch still creating children shows
 * what it held when it was sealed, and the detail read is what is live.
 */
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
  /** Distinct member task ids, alphabetical, capped by the engine's sample. */
  tasks: string[];
  /** True when the batch runs more distinct tasks than `tasks` names. */
  moreTasks: boolean;
  createdAt: number;
  updatedAt: number;
  /** First time every member had settled. */
  settledAt?: number;
}

/** Live state of one batch object, as `GET /api/batches/:id` reports it. */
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
  /** True once the waiting parent took the completion, or there is none. */
  notified: boolean;
  /** Attempts made so far at completing the parent's waitpoint. */
  notifyAttempts: number;
  /** True while a parent cancellation is unwinding the batch. */
  canceling: boolean;
  createdAt: number;
  updatedAt: number;
  /** First time every member had settled. */
  settledAt?: number;
  /** Distinct member task ids, alphabetical, capped by the engine's sample. */
  tasks: string[];
  /** True when the batch runs more distinct tasks than `tasks` names. */
  moreTasks: boolean;
}

/** One member's outcome as the batch object stores it, output still encoded. */
export interface BatchOutcomeRow {
  /** Position in the batch from zero, in the order the members came in. */
  ordinal: number;
  taskId: string;
  /** Child run. Absent for a member whose run could not be created. */
  runId?: RunId;
  ok: boolean;
  /** SuperJSON-encoded output of a member that completed. */
  outputJson?: string;
  error?: { name: string; message: string };
}

/** One page of stored outcome rows, as `GET /api/batches/:id/outcomes` returns it. */
export interface BatchOutcomePageRaw {
  outcomes: BatchOutcomeRow[];
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/** One member's outcome with its output decoded. */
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

/** What a fire-and-forget batch call reports once the batch is sealed. */
export interface BatchTriggerResult {
  batchId: BatchId;
  total: number;
}

/** What a bulk action does to each run it resolved. */
export type BulkKind = "replay" | "cancel";

/** Where the action's targets came from. */
export type BulkSource = "selection" | "filter";

/** Lifecycle of one bulk action. */
export type BulkStatus =
  | "resolving"
  | "awaiting-confirmation"
  | "acting"
  | "completed"
  | "aborted";

/** Lifecycle of one target row. `pending` is a target not acted on yet. */
export type BulkMemberState = "pending" | "done" | "skipped" | "failed";

/** What happened to one target. */
export type BulkOutcome = "done" | "skipped" | "failed";

/** Why a target was skipped rather than acted on. */
export type BulkSkipReason = "already-terminal" | "run-not-found" | "aborted";

/**
 * Colour on a member that succeeded. `canceled-before-start` is a cancel that
 * reached a run id no object had started yet: the record is planted and the
 * first dispatch honours it, so the target is done even though the run does not
 * read as canceled until its queue gets there.
 */
export type BulkDoneDetail = "canceled-before-start";

/** The runs a filter action sweeps: the serializable half of a runs query. */
export interface BulkFilter {
  since?: number;
  until?: number;
  status?: RunStatus;
  taskId?: string;
  rootOnly?: boolean;
  concurrencyKey?: string;
  scheduleKey?: string;
  batchKey?: BatchId;
  drifted?: boolean;
  codeVersion?: string;
}

/** One bulk action as its object reports it. */
export interface BulkRecord {
  bulkId: BulkId;
  kind: BulkKind;
  name?: string;
  /** `name`, or a generated label such as `Replay 3,241 runs`. */
  displayName: string;
  source: BulkSource;
  filter?: BulkFilter;
  status: BulkStatus;
  /** Final and stable once the action leaves `resolving`. */
  matched: number;
  done: number;
  skipped: number;
  failed: number;
  pending: number;
  resolvedSince?: number;
  resolvedUntil?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  /** The target the action is waiting on while its call fails transiently. */
  retrying?: BulkRetrying;
}

/** The target a bulk action is waiting on, since when, and its last error. */
export interface BulkRetrying {
  runId: RunId;
  since: number;
  error: { name: string; message: string };
}

/** One target and what the action did to it. */
export interface BulkMemberRow {
  ordinal: number;
  runId: RunId;
  taskId?: string;
  state: BulkMemberState;
  outcome?: BulkOutcome;
  reason?: BulkSkipReason;
  detail?: BulkDoneDetail;
  error?: { name: string; message: string };
  /** Run a replay created for this target. */
  createdRunId?: RunId;
  updatedAt: number;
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

/** One action's record with a page of its targets. */
export interface BulkDetail {
  bulk: BulkRecord;
  members: BulkMemberRow[];
  /** Pass as the next `cursor`. Absent on the last page. */
  cursor?: number;
}

/**
 * Where an environment destroy is. The order is the order the phases run in,
 * and it is what keeps a queue from re-dispatching a half-deleted run.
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

/** Lifecycle of one destroy. */
export type DestroyStatus = "running" | "completed" | "failed";

/** Objects wiped so far, by kind. */
export interface DestroyCounts {
  runs: number;
  queues: number;
  schedules: number;
  tags: number;
  tokens: number;
  indexBuckets: number;
  batches: number;
  bulks: number;
}

/** One destroy as its object reports it. */
export interface DestroyProgress {
  environment: string;
  destroyId: string;
  status: DestroyStatus;
  phase: DestroyPhase;
  /** Run ids the index walk has named so far. */
  matched: number;
  destroyed: DestroyCounts;
  since: number;
  until: number;
  /** Where the walk will resume. Absent once it is done. */
  cursor?: string;
  ticks: number;
  error?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/** What starting a destroy reports, before any object has been touched. */
export interface DestroyHandle {
  environment: string;
  destroyId: string;
  status: DestroyStatus;
  /** False when this call joined a walk already running. */
  started: boolean;
}

/** What starting a bulk action reports, before any target has been touched. */
export interface BulkStartResult {
  bulkId: BulkId;
}

export interface LogLine {
  seq: number;
  pass: number;
  level: string;
  message: string;
  data?: string;
  at: number;
}

export type TraceSpanKind =
  | "queue"
  | "attempt"
  | "retry-gap"
  | "dispatch"
  | "interrupted"
  | "step"
  | "wait"
  | "child";

/** A replay pass that ended without settling. */
export interface RunInterruptedPass {
  pass: number;
  attempt: number;
  /** When the pass opened. */
  startedAt: number;
  /** When it was first found cut off: by a read, the next pass opening, or the write that ended the run. */
  foundAt: number;
}

export type TraceSpanStatus = "running" | "waiting" | "completed" | "failed" | "canceled";

export interface TraceSpan {
  id: string;
  parentId?: string;
  kind: TraceSpanKind;
  name: string;
  startedAt: number;
  endedAt?: number;
  attempt?: number;
  status: TraceSpanStatus;
  error?: SerializedError;
  resultJson?: string;
  childRunId?: RunId;
  meta?: Record<string, string | number | boolean>;
}

export interface RunTraceHeader {
  id: RunId;
  taskId: string;
  status: RunStatus;
  createdAt: number;
  dequeuedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  /** App that serves the task, when one does. */
  app?: string;
  dataRole?: Role;
}

/** Latest pass of a task an app serves. See packages/engine/src/protocol.ts. */
export type RunSessionState = "dispatching" | "queued" | "attached" | "ended" | "lost" | "failed";
export interface RunSessionInfo {
  pass: number;
  attempt: number;
  app: string;
  appUrl: string;
  deploymentId?: string;
  region?: string;
  /** Connected runner instance that took the pass, when one did. */
  instance?: string;
  state: RunSessionState;
  dispatchedAt: number;
  attachedAt?: number;
  lastSeenAt: number;
  endedAt?: number;
  error?: string;
}

export interface RunChildRef {
  runId: RunId;
  taskId: string;
  createdAt: number;
  waited: boolean;
  status?: RunStatus;
}

/** What a token in the environment's waitpoint directory is doing. */
export type WaitpointState = "outstanding" | "buffered";

/** One waitpoint token as the directory recorded it. */
export interface WaitpointRow {
  tokenId: string;
  /** Run that minted or parked on the token. Absent while neither has happened. */
  runId?: RunId;
  taskId?: string;
  state: WaitpointState;
  createdAt: number;
  /** When the parked run's wait times out. Absent for a wait with no timeout. */
  timeoutAt?: number;
  updatedAt: number;
}

export interface RunTrace {
  run: RunTraceHeader;
  spans: TraceSpan[];
  logs: LogLine[];
  children: RunChildRef[];
  /** True when the span cap dropped the run's oldest span rows. */
  truncated: boolean;
  /** Where the run's code changed between passes, oldest first. */
  versions: RunVersionChange[];
  /** Set for a redacted trace: what was withheld, and how many log lines there were. */
  redacted?: string[];
  logCount?: number;
}
