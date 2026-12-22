import { DurableObject } from "cloudflare:workers";
import superjson from "superjson";
import {
  alertGroupKey,
  alertOccurrenceKey,
  validateAlertRules,
  type AlertActivityRow,
  type AlertChannel,
  type AlertDelivery,
  type AlertEvent,
  type AlertGroupRow,
  type AlertsConfig,
} from "../alerts";
import { parseDuration, type DurationInput } from "../duration";
import {
  EngineError,
  EngineFormatError,
  FORMAT_REFUSAL_CODE,
  PayloadTooLargeError,
  REPLAY_PAYLOAD_UNAVAILABLE_CODE,
  ReplayPayloadUnavailableError,
} from "../errors";
import { deriveBulkReplayRunId, newRunId, type BatchId, type BulkId, type RunId } from "../id";
import {
  CHILD_KEY_PREFIX,
  ReservedIdempotencyKeyError,
  SCHEDULE_KEY_PREFIX,
  TASK_KEY_PREFIX,
  callerKeyOf,
  childIdemKey,
  reservedKeyPrefix,
  taskIdemKey,
} from "../keys";
import { DEFAULT_RETRY, executeReplay, resolveRetry } from "../replay/executor";
import { unwatchedFetch } from "../replay/outside";
import {
  admitDueWithRows,
  anyDue,
  checkLaneRange,
  countDefaultExecuting,
  countDue,
  countExecuting,
  countLanes,
  countParked,
  countWaiting,
  dispatchSnapshot,
  leaseRun,
  minLease,
  LANE_CHECK_MS,
  LANE_CHECK_MS_PER_ROW,
  defaultRecountMs,
  LANE_CHECK_ROWS,
  LANE_CHECK_STEP_MS,
  laneExecuting,
  laneKey,
  LEASES,
  laneOf,
  waitingWake,
  type Lane,
  HeldLanes,
} from "./admission";
import { itemKeys, itemKeysText, nextSeq } from "./queue-shape";
import { AppBreakers } from "./breaker";
import type {
  MemoEntry,
  MemoStore,
  ReplayDrift,
  ReplayDriftKind,
  ReplayOutcome,
  ResolvedRetry,
  RetryOptions,
  SpanEvent,
  TaskContext,
} from "../replay/types";
import { isStepStart } from "../remote/pass";
import {
  appCodeVersion,
  sameCodeVersion,
  workerCodeVersion,
  type CodeVersion,
  type RunCodeVersions,
  type RunVersionChange,
} from "../version";
import {
  buildTrace,
  MAX_INTERRUPTED_PASSES,
  type RunAttemptRecord,
  type RunChildRef,
  type RunInterruptedPass,
  type RunTrace,
  type SpanRow,
} from "./trace";
import { boundError, serializeError, withoutDetail, type SerializedError } from "../serialize";
import {
  BATCH_TASK_SAMPLE,
  DEFAULT_CONCURRENCY,
  isTerminalStatus,
  MAX_QUEUE_SHARDS,
  PARKED_GRACE_MS,
  QUEUE_DEPTH_SAMPLE_MS,
  RUN_STATUSES,
  WAITPOINT_DIRECTORY_CAP,
  validateRunLabels,
  type RunStatus,
} from "./model";

import { ensureFormat, refuseNewerFormat, ENGINE_FORMAT_VERSION, RUN_FORMAT, type Migration } from "../storage/format";
import { isOverloadedDOError, isRetryableDOError, retryDOCall } from "../retry-call";
import {
  DEFAULT_DATA_ROLE,
  isRole,
  redactRunFrame,
  redactRunSnapshot,
  stricterRole,
  tagRow,
  viewOf,
  type Role,
  type RunView,
  actorsForGrant,
} from "../redact";
import {
  alarmDropped,
  alarmFaultEnvName,
  chaosArmed,
  chaosWrap,
  coupledWriteInjector,
  gaugesArmed,
  noteGauge,
  scaledMs,
  deadAlarmAt,
  directStartIsOff,
  formatRefusalEnv,
  indexDirIsOff,
  defaultLaneRecountOn,
  laneCheckFaultEnvName,
  noteAlarmDropped,
  noteAlarmLive,
  noteDefaultLaneDrift,
  noteQueueEvent,
  runRowCheckOn,
  stepFailureInjector,
  testEnvName,
  testLadder,
  testEnvOverride,
  type CoupledWriteSite,
} from "../test-hooks";
import {
  BATCH_APPEND_CHUNK,
  BATCH_CREATE_CHUNK,
  BATCH_DIRECTORY_CAP,
  batchDirectoryRow,
  batchListLimit,
  MAX_BATCH_LIST_LIMIT,
  batchOutcomeLimit,
  type BatchDirectoryRow,
  type BatchDirectoryStatus,
  type BatchMemberOptions,
  type BatchMemberSpec,
  type BatchMemberState,
  type BatchOutcomePageRaw,
  type BatchOutcomeQuery,
  type BatchOutcomeRow,
  type BatchProgress,
} from "../batch";
import {
  bulkLabel,
  bulkListLimit,
  bulkMemberLimit,
  BULK_ACT_CHUNK,
  BULK_ACT_CONCURRENCY,
  BULK_ACT_MAX,
  BULK_GIVE_UP_MS,
  BULK_RETRY_WAIT_MAX_MS,
  BULK_RETRY_WAIT_MIN_MS,
  BULK_CLOCK_SLACK_MS,
  BULK_DEFAULT_WINDOW_MS,
  BULK_DIRECTORY_CAP,
  BULK_LIST_LIMIT_MAX,
  BULK_RESOLVE_SLICE,
  BULK_SCAN_PAGE,
  BULK_TICK_MS,
  type BulkDirectoryRow,
  type BulkFilter,
  type BulkKind,
  type BulkMemberPage,
  type BulkMemberRow,
  type BulkOutcome,
  type BulkRecord,
  type BulkRetrying,
  type BulkDoneDetail,
  type BulkSkipReason,
  type BulkSource,
  type BulkStatus,
} from "../bulk";
import {
  DESTROY_FAIL_ATTEMPTS,
  DESTROY_FAIL_BACKOFF_MS,
  DESTROY_FANOUT,
  DESTROY_ROWS_PER_CALL,
  DESTROY_SCAN_PAGE,
  DESTROY_TICK_CALLS,
  DESTROY_TICK_MS,
  compareIndexPlace,
  indexWalkPage,
  legacyIndexBounds,
  legacyIndexRange,
  withoutWalked,
  type TimeSpan,
  nextIndexPlace,
  type DestroyHandle,
  type IndexPlace,
  type DestroyPhase,
  type DestroyProgress,
  type DestroyStatus,
} from "../destroy";
import {
  AUTH_PRUNE_MS,
  AUTH_TOUCH_MS,
  CLOUDFLARE_SESSION_GROUP,
  KEY_SESSION_GROUP_PREFIX,
  KEY_TOUCH_MS,
  keySessionGroup,
  type AuthBootstrap,
  type AuthClosureReason,
  type AuthKeyInput,
  type AuthKeyPatch,
  type AuthKeyRecord,
  type AuthRecord,
  type AuthRowInput,
} from "../auth";
import {
  AUDIT_APPEND_MAX,
  AUDIT_DEFAULT_RETENTION_MS,
  AUDIT_FOLD_LOOKBACK,
  AUDIT_FOLD_MS,
  AUDIT_LIST_MAX,
  AUDIT_PRUNE_BATCH,
  AUDIT_PRUNE_MS,
  AUDIT_SCAN_MAX,
  parseStoredInitiator,
  runCancelerOf,
  runInitiatorOf,
  storedInitiatorText,
  type AuditAppendResult,
  type AuditEntry,
  type AuditEntryInput,
  type AuditPage,
  type AuditQuery,
  type RunCanceler,
  type RunInitiator,
} from "../audit";
import {
  alertDOName,
  auditDOName,
  authDOName,
  batchDirDOName,
  batchDOName,
  bulkDirDOName,
  bulkDOName,
  baseQueueName,
  indexDirDOName,
  indexDOName,
  parseDOName,
  queueDOName,
  queueShardKey,
  runDOName,
  scheduleDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  SCHEDULE_DIR_SHARDS,
  tagDOName,
  tokenDirDOName,
  tokenDOName,
  appsDOName,
  poolDOName,
  queueDirDOName,
  type DORole,
  type ParsedDOName,
} from "./naming";
import {
  FRAME_CONTENT_TYPE,
  HEADERS,
  VERCEL_BYPASS_HEADER,
  newTicket,
  protocolSecret,
  readFrames,
  signPayload,
  type AppManifest,
  type AppRecord,
  type AppTaskRoute,
  type PassBegin,
  type PassFrame,
  type RunSessionInfo,
  type RunSessionState,
  type WaitPollResult,
  CONNECT_URL_PREFIX,
  SOCKET_REAUTH_CODE,
  fixedTimeEqual,
  isLiveSessionState,
  type ExecutorMessage,
  type PoolAssignment,
  type PoolMessage,
  type RunnerInstance,
  type RunnerMessage,
} from "../protocol";
import { shardIndexFor } from "../hash";
import { findRunmillNamespace, missingNamespaceMessage } from "../namespace";
import {
  SCHEDULE_DIR_GONE_MS,
  SCHEDULE_LIST_LIMIT_MAX,
  clampLimit,
  dueScheduleTicks,
  validateScheduleIds,
  type DueTicks,
  nextScheduleTick,
  scheduleDirPage,
  scheduleDirPut,
  scheduleDirRemove,
  validateRecurrence,
  type ScheduleDirCursor,
  type ScheduleDirAnswer,
  type ScheduleDirEntry,
  type ScheduleDirRow,
  type ScheduleTick,
} from "./schedule-dir";
import { DO_MIGRATIONS, formatMeta, metaGet, metaSet } from "./schema";
import {
  isDirectoryToken,
  attemptRecord,
  attemptRows,
  keepAttempt,
  keepVersion,
  parseJson,
  SpanLog,
  MemoRows,
  RunMemoStore,
  META_PREFIX,
  RUN_KEY,
  packRun,
  tooLargeToStore,
  unpackRun,
  utf8,
  versionRows,
  type PackedRun,
  type AttemptRow,
  type IndexState,
  type PassSpans,
  type RunInfo,
  type RunInfoKey,
  type TableAccess,
  type VersionRow,
} from "./run-store";
import {
  ROLE_TABLES,
  SCHEDULE_REGISTRY_CODE_INDEX,
  createLayout,
  createTable,
  createStoredObject,
  presentTables,
  readStoredObject,
  writeStoredObject,
  type TableName,
  type StoredObject,
} from "./layout";
import {
  byteLength,
  DEFAULT_SPILL_THRESHOLD,
  MAX_INLINE_BYTES,
  resolvedMemoStore,
  scheduleSpillKey,
  spillBucket,
  spillObjectKey,
  spillPrefix,
  spillRef,
  spillRefString,
  type PayloadSpillOptions,
  type SpillRef,
  type SpillKind,
} from "../storage/spill";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  MAX_LIST_LIMIT,
  validateIndexConfig,
  shardOf,
  type IndexConfig,
  type IndexRow,
  type IndexScanCursor,
} from "../read/index-plane";
import type { PreflightGroup } from "../read/preflight";
// Type only, so the metrics plane can own its merged shape without this module
// and that one forming an import cycle.
import type { IndexMetricsSlice } from "../read/metrics-plane";

export interface TaskDefinition<P = never, Env = unknown> {
  id: string;
  /** Queue this task dispatches through; defaults to a per-task queue. */
  queue?: string;
  retry?: RetryOptions;
  /**
   * How long this task's finished runs are kept, overriding the engine's
   * `retention` for each period it gives. Canceled runs use `completedRuns`.
   * Read when a run settles, from the registry of the code that settles it.
   */
  retention?: TaskRetention;
  /**
   * The lowest role that sees this task's run data (payload, output, step
   * results, errors, logs, metadata, streams). A run is stamped with it when
   * it is created. Defaults to `RunmillOptions.dataRole`.
   */
  dataRole?: Role;
  run: (payload: P, ctx: TaskContext<Env>) => unknown | Promise<unknown>;
}

/**
 * A task's own retention periods (see `TaskDefinition.retention`). Each is at
 * least `MIN_TASK_RETENTION_MS`.
 */
export interface TaskRetention {
  completedRuns?: DurationInput;
  failedRuns?: DurationInput;
}

/**
 * The shortest period a task may keep its runs for: ten minutes. Deletion
 * checks only the deletion time, not whether the run still owes a terminal
 * duty, and a duty that keeps failing is retried on `RUN_RETRY_BACKOFF_MS`,
 * whose top rung is five minutes. A replay repeated after a reset also relies
 * on the run still existing (see `deriveBulkReplayRunId`). Ten minutes keeps a
 * run through two top-rung retries. The engine-wide `retention` has no floor,
 * as before.
 */
const MIN_TASK_RETENTION_MS = 10 * 60_000;

// Registry lookups cannot preserve each task's narrower payload type, so this
// internal map accepts any task definition.
export type TaskRegistry = Record<string, TaskDefinition<any, any>>;

export interface QueueConfig {
  concurrency?: number;
  /**
   * Admission ceiling of `max` runs per sliding window of `per` milliseconds.
   * The window covers the whole queue, not one lane. `per` is
   * already in milliseconds here; the SDK parses duration strings.
   */
  rateLimit?: { max: number; per: number };
  /**
   * Number of queue Durable Objects this queue spreads across. Defaults to 1.
   * `concurrency` and `rateLimit.max` are the totals for the queue; each shard
   * enforces its own share of them.
   */
  shards?: number;
}

/**
 * Refuse a queue configuration whose concurrency is not a whole number of at
 * least 1. A shard divides the limit by its shard count and admits while a
 * lane holds fewer than its share, so zero, a negative number or NaN would
 * hold every lane shut for good, and a fraction would round up to a limit
 * nobody set. The SDK checks the same where a queue is declared; this is
 * the check for every other way a configuration reaches storage, such as an
 * app's manifest or a direct call.
 */
export function checkQueueConfig(queue: string, config: QueueConfig | undefined): void {
  const concurrency = config?.concurrency;
  if (concurrency === undefined) return;
  if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1) {
    throw new EngineError(
      `queue "${queue}": concurrency must be a whole number of at least 1 (got ${typeof concurrency === "number" ? String(concurrency) : JSON.stringify(concurrency)})`
    );
  }
}

export interface RunmillOptions {
  /**
   * The lowest role that sees run data for a task that names no `dataRole`
   * of its own. Default `"operator"`.
   */
  dataRole?: Role;
  /**
   * `false`: `RUNMILL_API_KEY` no longer signs the protocol, so passes are
   * signed with `RUNMILL_SIGNING_KEY` alone (`createRunmill({ auth: { envKey } })`).
   */
  envKey?: boolean;
  /**
   * Durable Object namespace binding. Defaults to `RUNMILL`. When `env` has
   * no such binding, the engine reaches its own class through `ctx.exports`
   * under `className` instead.
   */
  binding?: string;
  /**
   * The name the Worker's entry module exports this class under, which is
   * its key in `ctx.exports`. Defaults to `Runmill` when `binding` is not
   * given either; a `binding` given alone gets no fallback, since the
   * default export may be another Runmill class. Read only when `env` has
   * no `binding`, as in a `cf` project that declares the class in
   * `worker.exports` and binds nothing.
   */
  className?: string;
  queues?: Record<string, QueueConfig>;
  defaultConcurrency?: number;
  index?: IndexConfig;
  /**
   * Re-dispatch an executing run after its lease reaches this age. This
   * recovers runs whose Durable Object resets during execution.
   */
  leaseTimeoutMs?: number;
  /**
   * Name of the Worker's version metadata binding, which a pass reads to
   * record the code it ran on. Defaults to `CF_VERSION_METADATA`. Set it when
   * the Wrangler config already binds version metadata under another name: a
   * Worker can have only one such binding.
   */
  versionBinding?: string;
  /**
   * Retention periods for terminal runs. Completed runs default to 14 days;
   * failed runs default to 60 days. `archiveTo` names an R2 binding that
   * receives a run summary before deletion. Without it, the engine deletes
   * the run without archiving. A run stays listed until it is deleted, and
   * keeps the deletion time it was given when it finished; see the
   * retention guide.
   */
  retention?: {
    completedRuns?: DurationInput;
    failedRuns?: DurationInput;
    archiveTo?: string;
    /**
     * How long an object holds a cancellation record for a run that was never
     * dispatched. Defaults to 30 days, the deduplication window.
     */
    cancelRecords?: DurationInput;
  };
  /**
   * Alert rules and named delivery channels. `run.failed` fires after the run
   * exhausts its retries. `schedule.missed` fires for expired schedule ticks
   * and for schedules the hub's watchdog finds overdue. `queue.depth` fires
   * when a queue's pending depth crosses the rule's threshold. A throttled
   * rule delivers its first matching event immediately and sends later events
   * as one digest when the throttle window closes.
   */
  alerts?: AlertsConfig;
  /**
   * Pacing of an environment destroy. `tickCalls` is how many Durable Object
   * calls one alarm tick may make, counting index reads and object wipes alike.
   * It defaults to 100, chosen to keep a tick well inside the subrequest
   * ceiling; lowering it makes a destroy take more ticks rather than less work.
   * At least 2: a schedule's deactivate and wipe, and an index page's read and
   * the first run it names, have to fit in one tick.
   */
  destroy?: { tickCalls?: number };
  /**
   * Where trigger payloads, run outputs, and step results go when they are
   * larger than `threshold` serialized bytes. `spillTo` names an R2 binding.
   * Without this option, a value above the inline limit fails instead of
   * being stored.
   */
  payloads?: PayloadSpillOptions;
  /**
   * Number of newest log lines a run keeps. Older lines drop as new ones
   * arrive. Defaults to 2,000. Live delivery to subscribers is never capped.
   */
  logs?: { keep?: number };
  /**
   * Number of chunks each stream keeps, counted from the first. Defaults to
   * 10,000. Live delivery to subscribers is never capped.
   */
  streams?: { keep?: number };
  /**
   * Number of newest span rows a run keeps. Older rows drop as new ones
   * arrive, and the trace reports `truncated`. Defaults to 20,000.
   */
  trace?: { keep?: number };
  /**
   * Batch pacing. Neither number caps how many members a batch may hold; both
   * decide how the work is spread out. `appendChunk` is the members one append
   * RPC carries (1,000 by default) and `createChunk` the members one alarm tick
   * enqueues (100 by default). Lowering them is how a test exercises several
   * appends and several drain ticks without thousands of runs.
   */
  batch?: {
    appendChunk?: number;
    createChunk?: number;
    /**
     * First interval, in milliseconds, at which a sealed batch reconciles its
     * outstanding members against their runs (30 seconds by default, doubling
     * to five minutes while passes find nothing). This is the recovery path for
     * member reports that were lost, so it is deliberately slow: being told is
     * the fast path and this only matters when it broke. Lowering it is how a
     * test watches a batch heal on its own alarm instead of being nudged.
     */
    reconcileMs?: number;
    /**
     * Longest interval, in milliseconds, between the pushes a settled batch
     * makes at the parent it still owes a wake (ten minutes by default, reached
     * by doubling from 200ms). The ladder has no attempt limit, so this is the
     * rate at which a batch polls a parent it cannot reach. Lowering it is how
     * a test watches a parent wake on the batch's own alarm once a broken
     * transport heals, rather than waiting out the production ceiling.
     */
    notifyCeilMs?: number;
  };
  /**
   * Bulk action pacing. None of these numbers caps how many runs an action
   * may cover; they decide how the work is spread out. `resolveSlice` is the
   * index bucket-shard targets one resolve tick scans (8 by default),
   * `actChunk` the members one tick cancels or replays (100 by default), and
   * `actConcurrency` how many of those targets the tick has out at once (16
   * by default, see `BULK_ACT_CONCURRENCY`). `actChunk` is at most
   * `BULK_ACT_MAX`, 166, so a tick stays inside the subrequests an invocation
   * may make; `actConcurrency` above `actChunk` acts like `actChunk`.
   * Lowering them is how a test exercises several resolve and drain ticks
   * without thousands of runs.
   */
  bulk?: { resolveSlice?: number; actChunk?: number; actConcurrency?: number };
  /**
   * How passes reach apps that serve task code over HTTP. `fetch` replaces
   * the global one, which is how tests run the app half in the same isolate.
   * `sessionGraceMs` is how long a pass may go without a frame before the
   * engine treats the session as lost and dispatches another pass (30
   * seconds by default; the app sends a keepalive every five).
   */
  apps?: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
    sessionGraceMs?: number;
  };
  /**
   * How a queue shard holding `pending-version` runs checks whether their
   * task is back. Its first check comes `firstCheck` after a task's first
   * run parks there (one minute by default) and the interval doubles up to
   * `maxCheck` (one hour), where it stays for as long as the shard holds
   * such runs. The ladder runs on the queue's clock, so a test steps it with
   * `advanceClock` on the queue rather than waiting it out.
   */
  pendingVersion?: { firstCheck?: DurationInput; maxCheck?: DurationInput };
  /**
   * Dynamic schedules. `minIntervalMs` is the shortest gap between two of a
   * dynamic schedule's ticks that the schedule object accepts (see
   * `validateRecurrence`); unset, it accepts any. It is read on every
   * create and change, not once, so it may be a getter over the instance's
   * live setting. Schedules defined in code are not held to it.
   */
  schedules?: { readonly minIntervalMs?: number };
}

/** Error record stored on a canceled run and sent to a waiting parent. */
const CANCEL_ERROR: SerializedError = { name: "RunCanceled", message: "run canceled" };

export interface RunSnapshot {
  id: RunId;
  taskId: string;
  status: RunStatus;
  /**
   * SuperJSON-encoded trigger payload, resolved like `output`: a spilled
   * payload comes back as its value, never as the stored reference.
   */
  payloadJson: string;
  /** SuperJSON-encoded output (completed only). */
  output?: string;
  error?: SerializedError;
  runAttempts: number;
  steps: MemoEntry[];
  /** SuperJSON-encoded values by key (metadata.set/append). */
  metadata: Record<string, string>;
  /** Tags assigned when the run was triggered. */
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
  /**
   * Retry policy the deployed task declares, with the engine defaults filled
   * in. Absent when this deployment no longer registers the task, because the
   * policy lives on the task rather than on the run.
   */
  retry?: ResolvedRetry;
  /** Run that triggered this one, awaited or not. Absent for a root run. */
  parentRunId?: RunId;
  /**
   * Top of this run's parent chain. A root run reports itself. Absent for a
   * child whose parent stamped no root.
   */
  rootRunId?: RunId;
  /**
   * Batch trigger that started this run. Absent for a run no batch started.
   */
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
  /**
   * Where a `pending-version` run stands while it waits for its task to be
   * deployed again. Absent for every other status.
   */
  pendingVersion?: RunPendingVersionInfo;
  /**
   * Latest app pass of a task an app serves: where it went and whether it is
   * still attached. Absent for a task that runs in the Worker.
   */
  session?: RunSessionInfo;
  /**
   * Which deployed code the run's passes ran on: the Worker version for a task
   * the Worker runs, the app's deployment for a task an app serves. Absent
   * when no pass ever reported a version, which is every run on a Worker
   * without the version metadata binding.
   */
  version?: RunCodeVersions;
  /**
   * Replay drift the run's passes recorded, oldest first: evidence that the
   * task's code changed shape while the run was in flight. Absent for a run
   * with none. Drift never changes how the run executes.
   */
  drift?: RunDriftRecord[];
  /**
   * Passes that ended without settling, oldest first and at most the latest
   * `MAX_INTERRUPTED_PASSES`. Most often the run's object was reset while one
   * ran (a deploy, an eviction, a crash) or the app running it went away; an
   * error in the engine before the settle leaves one too. Absent
   * for a run with none.
   */
  interrupted?: RunInterruptedPass[];
  /**
   * The lowest role that saw this run's data when it was created: its
   * task's `dataRole` then. A reader takes the stricter of it and the task's
   * current setting. Absent for a run created before stamps, and, until its
   * first pass, for a run of a task an app serves.
   */
  dataRole?: Role;
  /**
   * How the run started: a request's principal or grant, a schedule, a
   * parent run, a replay, a batch, a bulk action, or the Worker's own code
   * (design §8.2). A run created before this was recorded reads as what its
   * other start facts say, else `code`.
   */
  initiator?: RunInitiator;
  /** Who canceled the run, when its cancel named someone: a request's actor, or a bulk action. */
  canceledBy?: RunCanceler;
}

/** Where a `pending-version` run stands, as its snapshot reports it. */
export interface RunPendingVersionInfo {
  /**
   * When the run first found its task missing, in epoch milliseconds on the
   * run's clock, which is real time outside tests. Its queue shard checks for
   * the task on its own schedule, so the run has no next check to report.
   */
  since: number;
}

/** One drift finding on a run, as its snapshot reports it. */
export interface RunDriftRecord {
  kind: ReplayDriftKind;
  /** Step ids involved, capped at `MAX_DRIFT_STEP_IDS`. */
  stepIds: string[];
  /** Memo entries involved, which can exceed `stepIds`. */
  count: number;
  /** Replay pass that first saw it. */
  pass: number;
  /** Latest pass that saw it again. Equal to `pass` when only one did. */
  lastPass: number;
  /** When it was first seen. */
  at: number;
  /** Code the pass that first saw it ran on, when that pass reported a version. */
  version?: CodeVersion;
  /**
   * Code the run ran on before its latest version change at or before
   * `pass`, when that was known. A different version names the deploy the
   * finding is attributed to, even when the finding surfaced passes after
   * it. The same version means the run had seen only that version by then:
   * task code that did not replay deterministically.
   */
  previousVersion?: CodeVersion;
}

/** Most drift findings one run keeps. Later ones are dropped, never older ones. */
const MAX_DRIFT_RECORDS = 20;

/**
 * Most version rows one run keeps. The first row is never dropped, because it
 * is what the run started on; past the cap the oldest of the rest are folded
 * into one stretch of unknown code (see `#recordPassVersion`).
 */
const MAX_VERSION_ROWS = 50;

/**
 * The step ids a `run_drift` row holds. A row this engine wrote always
 * parses; one that does not reads as naming no ids rather than failing the
 * snapshot or the pass that consults it.
 */
/** A stored sign-in row, as the hub hands it out. */
function authRecordOf(r: Record<string, SqlStorageValue>): AuthRecord {
  return {
    id: String(r.id),
    kind: String(r.kind) as AuthRecord["kind"],
    principal: String(r.principal),
    group: String(r.grp),
    basis: String(r.basis),
    createdAt: Number(r.created_at),
    lastSeenAt: Number(r.last_seen_at),
    expiresAt: Number(r.expires_at),
    ...(r.idle_until === null || r.idle_until === undefined ? {} : { idleUntil: Number(r.idle_until) }),
    ...(r.user_agent === null || r.user_agent === undefined ? {} : { userAgent: String(r.user_agent) }),
  };
}

/** Whether two queue configurations set the same limits. */
function sameQueueSettings(a: QueueConfig, b: QueueConfig): boolean {
  return (
    a.concurrency === b.concurrency &&
    (a.shards ?? 1) === (b.shards ?? 1) &&
    a.rateLimit?.max === b.rateLimit?.max &&
    a.rateLimit?.per === b.rateLimit?.per
  );
}

/**
 * A stored key, as the hub hands it out: without its hash. `scope` is its
 * `auth_key_scope` row, which a key created before keys below admin lacks.
 * A role that isn't one is read as `viewer`, the least a key can do.
 */
function authKeyOf(r: Record<string, SqlStorageValue>, scope?: Record<string, SqlStorageValue>): AuthKeyRecord {
  const role = String(r.role);
  let apps: readonly string[] | "*" | undefined;
  if (scope?.apps !== null && scope?.apps !== undefined) {
    try {
      const parsed = JSON.parse(String(scope.apps)) as unknown;
      if (parsed === "*") apps = "*";
      else if (Array.isArray(parsed)) apps = parsed.filter((a): a is string => typeof a === "string");
    } catch {
      // A grant that can't be read grants nothing.
    }
  }
  return {
    id: String(r.id),
    name: String(r.name),
    role: isRole(role) ? role : "viewer",
    ...(apps === undefined ? {} : { apps }),
    ...(scope?.expires_at === null || scope?.expires_at === undefined ? {} : { expiresAt: Number(scope.expires_at) }),
    ...(scope?.last_used_at === null || scope?.last_used_at === undefined ? {} : { lastUsedAt: Number(scope.last_used_at) }),
    createdBy: String(r.created_by),
    createdAt: Number(r.created_at),
  };
}

/** A row as an RPC returns it: an `AuthRecord` and nothing more, so no hash leaves the hub. */
function publicAuthRecord(r: AuthRecord & { hash?: string; sessionUntil?: number }): AuthRecord {
  const { hash: _hash, sessionUntil: _until, ...record } = r;
  return record;
}

/** The `id` of a principal the hub stores as JSON, which is all it reads of one. */
function principalIdOf(json: string): string | undefined {
  try {
    const id = (JSON.parse(json) as { id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

function parseStepIds(raw: unknown): string[] {
  try {
    const ids = JSON.parse(String(raw)) as unknown;
    return Array.isArray(ids) ? ids.map(String) : [];
  } catch {
    return [];
  }
}

function versionFromRow(r: Record<string, unknown>): CodeVersion | undefined {
  if (r.version === null || r.version === undefined) return undefined;
  const version: CodeVersion = {
    id: String(r.version),
    source: r.source === "app" ? "app" : "worker",
  };
  if (r.tag !== null && r.tag !== undefined) version.tag = String(r.tag);
  if (r.app !== null && r.app !== undefined) version.app = String(r.app);
  return version;
}

function parseVersionJson(raw: unknown): CodeVersion | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(String(raw)) as CodeVersion;
  } catch {
    return undefined;
  }
}

/**
 * What a destroyed run held outside its own storage. A run cannot reach these
 * objects once its storage is gone, so `destroy()` reports them to the caller
 * that is wiping the whole environment.
 */
export interface RunDestroyResult {
  /** False when the name held no state, which is how an unknown run reads. */
  destroyed: boolean;
  /** Waitpoint ids that have a token directory object. */
  tokenIds: string[];
}

/**
 * What one `cancel()` call did. Callers used to learn this by reading the run
 * first and cancelling second, which cost two round trips and could not see a
 * run that had no object yet at all. The call reports enough on its own that
 * nobody needs the read.
 */
export interface RunCancelResult {
  /**
   * True when this call is what stopped the run, or what planted the
   * cancellation record on a run that had not started. False when the run had
   * already settled, or when the record was already there.
   */
  canceled: boolean;
  /**
   * True when the object held no run. The call left a cancellation record
   * instead, and the first dispatch of that run id turns the record into a
   * canceled run without executing the task. A run id that never existed reads
   * the same way: the record is planted and expires on its own.
   */
  pending: boolean;
  /** Task of the run, when the object held one. */
  taskId?: string;
  /** Status the run held when the call arrived, when the object held one. */
  status?: RunStatus;
  /**
   * The `by` of the cancel that stopped the run or planted the record, when
   * that cancel named one. A caller that names itself tells its own cancel,
   * repeated because the first reply was lost, from someone else's.
   */
  by?: string;
}

/** Task, payload, and routing needed to start the same work again. */
export interface ReplaySource {
  taskId: string;
  /** SuperJSON-encoded payload, stored exactly as the source run received it. */
  payload: string;
  tags: string[];
  queue?: string;
  /** The schedule tick the source run was for, which a replay keeps. */
  scheduleTick?: ScheduleTick;
}

/** What a reader needs to judge a run's data before reading it: see `runHeader()`. */
export interface RunHeader {
  taskId: string;
  /** The `dataRole` stamped on the run when it was created. Absent for a run created before stamps. */
  dataRole?: Role;
  /**
   * The app that served the run's latest pass, from the session row that pass
   * wrote: who an app grant is judged by for this run, whatever app serves
   * its task id now. `null` for a run of an app's task that no pass has
   * reached yet and that hasn't ended (it is still stamped pending); absent
   * for a run no app ever served, such as a Worker task's or an app task's
   * run that ended before any pass.
   */
  servedBy?: string | null;
  /** The top of the run's parent chain, as its children are stamped with it. */
  rootRunId?: RunId;
}

export interface LogLine {
  seq: number;
  pass: number;
  level: string;
  message: string;
  /** SuperJSON-encoded structured data, if provided. */
  data?: string;
  at: number;
}

export interface QueueStats {
  pending: number;
  executing: number;
  parked: number;
  /** Pending items whose score is already due at the queue's virtual now. */
  duePending: number;
  /**
   * Distinct lanes holding a waiting or executing item. Runs without a
   * concurrency key form one lane; a parked item belongs to none.
   */
  lanes: number;
  /** A paused queue accepts enqueues but admits nothing. */
  paused: boolean;
}

/**
 * A queue shard's last count of something, and when it was taken. A count of
 * `n` is taken again once it is `n` milliseconds old, and a count of zero
 * every time it is asked for. See `#paced`.
 */
interface PacedCount {
  /** Real time of the count, or undefined before the first. */
  at?: number;
  n: number;
}

function freshCounts(): Record<"pending" | "executing" | "parked" | "due" | "lanes", PacedCount> {
  return { pending: { n: 0 }, executing: { n: 0 }, parked: { n: 0 }, due: { n: 0 }, lanes: { n: 0 } };
}

/** One depth reading from a single queue shard's ring buffer. */
export interface QueueDepthSample {
  /** Sample bucket start in epoch ms, aligned to `QUEUE_DEPTH_SAMPLE_MS`. */
  at: number;
  /** Highest pending depth this shard reported inside the bucket. */
  pending: number;
  /** Highest executing count this shard reported inside the bucket. */
  executing: number;
}

/**
 * What a waitpoint token in the directory is doing. `outstanding` covers both
 * a minted token nothing has parked on and a run parked on one, which is the
 * primary view: these are the tokens something outside Runmill still owes a
 * completion. `buffered` is a token whose completion arrived before any run
 * parked on it, kept by the token object for a run that registers later.
 */
export type WaitpointState = "outstanding" | "buffered";

/** One waitpoint token as the environment's directory recorded it. */
export interface WaitpointRow {
  tokenId: string;
  /**
   * Run that owns the token: the one that minted it inside a task, or the one
   * parked on it. Absent for a token minted outside a run that nothing has
   * parked on yet.
   */
  runId?: RunId;
  /** Task of that run, carried so a listing needs no run read. */
  taskId?: string;
  state: WaitpointState;
  /** When the token first entered the directory. */
  createdAt: number;
  /**
   * When the parked run's wait times out. Absent for a wait with no timeout,
   * and for a token nothing has parked on yet.
   */
  timeoutAt?: number;
  /** Last registration or state change. */
  updatedAt: number;
}

export interface ScheduleSpec {
  taskId: string;
  queue: string;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  active: boolean;
  /** Interval anchor set when the schedule is configured. */
  anchor: number;
  /**
   * SuperJSON payload enqueued for every dynamic schedule tick. Static
   * schedules leave this unset and receive `{ scheduledAt }`.
   */
  payloadJson?: string;
  /**
   * The dynamic schedule's own id, unique within its task. Code-defined
   * schedules leave it unset.
   */
  id?: string;
  /** Owner label of a dynamic schedule. Not unique. */
  externalId?: string;
  /** Tags and fairness lane applied to every run the schedule creates. */
  tags?: string[];
  concurrencyKey?: string;
  /** First configuration of this schedule since it was last deleted. Set with `id`. */
  createdAt?: number;
  /** Last create, change, pause or resume. Set with `id`. */
  updatedAt?: number;
  /**
   * Order of this schedule's configurations, sent with every directory write
   * so a directory can drop one that arrives after a newer one. Set with `id`.
   */
  version?: number;
  /** When a reconcile deactivated this code-defined schedule because the code no longer defines it. */
  removedAt?: number;
}

/** What `configureSchedule` takes. */
interface ConfigureScheduleArgs {
  env: string;
  key: string;
  taskId: string;
  queue: string;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  active?: boolean;
  payloadJson?: string;
  /** Dynamic schedule id. Its presence is what makes a schedule dynamic. */
  id?: string;
  externalId?: string;
  tags?: string[];
  concurrencyKey?: string;
  /**
   * The Worker version id of the code this specification comes from. Given,
   * the object refuses it, changing nothing and answering a
   * {@link ScheduleRefusal}, unless it runs that version itself: during a
   * gradual deployment each object runs one version, and code on the other
   * one must not undo what its own version set.
   */
  version?: string;
}

/**
 * What `configureSchedule` answers instead of a state when it refused a
 * specification from code on another Worker version. Nothing was stored.
 * Expected during a gradual deployment, not an error.
 */
export interface ScheduleRefusal {
  refused: true;
  /** The schedule's key. */
  key: string;
  /** The Worker version the object runs: only code on it configures the schedule. */
  runs: string;
}

/** What `updateSchedule` changes. Left out, a field is kept; `null` clears it. */
export interface ScheduleChanges {
  cron?: string;
  everyMs?: number;
  timezone?: string | null;
  active?: boolean;
  payloadJson?: string;
  externalId?: string | null;
  tags?: string[];
  concurrencyKey?: string | null;
}

export interface ScheduleState {
  active: boolean;
  nextTick?: number;
  taskId?: string;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  /** Dynamic schedule id. Absent on a code-defined schedule. */
  id?: string;
  externalId?: string;
  tags?: string[];
  concurrencyKey?: string;
  /** SuperJSON payload of a dynamic schedule. */
  payloadJson?: string;
  /**
   * The payload's copy in R2 is gone, so `payloadJson` is absent and the
   * schedule fires nothing until a change gives it a payload again.
   */
  payloadMissing?: boolean;
  createdAt?: number;
  updatedAt?: number;
  /** The last tick that fired. */
  lastTick?: number;
  /**
   * When a reconcile deactivated this code-defined schedule because the
   * deployed code no longer defines it. Cleared when the code defines it
   * again.
   */
  removedAt?: number;
  /**
   * True while the schedule still owes one of its directories a write: the
   * listing may not show its latest state yet. The schedule retries on its
   * alarm until the write lands.
   */
  directoryPending?: boolean;
}

/**
 * A code-defined schedule a reconcile retired because the deployed code no
 * longer defines it, as the alert hub remembers it for the dashboard: its
 * last recurrence and when it was retired. See `listRetiredSchedules`.
 */
export interface RetiredSchedule {
  key: string;
  taskId: string;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  removedAt: number;
}

/**
 * What a kick from the alert hub's watchdog found, besides the schedule's
 * state. The hub cannot work either out for itself: it hears from a schedule
 * about once an hour, so its row does not know the schedule's ticks.
 */
export interface ScheduleKick extends ScheduleState {
  /**
   * The time this schedule now promises to call the hub by, while it is
   * active. Absent when it is paused, deleted or was never configured, which
   * tells the hub to stop watching it.
   */
  leaseUntil?: number;
  /**
   * The ticks the schedule did not fire on time because its alarm was lost:
   * the kick fired the latest and expired the rest. Absent when nothing was
   * late, which is a schedule whose lease ran out only because a refresh did
   * not reach the hub.
   */
  late?: { ticks: number; first: number; last: number };
  /**
   * The late ticks the previous hub kick found, with the sweep that sent it,
   * in case that kick's answer never reached the hub. The hub reports them
   * only if it holds that sweep's kick as unanswered.
   */
  owed?: { sweep: number; ticks: number; first: number; last: number };
}

/** JSON with every object's keys sorted, to compare two records field by field. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

/**
 * What a run object's `run` key holds before its run's first start, when a
 * cancel arrived first: the format, and when the record expires. It has no
 * `id`, which is how it is told from a run.
 */
interface CancelRecord {
  format: number;
  pruneAt: number;
  /** Who planted it, when the cancel named itself; the run takes it as `canceledBy`. */
  by?: string;
}

/** What a run object's `run` key holds: its run, or a cancel that came first. */
type RunKeyValue = PackedRun<RunRow> | CancelRecord;

const isCancelRecord = (v: RunKeyValue): v is CancelRecord => !("id" in v);

/** A deep copy of a run record that shares its two large strings, which cannot change. */
function copyRun(run: RunRow): RunRow {
  const { payload, output, ...rest } = run;
  return { ...structuredClone(rest), payload, output };
}

/**
 * The spilled values an archive could not read (see `#resolve`): `gone` are
 * objects R2 says are not there, `unconfigured` are ones this deployment has
 * no `payloads` option or binding to read.
 */
interface Unreadable {
  gone: string[];
  unconfigured: string[];
}

/** A wait on a directory token that ended, and whether its token may still hold a row for it. */
interface EndedTokenWait {
  key: string;
  tokenId: string;
  open: boolean;
}

interface RunRow {
  id: RunId;
  /**
   * The object's format (`ENGINE_FORMAT_VERSION` of the engine that started
   * the run): the marker every run object carries on its `run` key (see
   * `RUN_KEY`).
   */
  format: number;
  /** The run's environment: with `id`, the object's name. */
  env: string;
  taskId: string;
  status: RunStatus;
  /** The run behaviour version it was stored with (`RUN_FORMAT`). */
  runFormat: number;
  payload: string;
  output?: string;
  error?: SerializedError;
  runAttempts: number;
  createdAt: number;
  /** Never goes back; the stamp of the run's index row (see `#indexWrite`). */
  updatedAt: number;
  dequeuedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  tags: string[];
  /** What the run was started with (see `RUN_INFO_KEYS`). */
  info: RunInfo;
  /** Passes opened so far; undefined before the first. */
  pass?: number;
  /** `<pass>:<lease>`: the queue lease the latest pass holds its slot under. */
  passLease?: string;
  /** The highest queue lease a pass opened for (see `checkDispatch`). */
  dispatchLease?: number;
  /** The current body attempt; earlier ones are in `run_attempt`. */
  attempt?: AttemptRow;
  /** The latest code change; earlier ones are in `run_version`. */
  version?: VersionRow;
  /** What the run still owes, once it settled (see `#driveDuties`). */
  duties?: DutyRecord;
  /** When retention deletes the settled run. */
  pruneAt?: number;
  /**
   * The run's summary is in the archive bucket (see `#archiveRun`), so a
   * prune or destroy tried again does not write it again. Absent when no
   * archive is configured.
   */
  archived?: true;
  indexState: IndexState;
  /** The run's passes: which settled and which were cut off (see `#openPass`). */
  passLog?: PassLog;
  /**
   * The `by` the cancel that ended this run named, if it named one. It rides
   * on the run record the cancel writes anyway, so telling a repeated cancel
   * from someone else's costs no row of its own.
   */
  canceledBy?: string;
  /**
   * The waits on a directory token this run parked on whose token object may
   * hold a row for them, as memo key to token id: what a status write looks
   * at to undo the rows of waits that ended (see `#endedTokenWaits`). Added
   * by the write that parks on one, and pruned by the status write that sees
   * one end, so it holds the waits open now, not every wait the run made.
   */
  regs?: Record<string, string>;
}

/**
 * The run row's record of its passes. Written only by statements a pass makes
 * anyway: its opening sets `pass` and `at`, its settle raises `end`. A pass
 * that opens and finds the one before it neither settled nor still running
 * adds that one to `cut`. Absent on a run no pass has opened, which
 * therefore has no pass it could call cut off.
 */
interface PassLog {
  /** The latest pass opened, and when. */
  pass: number;
  at: number;
  /** The latest pass that settled. */
  end?: number;
  /** Passes cut off, newest last, at most `MAX_INTERRUPTED_PASSES`. */
  cut?: CutPass[];
  /** Set once `cut` dropped its oldest: the trace then reads as truncated. */
  trimmed?: true;
}

/** A pass cut off: its number, attempt, start, and when it was found. */
interface CutPass {
  pass: number;
  attempt: number;
  at: number;
  found: number;
}

/** A body attempt a status write ends: `attempt`, or without it whichever is open. */
interface AttemptClose {
  attempt?: number;
  error?: SerializedError;
}

/** One app pass of this run, as `run_session` stores it. */
interface SessionRow extends RunSessionInfo {
  ticket: string;
}

function sessionFromRow(r: Record<string, unknown>): SessionRow {
  return {
    pass: Number(r.pass),
    attempt: Number(r.attempt),
    ticket: String(r.ticket),
    app: String(r.app),
    appUrl: String(r.app_url),
    deploymentId: r.deployment_id === null ? undefined : String(r.deployment_id),
    region: r.region === null ? undefined : String(r.region),
    instance: r.instance === null || r.instance === undefined ? undefined : String(r.instance),
    state: r.state as RunSessionState,
    dispatchedAt: Number(r.dispatched_at),
    attachedAt: r.attached_at === null ? undefined : Number(r.attached_at),
    lastSeenAt: Number(r.last_seen_at),
    endedAt: r.ended_at === null ? undefined : Number(r.ended_at),
    error: r.error === null ? undefined : String(r.error),
  };
}

interface QueueRow {
  runId: RunId;
  taskId: string;
  payload: string;
  score: number;
  state: "pending" | "executing" | "parked";
  started: boolean;
  parent?: ParentRef;
  tags?: string[];
  replayOf?: RunId;
  concurrencyKey?: string;
  /** Run that triggered this item without awaiting it. */
  parentRunId?: RunId;
  /** Top of the triggering run's parent chain, stamped by that run. */
  rootRunId?: RunId;
  /** Batch trigger that produced this item, when one did. */
  batchId?: BatchId;
  /** The schedule tick this item was enqueued for, when a schedule made it. */
  scheduleTick?: ScheduleTick;
  /** Trigger time, passed to the run so `createdAt` is not the dispatch time. */
  enqueuedAt: number;
  /**
   * When a parked run expects to resume, in the queue's virtual time. Set for
   * the waits that know their own deadline: a `wait.for` sleep, a step retry
   * backoff, and a token wait with a timeout. A token wait without one records
   * nothing, because there is no time at which it becomes late.
   */
  resumeAt?: number;
  /**
   * The lease number of the item's latest admission, re-dispatch, or granted
   * slot. See `release`.
   */
  dispatchLease?: number;
  /**
   * The stored idempotency key the item was admitted under, a caller's key
   * before a derived `child:` one (see `itemKeys`).
   */
  idemKey?: string;
  /** Who started the run through a request, as `StoredInitiator` text. */
  initiator?: string;
}

/** The single row a batch object keeps about itself, decoded. */
interface BatchMetaRow {
  batchId: BatchId;
  /** Run that made the batch call. Unset for a batch started outside a run. */
  parentRunId?: RunId;
  parentEnv?: string;
  /** Waitpoint completed when the batch settles. Unset when nobody waits. */
  parentToken?: string;
  rootRunId?: RunId;
  sealed: boolean;
  total?: number;
  appended: number;
  created: number;
  settled: number;
  succeeded: number;
  failed: number;
  canceled: number;
  canceling: boolean;
  notified: boolean;
  notifyAttempts: number;
  cancelSweeps: number;
  /** Reconcile passes that have found nothing, which is the backoff position. */
  reconcileAttempts: number;
  /** Member ordinal the next reconcile pass starts from. */
  reconcileCursor: number;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
}

/** The single row a bulk action object keeps about itself, decoded. */
interface BulkMetaRow {
  bulkId: BulkId;
  kind: BulkKind;
  name?: string;
  source: BulkSource;
  filter?: BulkFilter;
  status: BulkStatus;
  matched: number;
  done: number;
  skipped: number;
  failed: number;
  resolveSince?: number;
  resolveUntil?: number;
  /** Index bucket the next resolve tick reads. */
  resolveBucket?: number;
  /** Shard inside that bucket. */
  resolveShard?: number;
  /** Last row read from the current target, or unset to start it. */
  resolveCursor?: IndexScanCursor;
  /** True once a human asked the action to stop. */
  aborting: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/**
 * User-supplied idempotency key, from the key a queue holds for a run, for
 * ctx.run visibility. Internal dedup keys (child spawns, schedule ticks) are
 * not "user data".
 */
function userIdemKey(key: string | undefined): string | undefined {
  // A caller's key is stored per task (`task:`); the engine's own keys are not.
  return key === undefined ? undefined : callerKeyOf(key);
}

/**
 * The key a queue shard stores an enqueue's idempotency key under. A caller's
 * key is made unique per task, so two tasks sharing a queue can use the same
 * key. An engine key (`child:`, `sched:`) names one run already and is stored
 * as it is.
 *
 * A key already in the stored form (`task:`) is refused, whoever sends it.
 * The engine never sends one, and stored as it is it would be another task's
 * key: `task:6:simple:x` sent for any task is what `simple` stores for `x`.
 * The SDK refuses it before the call; this holds for any other caller.
 */
function storedIdemKey(taskId: string, key: string): string {
  const prefix = reservedKeyPrefix(key);
  if (prefix === TASK_KEY_PREFIX) throw new ReservedIdempotencyKeyError(key, prefix);
  return prefix === undefined ? taskIdemKey(taskId, key) : key;
}

/**
 * Schedule that produced a run, read back from the tick's deduplication key.
 * A schedule tick enqueues with `sched:<schedule key>:<tick>`, which is the
 * only record of the origin, so dispatch turns it into a stamp the run keeps.
 * The tick timestamp is the last segment, and a schedule key may itself
 * contain colons.
 */
function scheduleKeyOf(key: string | undefined): string | undefined {
  if (key === undefined || !key.startsWith(SCHEDULE_KEY_PREFIX)) return undefined;
  const end = key.lastIndexOf(":");
  return end <= SCHEDULE_KEY_PREFIX.length - 1 ? undefined : key.slice(SCHEDULE_KEY_PREFIX.length, end);
}

/** Read an optional text column: null, or a column not selected, reads as undefined. */
function nullableText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/**
 * Read a stored schedule tick. Absent on items and runs no schedule made. A
 * value that does not parse is treated as absent:
 * `ctx.schedule` is information for the task, not something to fail a run on.
 */
function parseScheduleTick(value: unknown): ScheduleTick | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    const tick = JSON.parse(String(value)) as ScheduleTick;
    return typeof tick?.id === "string" && typeof tick.key === "string" && typeof tick.scheduledAt === "number"
      ? tick
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when a run object holds no state at all: the id was never started, its
 * record was vacuumed, or the id is simply wrong. A bulk action treats this as
 * a target it cannot act on rather than as a failure.
 */
function isMissingRunError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.includes("not initialized") || err.message.includes("run not started"))
  );
}

/**
 * True when an object of any role holds no state because no call ever reached
 * it. An environment walk meets this constantly: a deployment that never ran a
 * bulk action has no bulk directory, and a registered schedule this environment
 * never reconciled has no object.
 */
function isUninitializedError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("not initialized");
}

/** Read a JSON array tag column, which an untagged run leaves NULL. */
function tagsColumn(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return JSON.parse(String(value)) as string[];
}


/**
 * True for the token ids the engine mints for a run awaiting a child or a
 * batch. Only these may be kept for a wait the run has not registered yet:
 * their entry is created by the run itself, right after a spawn whose reply
 * can trail the child's own finish.
 */
function isEngineWaitToken(tokenId: string): boolean {
  return tokenId.startsWith("$child:") || tokenId.startsWith("$batch:");
}

/**
 * How an engine object completes a run's waitpoint. `keepIfEarly` is set only
 * by the two engine callers that deliver a child's or a batch's outcome; a
 * completion that reaches a run through the public API never sets it.
 */
interface CompleteWaitpointOptions {
  keepIfEarly?: boolean;
  /**
   * Complete only the wait with this memo key. A token object handing over a
   * completion a run already took names the wait it was taken for, so a run
   * that has moved on to a second wait on the same id is not given the first
   * wait's result.
   */
  waitKey?: string;
  /**
   * The token delivery this completion belongs to. A run that applies it
   * records the id with the wait it applied it to and answers with that
   * wait's memo key; offered the same delivery again, after a reset or a lost
   * reply, it answers the same way and applies nothing. Set only by a token
   * object, which then hears back before the run's pass starts.
   */
  delivery?: string;
  /**
   * Engine calls between this one and the start of its call chain, for a
   * child's notify that wakes its parent inline (see `DISPATCH_CHAIN_MAX`).
   */
  chain?: number;
  /**
   * Who completed the token through a request, as `AuditActor` JSON, which
   * the wait records as its `completedBy` in the write that completes it.
   */
  completedBy?: string;
}

/**
 * A run's `completeWaitpoint` as a token object calls it: with `delivery`, a
 * run answers with the memo key of the wait that took the completion (now or
 * on an earlier offer of the same delivery), or false when it is not waiting.
 */
interface TokenOfferStubApi {
  completeWaitpoint(
    tokenId: string,
    resultJson: string,
    completeOpts: CompleteWaitpointOptions
  ): Promise<boolean | string>;
}


/**
 * Most completions a run keeps for waits it has not registered yet. A run
 * holds one only for the time between a spawn landing and the spawn's reply,
 * per child in flight, so this is far above anything a healthy run reaches.
 *
 * What could reach it is orphans: a child whose completion is kept for an
 * entry the run will never write. A spawn whose call landed and then threw,
 * or whose pass ended before the entry was written, used to make one,
 * because the next pass spawned again under new ids. Child ids are now
 * derived from the run and the spawn's memo key, so that pass asks for the
 * same child and its kept row is applied when the run parks on it. What is
 * left is a spawn the next pass never reaches again, such as one a deploy
 * removed, and a run that spawned under an engine that minted ids. A
 * long-lived run could still collect those, so at the cap the oldest row
 * goes to make room. A real kept row is applied
 * when the run parks on its wait, which for the wait a pass parks on is the
 * end of the pass that spawned it, so the oldest rows are usually orphans.
 * Not always: a pass that starts many children at once parks on one wait at
 * a time, and the kept rows of the others stay until the run reaches them.
 * More than this many children finishing inside one pass before the pass
 * recorded their waits would lose the oldest of those.
 */
const MAX_KEPT_COMPLETIONS = 1_000;

/**
 * How soon a run that was handed a completion as it parked asks to be woken,
 * in case it is reset before it applies the completion. See `#settlePass`.
 */
const EARLY_APPLY_GUARD_MS = 5_000;

/** Index & tag write payload returned from a settled Run DO to its Queue DO for batched flushing. */
interface IndexWriteSpec {
  env: string;
  at: string;
  key: string;
  row: IndexRow;
  tags: string[];
}

/** Batch member outcome returned from a settled batch child Run DO to its Queue DO for batched flushing. */
interface BatchNotifySpec {
  env: string;
  batchId: BatchId;
  runId: RunId;
  ok: boolean;
  outputJson?: string;
  error?: { name: string; message: string };
  /** The member's `dataRole` stamp, which its outcome row keeps. */
  dataRole?: Role;
}

/**
 * What `start` answers. `dispatchServed` is set only for a start that
 * carried a queue lease and ran a pass for it (or handed it to the pass in
 * flight), so the caller need not resume the run as well.
 */
type StartReply = RunSnapshot & {
  dispatchServed?: true;
  indexWrite?: IndexWriteSpec;
  batchNotify?: BatchNotifySpec;
};

/** What `resume` answers for a run that has settled. */
interface SettledReply {
  status: RunStatus;
  indexWrite?: IndexWriteSpec;
  batchNotify?: BatchNotifySpec;
}

/**
 * One `start` or `resume` in flight on a run object, and what its caller
 * takes on of the run's terminal duties. A settle reads every call in flight
 * (`#update`), whichever of them, or none, caused it.
 *
 * Kept per call, not as flags on the object, because calls on one run
 * overlap without nesting: a lease-driven resume can run its own pass while
 * the queue's start still waits on a write after its pass, and either can
 * end first. Flags that each call saved when it began and put back when it
 * ended left an idle object with whatever the other call had set (issue #50),
 * so a later cancel skipped the finish no caller was left to do.
 */
interface CallerDuties {
  /** The caller finishes the queue item from this call's reply. */
  finishes: boolean;
  /** The caller writes the index row and the batch notify from this call's reply. */
  indexes: boolean;
  /**
   * The call will still flush a settle's index write (and finish) before it
   * replies. Cleared before the call waits on its flush, so a settle that
   * lands during or after it leaves its duties on the run's list.
   */
  takesInline: boolean;
  /** A settle left the run's index write to this call. */
  inlineIndex: boolean;
  /** A settle left the queue finish to this call, after the index write. */
  inlineFinish: boolean;
}

/** Who to notify when this run settles (triggerAndWait). */
export interface ParentRef {
  env: string;
  runId: RunId;
  token: string;
}

interface RunStubApi {
  start(opts: {
    env: string;
    runId: RunId;
    taskId: string;
    payload: string;
    queue?: string;
    parent?: ParentRef;
    clockOffset?: number;
    tags?: string[];
    idempotencyKey?: string;
    replayOf?: RunId;
    concurrencyKey?: string;
    scheduleKey?: string;
    parentRunId?: RunId;
    rootRunId?: RunId;
    batchId?: BatchId;
    initiator?: string;
    createdAt?: number;
    dequeuedAt?: number;
    lease?: number;
    chain?: number;
    /** Return only status and dispatchServed rather than a full RunSnapshot. */
    brief?: boolean;
    /** Caller (queue shard) will finish the queue item from the returned status. */
    callerFinishes?: boolean;
    /** Caller (queue shard) will batch-flush the terminal index/tag writes from the reply. */
    callerIndexes?: boolean;
  }): Promise<StartReply>;
  /**
   * Answers with the run's status when the run has settled, so the queue
   * finishes an item that should not be there (see `#finishSettled`).
   */
  resume(args?: {
    lease?: number;
    chain?: number;
    callerFinishes?: boolean;
    callerIndexes?: boolean;
  }): Promise<SettledReply | void>;
  /** Archive and wipe this run if its retention period has elapsed (driven by its index shard). */
  pruneRun(callerDeletesIndex?: boolean): Promise<{ pruned: boolean; retryAt?: number }>;
  /** The result this run's notify would send its parent, once it has settled. */
  settledOutcome(): Promise<string | undefined>;
  /**
   * Whether the dispatch the queue leased at `lease` reached a pass. The
   * queue asks once per lease, and only when a lease it has no
   * acknowledgement for is overdue, to tell a lost dispatch from a run that
   * is simply taking its time. A run that has settled answers with its
   * status, so the queue finishes the item. Throws the missing-run error for
   * an object that holds no run.
   */
  checkDispatch(args: { lease: number }): Promise<
    boolean | { settled: RunStatus; indexWrite?: IndexWriteSpec; batchNotify?: BatchNotifySpec }
  >;
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(
    tokenId: string,
    resultJson: string,
    completeOpts?: CompleteWaitpointOptions
  ): Promise<boolean>;
  recordChildren(args: {
    env: string;
    runId: RunId;
    children: Array<{ runId: RunId; taskId: string; createdAt: number; waited?: boolean }>;
  }): Promise<void>;
}

/**
 * What a run tells its queue about its own passes when it parks, so the queue
 * can answer a pre-deploy check without opening the run.
 */
interface QueuePassReport {
  /** Version id and tag of the run's latest pass. */
  codeVersion?: string;
  codeTag?: string;
  drifted: boolean;
}

/**
 * A queue's answer to a release. `tracked` is false when the shard holds no
 * item for the run. `pendingVersion` is true when the shard now holds the
 * item parked as `pending-version`, which is the shard taking over the check
 * for the task.
 */
interface QueueReleaseReply {
  tracked: boolean;
  pendingVersion: boolean;
}

/**
 * What a release says about a pass that failed in its app: the app's name,
 * which is the identity its queue's breaker counts under (see `breaker.ts`).
 * `again` marks the same failure released a second time, after the first
 * release did not land, which counts nothing. A queue that predates the
 * field ignores it.
 */
interface AppFailure {
  app: string;
  again?: boolean;
}

interface QueueStubApi {
  /**
   * The lease number of the slot granted, or false for a denial. A queue
   * answers true for a run it holds no item for.
   */
  acquire(runId: RunId): Promise<number | boolean>;
  release(
    runId: RunId,
    resumeAt: number | undefined,
    pendingVersion: boolean,
    pass: QueuePassReport,
    lease?: number,
    chain?: number,
    appFailure?: AppFailure
  ): Promise<QueueReleaseReply>;
  requeuePendingVersion(runId: RunId, chain?: number): Promise<{ tracked: boolean }>;
  finish(
    runId: RunId,
    status: "completed" | "failed" | "canceled",
    chain?: number,
    indexWrite?: IndexWriteSpec
  ): Promise<void>;
  renew(runId: RunId, appOk?: string): Promise<void>;
}

interface AppsStubApi {
  resolveAppTask(args: { env: string; taskId: string }): Promise<AppTaskRoute | undefined>;
  appTasksServed(args: { env: string; taskIds: string[] }): Promise<string[]>;
}

interface PoolStubApi {
  poolAssign(args: {
    env: string;
    runId: RunId;
    pass: number;
    ticket: string;
    taskId: string;
    /** The app that serves the task: only its runners are offered the pass. */
    app: string;
  }): Promise<PoolAssignment>;
  poolRelease(args: { env: string; runId: RunId }): Promise<void>;
}

interface RunnerGoneStubApi {
  runnerGone(args: { pass: number; instance: string; keepAttached?: boolean }): Promise<void>;
}

/**
 * A runner as the pool keys it: by its app and the instance id it chose, so
 * one app's runner can't replace another's by reusing its id. Runs and
 * listings see the instance id alone; a run belongs to one app.
 */
const runnerKey = (app: string, instance: string): string => JSON.stringify([app, instance]);

/** The app and instance id a runner key names, or undefined for a row keyed some other way. */
function runnerOfKey(key: string): { app: string; instance: string } | undefined {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { app: parsed[0], instance: parsed[1] };
    }
  } catch {
    // A row from before runners were keyed by app.
  }
  return undefined;
}

/**
 * A waiting pass's task as `pool_waiting.task_id` keeps it: with the app that
 * serves it, so placement needs no other read.
 */
const waitingTaskKey = (app: string, taskId: string): string => JSON.stringify([app, taskId]);

/** The app and task a waiting pass's `task_id` names, or undefined for a row from before passes waited by app. */
function waitingTaskOf(value: string): { app: string; taskId: string } | undefined {
  const pair = runnerOfKey(value);
  return pair === undefined ? undefined : { app: pair.app, taskId: pair.instance };
}

/** What a runner's control socket keeps in its attachment. */
interface RunnerAttachment {
  role: "runner";
  /** The app the handler authorized this socket for. */
  app?: string;
  /** When the credential it was opened with expires (epoch ms), if it does. */
  until?: number;
  /** The runner's key (`runnerKey`), once it registered. */
  instance?: string;
}

interface IndexStubApi {
  upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
  upsertIndexRuns(args: { env: string; key: string; rows: IndexRow[] }): Promise<void>;
  deleteIndexRun(runId: RunId, listedAt: number): Promise<void>;
}

interface TokenStubApi {
  registerToken(args: {
    env: string;
    key: string;
    runId: RunId;
    waitKey: string;
    createdAt: number;
  }): Promise<{ buffered?: string; bufferedBy?: string }>;
  unregisterToken(args: { env: string; key: string; runId: RunId; waitKey: string }): Promise<void>;
}

/**
 * A completion that was there before the run parked on its token, as
 * `#registerParkedToken` finds it. `waitKey` names the wait a token object's
 * buffered completion was handed over for.
 */
type EarlyCompletion = { tokenId: string; result: string; kept?: true; waitKey?: string; completedBy?: string };

interface TokenDirectoryStubApi {
  registerWaitpoint(args: {
    env: string;
    tokenId: string;
    runId?: RunId;
    taskId?: string;
    createdAt: number;
    timeoutAt?: number;
    state?: WaitpointState;
  }): Promise<void>;
  unregisterWaitpoint(args: { env: string; tokenId: string }): Promise<void>;
}

interface TagStubApi {
  upsertTagRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
  upsertTagRuns(args: { env: string; key: string; rows: IndexRow[] }): Promise<void>;
  deleteTagRun(runId: RunId, listedAt: number): Promise<void>;
}

interface AlertStubApi {
  notifyAlert(args: { env: string; event: AlertEvent; occurrence?: string; keepMs?: number }): Promise<void>;
  registerSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    nextTick: number;
    until: number;
    version: number;
  }): Promise<void>;
  unregisterSchedule(args: {
    env: string;
    key: string;
    version: number;
    removed?: Omit<RetiredSchedule, "key">;
  }): Promise<void>;
}

interface ScheduleStubApi {
  kickSchedule(args?: { fromHub?: boolean; sweep?: number }): Promise<ScheduleKick>;
}

interface BatchStubApi {
  appendBatchMembers(args: {
    env: string;
    batchId: BatchId;
    start: number;
    members: BatchMemberSpec[];
  }): Promise<{ appended: number }>;
  sealBatch(args: {
    env: string;
    batchId: BatchId;
    total: number;
    parent?: ParentRef;
    parentRunId?: RunId;
    rootRunId?: RunId;
    clockOffset?: number;
  }): Promise<BatchProgress>;
  settleBatchMember(args: {
    env: string;
    batchId: BatchId;
    runId: RunId;
    ok: boolean;
    outputJson?: string;
    error?: { name: string; message: string };
    dataRole?: Role;
    chain?: number;
  }): Promise<void>;
  settleBatchMembers(args: {
    env: string;
    batchId: BatchId;
    members: Array<{
      runId: RunId;
      ok: boolean;
      outputJson?: string;
      error?: { name: string; message: string };
      dataRole?: Role;
    }>;
    chain?: number;
  }): Promise<void>;
  cancelBatch(args: { env: string; batchId: BatchId }): Promise<void>;
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
  batchWakeTaken(args: { env: string; batchId: BatchId }): Promise<void>;
  batchOutcomes(args: {
    env: string;
    batchId: BatchId;
    cursor?: number;
    limit?: number;
  }): Promise<BatchOutcomePageRaw>;
}

/** A run object seen from a batch object, which cancels members through it. */
interface RunCancelStubApi {
  cancel(args?: { by?: string }): Promise<RunCancelResult>;
  getState(): Promise<RunSnapshot>;
}

/**
 * The `_rm_meta` key holding the target a bulk action is waiting on, as JSON
 * (`BulkBlocked`): the lowest pending member whose call failed transiently on
 * the last tick, when it first failed, and its last error (see
 * `BULK_GIVE_UP_MS`). Absent while nothing is blocking the action: a tick
 * with no transient fault removes it, which an action that completes has had,
 * and so does an abort.
 */
const BULK_BLOCKED_KEY = "bulk_blocked";

/**
 * Whether a bulk target's call is worth another try within the tick: an error
 * `retryDOCall` retries, unless it is an overload, which Cloudflare advises
 * against sending again at once and which goes straight to the action's own
 * backoff instead (see `isOverloadedDOError`).
 */
const bulkRetriesAtOnce = (err: unknown): boolean => isRetryableDOError(err) && !isOverloadedDOError(err);

/**
 * Whether a bulk target's failed call is trouble on the callee's side that the
 * action waits out, rather than the target's outcome: an error `retryDOCall`
 * retries (a reset, SQLite memory pressure, an error that says `retryable`), or
 * an overload.
 */
const isBulkTransient = (err: unknown): boolean => isRetryableDOError(err) || isOverloadedDOError(err);

/** What `BULK_BLOCKED_KEY` holds: the record's `retrying`, and the member's ordinal. */
interface BulkBlocked extends BulkRetrying {
  ordinal: number;
}

/** What one bulk target came to, as its member row records it. */
type BulkTargetResult = {
  outcome: BulkOutcome;
  taskId?: string;
  reason?: BulkSkipReason;
  detail?: BulkDoneDetail;
  error?: { name: string; message: string };
  createdRunId?: RunId;
};

/**
 * A run object seen from a bulk action, which reads its state, cancels it, or
 * asks it for what a replay needs. These are the same run methods the cancel
 * and replay HTTP routes use; the bulk action calls them from an alarm instead
 * of from a request.
 */
interface RunBulkStubApi extends RunCancelStubApi {
  replaySource(): Promise<ReplaySource>;
}

/** An index shard seen from a bulk action resolving a filter. */
interface IndexScanStubApi {
  indexScan(args: {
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
    after?: IndexScanCursor;
    limit: number;
  }): Promise<IndexRow[]>;
}

/** A queue shard seen from a bulk replay, which starts the new run through it. */
interface QueueEnqueueStubApi {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    tags?: string[];
    replayOf?: RunId;
    scheduleTick?: ScheduleTick;
    initiator?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
}

/**
 * A dynamic schedule directory, an owner's or a shard, seen from the schedule
 * object that keeps its row there and from the destroyer that walks it.
 */
interface ScheduleDirStubApi {
  scheduleDirPut(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    entry: ScheduleDirEntry;
  }): Promise<ScheduleDirAnswer>;
  scheduleDirRemove(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    taskId: string;
    id: string;
    version: number;
  }): Promise<ScheduleDirAnswer>;
  scheduleDirList(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    taskId?: string;
    after?: ScheduleDirCursor;
    limit?: number;
  }): Promise<ScheduleDirRow[]>;
}

/** The environment's bulk action directory, seen from a bulk action. */
interface BulkDirectoryStubApi {
  registerBulk(args: { env: string; row: BulkDirectoryRow }): Promise<void>;
}

/** The environment's batch directory, seen from a batch object. */
interface BatchDirectoryStubApi {
  registerBatch(args: { env: string; row: BatchDirectoryRow }): Promise<void>;
}

/**
 * Every object the environment destroyer reaches, by the one method it needs
 * from each. The destroyer calls nothing that the inline walk it replaces did
 * not already call: the restructure moved where the walk runs, not what it
 * does to anything it finds.
 */
interface DestroySelfStubApi {
  destroySelf(): Promise<{ destroyed: boolean }>;
}

/** An index or tag object, as an environment destroy reaches it. */
interface DestroyRowsStubApi {
  deleteListedRows(args: { since: number; until: number }): Promise<{ destroyed: boolean; more: boolean }>;
}

interface QueueDirStubApi {
  queueDirAdd(args: { env: string; shardKey: string }): Promise<void>;
  queueDirSince(args: { env: string }): Promise<number | undefined>;
}

/** The environment's index directory (see `indexDirDOName`). */
interface IndexDirStubApi {
  indexDirAdd(args: { env: string; bucket: number; shard: number }): Promise<void>;
  indexDirList(args: {
    env: string;
    from: IndexPlace;
    lastBucket: number;
    limit: number;
  }): Promise<{ openedAt?: number; places: IndexPlace[] }>;
  indexDirPlan(args: {
    env: string;
    firstAdmittedAt?: number;
  }): Promise<{ at: number; bounds: TimeSpan[] }>;
  indexDirRemove(args: { env: string; bucket: number; shard: number }): Promise<void>;
  indexDirPrune(args: {
    env: string;
    firstBucket: number;
    lastBucket: number;
    before: number;
    walked: TimeSpan;
  }): Promise<{ more: boolean }>;
}
interface RunDestroyStubApi {
  destroy(): Promise<RunDestroyResult>;
}
interface QueuePauseStubApi {
  pauseQueue(): Promise<QueueStats>;
}
interface ScheduleDeleteStubApi {
  forgetSchedule(): Promise<{ owners: string[] }>;
}
/** One page of the hub's schedule registry. */
interface HubSchedulePage {
  keys: string[];
  next?: string;
}
/** Most keys one page of the hub's schedule registry returns. */
const HUB_SCHEDULE_PAGE = 1_000;
interface AlertScheduleListStubApi {
  listSchedules(args: { env: string; after?: string; limit?: number }): Promise<HubSchedulePage>;
}
interface BulkDirectoryListStubApi {
  listBulk(args: { env: string; limit?: number }): Promise<Array<{ bulkId: BulkId }>>;
}
interface BatchDirectoryListStubApi {
  listBatches(args: { env: string; limit?: number }): Promise<Array<{ batchId: BatchId }>>;
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 30 * 86_400_000; // Keep successful deduplication keys for 30 days.
/**
 * How long an object that holds only a cancellation record keeps it.
 *
 * The record has to outlive the gap between the cancel and the dispatch it is
 * waiting to stop, and that gap is bounded by how long an item may sit pending
 * in a queue, which nothing bounds directly. The deduplication window is the
 * engine's existing answer to the same question: it is how long the engine is
 * willing to remember a decision about a run id at all. Making the record
 * shorter than that would mean the engine remembers "this id was already
 * triggered" for longer than it remembers "and it was canceled", which is the
 * wrong way round, so the two windows are the same length by default.
 *
 * The window matters more now than it did. A bulk cancel plants a record on
 * every target it is given, so a selection carrying a mistyped id creates an
 * object holding one row and nothing else. This is what stops those objects
 * accumulating: the record arms a real-time alarm when it is written, and the
 * alarm wipes the object's storage the way retention wipes a finished run.
 */
const DEFAULT_CANCEL_RECORD_TTL_MS = DEFAULT_IDEMPOTENCY_TTL_MS;
const DEFAULT_LOG_CAP = 2_000; // Maximum persisted log lines per run.
const DEFAULT_STREAM_CAP = 10_000; // persisted chunks per stream; live delivery uncapped
const DEFAULT_TRACE_CAP = 20_000; // Maximum persisted span rows per run.
const SPAWN_CHUNK = 100; // Maximum children sent in one `enqueueMany` call.
const DEFAULT_LEASE_TIMEOUT_MS = 60_000; // Re-dispatch a run after this lease age.

/**
 * How far out an alarm puts itself back when it cannot open its object's
 * storage: written by a newer engine (a rollback), or a migration rung that
 * failed. A minute the first time, then twice as far each time in a row, up
 * to `FORMAT_RETRY_MAX_MS`: a rollback that lasts costs each refused object
 * a wake every quarter of an hour, and its timers are at most that late once
 * a readable engine is back.
 */
const FORMAT_RETRY_MS = 60_000;
/** The most idempotency keys a queue item holds (see `#addItemKeys`). */
const ITEM_KEYS_MAX = 16;
/**
 * How many times the platform retries an alarm handler that throws before it
 * gives up on the alarm (see `#armAfterLastRetry`). Measured on Cloudflare on
 * 13 December 2026: seven runs in all, 2, 5, 9, 18, 35 and 68 seconds apart.
 */
const ALARM_PLATFORM_RETRIES = 6;
/** The first delay of the alarm put back after the last retry failed. */
const ALARM_GIVE_UP_MS = 60_000;
/** The longest delay of the alarm put back after the last retry failed. */
const ALARM_GIVE_UP_MAX_MS = 3_600_000;
/**
 * How long after the alarm put back was due the next give-up still counts as
 * one in the same row: the platform's retries of it take a little over two
 * minutes, and an alarm can fire late.
 */
const ALARM_GIVE_UP_WINDOW_MS = 600_000;
/**
 * Where an object counts the alarms it put back in a row: a key of its
 * key-value storage, like `FORMAT_RETRY_KEY` and reserved the same way. An
 * instance's memory does not last from one give-up to the next: an idle
 * object is evicted long before the alarm put back fires. `{ n, at }`:
 * give-ups so far and when the last was.
 */
const ALARM_GIVE_UP_KEY = "runmill:alarm_give_up";
/** How far out the alarm goes after `giveUps` give-ups in a row before this one. */
function alarmGiveUpDelay(giveUps: number): number {
  return scaledMs(Math.min(ALARM_GIVE_UP_MS * 2 ** Math.min(giveUps, 10), ALARM_GIVE_UP_MAX_MS));
}
const FORMAT_RETRY_MAX_MS = 900_000;
/**
 * Where a refused alarm counts its refusals in a row: a key of the Durable
 * Object's key-value storage that no engine version uses for anything else
 * (a run object keeps its run in that storage too, under keys of its own:
 * see `run-store.ts`). The SQL tables belong to whichever engine wrote the storage, and an
 * engine that cannot open them writes nothing there; an instance's memory
 * does not last from one refusal to the next once they are minutes apart.
 * `{ n, at }`: refusals so far and when the last was. Reserved: an engine
 * must not use this key for anything else.
 */
const FORMAT_RETRY_KEY = "runmill:format_retry";

/** How far out the alarm goes after `refusals` refusals in a row before this one. */
function formatRetryDelay(refusals: number): number {
  return scaledMs(Math.min(FORMAT_RETRY_MS * 2 ** Math.min(refusals, 10), FORMAT_RETRY_MAX_MS));
}
/**
 * How long an app pass may go without a frame before it counts as lost. The
 * app heartbeats every five seconds while its body is busy, so six missed
 * beats is a dead invocation or a broken connection, not a slow step.
 */
const DEFAULT_SESSION_GRACE_MS = 30_000;
/**
 * How long a connected runner may go without a heartbeat before the pool
 * forgets it. Runners beat every fifteen seconds; four missed beats is a
 * dead process whose socket close never arrived.
 */
const RUNNER_SILENCE_MS = 60_000;
/**
 * Fraction of the lease timeout after which an unacknowledged lease is checked
 * for a lost dispatch. At the default 60 second lease this is five seconds.
 *
 * A dispatch is deliberately not awaited: awaiting a run's first pass from the
 * queue would block the release and finish callbacks that pass makes, and the
 * two objects would deadlock on each other's input gate. The cost of that is
 * that a dispatch which never lands is invisible to the queue, and until now
 * the only thing that noticed was the lease timeout a full minute later. That
 * produced the shape the round measured: nothing completes between ten and
 * fifty-five seconds, then everything arrives at once, and every lost dispatch
 * holds its concurrency slot for the whole minute.
 *
 * Five seconds is chosen to sit well past a healthy dispatch, which is two
 * object hops on the same colo, and well inside the minute a person waiting on
 * the run would notice. It is expressed as a fraction rather than a constant so
 * a deployment that shortens its lease timeout shortens this with it, and so
 * the test fixtures, which run a one second lease, exercise the same code.
 */
const LOST_DISPATCH_DIVISOR = 12;
/**
 * Links a queue dispatch may sit from the start of its call chain before the
 * queue hands it to its alarm.
 *
 * A backlog drains through nested calls. A run's `finish` reaches its queue,
 * the queue starts the next run from inside that call, the run's pass calls
 * `finish` again from inside the `start`, and so on: every run one queue to
 * run link and one run to queue link deeper than the last. Cloudflare refuses
 * a call past its subrequest depth limit ("Subrequest depth limit exceeded"),
 * and a refused `start` waited for the lost-dispatch rescue. A parent that
 * awaits its children one at a time nests the same way, through its child's
 * notify and its own next spawn.
 *
 * So every call that can lead to a dispatch carries `chain`, the number of
 * engine calls between it and the alarm or Worker request the chain began
 * from, and a queue pass that is this deep does not admit inline. It arms its
 * alarm for now instead, and the alarm, a call chain of its own, admits from
 * the start again. The pass already sets the alarm, so a handoff costs one
 * alarm run, and its alarm write, for every run of links a slot drains.
 *
 * The limit, measured on Cloudflare on 13 December 2026. Cloudflare documents
 * sixteen for Workers ("A Worker cannot call itself or another Worker more
 * than 16 times") and nothing for Durable Objects; the same sixteen applies
 * to calls between objects. A chain begun by a Worker request reaches sixteen
 * invocations, the Worker included, and the next call is refused; a chain
 * begun by an alarm reaches sixteen calls. An alarm begins a chain of its
 * own, also when the object that set it was at the bottom of a full one.
 *
 * A body's own calls are counted too: a trigger or a replay the SDK makes
 * from a pass that runs inside the engine carries the run's count whatever
 * env the body passed (see `EngineLink`), and a wake that arrives this deep
 * runs its pass from the run's alarm rather than inside the call.
 *
 * Why eight. The tests drive these chains under an emulation of that limit
 * (`test/fixtures/depth.ts`, refusing past sixteen): a backlog one, ten and
 * fifty slots wide, ten slots of mixed bodies fed from outside, a parent
 * awaiting forty children, fifteen batches, or a batch and then forty children,
 * forty nested waits (the engine's `dispatch-chain.test.ts`), and through the
 * SDK a body relaying forty generations through its context's env or one from
 * module scope, a body replaying itself forty times, and a body triggering a
 * hundred children in a loop (the SDK's `dispatch-chain.test.ts`). The engine's
 * own chains run once from a Worker request and once from a head two calls
 * deeper. The calls past the count that the margin has to hold:
 * - A start the queue admits carries at most eight, one level under the
 *   Worker request (or alarm) at the head.
 * - The started run's own calls (its finish, its index write, its parent's
 *   or batch's notify) are one to three levels past that start: a batch's
 *   last member wakes its parent through the batch object, and the woken
 *   parent's next call is three past the member.
 * - A chain can begin up to two calls below a Worker request without being
 *   counted: the alert hub kicking a schedule's tick, a cancel releasing a
 *   slot (a body's `runs.cancel` among them), an app registration waking runs
 *   pinned to its version.
 * - An object serving two requests at once is charged one of them, which can
 *   sit above the chain a call belongs to.
 *
 * Which request that is, workerd does not say in a form the tests can run, so
 * the emulation has three readings of its source. Under the two closest to it
 * (the request whose handler started last, or the newest still running), the
 * tests prove that no call is refused: the deepest is ten from a Worker request
 * and eleven from a head two calls deeper. The third (a request charged from
 * the moment it is delivered, before its handler runs) is an upper bound on the
 * mixing, and the tests only report it: there the queue's next start can be
 * charged with another slot's chain, which no per-chain count can see, and ten
 * slots of mixed bodies, or a hundred triggers in a loop, can reach sixteen
 * and have index writes and finishes refused and retried, and now and then a
 * `start`, which the lost-dispatch check then rescues. No `start` is refused
 * under the first two. A head deeper than eight (a Worker reached through other
 * Workers before it triggers) is not covered: its first starts are refused and
 * rescued, and the alarm then drains the queue.
 *
 * A larger bound buys fewer alarm runs under backlog at the price of that
 * margin. The count rises by two for each run a slot drains (the start, then
 * the run's finish), so at eight the alarm runs once per four runs.
 */
const DISPATCH_CHAIN_MAX = 8;

/**
 * Floor on that interval, so a very short configured lease cannot turn the
 * check into a busy loop.
 */
const LOST_DISPATCH_MIN_MS = 50;
/**
 * Unacknowledged leases checked per dispatch pass. The scan is ordered oldest
 * first and stops here, so a queue that lost a burst of dispatches recovers
 * over several passes instead of spending one pass on all of them. The parked
 * sweep is bounded the same way and for the same reason.
 */
const LOST_DISPATCH_SWEEP_LIMIT = 20;
/**
 * How long a queue shard waits before trying the queue directory again after
 * a join failed. Short, because the pre-deploy check may miss the shard until
 * it lands, and cheap, because it is one call and only while the directory is
 * failing.
 */
const QUEUE_DIR_RETRY_MS = 10_000;
/**
 * Phases of an environment destroy, in the order they run. The order is the
 * ordering the inline walk documented and is load bearing: queues pause before
 * anything is deleted, runs go before the queues that would re-dispatch them,
 * schedules are deactivated before the queues they enqueue into are wiped, and
 * every directory is read before it is wiped because it is the only enumeration
 * of what it lists.
 */
const DESTROY_PHASES: readonly DestroyPhase[] = [
  "pausing",
  "runs",
  "tokens",
  "tags",
  "schedules",
  "queues",
  "index",
  "objects",
  "done",
];

/**
 * What one destroy tick has left to spend: calls, and clock.
 *
 * Both are needed and they bound different things. The call budget keeps a tick
 * inside the subrequest ceiling. The deadline keeps the Durable Object
 * invocation short, which is a separate hazard: an object held open for tens of
 * seconds gets reset out from under itself, and a deployed walk met exactly
 * that.
 */
interface DestroyBudget {
  calls: number;
  /** Wall clock at which the tick stops taking new work. */
  until: number;
}

/** True while a tick may still start more work. */
const destroyBudgetLeft = (budget: DestroyBudget): boolean =>
  budget.calls > 0 && Date.now() < budget.until;

/** The destroyer's single row, decoded. */
interface DestroyMetaRow {
  destroyId: string;
  status: DestroyStatus;
  phase: DestroyPhase;
  since: number;
  until: number;
  firstBucket: number;
  lastBucket: number;
  cursorBucket: number;
  cursorShard: number;
  cursorRun?: IndexScanCursor;
  matched: number;
  runs: number;
  queues: number;
  schedules: number;
  tags: number;
  tokens: number;
  indexBuckets: number;
  batches: number;
  bulks: number;
  ticks: number;
  error?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
}
/**
 * Overdue parked items re-kicked per dispatch. The scan is ordered by resume
 * time and stops here, so a queue holding thousands of legitimately parked runs
 * pays for the overdue ones and nothing else. Anything past the limit is picked
 * up by the next pass, which the sweep arms for itself.
 */
const PARKED_SWEEP_LIMIT = 20;
/**
 * One directory write a dynamic schedule owes. A put sends the schedule's row
 * as it stands when sent; a removal carries what it needs to name the row,
 * because the schedule it belonged to may be gone by then. `v` is the version
 * the write was owed at, which is how a write that a newer change replaced
 * while it was out is told apart from the one that replaced it.
 */
type ScheduleDirOp =
  | { op: "put"; v: number }
  | { op: "del"; taskId: string; id: string; v: number }
  /** Under `spill:<key>`: delete a payload copy in R2 that nothing refers to. */
  | { op: "drop"; v: number };

/**
 * Everything a schedule owes its directories, by target: `shard`, or
 * `owner:<externalId>`. One write per target, the latest, because each one
 * replaces the row the one before it would have written. `a` counts failed
 * rounds for the backoff and `at` is when the alarm retries.
 */
interface ScheduleDirOwed {
  ops: Record<string, ScheduleDirOp>;
  a: number;
  at?: number;
}

/**
 * A schedule's tick that keeps failing: `a` attempts so far, `since` the
 * first failure (virtual time), `at` the retry (real time), and `alerted` once
 * it has been reported. Cleared by the first tick that goes through, and by
 * any change that sets a new next tick.
 */
interface ScheduleTickFail {
  a: number;
  since: number;
  at: number;
  alerted?: boolean;
}

/**
 * What a change of a schedule's state tells the hub: drop its lease, keep it
 * for the next tick (`force` renews one already held), or nothing.
 */
type ScheduleHubPlan =
  | "drop"
  /** Drop the lease of a schedule a reconcile retired, telling the hub so (`listRetiredSchedules`). */
  | { retired: Omit<RetiredSchedule, "key"> }
  | { taskId: string; next: number; force?: boolean }
  | undefined;

/** What the alert hub remembers of a retired schedule; see {@link RetiredSchedule}. */
function retiredRecord(spec: ScheduleSpec): Omit<RetiredSchedule, "key"> {
  return {
    taskId: spec.taskId,
    cron: spec.cron,
    everyMs: spec.everyMs,
    timezone: spec.timezone,
    removedAt: spec.removedAt ?? 0,
  };
}

/** What a schedule's wake did: ticks it found late, or why its tick failed. */
interface ScheduleWake {
  late?: ScheduleKick["late"];
  error?: unknown;
}

/**
 * Delay before the alarm retries a directory write just owed. The write is
 * sent at once, before the call that owed it returns; this alarm is only the
 * net under an object reset while it was out.
 */
const SCHEDULE_DIR_FIRST_RETRY_MS = 1_000;
const ALERT_ACTIVITY_CAP = 500; // delivery log rows kept on the hub
/**
 * Depth readings kept per queue shard. Samples are written on the dispatch
 * path, which runs on the queue's existing alarm and on every enqueue, admit,
 * release, and finish. Nothing new wakes an idle queue, so a quiet queue
 * simply records nothing until it has work again: its buffer holds sparse
 * samples that reach further back than a busy queue's.
 */
const QUEUE_DEPTH_SAMPLES = 288;
/**
 * How long a run whose prune could not finish waits before trying again: its
 * archive refused the summary, or one of its index or tag rows could not be
 * deleted (see `#maybePrune`). It waits as long as it has already waited past
 * its prune time, at least an hour and at most a day, so the wait about
 * doubles each time; and up to a quarter more at random, so runs that
 * finished together do not retry together. Nothing is stored for it: the
 * run's `pruneAt` is the start of the wait.
 */
const PRUNE_RETRY_MIN_MS = 3_600_000;
/**
 * How long past its prune time a run's archive waits for a `payloads` option
 * (or its R2 binding) to come back before it archives the run's spilled values
 * as unreadable references. A missing option is a configuration mistake that
 * a deploy fixes, not proof that the values are gone, and the objects are
 * still in R2: archived and deleted meanwhile, the run would leave them there
 * for good and its archive would lack them.
 */
const ARCHIVE_UNCONFIGURED_GRACE_MS = 7 * 86_400_000;
const PRUNE_RETRY_MAX_MS = 86_400_000;
const pruneRetryDelay = (waited: number): number =>
  Math.min(PRUNE_RETRY_MAX_MS, Math.max(PRUNE_RETRY_MIN_MS, waited)) * (1 + Math.random() / 4);
/**
 * A shard walk's place (see `indexScan`) as its row stores it: the last row
 * read, as JSON `[listedAt, runId]`.
 */
function scanCursorText(cursor: IndexScanCursor | undefined): string | null {
  return cursor === undefined ? null : JSON.stringify([cursor.listedAt, cursor.runId]);
}

function scanCursorOf(raw: unknown): IndexScanCursor | undefined {
  if (typeof raw !== "string") return undefined;
  const [listedAt, runId] = JSON.parse(raw) as [number, RunId];
  return { listedAt, runId };
}

/**
 * Expired idempotency records one queue shard deletes per cleanup, and the
 * real time between cleanups that find fewer than that. A cleanup that fills
 * its batch runs again on the next dispatch.
 */
const IDEM_PURGE_BATCH = 200;
const IDEM_PURGE_INTERVAL_MS = 60_000;
/**
 * Duration samples one index object returns to the metrics plane, per task and
 * in total. A metrics request fans out to every index object in its window, so
 * these caps bound the whole reply: no shard can send an unbounded list, and a
 * shard holding more finished runs than the caps returns its newest.
 */
const METRICS_SAMPLES_PER_TASK_PER_SHARD = 40;
const METRICS_SAMPLES_PER_SHARD = 200;
/** Attempts per delivery, counting the inline one. Later attempts run on the hub alarm. */
const ALERT_DELIVERY_ATTEMPTS = 8;
const ALERT_RETRY_BASE_MS = 30_000;
const ALERT_RETRY_MAX_MS = 3_600_000;
/** Window an ack or snooze opens for a rule that has no throttle of its own. */
const ALERT_CONTROL_WINDOW_MS = 3_600_000;
/**
 * How long the hub remembers an occurrence key (see `alertOccurrenceKey`). A
 * repeat comes from the sender's own retries, whose ladder tops out at five
 * minutes (`RUN_RETRY_BACKOFF_MS`), so an hour covers a dozen of its slowest
 * steps.
 */
const ALERT_SEEN_MS = 3_600_000;
/**
 * The longest a sender may ask the hub to remember an occurrence key
 * (`notifyAlert`'s `keepMs`): a sender whose retries are further apart than
 * `ALERT_SEEN_MS` (a schedule's next tick) names how far.
 */
const ALERT_SEEN_MAX_MS = 400 * 86_400_000;
/**
 * Occurrence keys are `_rm_meta` rows: `alert_seen:<occurrence>` holds the
 * record, and `alert_seen_at:<15-digit time>:<occurrence>` orders them by age
 * so the hub's alarm expires them a bounded batch at a time.
 */
const ALERT_SEEN_PREFIX = "alert_seen:";
const ALERT_SEEN_AT_PREFIX = "alert_seen_at:";
/** The key after every `alert_seen_at:` key (';' follows ':'). */
const ALERT_SEEN_AT_END = "alert_seen_at;";
/** Keys the hub expires per alarm. Each is two row deletes. */
const ALERT_SEEN_EXPIRE_BATCH = 500;

/**
 * An occurrence key's record: when it was first seen, and either `true` once
 * every channel took it or the `<rule index>:<channel>` slots that have so far.
 */
interface OccurrenceRecord {
  at: number;
  done: true | string[];
}
/**
 * How long a token object keeps a completion no waiting run took. Entries
 * past this age count as absent.
 */
const TOKEN_BUFFER_TTL_MS = 30 * 86_400_000;
/**
 * `_rm_meta` key prefix of a completion no waiting run took, kept for a run
 * that registers later. The key ends in the time it is kept from, zero padded,
 * so key order is arrival order. The value is a one-line JSON head
 * (`KeptHead`), a newline, and the result as it arrived: a result can be as
 * large as a SQLite value, so each one has a row of its own rather than a
 * place in one shared list, and it is stored raw rather than escaped inside
 * the head.
 */
const TOKEN_KEPT_PREFIX = "token_kept:";
const TOKEN_KEPT_END = `${TOKEN_KEPT_PREFIX}￿`;
/**
 * Completions a token object keeps at once, taken or not. One more is
 * refused (the completing call answers false) until a run takes one or one
 * expires: refusing keeps `true` meaning "kept" and leaves the caller a
 * retry, where dropping an older one would lose a completion already
 * answered true.
 */
const TOKEN_KEPT_CAP = 10;
/**
 * How long a kept completion offered back to the run that took it stays that
 * run's: longer than a registration's own retries (`retryDOCall`) take, so a
 * retried registration of the same wait is handed what it took, not a
 * completion that arrived since for another run.
 */
const TOKEN_HANDED_BACK_MS = 60_000;
/**
 * How far before a run's creation a kept completion may have arrived and
 * still be the run's, on an id that has been used. Creation is stamped by
 * the queue shard (or the run, on a direct start) and arrival by the token
 * object, two objects that may run on two machines. The caller learns the
 * run's id before it completes the token, so by one clock arrival comes
 * after creation, but two clocks can disagree by a little. A tie goes to the
 * run, and so does a completion stamped up to this much earlier. What that
 * lets through: a completion meant for something else (a duplicate of an
 * earlier one) that arrived less than this before the run was created.
 */
const TOKEN_CLOCK_SKEW_MS = 100;
/** `_rm_meta` key prefix of a run registered on a token object. */
const TOKEN_WAITER_PREFIX = "token_waiter:";
/** End of the waiter key range. */
const TOKEN_WAITER_END = `${TOKEN_WAITER_PREFIX}\uffff`;
/**
 * Offers a token object makes at once: the first wave goes out inside the
 * completing call, so a token a few runs wait on has reached all of them when
 * the call returns, and each later wave is one of the alarm's.
 *
 * Fifty keeps the completing call's own subrequests (this wave, the hand-back
 * of kept results runs took, and the directory write with its retries) far under the
 * 1,000 a Workers Free invocation may make, and keeps the number of run
 * objects woken at the same moment, each running a pass of its own, modest.
 */
const TOKEN_DELIVERY_BATCH = 50;
/**
 * Offers one alarm invocation makes, eight waves of a batch: 400 calls, plus
 * a directory write, leaves more than half the 1,000-subrequest budget of a
 * Free invocation unused, so a slow wave or a retried directory call cannot
 * push it over. 10,000 waiters take 25 alarms.
 */
const TOKEN_DELIVERY_ALARM_OFFERS = 400;
/**
 * When the alarm takes a delivery over if the completing call never answers:
 * the object reset under it and the caller gave up. A caller that retries
 * hands it to the alarm at once.
 */
const TOKEN_DELIVERY_BACKSTOP_MS = 5_000;
/**
 * `_rm_meta` key of a token object's state row. The key is named for the
 * mark it first held, that the id was used; the row now also holds the
 * delivery in progress. It is there once a run's registration on the id has
 * to be remembered past the run's own waiter row, and its value is
 * `TOKEN_IDLE`, or, while a delivery is in progress, that delivery with the
 * result it carries (see `#tokenDelivery`). One row, so a delivery costs one
 * write to begin and one to end, and the id counts as used from the first
 * delivery on without a write of its own. A run that registers and finds no
 * state row is known by its waiter row (see `#tokenUsed`).
 */
const TOKEN_USED = "token_used";
/** The state row's value when no delivery is in progress. */
const TOKEN_IDLE = "1";
/**
 * `_rm_meta` key of the mark that a delivery's completing call has been
 * answered, so it cannot be refused now. The mark is a row of its own
 * because a retried call writes it while the delivery's own step may be
 * writing the delivery.
 */
const TOKEN_DELIVERY_ANSWERED = "token_delivery_answered";
/** `_rm_meta` key prefix of a delivery's result while a waiter row still owes it. */
const TOKEN_OWED_PREFIX = "token_owed:";
const TOKEN_OWED_END = `${TOKEN_OWED_PREFIX}\uffff`;

/** A token object's waiter row (see the token methods). */
interface TokenWaiterRow {
  /** Memo key of the wait the run registered. */
  w: string;
  /** A delivery this row is not owed: the run was offered it for an earlier wait. */
  done?: string;
  /** A delivery whose offer to this wait failed, and which it is still owed. */
  owe?: string;
  /** Who completed the delivery `owe` names, as `AuditActor` JSON, offered with it. */
  cb?: string;
  /** When `owe` was set, so the oldest debts are retried first. */
  since?: number;
  /** Retries of `owe` that failed, for the retry ladder. */
  tries?: number;
  /** When `owe` is retried next, in the object's clock. Set with `owe`. */
  due?: number;
}

/**
 * A completion being offered to a token's waiters, kept in `_rm_meta` from
 * before the first offer until the last, so a reset in between loses nothing.
 */
interface TokenDelivery {
  /** Names this delivery to the runs it is offered to, which answer a repeat as before. */
  id: string;
  /** When the completion arrived, which is when keeping it dates from. */
  at: number;
  /** The last waiter key this sweep offered it to; the next wave starts after it. */
  cursor: string;
  /** Some run resumed with it. */
  accepted: boolean;
  /** Who completed the token through a request, as `AuditActor` JSON: each wait it settles records it. */
  cb?: string;
}

/** The head of a kept completion's row (see `TOKEN_KEPT_PREFIX`). */
interface KeptHead {
  /**
   * When it arrived, in the object's clock. On a used id, a run created more
   * than `TOKEN_CLOCK_SKEW_MS` after this may not take it.
   */
  at: number;
  /** The delivery that offered it to the runs waiting then, when there were any. */
  d?: string;
  /** Who completed the token through a request, as `AuditActor` JSON. */
  cb?: string;
  /** The run and wait that took it, which are handed it again until they are past it. */
  by?: { runId: RunId; waitKey: string };
  /**
   * When it was offered back to the run that took it (`#handBackTaken`). It
   * stays that run's for `TOKEN_HANDED_BACK_MS` more, for a registration of
   * the same wait still being retried, and counts toward no cap.
   */
  handed?: number;
}

/** A kept completion's row, without its result. */
interface KeptEntry extends KeptHead {
  metaKey: string;
}

type DeliveryStep = { finished: true; answer: boolean } | { finished: false };
/**
 * Members a batch object records on the run that made the call. A batch has no
 * size limit, and one `run_child` row per member would put the growth this
 * design removes from the parent's replay back into the parent's storage. The
 * first members stay linked, so a batch small enough to read in a waterfall is
 * fully linked; past that the batch object is the listing.
 */
const BATCH_CHILD_RECORD_CAP = 200;
/** Max runs flushed per coalesced index/tag/batch slice on a queue shard. */
const FINISH_BATCH_MAX = 32;
/** Launch another concurrent finish worker immediately once pending finishes reach this count. */
const FINISH_BATCH_EAGER = 16;
/** Cap on concurrent finish flush workers per queue shard (prevents head-of-line blocking). */
const MAX_CONCURRENT_FINISH_FLUSHES = 8;
/** Delay before a fast-finishing run writes an initial "running" index row. */
const INITIAL_INDEX_DEFER_MS = 50;
/** Crash-safety backstop alarm while a newly sealed batch drains its first chunk immediately. */
const BATCH_SEAL_BACKSTOP_MS = 2_000;
/** Grace window before re-arming an overdue alarm armed by this live instance (avoids alarm-reset starvation). */
const ALARM_OVERDUE_REARM_MS = 500;
/**
 * Backlog-admission stride for rotating Queue DO's `IoContext` via a
 * `queue.finish()` RPC. Cloudflare caps simultaneous outgoing subrequests per
 * invocation (`IoContext`) at 6; sending 1 in 2 backlog-admitted flat root runs
 * back through `queue.finish()` guarantees fresh `IoContext`s even while
 * `enqueue()` is flooding (so there is zero cliff when `enqueue()` stops) and
 * keeps each `IoContext` well below 6 concurrent `stub.start()` calls, while
 * adding 0 extra RPCs on non-backlog (`enqueue` direct-admit) workloads.
 */
const IO_CONTEXT_REFRESH_STRIDE = 2;
/**
 * Lighter `IoContext` rotation stride while `enqueue()` is actively arriving:
 * incoming `enqueue()` RPCs already refresh Queue DO's `IoContext`, so 1 in 8
 * cuts `queue.finish()` RPCs on saturated single-shard floods by 4x while still
 * leaving ~25 in-flight runs ready to rotate cleanly the instant `enqueue()` stops.
 */
const IO_CONTEXT_REFRESH_FLOOD_STRIDE = 4;
/** Window after the last `enqueue()` during which the lighter flood stride applies. */
const IO_CONTEXT_FLOOD_WINDOW_MS = 100;
/**
 * Window after a recent `enqueue()` during which a non-backlog `callerFinishes`
 * completion may buffer its `DELETE FROM queue_item` to piggyback onto the very
 * next `enqueue()` transaction (cutting Queue DO SQLite output-gate commits on
 * single-shard floods in half without adding rows written or DO requests).
 */
const DIRECT_DELETE_WINDOW_MS = 20;
/** Fallback flush interval for buffered direct deletes when enqueues stop. */
const DIRECT_DELETE_FLUSH_MS = 8;
/** Maximum buffered direct deletes before forcing an immediate flush. */
const DIRECT_DELETE_MAX = 16;
/** Interval between sweeps while a cancellation unwinds a batch. */
const BATCH_CANCEL_SWEEP_MS = 1_000;
/**
 * Sweeps a cancellation makes before it settles whatever is left as canceled.
 * A member whose child never reports back must not leave the batch, and the
 * parent waiting on it, outstanding forever.
 */
const BATCH_CANCEL_SWEEPS = 30;
/**
 * Ladder the batch object climbs while it still owes its parent a wake: 200ms,
 * doubling, then one push per ceiling for as long as it takes.
 *
 * There used to be a budget here of eight attempts, after which the batch
 * recorded itself notified and never asked again. The budget was written for a
 * parent that is late to its entry (one whose object reset between memoizing
 * the spawn and creating it, or whose `$spawn` is being retried because a seal
 * landed and its response did not), and for that case it has been superseded:
 * the parent reads the batch itself on the way into the park, so a completion
 * no push ever delivered is still there to be collected. See
 * `#pullBatchCompletion`.
 *
 * What the budget could not survive is a parent that IS parked, with a live
 * entry, behind a transport that is down. Every push fails, `retryDOCall`
 * exhausts, the attempts run out against a parent that is perfectly healthy and
 * simply unreachable, and the batch latches. The pull does not save that
 * parent, because the pull runs on the way into a park and this parent is
 * already parked; a batch wait carries no timeout, so nothing re-kicks it
 * either. The wake is not delayed, it is discarded, and the workflow is
 * stranded for good.
 *
 * So attempts no longer end anything. Only an answer does:
 *
 *   - the parent reads terminal, so there is nothing left to wake;
 *   - the parent's object holds no state at all, so retention took it (or the
 *     id never started) and the wake is owed to nobody. `getState` throws
 *     "run not started" or "not initialized" for both, and this batch treats
 *     that as terminal and latches, because a parent that no longer exists
 *     cannot be waited on by anything;
 *   - the parent collected the completion itself and said so, through
 *     `batchWakeTaken`.
 *
 * Anything else is a transport failure, which says nothing about the parent, so
 * the ladder keeps climbing. The cost of that is one push per ceiling against a
 * genuinely unreachable parent, forever, which is the trade being made
 * deliberately: the alternative is a permanently stranded workflow. The outer
 * bound is retention. The batch's own prune alarm still wins whenever it is due
 * sooner (see `#armBatchAlarm`), and the parent's retention eventually makes
 * `getState` read as missing, which latches. Neither one leaves the poll
 * running against nothing.
 */
const BATCH_NOTIFY_BASE_MS = 200;
const BATCH_NOTIFY_CEIL_MS = 600_000;
/**
 * Delay before the next push, indexed by attempts already spent. The exponent
 * is clamped before the doubling rather than after, so an attempt count that
 * has been climbing for a week cannot turn `2 ** attempts` into `Infinity` on
 * its way into the `Math.min`.
 */
const batchNotifyBackoff = (attempts: number, ceilMs: number): number =>
  scaledMs(Math.min(BATCH_NOTIFY_BASE_MS * 2 ** Math.min(Math.max(attempts, 0), 20), ceilMs));
/**
 * Cadence of the reconcile a sealed batch runs against its own members, in real
 * milliseconds: the first pass, then doubling to a ceiling.
 *
 * A batch learns that a child finished by being told, once per child, on the
 * child's terminal duty list. That report is the whole mechanism, so if it dies
 * the batch waits for a message that is never coming: `sealed=true total=800
 * created=800 settled=788` with all twelve stragglers already terminal on disk.
 * The parent parked on that batch waits with it, forever, for work that is
 * done.
 *
 * So the batch asks instead of only listening. The cadence is deliberately slow
 * and backs off hard, because being told is the fast path and this is the path
 * that only matters when the fast one broke: a healthy batch settles long
 * before the first pass, and a batch whose children are genuinely still running
 * must not turn into a poll of its own members. Progress resets the backoff,
 * since a batch that just reclaimed a lost member is likely to have more.
 */
const BATCH_RECONCILE_BASE_MS = 30_000;
const BATCH_RECONCILE_MAX_MS = 300_000;
/**
 * Members one reconcile pass reads. A batch has no size limit, so the pass
 * takes a slice and resumes from a persisted cursor, rather than opening every
 * outstanding member run in one tick.
 */
const BATCH_RECONCILE_CHUNK = 100;
/** Reconcile delay for the number of passes that have found nothing. */
const batchReconcileBackoff = (base: number, attempts: number): number =>
  scaledMs(Math.min(base * 2 ** Math.min(attempts, 5), BATCH_RECONCILE_MAX_MS));
/**
 * Enqueue attempts a batch makes for one member before it will call the member
 * dead.
 *
 * A throw from `enqueueMany` does not mean the enqueue did not happen. The
 * response can be lost over an effect that landed, and when it is, the member
 * is running while the batch believes it never started. `enqueueMany` is
 * idempotent per run id (the run id is written to the member row before the
 * call, and the queue admits on `child:<runId>`), so the honest answer to a
 * failed enqueue is to try it again rather than to record a verdict from one
 * throw. A landed enqueue also settles the member on its own, through the
 * child's own report, which takes it out of `pending-create` without this loop
 * having to notice.
 *
 * The budget is what stops a queue that is genuinely gone from holding the
 * batch, and the parent waiting on it, open forever.
 */
const BATCH_CREATE_ATTEMPTS = 6;
/**
 * Backoff between those attempts, in real milliseconds, indexed by attempts
 * spent and clamped to the last entry. Much shorter than the run-side ladder:
 * this one runs while a batch is mid-create with a parent parked on it, and the
 * whole budget is meant to be spent in seconds rather than in minutes.
 */
const BATCH_CREATE_BACKOFF_MS = [50, 100, 250, 500, 1_000, 2_000];

const batchCreateBackoff = (attempts: number): number =>
  scaledMs(BATCH_CREATE_BACKOFF_MS[Math.min(Math.max(attempts, 1), BATCH_CREATE_BACKOFF_MS.length) - 1]!);
/**
 * Backoff for the two run-side self-heal alarms: the resume retry a run arms
 * when its wake could not reach the queue (or, for a `pending-version` run,
 * when the queue has not confirmed its release), and the terminal duty retry it arms
 * while it still owes somebody something. Indexed by attempts spent, clamped to
 * the last entry, so a target that stays down is retried forever at five
 * minutes rather than being given up on. Giving up is what stranded the run in
 * the first place. Retention does not cut them short either: a run is pruned
 * only once it owes nothing (see `alarm`).
 *
 * These are REAL milliseconds. Durable Object alarms are real time, and both of
 * these are engine recovery rather than anything a task asked for: they have to
 * fire whether or not a test or a local run advances the virtual clock, and a
 * virtual-clock jump must not be able to burn the whole backoff ladder at once.
 * Retention (`#armPruneAlarm`) is on real time for its own reason, spelled out
 * there: advancing a test clock must not delete a run mid-assertion.
 */
const RUN_RETRY_BACKOFF_MS = [200, 500, 1_000, 5_000, 15_000, 60_000, 300_000];

const runRetryBackoff = (attempts: number): number =>
  scaledMs(RUN_RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 1), RUN_RETRY_BACKOFF_MS.length) - 1]!);

/**
 * The ladder a queue shard climbs while it holds `pending-version` runs: first
 * check a minute after a task's first run parks there, doubling to one an
 * hour, and hourly from then on for as long as any such run stays parked.
 *
 * The shard owns the check rather than each run, because one check covers
 * every run it holds: it reads the distinct task ids of its marked items, asks
 * this Worker's registry about each, and makes one read of the app registry
 * for the rest. A parked run therefore costs what any run costs once, an
 * object, an index row and the pass that found its task missing, and nothing
 * afterwards however long it waits. A shard checking hourly is about 24 reads
 * a day, and it never stops: a task that comes back a month later is still
 * found within the hour.
 *
 * The ladder starts again at its first rung whenever a task id that was not
 * marked on the shard becomes marked, so a freshly broken task is noticed
 * quickly after its fix. Further runs of a task already marked do not move
 * it, so a busy producer pointed at a missing task cannot keep the shard on
 * its shortest interval. Nor does a task the shard itself put back in line
 * moments before: see `#markPendingVersion`.
 *
 * The ladder is on the queue's own clock, like `score`, so a test steps it by
 * advancing the queue.
 */
const PENDING_VERSION_FIRST_CHECK_MS = 60_000;
const PENDING_VERSION_MAX_CHECK_MS = 3_600_000;

/**
 * What a run still owes the rest of the engine after it reaches a terminal
 * state, in the order the terminal sequence performs them.
 *
 *   `index`          the read-plane row for the final status, plus one per tag
 *   `finish`         the queue shard's slot and dedup key release
 *   `notify`         the waiting parent's waitpoint, or the batch member settle
 *   `cancel-batches` unwind batches this run was still waiting on (cancel only)
 *   `alert`          the `run.failed` alert (failure only)
 *
 * Every one of them is idempotent, which is what lets the list be retried:
 *
 *   `index` upserts the run's one row (`ON CONFLICT ... DO UPDATE`), keeping
 *      the newer of two writes;
 *   `finish` deletes the queue item and the dedup key by run id, so a repeat
 *      finds nothing and deletes nothing;
 *   `notify` goes to `completeWaitpoint`, which reports false for a token that
 *      already produced its result rather than applying it twice, or to
 *      `settleBatchMember`, which records an outcome only for a member that has
 *      not settled and re-runs only the completion check;
 *   `cancel-batches` calls `cancelBatch`, which seals and unwinds a batch that
 *      is already sealed or unwinding without changing it;
 *   `alert` re-emits an event the hub deduplicates on its own throttle.
 *
 * Retention is not a duty: the first pass over the list writes `prune_at`,
 * whatever else that pass lands. The run is not pruned while any duty is
 * owed, though: its alarm drives the list first and returns while the list
 * still has work, and the list retries without a cap, so a duty that never
 * lands keeps the run.
 */
type RunDuty = "index" | "finish" | "notify" | "cancel-batches" | "alert";

/** Duties a run owes on each of the three ways it can reach a terminal state. */
const DUTIES_COMPLETED: readonly RunDuty[] = ["index", "finish", "notify"];
const DUTIES_FAILED: readonly RunDuty[] = ["index", "finish", "notify", "alert"];
const DUTIES_CANCELED: readonly RunDuty[] = ["index", "finish", "notify", "cancel-batches"];

/** Outstanding duties and the retries spent on them, as stored in run meta. */
interface DutyRecord {
  /** Duties still owed, in execution order. */
  p: RunDuty[];
  /** Retry rounds spent on the list so far, for the backoff. */
  a: number;
}

/**
 * How long a schedule's lease on the alert hub's watchdog registry lasts. A
 * schedule tells the hub "expect to hear from me by T" and calls again by T,
 * which it does on the tick before T, so a schedule that fires every minute
 * calls the hub about once an hour (60 to 75 minutes, with its jitter) instead
 * of on every tick. One whose ticks are further apart than this calls on every
 * tick, by its next tick.
 */
const SCHEDULE_LEASE_MS = 3_600_000;
/** Most a schedule's lease is lengthened by, per schedule, to spread renewals. */
const SCHEDULE_LEASE_JITTER_MS = 900_000;
/** Time past its lease before the hub counts a schedule as dead. */
const SCHEDULE_GRACE_MS = 900_000;
/**
 * Interval between watchdog sweeps of the schedule registry. A lost alarm is
 * found at most lease + jitter + grace + sweep after the tick it lost (105
 * minutes),
 * and grace after it at the least, for a schedule whose ticks are an hour or
 * more apart.
 */
const SCHEDULE_SWEEP_MS = 900_000;
/** Overdue registry rows one sweep reads and kicks. */
const SCHEDULE_SWEEP_BATCH = 100;
/** Kicks one sweep has out at a time. */
const SCHEDULE_SWEEP_PARALLEL = 10;
/**
 * How long a sweep waits for one kick before it counts it unanswered. A
 * schedule is reported unreachable only when two sweeps in a row get no
 * answer, so one that is truly gone is reported a sweep later than it is found.
 */
const SCHEDULE_KICK_TIMEOUT_MS = 15_000;
/**
 * Most retired schedules the alert hub remembers (`listRetiredSchedules`).
 * Past it the oldest retirement is forgotten. Retirements are rare, so this
 * holds months of them, in one `_rm_meta` row.
 */
const RETIRED_SCHEDULES_MAX = 100;
/**
 * Most bytes of that `_rm_meta` row. A retirement carries an id, a task id,
 * a cron and a time zone from the code, so the entry cap alone does not
 * bound the row; past this the oldest retirements are forgotten too. 100
 * ordinary retirements take about 12 KiB.
 */
const RETIRED_SCHEDULES_MAX_BYTES = 64 * 1024;

/**
 * The class `defineRunmill` returns. The Durable Object's RPC methods are
 * internal, so callers outside the engine see a plain `DurableObject`, and
 * the published declarations need not name any engine type.
 */
export type RunmillClass<Env = unknown> = new (ctx: DurableObjectState, env: Env) => DurableObject<Env>;

/**
 * Create the Durable Object class that runs the task registry. Every engine
 * object shares one namespace, and its environment-prefixed name selects its
 * role. Two important forms are:
 *
 *   `${env}:run:${runId}` stores replay state, alarms, and waitpoints.
 *   `${env}:queue:${name}` orders pending runs and owns concurrency leases.
 *
 * Waiting runs release their concurrency slot and acquire a new slot before
 * resuming. Queues dispatch due runs in ascending score order.
 */
export function defineRunmill<Env = unknown>(
  registry: TaskRegistry,
  opts: RunmillOptions = {}
): RunmillClass<Env> {
  const bindingName = opts.binding ?? "RUNMILL";
  // A binding named without a class gets no fallback: the default export
  // may be another Runmill class in the same Worker.
  const className = opts.className ?? (opts.binding === undefined ? "Runmill" : undefined);
  const namespaceSource = { binding: bindingName, className };
  validateIndexConfig(opts.index);
  const retention = {
    completedMs: parseDuration(opts.retention?.completedRuns ?? "14d"),
    failedMs: parseDuration(opts.retention?.failedRuns ?? "60d"),
    archiveTo: opts.retention?.archiveTo,
  };
  // Each task's own periods, parsed once here so a bad one fails at startup
  // as a bad global one does. Sized by the registry, not by load.
  const taskRetention = new Map<string, { completedMs?: number; failedMs?: number }>();
  for (const [taskId, task] of Object.entries(registry)) {
    const own = task.retention;
    if (own === undefined) continue;
    if (typeof own !== "object" || own === null || Array.isArray(own)) {
      throw new EngineError(
        `task "${taskId}": retention must be an object such as { completedRuns: "1h" } (got ${JSON.stringify(own)})`
      );
    }
    const period = (key: "completedRuns" | "failedRuns"): number | undefined => {
      const input = own[key];
      if (input === undefined) return undefined;
      let ms: number;
      try {
        ms = parseDuration(input);
      } catch (err) {
        throw new EngineError(`task "${taskId}": retention.${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (ms < MIN_TASK_RETENTION_MS) {
        throw new EngineError(
          `task "${taskId}": retention.${key} is ${JSON.stringify(input)}, below the 10 minute floor for a task's own retention`
        );
      }
      return ms;
    };
    taskRetention.set(taskId, { completedMs: period("completedRuns"), failedMs: period("failedRuns") });
  }
  const cancelRecordTtlMs =
    opts.retention?.cancelRecords === undefined
      ? DEFAULT_CANCEL_RECORD_TTL_MS
      : parseDuration(opts.retention.cancelRecords);
  for (const [name, config] of Object.entries(opts.queues ?? {})) {
    const shards = config.shards;
    if (shards === undefined) continue;
    if (!Number.isInteger(shards) || shards < 1 || shards > MAX_QUEUE_SHARDS) {
      throw new EngineError(
        `queue "${name}": shards must be a whole number from 1 to ${MAX_QUEUE_SHARDS} (got ${shards})`
      );
    }
  }
  const spillThreshold = opts.payloads?.threshold ?? DEFAULT_SPILL_THRESHOLD;
  // A value at or under the threshold stays in the run's record, which
  // holds at most `MAX_INLINE_BYTES` of one.
  if (opts.payloads && (!Number.isInteger(spillThreshold) || spillThreshold < 1 || spillThreshold > MAX_INLINE_BYTES)) {
    throw new EngineError(
      `payloads.threshold must be a whole number of bytes from 1 to ${MAX_INLINE_BYTES} ` +
        `(got ${opts.payloads.threshold})`
    );
  }
  const spill = opts.payloads
    ? { binding: opts.payloads.spillTo, threshold: spillThreshold }
    : undefined;
  // Kept whole and read at each use: `minIntervalMs` may be a live getter.
  const scheduleSettings = opts.schedules;
  const logCap = opts.logs?.keep ?? DEFAULT_LOG_CAP;
  if (!Number.isInteger(logCap) || logCap < 1) {
    throw new EngineError(
      `logs.keep must be a whole number of at least 1 (got ${opts.logs?.keep})`
    );
  }
  const streamCap = opts.streams?.keep ?? DEFAULT_STREAM_CAP;
  if (!Number.isInteger(streamCap) || streamCap < 1) {
    throw new EngineError(
      `streams.keep must be a whole number of at least 1 (got ${opts.streams?.keep})`
    );
  }
  const spanCap = opts.trace?.keep ?? DEFAULT_TRACE_CAP;
  if (!Number.isInteger(spanCap) || spanCap < 1) {
    throw new EngineError(
      `trace.keep must be a whole number of at least 1 (got ${opts.trace?.keep})`
    );
  }
  const batchAppendChunk = opts.batch?.appendChunk ?? BATCH_APPEND_CHUNK;
  const batchCreateChunk = opts.batch?.createChunk ?? BATCH_CREATE_CHUNK;
  const batchReconcileMs = opts.batch?.reconcileMs ?? BATCH_RECONCILE_BASE_MS; // scaled where used
  const batchNotifyCeilMs = opts.batch?.notifyCeilMs ?? BATCH_NOTIFY_CEIL_MS; // scaled where used
  for (const [name, value] of [
    ["appendChunk", batchAppendChunk],
    ["createChunk", batchCreateChunk],
    ["reconcileMs", batchReconcileMs],
    ["notifyCeilMs", batchNotifyCeilMs],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new EngineError(`batch.${name} must be a whole number of at least 1 (got ${value})`);
    }
  }
  const bulkResolveSlice = opts.bulk?.resolveSlice ?? BULK_RESOLVE_SLICE;
  const bulkActChunk = opts.bulk?.actChunk ?? BULK_ACT_CHUNK;
  const bulkActConcurrency = opts.bulk?.actConcurrency ?? BULK_ACT_CONCURRENCY;
  for (const [name, value] of [
    ["resolveSlice", bulkResolveSlice],
    ["actChunk", bulkActChunk],
    ["actConcurrency", bulkActConcurrency],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new EngineError(`bulk.${name} must be a whole number of at least 1 (got ${value})`);
    }
    if (name === "actChunk" && value > BULK_ACT_MAX) {
      throw new EngineError(
        `bulk.actChunk must be at most ${BULK_ACT_MAX} (got ${value}): a replay target is up to two ` +
          `Durable Object calls of three attempts each, and one tick may make 1,000 calls to internal services ` +
          `on the Workers Free plan`
      );
    }
  }
  const pvFirstCheck = opts.pendingVersion?.firstCheck;
  const pvMaxCheck = opts.pendingVersion?.maxCheck;
  const pvFirstCheckMs =
    pvFirstCheck === undefined ? PENDING_VERSION_FIRST_CHECK_MS : parseDuration(pvFirstCheck); // scaled where used
  const pvMaxCheckMs = pvMaxCheck === undefined ? PENDING_VERSION_MAX_CHECK_MS : parseDuration(pvMaxCheck); // scaled where used
  for (const [name, value] of [
    ["firstCheck", pvFirstCheckMs],
    ["maxCheck", pvMaxCheckMs],
  ] as const) {
    if (!(value >= 1)) {
      throw new EngineError(`pendingVersion.${name} must be a duration of at least 1ms (got ${value}ms)`);
    }
  }
  /** Interval a queue shard waits at `rung` of its pending-version ladder, from 0. */
  const pvCheckDelay = (rung: number): number =>
    scaledMs(Math.min(pvMaxCheckMs, pvFirstCheckMs * 2 ** Math.min(Math.max(rung, 0), 30)));
  const destroyTickCalls = opts.destroy?.tickCalls ?? DESTROY_TICK_CALLS;
  // Two, because some steps cost two calls that have to land in one tick: a
  // schedule is deactivated and then wiped, the index plan asks the queue
  // directory and then the index directory, and an index page is read before
  // a run on it is destroyed. One call a tick would repeat the first forever.
  if (!Number.isInteger(destroyTickCalls) || destroyTickCalls < 2) {
    throw new EngineError(
      `destroy.tickCalls must be a whole number of at least 2 (got ${destroyTickCalls})`
    );
  }
  /** Shards configured for a queue, by its base name. */
  const shardsOf = (queue: string) => opts.queues?.[queue]?.shards ?? 1;
  const appFetch: (url: string, init: RequestInit) => Promise<Response> =
    opts.apps?.fetch ?? ((url, init) => unwatchedFetch(url, init));
  const sessionGraceMs = opts.apps?.sessionGraceMs ?? DEFAULT_SESSION_GRACE_MS; // scaled where used
  const alertChannels: Record<string, AlertChannel> = opts.alerts?.channels ?? {};
  validateAlertRules(opts.alerts?.rules ?? []);
  const alertRules = (opts.alerts?.rules ?? []).map((rule) => ({
    on: rule.on,
    channels: rule.channels,
    queue: rule.queue,
    threshold: rule.threshold ?? 0,
    throttleMs: rule.throttle === undefined ? 0 : parseDuration(rule.throttle),
  }));
  /**
   * Depth one shard of `queue` must reach for a rule to fire. A shard counts
   * only its own items, so the rule's threshold splits the same way the
   * concurrency budget does.
   */
  const shardThreshold = (rule: { threshold: number }, queue: string) =>
    Math.max(1, Math.ceil(rule.threshold / shardsOf(queue)));

  return class Runmill extends DurableObject<Env> {
    #sql: SqlStorage;
    /** True once `#ensure` has opened this object's storage, or found none. */
    #ready = false;
    /**
     * True once this object has storage: a format version and the `object`
     * row. Storage is created only where the object's role is known (see
     * `#create`), so an object that is only read, or only asked about,
     * stays empty.
     */
    #stored = false;
    /** What the format row says the object is: its role and its name, while `#stored`. */
    #object?: StoredObject;
    /**
     * The lazy tables an object has, read from its schema once per wake the
     * first time a lazy table is asked about (see `#has`).
     */
    #tables?: Set<string>;
    #clockOffset = 0;
    /**
     * True while an environment destroy tick is running.
     *
     * A tick spends most of its time awaiting calls to other objects, and this
     * object's input gate is open across those awaits: that is the same
     * property that makes a queue unable to await its own dispatches. So the
     * alarm and an explicit `kickDestroy` can both be inside a tick at once,
     * each reading the cursor the other has not written back yet, walking the
     * same page and counting the same runs twice.
     *
     * One flag in memory is enough because one object is one instance: every
     * call to this destroyer lands here. A reset clears the flag along with the
     * instance, which is correct, because the tick it was guarding died with it.
     */
    #destroyTicking = false;
    /**
     * The index objects the destroy walk visits next, read ahead a page at a
     * time (see `#indexWalkFrom`), for the walk and phase in `key`. Kept
     * across ticks, so a tick paced down to one call still visits an object
     * instead of spending its call on the page. At most a page, and lost with
     * the instance, which reads the page again.
     */
    #destroyAhead?: { key: string; places: IndexPlace[] };
    #name?: ParsedDOName;
    /**
     * Values fetched back from R2, by object key. Spilled values never change,
     * so this only saves refetching. Eviction clears it, which costs one
     * fetch.
     */
    #spilled = new Map<string, string>();
    /** Schedule payload copies being written to R2, not yet committed or dropped. */
    #spillInFlight = new Set<string>();
    /**
     * The peak of this instance's depth readings in the newest sample bucket,
     * and what it last wrote to that bucket's row (see `#sampleDepth`).
     */
    #depthSample?: QueueDepthSample;
    #depthStored?: QueueDepthSample;
    /**
     * Real time and result of this shard's last count of its waiting,
     * executing, parked and due items and its lanes, each paced on its own
     * size (see `#paced`). The depth sample and `stats` share them.
     */
    #counted = freshCounts();
    /**
     * Dispatches whose run could not be read, by run and lease, with when to
     * ask again; see `#sweepLostDispatch`. In memory: an evicted instance
     * asks again on its first dispatch, which is what a backoff starts with.
     */
    #unreadable = new Map<string, { streak: number; retryAt: number }>();
    /** Real time of this shard's next lane record check; see `#checkLanes`. */
    #laneCheckAt?: number;
    /** Real time until which this shard is taken to hold nothing the lane check reads; see `#laneCheckEmpty`. */
    #laneEmptyUntil = 0;
    /** Whether this shard's `queue_item` is known to have its `initiator` column (see `#initiatorColumn`). */
    #hasInitiatorColumn = false;
    /**
     * Set while a dispatch pass too deep to start runs has left admissible
     * items to the alarm, until a pass that can start them takes its turn at
     * admission. A pass that was out on a sweep's read meanwhile sets the
     * alarm last, from a list made before those items were free to go, and
     * this is how it knows to keep the alarm at now. In memory: it only
     * matters between passes of one instance, and a reset ends them both
     * with the deep pass's alarm in place.
     */
    #handedOff = false;
    /** The app pass `#appProgressed` last ran for, so it reads storage once a pass. */
    #progressedPass = -1;
    /**
     * A queue shard's breakers for apps whose passes keep failing (see
     * `breaker.ts`). In memory by design: a reset loses them, and the shard
     * then admits as a queue with no breaker does until two runs fail again.
     */
    #breakers = new AppBreakers();
    /**
     * Lanes admission found to admit nothing while a breaker is open, so it
     * skips them (see `HeldLanes`). In memory, like the breakers; forgotten
     * when none is open.
     */
    #heldLanes = new HeldLanes();
    /**
     * Real time this instance was made. A dispatch leased before it was sent
     * by an earlier instance, which a reset may have cut off before the call
     * went out (see `#restartLostStart`).
     */
    readonly #bornAt = Date.now();
    /**
     * Whether the alarm storage reports is one this instance armed: it set or
     * deleted an alarm, or one fired on it (the platform clears an alarm as
     * it fires, so anything stored after is this instance's). Until then a
     * stored alarm may be one that will never fire: local workerd goes on
     * reporting a persisted alarm after a restart and never fires it. A guard
     * that would keep a stored alarm instead sets it once when this is false,
     * at most once in an instance's life, and only when the instance finds an
     * alarm pending that it would have kept. Cloudflare does fire such an
     * alarm (measured), so there the extra set buys nothing; it is kept for
     * local development, where a restart is routine, and `setAlarm` does not
     * show among the rows Cloudflare's analytics bill.
     */
    #alarmArmedHere = false;
    /** Monotonic epoch guarding async `#alarmAt` updates against concurrent `alarm()` firings. */
    #alarmEpoch = 0;
    /** Cached alarm timestamp (ms), `null` when known unset, `undefined` when unknown. */
    #alarmAt: number | null | undefined = undefined;
    /** Whether this run object has written any memo key (`false` on a fresh run until first put). */
    #hasMemos: boolean | undefined = undefined;
    /** Cached UTF-8 encoding of `run.payload` so repeated `#putRun` writes do not re-encode it. */
    #payloadBytes: { text: string; bytes: Uint8Array } | undefined = undefined;
    /**
     * Runs this instance has sent a lost start again for (see
     * `#restartLostStart`): one each, however many repeats follow. A run is
     * added only when a repeat finds its start lost, which is rare.
     */
    readonly #restarted = new Set<RunId>();
    #idemPurgeAfter = 0;
    /**
     * Expiry the current run of full purge batches has reached, so the next
     * batch starts there instead of reading again every held key ahead of
     * it. Back to the start whenever a batch comes back short.
     */
    #idemPurgeFrom = 0;
    /** True while a pass executes in this object. See `#replayPass`. */
    #localPass = false;
    /**
     * The `start` and `resume` calls in flight on this object, oldest first
     * (see `CallerDuties`). A call is in the set from its first line to its
     * last: it reads the run for its reply as it ends, with nothing awaited
     * after that read while the run is unsettled, so a settle that sees the
     * call is one its reply reports.
     */
    readonly #callers = new Set<CallerDuties>();
    /** Consecutive `callerFinishes` kicks launched on this queue shard since its last incoming RPC/alarm (`IoContext` refresh counter). */
    #ioCtxKicks = 0;
    /** Completed direct-admit run ids buffered to piggyback their `DELETE` onto the next `enqueue` tx. */
    #pendingDirectDeletes: RunId[] = [];
    #directDeleteTimer: ReturnType<typeof setTimeout> | undefined = undefined;
    #directDeleteResolve: (() => void) | undefined = undefined;
    #lastEnqueueAt = 0;
    /**
     * Items offered to `#admit` by this instance (one per item of
     * `enqueueMany`), deduplicated ones included: a sign of traffic, not a
     * count of stored items. A finish compares it with the count when its run
     * was kicked, as a buffered delete only pays off when another enqueue is
     * there to carry it.
     */
    #enqueues = 0;
    /** Earliest virtual time when a queue sweep (lost-dispatch, stale lease, parked, pv) is next due. */
    #queueSweepDueAt: number | undefined = undefined;
    /** Run ids currently queued or flushing in `#finishSettled` (deduplicates repeats, bounded by executing slots). */
    #finishingIds = new Set<RunId>();
    /** Pending non-batch settled runs waiting for a finish flush worker. */
    #pendingFinishes: Array<{
      runId: RunId;
      status: "completed" | "failed" | "canceled";
      chain: number;
      indexWrite?: IndexWriteSpec;
      resolve: () => void;
    }> = [];
    #activeFinishFlushes = 0;
    #finishMicrotaskScheduled = false;
    /** Pending batch-member settled runs coalesced per macrotask (reentrant-safe for nested batches). */
    #pendingBatchFinishes: Array<{
      runId: RunId;
      status: "completed" | "failed" | "canceled";
      chain: number;
      indexWrite?: IndexWriteSpec;
      batchNotify: BatchNotifySpec;
      resolve: () => void;
    }> = [];
    #batchFinishTimer: ReturnType<typeof setTimeout> | undefined = undefined;
    /** `${runId}:${lease}` keys currently being checked by `#sweepLostDispatch` (single-flight guard). */
    #checkingDispatch = new Set<string>();
    /** Coalesced background dispatch state (triggered by finish slices without blocking them). */
    #dispatchInFlight = false;
    #dispatchAgain = false;
    #dispatchScheduled = false;
    #dispatchNextChain = 0;
    #dispatchPendingChain = false;
    /** Passes this instance is running or settling (see `#passHere`). */
    #passesHere = new Set<number>();
    /**
     * How many engine calls separate the call that last began work on this
     * run (a `start`, a `resume`, a parent's wake by its child's notify) from
     * the head of its call chain; the run's alarm begins a chain of its own.
     * Every call the run then makes that can lead to a dispatch carries one
     * more, so its queue can tell when the chain nears the platform's depth
     * limit (see `DISPATCH_CHAIN_MAX`). In memory, because it describes a
     * call in flight, which a reset ends anyway. One field for the object, so
     * a call that arrives while a pass is out sets it too and the last one
     * wins. That is how the platform is believed to charge depth: an object's
     * outgoing call counts from the newest request it is serving, not from
     * the one the call belongs to.
     *
     * A known undercount: the alarm zeroes it, and a `start`, `resume` or
     * wake overwrites it, while a deeper pass is still in flight here. That
     * pass's later calls then carry the smaller count, and the margin under
     * the bound has to cover them.
     */
    #chain = 0;
    /**
     * True once this queue instance has made its pending-version check due.
     * New code only ever runs in a fresh instance, so the first dispatch of
     * each instance is the moment the queue may be running code that brings
     * a missing task back. See `#checkPendingVersion`.
     */
    #pendingVersionStartChecked = false;
    /** The last `seq` this instance gave an item on a queue shard. */
    #seqLast = 0;
    /**
     * Executing items on this queue shard's default lane (no concurrency
     * key), as this instance counts them; undefined until admission first
     * asks. The lane has no record (see `LANE_TRIGGERS`), and counting it
     * through the index would read a row per executing run on every
     * dispatch, which at a high concurrency limit is the shard's largest
     * read. So it is counted once, from storage, and from then on moved by
     * the writes that move an item into or out of `executing`, every one of
     * them this instance's own and synchronous (see `#moving`). Storage
     * stays the truth: a new instance counts again, a rolled-back
     * transaction or cleared storage forgets the count (see `#tx` and
     * `#clearStorage`), and the instance recounts on a pace set by the
     * count's size, sooner when the lane reads full, and reports a count
     * that drifted (see `#defaultLaneExecuting`).
     */
    #defaultExecuting: number | undefined;
    /** Real time this instance last counted the default lane from storage. */
    #defaultCountedAt = 0;
    /**
     * Whether the last admission read the default lane full with a due item
     * on it. A pass reads it right after its admission, so the wake it arms
     * for the recount is for a lane its own admission found shut.
     */
    #defaultReadFull = false;
    /**
     * When this shard next tries to join the queue directory after a failed
     * attempt, on the queue's clock. Kept in memory: an evicted instance
     * simply tries again on its first dispatch. See `#joinQueueDir`.
     */
    #queueDirRetryAt?: number;
    /** An index object's join of the index directory in flight (see `#joinIndexDir`). */
    #indexDirJoin?: Promise<void>;
    /**
     * An index object's reclaim in flight: leaving the index directory, then
     * deleting its storage (see `#reclaimIndex`). A write waits for it.
     */
    #indexReclaim?: Promise<void>;
    /** True once this queue shard has recorded its membership in `queue_dir`. */
    #joinedQueueDir = false;
    /** Cached paused state of this queue shard (`undefined` until first read). */
    #pausedCache: boolean | undefined = undefined;
    /** Cached dynamic queue config from `_rm_meta` (`null` when none stored). */
    #queueConfigCache: QueueConfig | null | undefined = undefined;
    /** Cached depth alert rules matching this queue shard. */
    #depthRulesCache: Array<{ index: number; threshold: number }> | undefined = undefined;
    /** Whether this batch instance has verified its `batch_meta` counters against `batch_member`. */
    #batchCountsChecked = false;
    /** Whether an immediate `waitUntil` create slice is currently in flight on this batch. */
    #batchCreating = false;
    /** Aborts the pass in flight, local or app-hosted, when the run is canceled. */
    #passAbort?: AbortController;
    /**
     * A wake that arrived while a pass was in flight and was refused for it.
     * Honored once that pass yields, so a completion that lands mid-pass gets
     * the pass it was owed rather than a duplicate of the one running.
     */
    #rewakeRequested = false;
    /**
     * True once the local pass in flight has sent the release that gives its
     * queue slot back. From then on the pass does no more of the run's work,
     * so a queue dispatch it turns away is owed a pass of its own. See
     * `#replayPass`.
     */
    #passReleased = false;
    /** Virtual time the session watchdog alarm was last armed for. */
    #sessionAlarmAt?: number;
    /** Virtual time the queue lease was last renewed for an app pass. */
    #leaseRenewedAt = 0;
    /**
     * Polls from a resident app pass, by the memo key they wait on. A
     * completion hands its result to them instead of starting a pass.
     */
    #waiters = new Map<string, Array<(result: WaitPollResult) => void>>();
    /**
     * Set while `#wipeRun` deletes the run's rows; see there. Cleared when
     * the wipe stops short, and with the storage (`#clearStorage`), after
     * which the run counts as gone because it has no identity.
     */
    #wiping = false;
    /** The duty pass in flight on this run, see `#driveDuties`. */
    #dutyPass?: Promise<boolean>;
    /** A re-drive arrived while the pass was out: run one more after it. */
    #dutyAgain = false;
    /** The token delivery step in progress (see `#stepDelivery`). */
    #deliveryStep?: Promise<DeliveryStep>;
    /** Incremented whenever a token waiter is written in this instance. */
    #tokenWaiterSeq = 0;
    /** True when this token DO is known to hold zero kept completions. */
    #tokenKeptKnownEmpty = false;
    /** True when this token DO is known to hold zero owed deliveries. */
    #tokenOwedKnownEmpty = false;
    /** Cached row count of `token_directory` (undefined until initialized). */
    #waitpointCount?: number;
    /** Occurrence keys this hub instance is delivering, see `notifyAlert`. */
    #alertsInFlight = new Map<string, Promise<void>>();
    /**
     * Executor socket messages applied one at a time. A frame that awaits a
     * cross-object call would otherwise let the next message overtake it.
     */
    #executorChain: Promise<void> = Promise.resolve();
    /** This run's spans, see `#spanLog`. */
    #spans: SpanLog | undefined;
    /** Live-tail sequence number, see `#broadcast`. */
    #eventSeq: number | undefined;
    /**
     * The run record as last read or written, `null` when there is none,
     * unset when it must be read again (see `#loadRun`). Only `#putRun`
     * writes the record, and it sets this; a rolled-back transaction and a
     * wipe drop it.
     */
    #runRecord: RunRow | null | undefined;
    /** Whether `#storedFormat` has looked this wake, and what it found. */
    #probed = false;
    #probedFormat: number | undefined;
    /** A run object's `run` key as the probe read it, for `#ensure`. */
    #heldRun: RunKeyValue | undefined;

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env);
      this.#sql = ctx.storage.sql;
    }

    /**
     * The object's synchronous key-value storage, where a run is kept (see
     * `run-store.ts`). Cloudflare has it on every SQLite-backed object; a
     * local runtime from before September 2025 does not, and would fail
     * with a bare TypeError.
     */
    get #kv(): SyncKvStorage {
      const kv = this.ctx.storage.kv as SyncKvStorage | undefined;
      if (kv === undefined) {
        throw new EngineError(
          "this runtime has no ctx.storage.kv, the synchronous key-value storage of SQLite-backed Durable Objects. " +
            "Update wrangler, or @cloudflare/vitest-pool-workers, to a release from September 2025 or later"
        );
      }
      return kv;
    }

    // Shared methods

    /**
     * A Durable Object cannot read the name passed to `idFromName` from its
     * own context. The first RPC supplies the identity, which is stored so
     * later RPCs and alarms can recover it.
     */
    #who(): ParsedDOName {
      if (this.#name) return this.#name;
      this.#ensure();
      if (!this.#named()) {
        throw new EngineError(
          "engine object is not initialized. The first call must be start() or enqueue(), which supplies the object's name"
        );
      }
      const o = this.#object!;
      this.#name = { env: o.env!, role: o.role!, key: o.key! };
      return this.#name;
    }

    /**
     * Whether something has named this object. An object can have storage
     * without a name: a cancel that arrived before its run's first start, or
     * a pause of a queue nothing has enqueued on yet.
     */
    #named(): boolean {
      this.#ensure();
      // An object records its role when it is created, so its name is the rest.
      return this.#object?.env !== undefined;
    }

    /**
     * Fault seam between the two halves of a coupled write. Returns whether the
     * dependent write should go ahead.
     *
     * Every coupled-write call site sits inside a `transactionSync`,
     * immediately after the state-guarded write and immediately before the
     * write that depends on it. That is the exact instant a transient storage
     * error is most damaging: the guard has already moved, so a retried tick
     * would skip the second write forever. Tests install an injector here to
     * reproduce it; production never installs one, so this is one undefined
     * check.
     */
    #coupledWriteFault(site: CoupledWriteSite, ordinal?: number): boolean {
      const inject = coupledWriteInjector();
      if (inject === undefined) return true;
      const verdict = inject({ env: this.#who().env, site, ordinal });
      if (verdict === undefined) return true;
      if (verdict === "skip") return false;
      throw verdict;
    }

    #adopt(name: ParsedDOName): void {
      this.#ensure(name.role);
      if (!this.#stored) {
        this.#create(name.role, name);
        return;
      }
      const o = this.#object!;
      if (this.#named()) {
        const current = this.#who();
        if (current.role !== name.role || current.env !== name.env || current.key !== name.key) {
          throw new EngineError(
            `engine object identity mismatch: is ${current.env}:${current.role}:${current.key}, ` +
              `addressed as ${name.env}:${name.role}:${name.key}`
          );
        }
        return;
      }
      // Storage made for this role before anything named it. It has only
      // that role's tables, so it cannot become another role's object.
      if (o.role !== name.role) {
        throw new EngineError(
          `engine object identity mismatch: holds ${o.role} storage, addressed as ` +
            `${name.env}:${name.role}:${name.key}`
        );
      }
      const named: StoredObject = { role: name.role, env: name.env, key: name.key };
      // A run object's name is on its run record, which the start that names
      // it writes next; every other object's is on its format row.
      if (named.role !== "run") writeStoredObject(this.#sql, named);
      this.#object = named;
      this.#name = name;
    }

    /**
     * Create this object's storage, for `role`. The one place storage comes
     * into being, so the layout always knows the role: the role's tables and
     * its format row, which says what the object is, in one transaction.
     *
     * A run object is the exception: nothing is created for it here. Its
     * storage comes into being with the first write of its `run` key
     * (`#putRun`, `#putCancelRecord`), which carries its format and its name,
     * and nothing is written before that (see `RUN_KEY`). Until then it is
     * named in memory only.
     */
    #create(role: DORole, name?: ParsedDOName): void {
      const o: StoredObject = { role, env: name?.env, key: name?.key };
      this.#alarmAt = null;
      this.#alarmArmedHere = true;
      if (role === "run") {
        this.#object = o;
        this.#runRecord = null;
        this.#tables = new Set();
        this.#hasMemos = false;
        if (name) this.#name = name;
        return;
      }
      this.#tx(() => {
        createLayout(this.#sql, role);
        createStoredObject(this.#sql, ENGINE_FORMAT_VERSION, o);
      });
      this.#stored = true;
      this.#object = o;
      this.#tables = undefined;
      if (name) this.#name = name;
    }

    /**
     * Open this object's storage once per wake: check its format, and learn
     * what it is. A run object is opened from its `run` key, which the probe
     * (`#storedFormat`) has read already and which fills the cached run
     * record; it has no rungs, so a format other than this engine's is
     * refused (a newer one) or a fault (an older one, which no engine wrote).
     * Every other object climbs the rungs (`DO_MIGRATIONS`) and is read from
     * its format row.
     */
    #ensure(expectedRole?: DORole): void {
      if (!this.#ready) {
        const format = this.#storedFormat(expectedRole);
        if (format !== undefined) {
          const held = this.#heldRun;
          if (held !== undefined) {
            refuseNewerFormat(format);
            if (format !== ENGINE_FORMAT_VERSION) {
              throw new EngineError(`this run object is at format ${format}, which no engine wrote`);
            }
            this.#object = isCancelRecord(held) ? { role: "run" } : { role: "run", env: held.env, key: held.id };
            this.#runRecord = isCancelRecord(held) ? null : unpackRun(held);
          } else {
            const { rungs, target } = this.#ladder();
            ensureFormat(formatMeta(this.#sql), this.#sql, rungs, target, (apply) => this.#tx(apply));
            const o = readStoredObject(this.#sql);
            if (o === undefined) throw new EngineError("this object's format row does not say what it is");
            this.#object = o;
          }
          this.#stored = true;
          this.#clockOffset = Number(this.#metaRead("clock_offset") ?? 0);
        }
        this.#heldRun = undefined;
        this.#probed = false;
        this.#ready = true;
      }
      this.#maybeRefuseFormat();
    }

    /**
     * The rungs an object of any role but the run's climbs, and the format
     * they reach: `DO_MIGRATIONS` to `ENGINE_FORMAT_VERSION`, or a test's
     * (`setTestLadder`).
     */
    #ladder(): { rungs: Migration<SqlStorage>[]; target: number } {
      return testLadder() ?? { rungs: DO_MIGRATIONS, target: ENGINE_FORMAT_VERSION };
    }

    /**
     * The stored format version, read without creating anything: undefined
     * on an object that has no storage. An object of any role but the run's
     * keeps it in `_rm_meta`. An object with no `_rm_meta` is a run object
     * or holds nothing, and a run object keeps its format on its `run` key,
     * which is kept for `#ensure` in `#heldRun`. Read once per wake.
     */
    #storedFormat(expectedRole?: DORole): number | undefined {
      if (!this.#probed) {
        let format: number | undefined;
        let heldRun: RunKeyValue | undefined;
        // A run object keeps its format and identity strictly on its KV `run`
        // key and never has a `_rm_meta` table. Skipping the `sqlite_master`
        // query when the caller already knows the role is `"run"` avoids
        // opening SQLite on every brand-new run DO (a ~3.4ms/run saving in
        // workerd). Likewise, non-run roles never write `RUN_KEY`.
        if (expectedRole === undefined || expectedRole === "run") {
          const held = this.#kv.get<RunKeyValue>(RUN_KEY);
          if (held !== undefined) {
            if (typeof held.format !== "number") {
              throw new EngineError(`this run object's "${RUN_KEY}" key carries no numeric format`);
            }
            heldRun = held;
            format = held.format;
          }
        }
        if (heldRun === undefined && expectedRole !== "run") {
          const meta = this.#sql
            .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_rm_meta'`)
            .toArray().length;
          if (meta > 0) {
            const v = metaGet(this.#sql, "format_version");
            // Every engine writes a positive integer in its plain decimal form.
            // Anything else is a damaged row, refused like a run key with no
            // numeric format, and on every call for the same reason.
            if (v !== undefined && !/^[1-9][0-9]*$/.test(v)) {
              throw new EngineError(`this object's "format_version" row holds ${JSON.stringify(v)}, which is not a format`);
            }
            format = v === undefined ? undefined : Number(v);
          }
        }
        this.#probed = true;
        this.#probedFormat = format;
        this.#heldRun = heldRun;
      }
      return this.#probedFormat;
    }

    /** A `_rm_meta` value; undefined on an object without storage. */
    #meta(key: string): string | undefined {
      if (!this.#ready) this.#ensure();
      return this.#stored ? this.#metaRead(key) : undefined;
    }

    /** Whether this object keeps its `_rm_meta` keys in key-value storage: a run object does. */
    #metaInKv(): boolean {
      return this.#object?.role === "run";
    }

    /** Where this object's `_rm_meta` keys are (see `#metaInKv`). */
    #metaRead(key: string): string | undefined {
      return this.#metaInKv() ? this.#kv.get<string>(META_PREFIX + key) : metaGet(this.#sql, key);
    }

    /**
     * Write a `_rm_meta` value. Only an object with storage can, which a run
     * object has once its `run` key is written (see `RUN_KEY`).
     */
    #setMeta(key: string, value: string): void {
      if (!this.#ready) this.#ensure();
      if (!this.#stored) {
        throw new EngineError(`engine object wrote "${key}" before its storage was created for a role`);
      }
      if (this.#metaInKv()) this.#kv.put(META_PREFIX + key, value);
      else metaSet(this.#sql, key, value);
    }

    /** Delete `_rm_meta` values, wherever this object keeps them (see `#metaRead`). */
    #dropMeta(...keys: string[]): void {
      if (!this.#ready) this.#ensure();
      if (!this.#stored) return;
      if (this.#metaInKv()) {
        for (const key of keys) this.#kv.delete(META_PREFIX + key);
        return;
      }
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key IN (${keys.map(() => "?").join(", ")})`, ...keys);
    }

    /**
     * Whether this object has `table`. An object has its role's eager
     * tables; a lazy table exists once something wrote to it. Answered from
     * memory after one schema read per wake.
     */
    #has(table: TableName): boolean {
      if (!this.#ready) this.#ensure();
      if (!this.#stored) return false;
      const tables = ROLE_TABLES[this.#object!.role];
      if (tables.eager.includes(table)) return true;
      if (!tables.lazy.includes(table)) return false;
      this.#tables ??= presentTables(this.#sql);
      return this.#tables.has(table);
    }

    /** The run's steps (see `run-store.ts`). */
    #memo(spans?: PassSpans): RunMemoStore {
      return new RunMemoStore(this.#kv, spans, () => {
        this.#hasMemos = true;
      });
    }

    /** `#has` and `#need`, for the storage helpers in `run-store.ts`. */
    #tableAccess(): TableAccess {
      return { has: (t) => this.#has(t), need: (t) => this.#need(t) };
    }

    /** Create a lazy table before the first write to it. */
    #need(table: TableName): void {
      if (this.#has(table)) return;
      const role = this.#object!.role;
      if (!ROLE_TABLES[role].lazy.includes(table)) {
        throw new EngineError(`a ${role} object has no table "${table}"`);
      }
      createTable(this.#sql, table);
      this.#tables!.add(table);
    }

    /**
     * The rows `query` reads from `table`, or none when this object does not
     * have the table: a lazy table nothing has written to reads as empty.
     */
    #read(table: TableName, query: string, ...bindings: SqlStorageValue[]): Array<Record<string, SqlStorageValue>> {
      return this.#has(table) ? this.#sql.exec(query, ...bindings).toArray() : [];
    }

    /**
     * `transactionSync`, forgetting what this instance holds of what it rolls
     * back: the table list (a lazy table created inside is gone again)
     * and the run record. The one transaction a run object runs is its
     * status write (`#update`), which writes a record that is already there
     * and leaves the spans alone.
     */
    #tx<T>(apply: () => T): T {
      try {
        return this.ctx.storage.transactionSync(apply);
      } catch (err) {
        this.#tables = undefined;
        this.#runRecord = undefined;
        this.#defaultExecuting = undefined;
        // A column added inside the transaction went with it.
        this.#hasInitiatorColumn = false;
        throw err;
      }
    }

    /**
     * Test seam for the version refusal `ensureFormat` raises when storage was
     * written by a newer engine. It sits here rather than inside `ensureFormat`
     * because that is where the real one lands: every entry point migrates
     * first, so a refusal reaches every method on the object, which is what
     * makes it worth having a status of its own at the HTTP layer.
     */
    #maybeRefuseFormat(): void {
      const forced = formatRefusalEnv();
      if (forced === undefined) return;
      if ((this.#name?.env ?? this.#object?.env) !== forced) return;
      throw new EngineFormatError(
        `[${FORMAT_REFUSAL_CODE}] storage format is v${ENGINE_FORMAT_VERSION + 1}, but this ` +
          `engine only understands v${ENGINE_FORMAT_VERSION}. Refusing to touch it. Upgrade ` +
          `the runmill package or redeploy the newer version.`
      );
    }

    /** Current wall time plus the persisted test-clock offset. */
    #now(): number {
      return Date.now() + this.#clockOffset;
    }

    /**
     * The engine's own namespace: the `env` binding when there is one, which
     * is every Wrangler setup, else this Worker's own class on `ctx.exports`.
     * A `cf` project needs no binding to its own class, and a named one would
     * reach the deployed Worker's namespace even from a Preview.
     */
    #namespace(): DurableObjectNamespace {
      const ns = findRunmillNamespace(
        this.env as Record<string, unknown>,
        (this.ctx as { exports?: Record<string, unknown> }).exports,
        namespaceSource
      );
      if (ns) return ns;
      throw new EngineError(missingNamespaceMessage(namespaceSource));
    }

    /**
     * Stub for another engine object. Every cross-object call in the engine
     * starts here, which makes this the one place a chaos campaign has to wrap
     * to reach them all, including the calls that are not inside a
     * `retryDOCall`. `chaosArmed()` is false in production, so the check is a
     * boolean read and the stub goes back unwrapped.
     */
    #stubFor(name: string): unknown {
      const ns = this.#namespace();
      const stub = ns.get(ns.idFromName(name));
      if (!chaosArmed()) return stub;
      const parsed = parseDOName(name);
      return chaosWrap(name, stub as object, parsed.env, parsed.role);
    }

    /**
     * Note the size of an in-memory collection that just grew, for a load
     * test's gauges (see `noteGauge`). Every collection on this class that
     * can grow with load notes itself here; one boolean read in production.
     */
    #gauge(name: string, size: number): void {
      if (!gaugesArmed()) return;
      let env: string;
      try {
        env = this.#who().env;
      } catch {
        return;
      }
      noteGauge(env, this.ctx.id.toString(), name, size);
    }

    #assertRole(role: ParsedDOName["role"], method: string): void {
      if (!this.#ready) this.#ensure(role);
      if (this.#who().role !== role) {
        throw new EngineError(`${method}() called on a ${this.#who().role} DO`);
      }
    }

    /**
     * Store a value in R2 when it is larger than the configured threshold and
     * return what the caller writes to SQLite: either the value itself or a
     * reference to the stored object.
     */
    async #spill(kind: SpillKind, runId: RunId, value: string): Promise<string> {
      const ref = spillRef(value);
      if (ref !== undefined) return this.#ownSpill(kind, runId, ref, value);
      const bytes = byteLength(value);
      if (!spill) {
        if (bytes > MAX_INLINE_BYTES) {
          throw new EngineError(
            `${kind} of ${bytes} bytes exceeds the ${MAX_INLINE_BYTES} byte limit for inline storage. ` +
              `Set payloads: { spillTo: "<R2 binding>" } to keep large values in R2`
          );
        }
        return value;
      }
      if (bytes <= spill.threshold) return value;
      const key = spillObjectKey(this.#who().env, runId, kind);
      await spillBucket(this.env, spill.binding).put(key, value);
      return spillRefString({ key, bytes });
    }

    /**
     * Make a reference this run is given its own. A replayed trigger carries
     * the source run's reference in place of its payload, and the source
     * deletes that object when it is pruned, which may be while the replay
     * still needs it. So the replay gets a copy under its own prefix: each run
     * reads only objects it owns, and deletes only those. A reference already
     * under the run's own prefix is returned as it is.
     */
    async #ownSpill(kind: SpillKind, runId: RunId, ref: SpillRef, value: string): Promise<string> {
      const env = this.#who().env;
      if (ref.key.startsWith(spillPrefix(env, runId))) return value;
      // Refused in words that survive the RPC hop (see `isReplayPayloadUnavailable`).
      if (!spill) {
        throw new ReplayPayloadUnavailableError(
          `[${REPLAY_PAYLOAD_UNAVAILABLE_CODE}] the payload to replay is kept in R2 at "${ref.key}", ` +
            `and this deployment has no payloads option to read it`
        );
      }
      const bucket = spillBucket(this.env, spill.binding);
      const object = await bucket.get(ref.key);
      if (!object) {
        throw new ReplayPayloadUnavailableError(
          `[${REPLAY_PAYLOAD_UNAVAILABLE_CODE}] the payload to replay is gone from R2 binding ` +
            `"${spill.binding}" ("${ref.key}"); replay with a payload of your own instead`
        );
      }
      const key = spillObjectKey(env, runId, kind);
      await bucket.put(key, object.body);
      return spillRefString({ key, bytes: ref.bytes });
    }

    /**
     * Read back a stored value, following a reference when there is one. A
     * value that cannot be read because it is gone, or because this
     * deployment has no `payloads` option or binding to read it with, throws,
     * unless `unreadable` is given: its key is added there and the reference
     * comes back as it is stored. Any other read error throws.
     */
    async #resolve(stored: string, unreadable?: Unreadable): Promise<string> {
      const ref = spillRef(stored);
      if (ref === undefined) return stored;
      const cached = this.#spilled.get(ref.key);
      if (cached !== undefined) return cached;
      if (unreadable && (!spill || !(this.env as Record<string, unknown>)[spill.binding])) {
        unreadable.unconfigured.push(ref.key);
        return stored;
      }
      if (!spill) {
        throw new EngineError(
          `run holds a spilled value at "${ref.key}" but this deployment has no payloads option`
        );
      }
      const object = await spillBucket(this.env, spill.binding).get(ref.key);
      if (!object) {
        if (unreadable) {
          unreadable.gone.push(ref.key);
          return stored;
        }
        throw new EngineError(
          `spilled value "${ref.key}" is missing from R2 binding "${spill.binding}"`
        );
      }
      const value = await object.text();
      this.#spilled.set(ref.key, value);
      this.#gauge("spilled", this.#spilled.size);
      return value;
    }

    /** Delete every object spilled for this run. */
    async #deleteSpilled(env: string, runId: RunId): Promise<void> {
      if (!spill) return;
      const bucket = (this.env as Record<string, unknown>)[spill.binding] as R2Bucket | undefined;
      if (!bucket) return;
      const prefix = spillPrefix(env, runId);
      for (;;) {
        const listed = await bucket.list({ prefix, limit: 500 });
        if (listed.objects.length > 0) {
          await bucket.delete(listed.objects.map((o) => o.key));
        }
        if (!listed.truncated) return;
      }
    }

    async alarm(info?: AlarmInvocationInfo): Promise<void> {
      this.#alarmEpoch += 1;
      this.#alarmArmedHere = true;
      this.#alarmAt = null;
      this.#queueSweepDueAt = undefined;
      if (!(await this.#openForAlarm())) return;
      try {
        await this.#alarmWork();
      } catch (err) {
        if ((info?.retryCount ?? 0) < ALARM_PLATFORM_RETRIES) throw err;
        // The last retry. With a later alarm in place the handler returns:
        // what an alarm set by a handler that then throws does is not
        // documented, and one set by a handler that returns fires.
        if (!(await this.#armAfterLastRetry(err))) throw err;
      }
    }

    /**
     * Put a later alarm back when the platform's last retry of this one has
     * failed, so whatever it was armed for is tried again instead of waiting
     * for something else to touch the object (for a finished run's retention,
     * nothing ever does). Reports whether an alarm is in place.
     *
     * The platform retries a handler that throws `ALARM_PLATFORM_RETRIES`
     * times, then gives up on the alarm: on Cloudflare `getAlarm()` then
     * reports none and the alarm never fires again (measured), and local
     * workerd goes on reporting its spent time. So this sets nothing before
     * the last retry, which
     * leaves the platform's own retries as they are, and nothing when the
     * failed pass already armed an alarm.
     *
     * The delay doubles from `ALARM_GIVE_UP_MS` to `ALARM_GIVE_UP_MAX_MS`
     * while the object keeps failing. The give-ups in a row are counted under
     * `ALARM_GIVE_UP_KEY`, read and written only here, so a pass that
     * succeeds reads and writes nothing for it. A give-up that comes long
     * after the alarm the last one put back was due starts a new row: that
     * alarm went through, and this is a later failure.
     */
    async #armAfterLastRetry(failure: unknown): Promise<boolean> {
      let who = "an object";
      try {
        if (this.#named()) who = `${this.#who().role} ${this.#who().key}`;
      } catch {
        // Reported without its name.
      }
      try {
        if ((await this.ctx.storage.getAlarm()) !== null) {
          console.error(`[runmill] ${who}: its alarm failed through the platform's last retry; the alarm the pass set stands`, failure);
          return true;
        }
        const last = await this.ctx.storage.get<{ n: number; at: number }>(ALARM_GIVE_UP_KEY);
        const now = Date.now();
        const n =
          last !== undefined && now - last.at <= alarmGiveUpDelay(last.n - 1) + scaledMs(ALARM_GIVE_UP_WINDOW_MS) ? last.n : 0;
        const delay = alarmGiveUpDelay(n);
        await this.ctx.storage.put(ALARM_GIVE_UP_KEY, { n: n + 1, at: now });
        await this.#setAlarm(now + delay);
        console.error(
          `[runmill] ${who}: its alarm failed through the platform's last retry (${n + 1} in a row); it fires again in ${delay / 1000}s`,
          failure
        );
        return true;
      } catch (err) {
        // The error the pass threw is the one worth reporting.
        console.error(`[runmill] ${who}: could not arm the alarm after its last retry failed`, err);
        return false;
      }
    }

    async #alarmWork(): Promise<void> {
      if (alarmFaultEnvName() !== undefined && this.#named() && alarmFaultEnvName() === this.#who().env) {
        throw new Error("alarm fault (test)");
      }
      // A run canceled before it was ever dispatched has no run record (it may
      // have a name in memory, from a call that addressed it since). Its only
      // alarm is the retention sweep of the cancellation record.
      if (!this.#named() || this.#cancelRecord() !== undefined) {
        await this.#pruneCancelRecord();
        return;
      }
      const role = this.#who().role;
      if (role === "queue") {
        this.#chain = 0;
        this.#flushPendingDirectDeletes();
        await this.#dispatch();
      }
      else if (role === "index") await this.#indexAlarm();
      else if (role === "schedule") await this.#scheduleWake();
      else if (role === "alert") await this.#alertAlarm();
      else if (role === "batch") await this.#batchAlarm();
      else if (role === "bulk") await this.#bulkAlarm();
      else if (role === "destroyer") await this.#destroyAlarm();
      else if (role === "token") await this.#tokenAlarm();
      else if (role === "auth") await this.#authAlarm();
      else if (role === "audit") await this.#auditAlarm();
      else {
        this.#chain = 0;
        // Terminal duties first. Retention sits days out, so letting the prune
        // arm run first would push the single run alarm past the duty retry and
        // the duties would never drain. `#driveDuties` owns the alarm while it
        // still has work, and arms retention once the list is empty.
        if (await this.#driveDuties("redrive")) return;
        if (await this.#maybePrune()) return;
        if (await this.#sessionWatchdog()) return;
        await this.#wake();
      }
    }

    /**
     * Open storage for an alarm, or put the alarm back and report false.
     *
     * An alarm that throws is retried a few times by the platform and then
     * never fires again until something sets one, so an object this engine
     * refuses (storage a newer engine migrated, after a rollback) or cannot
     * migrate (a rung that throws) would lose its timer for good: a sleeping
     * run, a schedule's next tick, a finished run's retention. Instead the
     * alarm logs the error and puts itself back, on a backoff from
     * `FORMAT_RETRY_MS` (see `formatRetryDelay`), and does nothing else: no
     * SQL write, so storage a newer engine owns is left exactly as it was.
     * The refusals are counted under `FORMAT_RETRY_KEY`. Once an engine that
     * can open the storage is deployed, the next firing does the work that
     * was due.
     *
     * A rung that runs out of CPU ends the isolate with no chance to catch
     * anything, so an alarm about to migrate puts itself back before the
     * ladder runs, makes that durable, and takes it back once the ladder is
     * through. That costs one alarm write per object per upgrade, and nothing
     * on a wake that has nothing to migrate.
     *
     * Such a rung never reaches the count's `put`, so its retries stay at the
     * delay of the count it started with (a minute, on a first try) instead
     * of backing off. Counting before the attempt would fix that, at the cost
     * of a write before every object's upgrade and another to take it back
     * after; for a failure that raising `limits.cpu_ms` ends, it is left so.
     */
    async #openForAlarm(): Promise<boolean> {
      const stored = this.#ready ? undefined : this.#storedFormat();
      // A run object climbs no rungs (see `#ensure`).
      const target = this.#heldRun === undefined ? this.#ladder().target : ENGINE_FORMAT_VERSION;
      const migrating = stored !== undefined && stored < target;
      const refusals = migrating ? await this.#formatRefusals() : undefined;
      if (refusals !== undefined) {
        await this.#setAlarm(Date.now() + formatRetryDelay(refusals));
        await this.ctx.storage.sync();
      }
      try {
        this.#ensure();
      } catch (err) {
        const n = refusals ?? (await this.#formatRefusals());
        const delay = formatRetryDelay(n);
        console.error(
          `[runmill] alarm could not open this object's storage; it fires again in ${delay / 1000}s`,
          err
        );
        await this.ctx.storage.put(FORMAT_RETRY_KEY, { n: n + 1, at: Date.now() });
        if (refusals === undefined) await this.#setAlarm(Date.now() + delay);
        return false;
      }
      if (migrating) {
        await this.#deleteAlarm();
        if (refusals! > 0) await this.ctx.storage.delete(FORMAT_RETRY_KEY);
      }
      return true;
    }

    /**
     * Refusals in a row so far. One long after the last refusal's retry was
     * due starts a new run of them: the storage was read in between, or this
     * is a later rollback.
     */
    async #formatRefusals(): Promise<number> {
      const last = await this.ctx.storage.get<{ n: number; at: number }>(FORMAT_RETRY_KEY);
      if (last === undefined) return 0;
      return Date.now() - last.at <= 2 * formatRetryDelay(last.n - 1) + scaledMs(FORMAT_RETRY_MS) ? last.n : 0;
    }

    /**
     * Arm the alarm for `at`, keeping an earlier one that is already set.
     *
     * The run role multiplexes one alarm across four concerns: a sleep or wait
     * resume, the resume retry armed when a wake could not reach the queue, the
     * terminal duty retry, and retention. Whoever needs the soonest wake wins
     * the alarm, and `alarm()` decides in order what is actually due, so a wake
     * that arrives for one concern still services the others.
     *
     * Only an alarm still ahead of the clock is kept. One storage reports at
     * or before now is overdue, and may never fire (see `#storedAlarm`): on
     * local workerd an alarm whose handler threw through the platform's
     * retries goes on being reported at its old time. Setting `target` in its place could drop the
     * sooner concern it was armed for, so it is set for now instead, and
     * `alarm()` does what is due and arms for the rest.
     */
    async #armAlarmAt(at: number): Promise<void> {
      const now = Date.now();
      const target = Math.max(at, now + 1);
      const pending = await this.#storedAlarm();
      if (pending !== null && pending > now && pending <= target) {
        // Kept only if this instance armed it; else set again, once.
        if (!this.#alarmArmedHere) await this.#setAlarm(pending);
        return;
      }
      await this.#setAlarm(pending !== null && pending <= now ? now + 1 : target);
    }

    /**
     * Every alarm this object sets or deletes goes through these two, so the
     * instance knows whether the alarm storage reports is one it armed itself
     * (`#alarmArmedHere`).
     */
    async #setAlarm(at: number): Promise<void> {
      const epoch = ++this.#alarmEpoch;
      await this.ctx.storage.setAlarm(at);
      if (this.#alarmEpoch === epoch) {
        this.#alarmArmedHere = true;
        this.#alarmAt = at;
      }
      noteAlarmLive(this.ctx.id.toString());
    }

    async #deleteAlarm(): Promise<void> {
      const epoch = ++this.#alarmEpoch;
      await this.ctx.storage.deleteAlarm();
      if (this.#alarmEpoch === epoch) {
        this.#alarmArmedHere = true;
        this.#alarmAt = null;
      }
    }

    /**
     * Drop this object's alarm without running the work it was armed for, and
     * report whether one was set.
     *
     * This is the failure the watchdogs in this file exist for, made
     * reproducible. Local `wrangler dev` does not re-schedule persisted alarms
     * across a restart, so every object relying on one goes quiet while its
     * storage stays perfectly intact: the run still says it is waiting, the
     * batch still says it is sealed, and nothing is coming. The platform can
     * lose one too. `advanceClock` cannot stand in for it, because it deletes
     * the alarm and then runs the role's work, which is the opposite of what a
     * lost alarm does.
     */
    async dropAlarm(): Promise<boolean> {
      this.#ensure();
      const pending = await this.ctx.storage.getAlarm();
      if (pending === null) return false;
      await this.#deleteAlarm();
      // Marked, so `advanceClock` can tell a lost alarm, which it leaves lost,
      // from one an earlier advance deleted and was cut off before it woke.
      noteAlarmDropped(this.ctx.id.toString(), true);
      return true;
    }

    /**
     * Advance this object's virtual clock for tests and local development.
     */
    async advanceClock(ms: number): Promise<void> {
      // An object with no storage has no clock to move, and is not one.
      if (!this.#hasStorage()) this.#who();
      this.#clockOffset += ms;
      this.#queueSweepDueAt = undefined;
      this.#setMeta("clock_offset", String(this.#clockOffset));
      const pending = await this.ctx.storage.getAlarm();
      // An alarm set again since a drop (a kick re-arms) is no longer lost.
      if (pending !== null) noteAlarmDropped(this.ctx.id.toString(), false);
      if (pending !== null) await this.#deleteAlarm();
      const role = this.#who().role;
      if (role === "queue") {
        this.#chain = 0;
        this.#flushPendingDirectDeletes();
        await this.#dispatch();
      }
      // A schedule runs the wake its alarm was armed for. One whose alarm was
      // lost (`dropAlarm`) stays lost while time moves, as it would for real,
      // until the hub's watchdog kicks it. An alarm missing for any other
      // reason is one an advance deleted before it was cut off, and a retry
      // of that advance runs the wake it never ran.
      else if (role === "schedule") {
        if (pending !== null || !alarmDropped(this.ctx.id.toString())) {
          await this.#scheduleWake();
        }
      }
      // The hub keeps digest windows, outbox retries, and watchdog sweeps on
      // its own clock, so an advance runs all three and rebuilds the alarm.
      else if (role === "alert") await this.#alertAlarm();
      // A token's alarm carries a delivery on, retries owed offers and lets
      // expired completions go; an advance that deleted it runs it and
      // re-arms whatever is left.
      else if (role === "token") await this.#tokenAlarm();
      // A batch drains on its own alarm, so an advance that deleted one runs
      // the tick it would have run and re-arms whatever is left.
      else if (role === "batch") await this.#batchAlarm();
      // A bulk action drains on its own alarm for the same reason a batch
      // does, so an advance that deleted one runs the tick it replaced.
      else if (role === "bulk") await this.#bulkAlarm();
      // An environment destroy is the same shape again: a walk that ticks on
      // its own alarm, so an advance that deleted one runs the tick it took.
      else if (role === "destroyer") await this.#destroyAlarm();
      // The sign-in hub prunes expired rows on its alarm, and the audit log
      // entries past retention.
      else if (role === "auth") await this.#authAlarm();
      else if (role === "audit") await this.#auditAlarm();
      // Runs due work or restores the alarm. A duty pass already out has not
      // armed its retry alarm yet, so the touch joins it and waits, see
      // `#driveDuties`; a read of a settled run returns without waiting.
      else if (pending !== null || this.#dutyPass) await this.#wake("wait");
    }

    /**
     * Move the virtual clock to a target offset without moving backwards.
     * Calls at or after the target still process work for the object's role,
     * which lets the test harness run another dispatch pass.
     */
    async advanceClockTo(offsetMs: number): Promise<void> {
      this.#ensure();
      // A DO that was never contacted has no identity, no state, and nothing
      // to advance. Return without throwing because the harness visits every
      // object name it may have created.
      if (!this.#named()) return;
      const delta = offsetMs - this.#clockOffset;
      this.#queueSweepDueAt = undefined;
      if (delta > 0) return this.advanceClock(delta);
      const role = this.#who().role;
      if (role === "queue") {
        this.#chain = 0;
        this.#flushPendingDirectDeletes();
        await this.#dispatch();
      }
      else if (role === "index") await this.#indexAlarm();
      else if (role === "schedule") await this.#scheduleWake();
      else if (role === "alert") await this.#alertAlarm();
      else if (role === "batch") await this.#batchAlarm();
      else if (role === "destroyer") await this.#destroyAlarm();
    }

    // Run methods

    async start(startOpts: {
      env: string;
      runId: RunId;
      taskId: string;
      payload: string;
      queue?: string;
      parent?: ParentRef;
      /**
       * The queue passes its virtual-clock offset to new runs. This keeps a
       * run created after a test-clock advance on the same clock as its queue.
       */
      clockOffset?: number;
      tags?: string[];
      /** User-supplied idempotency key, surfaced on ctx.run. */
      idempotencyKey?: string;
      /** Source run when this run was started by a replay. */
      replayOf?: RunId;
      /** Fairness lane the queue dispatched this run through. */
      concurrencyKey?: string;
      /**
       * Schedule that produced this run, by schedule id. The queue derives it
       * from the tick's idempotency key, which is the only place the origin is
       * recorded.
       */
      scheduleKey?: string;
      /** The schedule tick this run is for, reported as `ctx.schedule`. */
      scheduleTick?: ScheduleTick;
      /**
       * Run that triggered this one without awaiting it. An awaited child
       * carries the same link inside `parent`, so either one stamps the run.
       */
      parentRunId?: RunId;
      /**
       * Top of this run's parent chain, supplied by whichever run enqueued it.
       * A root run leaves it unset and reads as its own root.
       */
      rootRunId?: RunId;
      /**
       * Batch trigger this run was one member of, stamped by whichever run
       * made the batch call and carried down on the queue item.
       */
      batchId?: BatchId;
      /** Who started the run through a request, as `StoredInitiator` text, carried on the queue item. */
      initiator?: string;
      /**
      /**
       * Time the queue accepted the item. Without it, the run counts its own
       * creation as the trigger time, which is what a queueless start means.
       */
      createdAt?: number;
      /** Time the queue shard admitted the run, before this call. */
      dequeuedAt?: number;
      /**
       * The queue's lease stamp for this dispatch, recorded when a pass opens
       * for it so the queue can ask whether it landed (see `checkDispatch`).
       */
      lease?: number;
      /**
       * Engine calls between this one and the head of its call chain (see
       * `DISPATCH_CHAIN_MAX`).
       */
      chain?: number;
      /** Return only status and dispatchServed rather than a full RunSnapshot. */
      brief?: boolean;
      /** Caller (queue shard) will finish the queue item from our reply. */
      callerFinishes?: boolean;
      /** Caller (queue shard) will batch-flush terminal index/tag writes from our reply. */
      callerIndexes?: boolean;
    }): Promise<StartReply> {
      this.#adopt({ env: startOpts.env, role: "run", key: startOpts.runId });
      this.#assertRole("run", "start");
      this.#chain = startOpts.chain ?? 0;
      // A full (non-brief) reply awaits getState() after reading the run, so a
      // settle in that gap could skip the finish this call would then not do:
      // only a brief start takes the finish on.
      return this.#asCaller(
        { ...startOpts, callerFinishes: startOpts.callerFinishes === true && startOpts.brief === true },
        (call) => this.#startBody(startOpts, call)
      );
    }

    /**
     * Run `body` as one `start` or `resume` in flight, with what its caller
     * said it takes on (see `CallerDuties`).
     */
    async #asCaller<T>(
      args: { callerFinishes?: boolean; callerIndexes?: boolean } | undefined,
      body: (call: CallerDuties) => Promise<T>
    ): Promise<T> {
      const call: CallerDuties = {
        finishes: args?.callerFinishes === true,
        indexes: args?.callerIndexes === true,
        takesInline: true,
        inlineIndex: false,
        inlineFinish: false,
      };
      this.#callers.add(call);
      this.#gauge("callers", this.#callers.size);
      try {
        return await body(call);
      } finally {
        this.#callers.delete(call);
      }
    }

    /** Whether a call in flight finishes the run's queue item from its reply. */
    #replyFinishes(): boolean {
      for (const call of this.#callers) if (call.finishes) return true;
      return false;
    }

    /** Whether a call in flight writes the run's index row and batch notify from its reply. */
    #replyIndexes(): boolean {
      for (const call of this.#callers) if (call.indexes) return true;
      return false;
    }

    /**
     * The call a settle may leave its index write (and finish) to, flushed
     * before that call replies: the one call in flight, while it has not yet
     * begun its flush. Calls that overlap leave the duties on the run's list,
     * which is always right and costs a write that overlap rarely needs.
     */
    #inlineTaker(): CallerDuties | undefined {
      if (this.#callers.size !== 1) return undefined;
      const [call] = this.#callers;
      return call!.takesInline ? call : undefined;
    }

    /**
     * Flush what settles left to `call`, before it replies. From here on the
     * call takes nothing more inline (see `CallerDuties.takesInline`).
     */
    async #flushInline(call: CallerDuties): Promise<void> {
      call.takesInline = false;
      if (call.inlineIndex) {
        call.inlineIndex = false;
        await this.#flushInlineIndex();
      }
      if (call.inlineFinish) {
        call.inlineFinish = false;
        await this.#flushInlineFinish();
      }
    }

    async #startBody(startOpts: {
      env: string;
      runId: RunId;
      taskId: string;
      payload: string;
      queue?: string;
      parent?: ParentRef;
      clockOffset?: number;
      tags?: string[];
      idempotencyKey?: string;
      replayOf?: RunId;
      concurrencyKey?: string;
      scheduleKey?: string;
      scheduleTick?: ScheduleTick;
      parentRunId?: RunId;
      rootRunId?: RunId;
      batchId?: BatchId;
      initiator?: string;
      createdAt?: number;
      dequeuedAt?: number;
      lease?: number;
      chain?: number;
      brief?: boolean;
      callerFinishes?: boolean;
    }, call: CallerDuties): Promise<StartReply> {
      // A replay keeps its source's stamp when that is stricter, so the
      // source is read before anything here is: nothing comes before the
      // record's write but this read (see `RUN_KEY`). Nothing else is let in
      // while it is read, so a start is still one step to every other call:
      // a read, a cancel or a repeated start sees the run, or no run, never
      // one half made.
      const replayOf = startOpts.replayOf;
      let replayStamp: Role | undefined;
      if (replayOf !== undefined && this.#loadRun() === undefined) {
        await this.ctx.blockConcurrencyWhile(async () => {
          replayStamp = await this.#replayStamp(startOpts.env, replayOf);
        });
      }
      const existing = this.#loadRun();
      if (existing) {
        // Idempotent: the first start to land wins. A start whose row landed
        // without a pass (a task this Worker does not serve, whose pass
        // opens once its app is found, and the object reset before that)
        // has nothing else that would run that pass, so a repeat runs it. A
        // pass already in flight turns this one away in `#replayPass`, so a
        // start that is merely slow is not run twice. A row stored with its
        // first pass open, whose pass a reset cut off, has nothing running
        // it either, so a repeat runs that too: a caller that retries a start
        // its reset failed (`retryDOCall`) gets the run at once, as it did
        // when the reset left no pass at all.
        let served = false;
        if (
          !isTerminalStatus(existing.status) &&
          existing.status !== "pending-version" &&
          (existing.pass === undefined || this.#rescuesPass(existing, startOpts.lease))
        ) {
          served = await this.#replayPass({ lease: startOpts.lease });
        } else if (isTerminalStatus(existing.status) && !call.indexes) {
          // A retried start reached a terminal run: ensure its index row landed
          // in case the previous attempt reset mid-`#indexWrite()`.
          call.inlineIndex = true;
        }
        return this.#startReply(call, served, startOpts.lease, startOpts.brief);
      }
      // Kept once the record is written: nothing comes before it (see `RUN_KEY`).
      const clockMoved = startOpts.clockOffset !== undefined && startOpts.clockOffset > this.#clockOffset;
      if (clockMoved) this.#clockOffset = startOpts.clockOffset!;
      const now = this.#now();
      // What the run is started with, kept on its row (see `RUN_INFO_KEYS`).
      const info: RunInfo = {};
      // The stored value is the dispatching queue's KEY, so a sharded queue
      // keeps its `#i` suffix here and `acquire`/`release`/`finish` reach the
      // same shard. Everything user-facing reports the base queue name.
      if (startOpts.queue) info.queue_name = startOpts.queue;
      if (startOpts.parent) info.parent = JSON.stringify(startOpts.parent);
      if (startOpts.idempotencyKey) info.idem_key = startOpts.idempotencyKey;
      if (startOpts.replayOf) info.replay_of = startOpts.replayOf;
      if (startOpts.concurrencyKey) info.concurrency_key = startOpts.concurrencyKey;
      if (startOpts.scheduleKey) info.schedule_key = startOpts.scheduleKey;
      if (startOpts.scheduleTick) info.schedule_tick = JSON.stringify(startOpts.scheduleTick);
      // An awaited child reports its parent inside `parent`; a fire-and-forget
      // child reports it on its own. Either way the run stores one link.
      const parentRunId = startOpts.parentRunId ?? startOpts.parent?.runId;
      if (parentRunId) info.parent_run_id = parentRunId;
      if (startOpts.rootRunId) info.root_run_id = startOpts.rootRunId;
      if (startOpts.batchId) info.batch_id = startOpts.batchId;
      // Who started it through a request: bytes on the write that creates
      // the run, never a row of its own.
      if (startOpts.initiator !== undefined && parseStoredInitiator(startOpts.initiator) !== undefined) {
        info.initiator = startOpts.initiator;
      }
      // Who may see the run's data, stamped on the write that creates it (see
      // `TaskDefinition.dataRole`). A task this Worker doesn't register is an
      // app's, whose `dataRole` is in a manifest this object hasn't read yet:
      // it is stamped `admin` until its first pass reads it (see
      // `#remotePass`), so a run canceled or parked before then shows its
      // payload to admins only, whatever the app's setting becomes.
      const workerRole = this.#workerDataRole(startOpts.taskId);
      if (workerRole !== undefined) {
        info.data_role = stricterRole(replayStamp, workerRole)!;
      } else {
        info.data_role = "admin";
        info.data_role_pending = replayStamp ?? "-";
      }
      // A cancel that arrived before dispatch left a record instead of a run.
      // The first start attempt turns it into a canceled run and executes
      // nothing, and keeps the record's expiry as the run's.
      const cancelRecord = this.#cancelRecord();
      const canceled = cancelRecord !== undefined;
      // A queue dispatch supplies both stamps. A direct start has no queue
      // stage at all, so it leaves `dequeued_at` null rather than inventing it.
      const createdAt = startOpts.createdAt ?? now;
      const dequeuedAt =
        startOpts.dequeuedAt ?? (startOpts.queue !== undefined ? now : undefined);
      // A run that is born canceled is born terminal, so its duty list is
      // committed with the row that makes it terminal, exactly as `#update`
      // commits one with a status flip.
      //
      // The run is listed from this write on, under this time: its first
      // index write follows, and every index write and delete after it,
      // across resets and retries, carries the same time and goes to the
      // same index object, both recorded here (see `#indexWrite`).
      const indexState: IndexState = { at: this.#indexTarget(startOpts.runId, now).name, listedAt: now };
      // A run whose task this Worker serves opens its first pass in the
      // write that stores it (see `#passOpening`). One that is born canceled
      // runs nothing, and one whose task lives elsewhere opens its pass
      // where that is found out, so both store the row alone.
      const task = canceled ? undefined : registry[startOpts.taskId];
      const version =
        task === undefined ? undefined : workerCodeVersion(testEnvOverride(startOpts.env) ?? this.env, opts.versionBinding);
      const first = task === undefined ? undefined : this.#passOpening(undefined, 0, startOpts.lease, { version }, now);
      this.#putRun({
        id: startOpts.runId,
        format: ENGINE_FORMAT_VERSION,
        env: startOpts.env,
        taskId: startOpts.taskId,
        status: canceled ? "canceled" : "running",
        runFormat: RUN_FORMAT,
        payload: startOpts.payload,
        error: canceled ? CANCEL_ERROR : undefined,
        runAttempts: 0,
        createdAt,
        updatedAt: now,
        tags: startOpts.tags ?? [],
        dequeuedAt,
        info,
        duties: canceled
          ? {
              p: DUTIES_CANCELED.filter((d) => {
                if (d === "finish") return info.queue_name !== undefined && !this.#replyFinishes();
                if (d === "index") return !this.#replyIndexes();
                if (d === "notify") {
                  if (info.batch_id !== undefined) return !this.#replyIndexes();
                  return info.parent !== undefined;
                }
                return true;
              }),
              a: 0,
            }
          : undefined,
        pruneAt: canceled ? (cancelRecord.pruneAt ?? Date.now() + this.#retentionMs("canceled", startOpts.taskId)) : undefined,
        canceledBy: cancelRecord?.by,
        indexState,
        ...first?.fields,
      });
      if (clockMoved) this.#setMeta("clock_offset", String(this.#clockOffset));
      if (first !== undefined) {
        // The pass is this call's from the write on: a repeat of this start,
        // a resume or a read meanwhile finds it in flight. Defer the initial
        // "running" index write by one macrotask so a fast run that finishes
        // or parks within the same turn sends only its final/waiting index
        // write, halving Index and Tag DO traffic and row writes. A run that
        // awaits I/O or blocks immediately sends the "running" write on the
        // next turn alongside the body.
        this.#spanLog().beginPass(1);
        let indexed: Promise<boolean> | undefined;
        const indexTimer = setTimeout(() => {
          const cur = this.#loadRun();
          if (cur && cur.status === "running") indexed = this.#indexWrite();
        }, scaledMs(INITIAL_INDEX_DEFER_MS));
        try {
          await this.#holdLocalPass((signal) =>
            this.#localPassRun(this.#loadRun()!, task!, signal, startOpts.lease, {
              opened: { pass: first.pass, attempt: first.attempt, initialMetadata: {} },
              version,
            })
          );
        } finally {
          clearTimeout(indexTimer);
        }
        if (indexed !== undefined) await indexed;
        return this.#startReply(call, true, startOpts.lease, startOpts.brief);
      }
      await this.#indexWrite();
      if (canceled) {
        await this.#driveDuties("wait");
        return this.#startReply(call, false, startOpts.lease, startOpts.brief);
      }
      // A repeat of this start that arrived while the index write was out
      // has run the first pass already (see above), and a second one here
      // would only replay it.
      if (this.#loadRun()?.pass !== undefined) return this.#startReply(call, false, startOpts.lease, startOpts.brief);
      return this.#startReply(call, await this.#replayPass({ lease: startOpts.lease }), startOpts.lease, startOpts.brief);
    }

    /**
     * The snapshot a start answers with. A queue dispatch (it carries a
     * lease) also learns whether this start served it with a pass, so the
     * lease watchdog, which sends `start` and then `resume`, does not replay
     * a run a second time when the start already ran it. When `brief` is set
     * (queue dispatches), only `status` and `dispatchServed` are returned,
     * avoiding scanning memos or resolving R2 spills for a snapshot the queue
     * discards.
     */
    async #startReply(
      call: CallerDuties,
      served: boolean,
      lease: number | undefined,
      brief?: boolean
    ): Promise<StartReply> {
      await this.#flushInline(call);
      if (brief) {
        // Nothing may be awaited between this read and the reply while the run
        // is unsettled: a settle in between would leave its finish to a reply
        // that no longer says terminal (see #asCaller).
        const run = this.#loadRun();
        const status = run?.status ?? "running";
        const terminal = run !== undefined && isTerminalStatus(run.status);
        const indexWrite = call.indexes && terminal ? this.#indexWriteSpec(run) : undefined;
        const batchNotify = call.indexes && terminal ? await this.#batchNotifySpec(run) : undefined;
        return {
          status,
          ...(served && lease !== undefined ? { dispatchServed: true as const } : {}),
          ...(indexWrite !== undefined ? { indexWrite } : {}),
          ...(batchNotify !== undefined ? { batchNotify } : {}),
        } as StartReply;
      }
      const snapshot = await this.getState();
      return served && lease !== undefined ? { ...snapshot, dispatchServed: true } : snapshot;
    }

    /**
     * Stop a run, whether or not it has started. Repeated calls are safe.
     *
     * The call never refuses an object that holds nothing. A run id that has
     * been enqueued but not yet dispatched has no object behind it, and that is
     * the case a cancel most needs to work: the run is still entirely ahead of
     * you. Such a call leaves a cancellation record, and the first start
     * attempt turns it into a canceled run without executing the task.
     *
     * This one mechanism serves every caller. The single-run route, a batch
     * cancelling its members, and a bulk action all reach it, so none of them
     * has to reimplement cancel-before-start or decide for itself what a
     * missing object means.
     */
    async cancel(args?: { by?: string }): Promise<RunCancelResult> {
      this.#ensure("run");
      if (this.#named()) this.#assertRole("run", "cancel");
      const by = args?.by;
      const run = this.#loadRun();
      if (!run) {
        const held = this.#cancelRecord();
        if (held !== undefined) {
          // The record is already there, so this call changed nothing. The
          // cancel still stands: whoever planted it gets the credit.
          return { canceled: false, pending: true, by: held.by };
        }
        // Only a run is ever canceled, so the record is kept as a run
        // object's `run` key, which the first start then replaces with the
        // run (see `CancelRecord`).
        if (!this.#hasStorage()) this.#create("run");
        await this.#keepCancelRecord(by);
        return { canceled: true, pending: true, by };
      }
      if (isTerminalStatus(run.status)) {
        return { canceled: false, pending: false, taskId: run.taskId, status: run.status, by: run.canceledBy };
      }
      this.#update({
        status: "canceled",
        error: CANCEL_ERROR,
        duties: DUTIES_CANCELED,
        closeAttempt: { error: CANCEL_ERROR },
        canceledBy: by,
      });
      // A pass in flight learns of the cancel through its signal. For an app
      // pass that is the request closing, which is how the app sees it too.
      this.#passAbort?.abort();
      this.#passAbort = undefined;
      const live = this.#sessionRow();
      if (live) this.#markSession(live.pass, { state: "ended", endedAt: this.#now() });
      for (const ws of this.#executorSockets()) this.#closeSocket(ws, 1000, "run canceled");
      // Drop a pending sleep or waitpoint alarm before the duty list arms its
      // own. The index write is the first duty, so it still runs before the
      // queue release, the parent notify, and retention, as it always did.
      await this.#deleteAlarm();
      await this.#driveDuties("wait");
      return { canceled: true, pending: false, taskId: run.taskId, status: "canceled", by };
    }

    /**
     * Task, payload, and queue of this run, for starting the work again. A
     * spilled payload stays a reference here; the queue that enqueues the
     * replay copies it for the new run (`#ownSpill`).
     */
    async replaySource(): Promise<ReplaySource> {
      this.#assertRole("run", "replaySource");
      this.#ensure();
      const run = this.#loadRun();
      if (!run) throw new EngineError("run not started");
      return {
        taskId: run.taskId,
        payload: run.payload,
        tags: run.tags,
        queue: this.#baseQueue(),
        scheduleTick: parseScheduleTick(this.#fact("schedule_tick")),
      };
    }

    /**
     * The run's task and its `dataRole` stamp, without its data: what the
     * handler reads to decide whether a principal may see the run before it
     * reads or subscribes to it. Undefined when there is no run here yet,
     * as `peekState` answers.
     */
    async runHeader(): Promise<RunHeader | undefined> {
      this.#ensure("run");
      if (!this.#named()) return undefined;
      this.#assertRole("run", "runHeader");
      const run = this.#loadRun();
      if (!run) return undefined;
      const stamp = run.info.data_role;
      // `null` only while a pass may still come: a run that ended before any
      // pass has no app it belongs to, and no grant reaches it.
      const servedBy =
        this.#sessionRow()?.app ??
        (run.info.data_role_pending !== undefined && !isTerminalStatus(run.status) ? null : undefined);
      const rootRunId = this.#rootRunId(run.id);
      return {
        taskId: run.taskId,
        ...(isRole(stamp) ? { dataRole: stamp } : {}),
        ...(servedBy === undefined ? {} : { servedBy }),
        ...(rootRunId === undefined ? {} : { rootRunId }),
      };
    }

    /**
     * The `dataRole` a new run of `taskId` is stamped with: the task's own,
     * else the engine's default, for a task this Worker registers; undefined
     * for one an app serves, which is stamped when its app is found.
     */
    #workerDataRole(taskId: string): Role | undefined {
      const task = registry[taskId];
      if (task === undefined) return undefined;
      return task.dataRole ?? opts.dataRole ?? DEFAULT_DATA_ROLE;
    }

    /**
     * The stamp of the run a new run replays, read from the source before the
     * new run is written. A source that can't be read, or is gone, gives
     * `admin`, so a replay whose source can't vouch for a lower role shows
     * its data to admins only; one created before stamps gives none.
     */
    async #replayStamp(env: string, replayOf: RunId): Promise<Role | undefined> {
      try {
        const header = await retryDOCall(() =>
          (this.#stubFor(runDOName(env, replayOf)) as { runHeader(): Promise<RunHeader | undefined> }).runHeader()
        );
        return header === undefined ? "admin" : header.dataRole;
      } catch (err) {
        console.warn(`[runmill] could not read the stamp of ${replayOf}, which a replay keeps; stamping it admin`, err);
        return "admin";
      }
    }

    /**
     * Resume a parked run after its queue grants a slot. A run that has
     * settled says so, because the item that sent this is one its queue
     * should not hold (see the queue's `#finishSettled`).
     */
    async resume(args?: {
      lease?: number;
      chain?: number;
      callerFinishes?: boolean;
      callerIndexes?: boolean;
    }): Promise<SettledReply | void> {
      this.#assertRole("run", "resume");
      this.#ensure();
      this.#chain = args?.chain ?? 0;
      return this.#asCaller(args, async (call) => {
        // The queue reached this run, so whatever the run's own resume retry was
        // waiting for has happened and its backoff starts over.
        this.#clearResumeRetry();
        const before = this.#loadRun();
        await this.#replayPass({ lease: args?.lease });
        if (before && isTerminalStatus(before.status) && !call.indexes) call.inlineIndex = true;
        await this.#flushInline(call);
        // Read last, and await nothing after it while the run is unsettled
        // (see #asCaller).
        const run = this.#loadRun();
        if (run && isTerminalStatus(run.status)) {
          const indexWrite = call.indexes ? this.#indexWriteSpec(run) : undefined;
          const batchNotify = call.indexes ? await this.#batchNotifySpec(run) : undefined;
          return {
            status: run.status,
            ...(indexWrite !== undefined ? { indexWrite } : {}),
            ...(batchNotify !== undefined ? { batchNotify } : {}),
          };
        }
      });
    }

    /**
     * Answer the queue's lost-dispatch sweep: did the dispatch it leased at
     * `lease` reach a pass?
     *
     * Existence alone cannot say. A run the queue starts fresh exists only
     * once its start landed, but a run that is resumed into a lane it waited
     * for existed all along, and a start whose row landed may still not have
     * run its pass. So each dispatch carries the queue's lease stamp, a pass
     * that opens for it writes the stamp down (`#noteDispatch`), and this
     * compares. A pass in flight that still holds its slot answers yes
     * whatever it was started by: it parks or finishes on its own, and the
     * resume it would be sent is one `#replayPass` turns away. That yes is
     * the dispatch reaching the pass, so the pass takes its lease, exactly as
     * it would from the resume (`#raisePassLease`): the queue never sends
     * that resume once it hears yes, and a park under the replaced lease
     * would be set aside as a late copy. A local pass
     * that has already sent its release does no more of the run's work, so
     * it is held to the stamp like an idle run: the queue may have admitted
     * the run again behind it, and the resume a "no" brings is kept as a
     * pass owed once it yields. A run that has settled answers with its
     * status: it has nothing left to dispatch, and an item still leased for
     * it is one whose clearing reply was lost, which the queue finishes now
     * rather than holding the slot for a whole lease.
     */
    async checkDispatch(args: { lease: number }): Promise<
      boolean | { settled: RunStatus; indexWrite?: IndexWriteSpec; batchNotify?: BatchNotifySpec }
    > {
      this.#ensure("run");
      const run = this.#loadRun();
      if (!run) throw new EngineError("run not started");
      this.#assertRole("run", "checkDispatch");
      if (isTerminalStatus(run.status)) {
        const batchNotify = await this.#batchNotifySpec(run);
        return {
          settled: run.status,
          indexWrite: this.#indexWriteSpec(run),
          ...(batchNotify !== undefined ? { batchNotify } : {}),
        };
      }
      if ((this.#localPass && !this.#passReleased) || this.#activeSession()) {
        this.#raisePassLease(args.lease);
        return true;
      }
      // A pass that opened for this dispatch and was then abandoned (a reset
      // cut it off) landed, but nothing runs it: answered as not landed, the
      // queue resumes the run now rather than a lease later. A run that keeps
      // dying is answered as landed and left to the lease (see `#rescuesPass`).
      if (this.#rescuesPass(run, args.lease)) return false;
      return run.dispatchLease !== undefined && run.dispatchLease >= args.lease;
    }

    /**
     * Record that a pass opened for the dispatch leased at `lease`: the
     * dispatch lease to store, or undefined when the stored one stands. A
     * pass that opens writes it with the rest of its row (see `#openPass`).
     */
    #raisedDispatch(run: RunRow, lease: number | undefined): number | undefined {
      if (lease === undefined) return undefined;
      if (run.dispatchLease !== undefined && run.dispatchLease >= lease) return undefined;
      return lease;
    }

    /** Record that the pass in flight served the dispatch leased at `lease`. */
    #noteDispatch(lease: number | undefined): void {
      const run = this.#loadRun();
      if (!run) return;
      const raised = this.#raisedDispatch(run, lease);
      if (raised !== undefined) this.#patchRun({ dispatchLease: raised });
    }

    /**
     * The queue lease the pass numbered `pass` holds its slot under, which its
     * release carries so the queue can tell it from a release sent for an
     * earlier pass. Undefined when the pass opened without one (a resume
     * from the parked sweep) or when a later pass has opened since.
     *
     * Kept in storage rather than on the instance, because an app pass
     * outlives the instance that opened it: a connected runner's socket
     * hibernates, and the outcome is settled by whichever instance wakes.
     */
    #passLease(pass: number): number | undefined {
      const held = this.#loadRun()?.passLease;
      if (held === undefined) return undefined;
      const [at, lease] = held.split(":");
      return Number(at) === pass && lease ? Number(lease) : undefined;
    }

    /**
     * A queue dispatch the pass in flight serves, because it still holds its
     * slot: the queue has replaced the lease it gave that pass (a lease that
     * expired on a pass that was only slow, or a lost dispatch it sent
     * again), and the pass now holds the slot under the new one. Without this
     * its release would carry the lease the queue has since replaced, the
     * queue would take it for a late copy, and the item would stay executing
     * with nothing running it until the lease timed out.
     */
    #raisePassLease(lease: number): void {
      const held = this.#loadRun()?.passLease;
      if (held === undefined) return;
      const [at, current] = held.split(":");
      if (current && Number(current) >= lease) return;
      this.#patchRun({ passLease: `${at}:${lease}` });
    }

    async completeWaitpoint(
      tokenId: string,
      resultJson: string,
      completeOpts?: CompleteWaitpointOptions
    ): Promise<boolean | string> {
      this.#assertRole("run", "completeWaitpoint");
      this.#ensure("run");
      const delivery = completeOpts?.delivery;
      // A delivery this run already took is answered as taken, and never
      // applied to a later wait on the same id. The offer comes again when
      // the token object never heard the first answer, and nothing says the
      // alarm that runs the pass it owes was written either, so a run still
      // waiting has it armed again (a write only when no alarm is due).
      const store = this.#memo();
      // The run's waits on this token, in call order, read once.
      const waits = store.waitsOn(tokenId);
      if (delivery !== undefined) {
        const took = waits.find((w) => w.took === delivery)?.key;
        if (took !== undefined) {
          if (this.#loadRun()?.status === "waiting" && !this.#activeSession()) await this.#armAlarmAt(Date.now());
          return took;
        }
      }
      // A canceled run keeps its pending waitpoint rows. Completing one must
      // not wake it, so report that nothing was waiting.
      if (this.#loadRun()?.status === "canceled") return false;
      // The wait this completes, read before it stops being pending: a run can
      // wait on one id more than once, and the earlier waits are settled.
      const key = waits.find(
        (w) => w.status === "pending" && (completeOpts?.waitKey === undefined || w.key === completeOpts.waitKey)
      )?.key;
      // One write: the result, the delivery taken, the registration's end,
      // and the wait's span.
      const ok = key !== undefined && store.complete(key, resultJson, delivery, this.#now(), completeOpts?.completedBy);
      if (!ok) {
        return completeOpts?.keepIfEarly === true && this.#keepCompletion(store, tokenId, resultJson);
      }
      // A copy kept before the entry existed is spent by this one.
      this.#dropKeptCompletion(tokenId);
      const answer = delivery !== undefined && key !== undefined ? key : true;
      // A pass resident on this wait takes the completion where it stands.
      if (key !== undefined && this.#resolveWaiters(key, { state: "completed", result: resultJson })) {
        return answer;
      }
      // A live app pass that has not reached the wait finds the completion
      // when it does: in its poll if it stays, or in its settle if it parks.
      // A pass now would run alongside it.
      if (this.#activeSession()) return answer;
      // A run backing off after a failed app pass takes the completion at its
      // retry, on the alarm `#sessionFailed` armed, whatever completed it: a
      // token, a child, or a batch. Run now, the pass would go to an app
      // that just failed, ahead of the backoff and of the queue's breaker.
      if (this.#sessionRetryAt() !== undefined) return answer;
      // A token object is answered once the completion is committed, and the
      // pass it owes starts from this run's alarm, as a sleep's does. Its
      // offers then take as long as a write, not a pass, and a reset after
      // the answer still has the alarm to run the pass.
      //
      // A wake at the depth a queue hands off at goes the same way: the pass
      // would run inside a chain already that deep, and nothing past it
      // would act on the count until its next dispatch (see
      // `DISPATCH_CHAIN_MAX`). The alarm begins a chain of its own.
      if (
        delivery !== undefined ||
        completeOpts?.waitKey !== undefined ||
        (completeOpts?.chain ?? 0) >= DISPATCH_CHAIN_MAX
      ) {
        await this.#armAlarmAt(Date.now());
        return answer;
      }
      // The pass runs inside this call, so its calls continue the chain the
      // child's notify is part of.
      this.#chain = completeOpts?.chain ?? 0;
      await this.#wake();
      return true;
    }

    /**
     * Keep a child's or a batch's completion that arrived before this run
     * wrote the waitpoint entry it is addressed to, and answer that it was
     * accepted.
     *
     * The entry is written by the pass that spawned the child, once the spawn
     * returns, and the spawn's reply can trail the child: the queue starts
     * the child inside `enqueueMany` and goes on to other work before it
     * answers. A child that finishes in that gap used to be told nothing was
     * waiting, which its notify duty takes as discharged, and the parent then
     * parked on a token nobody would ever complete. Keeping the completion
     * here closes that gap from this side: the pass that parks on the token
     * applies it (see `#registerParkedToken`), so the order of operations,
     * the child, and its duty are all unchanged.
     *
     * Kept only for an engine-owned token, only by a run that has not
     * finished, and only while no entry exists: an entry that already settled
     * means this is a repeat, and a repeat is answered false as it always
     * was. A second copy of a kept completion is answered true and changes
     * nothing, so the first result wins.
     */
    #keepCompletion(store: RunMemoStore, tokenId: string, resultJson: string): boolean {
      if (!isEngineWaitToken(tokenId)) return false;
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) return false;
      if (store.waitsOn(tokenId).length > 0) return false;
      if (this.#keptCompletion(tokenId) !== undefined) return true;
      this.#need("kept_completion");
      const kept = Number(
        this.#sql.exec(`SELECT COUNT(*) AS n FROM kept_completion`).toArray()[0]?.n ?? 0
      );
      if (kept >= MAX_KEPT_COMPLETIONS) {
        // Refusing the new one would lose a completion the run is about to
        // need for the sake of ones it never will (see
        // `MAX_KEPT_COMPLETIONS`), so the oldest go instead. One of them can
        // still be a child the run will park on, whose notify is already
        // spent, so from now on a child wait with nothing kept asks the child
        // (see `#pullChildCompletion`).
        this.#setMeta("kept_evicted", "1");
        const evicted = this.#sql
          .exec(
            `DELETE FROM kept_completion WHERE token_id IN
               (SELECT token_id FROM kept_completion ORDER BY kept_at, rowid LIMIT ?)
             RETURNING token_id`,
            kept - MAX_KEPT_COMPLETIONS + 1
          )
          .toArray();
        console.warn(
          `[runmill] run ${run.id}: keeps ${kept} completions for waits it has not registered; ` +
            `dropped the oldest (${evicted.map((r) => String(r.token_id)).join(", ")}) to keep "${tokenId}"`
        );
      }
      this.#sql.exec(
        `INSERT OR IGNORE INTO kept_completion (token_id, result, kept_at) VALUES (?, ?, ?)`,
        tokenId,
        resultJson,
        this.#now()
      );
      return true;
    }

    /** A completion this run kept for `tokenId`, shaped as an early one. */
    #keptCompletion(tokenId: string): { tokenId: string; result: string; kept: true } | undefined {
      const row = this.#read("kept_completion", `SELECT result FROM kept_completion WHERE token_id = ?`, tokenId)[0] as
        | { result: string }
        | undefined;
      return row === undefined ? undefined : { tokenId, result: String(row.result), kept: true };
    }

    #dropKeptCompletion(tokenId: string): void {
      if (this.#has("kept_completion")) this.#sql.exec(`DELETE FROM kept_completion WHERE token_id = ?`, tokenId);
    }

    /**
     * Apply a completion that was there before the run parked on its token:
     * one a token object buffered, one a batch handed back when asked, or one
     * this run kept. Reports whether it settled the entry.
     *
     * A batch completion leaves the batch believing it still owes a wake
     * until it hears otherwise, and only the run that consumed the entry can
     * say so. That holds for a kept one too: the push that delivered it was
     * answered "accepted", but that answer can be lost on the way back, and
     * a batch that never heard it keeps pushing on its notify ladder, every
     * push now answered "nothing waiting", until the run settles.
     */
    async #applyEarly(early: EarlyCompletion): Promise<boolean> {
      // Found by its key, as a completion finds its wait (see `waitsOn`).
      const store = this.#memo();
      const key = store
        .waitsOn(early.tokenId)
        .find((w) => w.status === "pending" && (early.waitKey === undefined || w.key === early.waitKey))?.key;
      const taken = key !== undefined && store.complete(key, early.result, undefined, this.#now(), early.completedBy);
      if (isEngineWaitToken(early.tokenId)) this.#dropKeptCompletion(early.tokenId);
      if (taken && early.tokenId.startsWith("$batch:")) {
        await this.#ackBatchWake(early.tokenId);
      }
      return taken;
    }

    async getState(): Promise<RunSnapshot> {
      this.#assertRole("run", "getState");
      this.#ensure();
      // Reading a settled run is another chance for a duty list whose alarm was
      // lost. A run that owes nothing pays one key read for it.
      await this.#reDriveDuties();
      this.#noteCutOff();
      const run = this.#loadRun();
      if (!run) throw new EngineError("run not started");
      return this.#snapshot(run);
    }

    /**
     * `getState` for a reader that may arrive before the run's first start.
     * It answers `undefined` for any object nothing has named: a run that is
     * still delayed or queued, one that never existed, one retention or
     * `destroy()` deleted, a cancel that arrived before the first start, or
     * a cold object of another role. So `undefined` says only that there is
     * no run here to read, not why. A named object reads as `getState` does,
     * so storage errors and format refusals still throw. `RunHandle.peek()`
     * reads runs this way, because a throw out of an RPC method is reported
     * as an unhandled rejection where the object runs, even when the caller
     * catches it.
     */
    async peekState(): Promise<RunSnapshot | undefined> {
      this.#ensure("run");
      if (!this.#named()) return undefined;
      return this.getState();
    }

    /**
     * The run as `getState` reports it. With `unreadable`, a spilled value
     * that cannot be read is left as its reference and its key added there
     * (see `#resolve`), which is what the archive takes.
     */
    async #snapshot(run: RunRow, unreadable?: Unreadable): Promise<RunSnapshot> {
      const metadata: Record<string, string> = {};
      for (const raw of this.#read("run_metadata", `SELECT key, value FROM run_metadata ORDER BY key`)) {
        const r = raw as Record<string, unknown>;
        metadata[String(r.key)] = String(r.value);
      }
      // Snapshots carry values, never spill references, so no API consumer has
      // to know that a value was stored outside the run.
      const steps = this.#memo().all();
      for (const step of steps) {
        if (step.result !== undefined) step.result = await this.#resolve(step.result, unreadable);
        // A step error's detail is the SDK's, read back from the memo when it
        // replays; readers get the name, message and stack.
        if (step.error !== undefined) step.error = withoutDetail(step.error);
      }
      const task = registry[run.taskId];
      return {
        id: run.id,
        taskId: run.taskId,
        status: run.status,
        payloadJson: await this.#resolve(run.payload, unreadable),
        output: run.output === undefined ? undefined : await this.#resolve(run.output, unreadable),
        error: run.error,
        runAttempts: run.runAttempts,
        steps,
        metadata,
        tags: run.tags,
        streams: this.#streamsAll(),
        replayOf: this.#fact("replay_of") as RunId | undefined,
        concurrencyKey: this.#fact("concurrency_key"),
        idempotencyKey: this.#fact("idem_key"),
        queueName: this.#baseQueue(),
        retry: task === undefined ? undefined : resolveRetry(DEFAULT_RETRY, task.retry),
        parentRunId: this.#parentRunId(),
        rootRunId: this.#rootRunId(run.id),
        batchId: this.#fact("batch_id") as BatchId | undefined,
        createdAt: run.createdAt,
        dequeuedAt: run.dequeuedAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        attempts: this.#attemptRecords(),
        pendingVersion: this.#pendingVersionInfo(run),
        session: this.#sessionInfo(),
        version: this.#codeVersions(),
        drift: this.#hasDrift() ? this.#driftRecords() : undefined,
        interrupted: this.#interruptedPasses(run),
        ...(isRole(run.info.data_role) ? { dataRole: run.info.data_role } : {}),
        initiator: this.#initiatorOf(run),
        ...(run.status === "canceled" && runCancelerOf(run.canceledBy) !== undefined
          ? { canceledBy: runCancelerOf(run.canceledBy) }
          : {}),
      };
    }

    /** How this run started, from its start facts (see `runInitiatorOf`). */
    #initiatorOf(run: RunRow): RunInitiator {
      const stored = parseStoredInitiator(run.info.initiator);
      const replayOf = run.info.replay_of as RunId | undefined;
      const parentRunId = this.#parentRunId();
      const batchId = run.info.batch_id as BatchId | undefined;
      return runInitiatorOf({
        ...(stored === undefined ? {} : { stored }),
        ...(replayOf === undefined ? {} : { replayOf }),
        ...(run.info.schedule_key === undefined ? {} : { scheduleKey: run.info.schedule_key }),
        ...(parentRunId === undefined ? {} : { parentRunId }),
        ...(batchId === undefined ? {} : { batchId }),
      });
    }

    /**
     * Passes cut off, oldest first; undefined for a run with none. A read
     * writes the latest pass down first if it is over without having settled
     * (`#noteCutOff`), so a run stuck after a reset shows why while it waits
     * to be dispatched again.
     */
    #interruptedPasses(run: RunRow): RunInterruptedPass[] | undefined {
      const cut = run.passLog?.cut;
      if (cut === undefined || cut.length === 0) return undefined;
      return cut.map((c) => ({ pass: c.pass, attempt: c.attempt, startedAt: c.at, foundAt: c.found }));
    }

    /**
     * Everything a waterfall needs for this run: lifecycle stamps, a flat span
     * list, log lines, and the runs this one started. Every part is assembled
     * from whatever rows are present.
     *
     * Named `getTrace` because `trace` is a reserved handler name on a Workers
     * entrypoint and the runtime refuses to expose it over RPC.
     */
    async getTrace(opts: { logs?: number } = {}): Promise<RunTrace> {
      this.#assertRole("run", "getTrace");
      this.#ensure();
      this.#noteCutOff();
      const run = this.#loadRun();
      if (!run) throw new EngineError("run not started");
      const results = new Map<string, string>();
      for (const entry of this.#memo().all()) {
        if (entry.result !== undefined) results.set(entry.key, entry.result);
      }
      const { spans, truncated } = this.#spanLog().rows();
      for (const span of spans) {
        const result = results.get(span.memoKey);
        // Only a finished step carries a result; a wait's value is the run's.
        if (result !== undefined && span.kind === "step" && span.status === "completed") {
          span.resultJson = await this.#resolve(result);
        }
      }
      return buildTrace({
        run: {
          id: run.id,
          taskId: run.taskId,
          status: run.status,
          createdAt: run.createdAt,
          dequeuedAt: run.dequeuedAt,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          app: this.#sessionRow()?.app,
          ...(isRole(run.info.data_role) ? { dataRole: run.info.data_role } : {}),
        },
        attempts: this.#attemptRecords(),
        spans,
        logs: await this.logs({ limit: opts.logs ?? 500 }),
        children: this.#childRows(),
        // A cut-off pass the run no longer lists can still be the pass a
        // step's span names, so a trimmed list truncates the trace too.
        truncated: truncated || run.passLog?.trimmed === true,
        sessions: this.#sessionRows().map(({ ticket: _ticket, ...info }) => info),
        versions: this.#versionRows(),
        interrupted: this.#interruptedPasses(run),
      });
    }

    /**
     * Runs this run started, through `triggerAndWait` or a plain trigger made
     * from the task body. Statuses are left out on purpose: resolving them
     * would mean one sub-request per child from inside this object.
     */
    async children(): Promise<RunChildRef[]> {
      this.#assertRole("run", "children");
      this.#ensure();
      return this.#childRows();
    }

    /**
     * Record runs triggered from inside this run without awaiting them. The
     * queue shard reports them, because a plain trigger reaches the queue
     * directly and never passes back through the parent.
     */
    async recordChildren(args: {
      env: string;
      runId: RunId;
      children: Array<{ runId: RunId; taskId: string; createdAt: number; waited?: boolean }>;
    }): Promise<void> {
      this.#adopt({ env: args.env, role: "run", key: args.runId });
      this.#assertRole("run", "recordChildren");
      // A run that is gone (destroyed, or pruned) keeps no children, and a
      // run object holds nothing before its run (see `RUN_KEY`).
      if (this.#loadRun() === undefined) return;
      for (const child of args.children) {
        this.#recordChild({ ...child, waited: child.waited === true });
      }
    }

    #streamsAll(): Record<string, string[]> {
      const streams: Record<string, string[]> = {};
      for (const raw of this.#read("stream_chunk", `SELECT stream, data FROM stream_chunk ORDER BY stream, idx`)) {
        const r = raw as Record<string, unknown>;
        (streams[String(r.stream)] ??= []).push(String(r.data));
      }
      return streams;
    }

    async logs(opts: { limit?: number } = {}): Promise<LogLine[]> {
      this.#assertRole("run", "logs");
      this.#ensure();
      return this.#read("logs", `SELECT * FROM logs ORDER BY seq DESC LIMIT ?`, opts.limit ?? 200)
        .reverse()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          return {
            seq: Number(r.seq),
            pass: Number(r.pass),
            level: String(r.level),
            message: String(r.message),
            data: r.data === null ? undefined : String(r.data),
            at: Number(r.at),
          };
        });
    }

    /**
     * Upgrade a run connection with the WebSocket Hibernation API. The client
     * receives a snapshot first, then status updates with sequence numbers.
     */
    override async fetch(req: Request): Promise<Response> {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected websocket upgrade", { status: 426 });
      }
      this.#ensure();
      // A client may subscribe before any run has this tag. The upgrade URL
      // supplies the tag object's identity on first contact.
      const url = new URL(req.url);
      const wsEnv = url.searchParams.get("env");
      const wsTag = url.searchParams.get("tag");
      if (wsEnv && wsTag) this.#adopt({ env: wsEnv, role: "tag", key: wsTag });
      // A runner's control socket. The pool learns of the runner from its
      // first message; until then the socket is an unregistered guest.
      if (wsEnv && url.searchParams.get("pool") === "1") {
        // The handler names the app it authorized the socket for, and when
        // the credential behind it expires. A socket without an app was not
        // authorized for one, and is refused.
        const app = req.headers.get(HEADERS.authorizedApp);
        if (app === null || app === "") {
          return new Response("a runner socket must be authorized for an app", { status: 403 });
        }
        this.#adopt({ env: wsEnv, role: "pool", key: "hub" });
        const untilHeader = Number(req.headers.get(HEADERS.until) ?? NaN);
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        this.ctx.acceptWebSocket(server, ["runner"]);
        const attachment: RunnerAttachment = {
          role: "runner",
          app,
          ...(Number.isFinite(untilHeader) ? { until: untilHeader } : {}),
        };
        server.serializeAttachment(attachment);
        return new Response(null, { status: 101, webSocket: client });
      }
      const role = this.#named() ? this.#who().role : undefined;
      // An executor socket: a connected runner taking one pass of this run.
      // The ticket is the pass's own secret, so nothing else authenticates it.
      const ticket = url.searchParams.get("ticket");
      if (role === "run" && ticket !== null) {
        const pass = Number(url.searchParams.get("pass"));
        const session = this.#sessionRow(pass);
        const run = this.#loadRun();
        if (
          !session ||
          !run ||
          !fixedTimeEqual(session.ticket, ticket) ||
          !isLiveSessionState(session.state) ||
          session.state === "attached" ||
          isTerminalStatus(run.status)
        ) {
          return new Response("stale pass ticket: this pass is not the run's live session", {
            status: 409,
          });
        }
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        this.ctx.acceptWebSocket(server, ["executor"]);
        server.serializeAttachment({ role: "executor", pass });
        this.#sql.exec(`UPDATE run_session SET last_seen_at = ? WHERE pass = ?`, this.#now(), pass);
        const message: ExecutorMessage = { t: "begin", begin: await this.#buildBegin(run, session) };
        server.send(JSON.stringify(message));
        return new Response(null, { status: 101, webSocket: client });
      }
      // When a subscriber must authenticate again, which the handler sets
      // for a principal's socket and the socket keeps in its attachment. A
      // token's socket has none.
      const untilHeader = Number(req.headers.get(HEADERS.until) ?? NaN);
      const until = Number.isFinite(untilHeader) ? { until: untilHeader } : {};
      if (role === "tag") {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        this.ctx.acceptWebSocket(server);
        if (until.until !== undefined) server.serializeAttachment(until);
        // Index rows carry no run data, so a tag socket needs no view; they
        // still go through an allowlist, so a field added later stays out.
        server.send(
          JSON.stringify({
            type: "snapshot",
            seq: this.#tailSeq(),
            runs: this.#tagRows({ limit: 100 }).map((row) => tagRow(row as unknown as Record<string, unknown>)),
          })
        );
        return new Response(null, { status: 101, webSocket: client });
      }
      if (!role || this.#who().role !== "run" || !this.#loadRun()) {
        return new Response("run not started", { status: 409 });
      }
      // What this socket may be sent, which the handler decides and sets on
      // the upgrade; without it, the redacted view (see `viewOf`).
      const view: RunView = viewOf(req.headers.get(HEADERS.view));
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ ...until, view });
      const state = await this.getState();
      server.send(
        JSON.stringify({
          type: "snapshot",
          seq: this.#tailSeq(),
          run: view === "full" ? state : view === "grant" ? actorsForGrant(state) : redactRunSnapshot(state),
        })
      );
      return new Response(null, { status: 101, webSocket: client });
    }

    async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
      this.#ensure();
      const attachment = ws.deserializeAttachment() as { role?: string; pass?: number; until?: number } | null;
      if (attachment?.role === "runner") return this.#poolMessage(ws, message);
      // Subscribers are read-only: a message only tells a socket past its
      // deadline that it is.
      if (this.#subscriberExpired(ws, attachment)) return;
      if (attachment?.role !== "executor" || attachment.pass === undefined) return;
      const pass = attachment.pass;
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      const chained = this.#executorChain.then(() => this.#executorFrames(ws, pass, text));
      this.#executorChain = chained.catch(() => {});
      await chained;
    }

    /** Apply the frames in one executor socket message, in order. */
    async #executorFrames(ws: WebSocket, pass: number, text: string): Promise<void> {
      const session = this.#sessionRow(pass);
      const run = this.#loadRun();
      if (!session || !run || !isLiveSessionState(session.state) || isTerminalStatus(run.status)) {
        this.#closeSocket(ws, 1008, "stale pass");
        return;
      }
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        let frame: PassFrame;
        try {
          frame = JSON.parse(line) as PassFrame;
        } catch {
          continue;
        }
        if (await this.#applyFrame(run, pass, session.attempt, frame)) {
          this.#closeSocket(ws, 1000, "pass ended");
          return;
        }
      }
    }

    async webSocketClose(ws: WebSocket): Promise<void> {
      this.#ensure();
      const attachment = ws.deserializeAttachment() as
        | { role?: string; pass?: number; instance?: string }
        | null;
      if (attachment?.role === "runner") return this.#runnerClosed(attachment.instance);
      if (attachment?.role !== "executor" || attachment.pass === undefined) return;
      // The runner went away mid-pass. The session's own watchdog would notice
      // in time; saying so now starts the next pass sooner.
      await this.#sessionFailed(attachment.pass, "the runner disconnected");
    }

    async webSocketError(ws: WebSocket): Promise<void> {
      return this.webSocketClose(ws);
    }

    #closeSocket(ws: WebSocket, code: number, reason: string): void {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed.
      }
    }

    /** Executor sockets of this run, live or not yet reaped. */
    #executorSockets(): WebSocket[] {
      return this.ctx.getWebSockets().filter((ws) => {
        const attachment = ws.deserializeAttachment() as { role?: string } | null;
        return attachment?.role === "executor";
      });
    }

    /**
     * Send `event` to every live-tail subscriber, numbered one past the last.
     *
     * The number only has to grow for a subscriber, from the snapshot it was
     * sent on connecting, and never name two different states. So it is
     * counted in memory, and stored only while someone is subscribed: a
     * subscriber's socket outlives this instance (the Hibernation API), and
     * the next one must count on from it. A subscriber's snapshot stores the
     * number it carries (see `#tailSeq`). Events nobody heard are not stored,
     * so after a reset the count may stand at a number a subscriber was sent
     * with an older state: the first snapshot of a new instance takes the
     * next number instead (see `#tailSeq`).
     */
    #broadcast(event: Record<string, unknown>): void {
      const subscribers: Array<{ ws: WebSocket; view: RunView }> = [];
      for (const ws of this.ctx.getWebSockets()) {
        // Executor sockets carry frames the other way and want none of this.
        const attachment = ws.deserializeAttachment() as { role?: string; until?: number; view?: string } | null;
        if (attachment?.role === "executor" || attachment?.role === "runner") continue;
        // A subscriber past its deadline is closed instead of sent to.
        if (this.#subscriberExpired(ws, attachment)) continue;
        subscribers.push({ ws, view: viewOf(attachment?.view) });
      }
      const seq = this.#currentSeq() + 1;
      this.#eventSeq = seq;
      if (subscribers.length === 0) return;
      this.#setMeta("event_seq", String(seq));
      // Serialized once per view that has subscribers. A tag object's rows go
      // to every socket through the index row allowlist; a run object's
      // frames go whole to a full socket and redacted, or not at all, to a
      // redacted one (see `redactRunFrame`).
      const tag = this.#named() && this.#who().role === "tag";
      const bodies: Partial<Record<RunView, string | null>> = {};
      const body = (view: RunView): string | null => {
        let message = bodies[view];
        if (message === undefined) {
          const frame: Record<string, unknown> = { seq, ...event };
          const shaped = tag
            ? frame.type === "run" && frame.run !== undefined
              ? { ...frame, run: tagRow(frame.run as Record<string, unknown>) }
              : frame
            : view === "full"
              ? frame
              : view === "grant"
                ? frame.type === "snapshot" && frame.run !== undefined
                  ? { ...frame, run: actorsForGrant(frame.run as RunSnapshot) }
                  : frame
                : redactRunFrame(frame);
          message = shaped === undefined ? null : JSON.stringify(shaped);
          bodies[view] = message;
        }
        return message;
      };
      for (const { ws, view } of subscribers) {
        const message = body(view);
        if (message === null) continue;
        try {
          ws.send(message);
        } catch {
          // The Hibernation API removes disconnected subscribers.
        }
      }
    }

    /**
     * Whether a live-tail subscriber is past the deadline the handler set on
     * its upgrade, in which case it is closed with `SOCKET_REAUTH_CODE`. The
     * client reconnects, which authenticates again, so a logout or an expired
     * session reaches an open socket by its deadline, with no alarm. The
     * deadline is real time, as the handler stamps it.
     */
    #subscriberExpired(ws: WebSocket, attachment: { until?: number } | null): boolean {
      if (attachment?.until === undefined || attachment.until > Date.now()) return false;
      this.#closeSocket(ws, SOCKET_REAUTH_CODE, "authenticate again");
      return true;
    }

    #currentSeq(): number {
      return this.#eventSeq ?? Number(this.#meta("event_seq") ?? 0);
    }

    /**
     * The number a new subscriber's snapshot carries, stored so later events
     * count on from it. An instance that has counted nothing yet cannot know
     * whether the run changed since the stored number was last sent (events
     * with nobody listening are not stored, and a reset forgets them), so it
     * takes the next number: a number is never sent with two different
     * states, though one may be skipped.
     */
    #tailSeq(): number {
      if (this.#eventSeq === undefined) this.#eventSeq = Number(this.#meta("event_seq") ?? 0) + 1;
      const seq = this.#eventSeq;
      if (this.#meta("event_seq") !== String(seq)) this.#setMeta("event_seq", String(seq));
      return seq;
    }

    /**
     * The shard Durable Object that dispatched this run. The stored key holds
     * the shard suffix, so the name rebuilds exactly.
     */
    #queueStub(): QueueStubApi | undefined {
      const queueKey = this.#fact("queue_name");
      if (!queueKey) return undefined;
      return this.#stubFor(queueDOName(this.#who().env, queueKey)) as QueueStubApi;
    }

    /**
     * Run that triggered this one. An awaited child stores the link inside its
     * parent reference; every other child carries its own stamp.
     */
    #parentRunId(): RunId | undefined {
      const own = this.#fact("parent_run_id");
      if (own !== undefined) return own as RunId;
      const raw = this.#fact("parent");
      return raw === undefined ? undefined : (JSON.parse(raw) as ParentRef).runId;
    }

    /**
     * Top of this run's parent chain. A run with no parent is its own root. A
     * child carries the root its parent stamped on the queue item; one whose
     * parent never stamped one reports none rather than guessing.
     */
    #rootRunId(runId: RunId): RunId | undefined {
      const stored = this.#fact("root_run_id");
      if (stored !== undefined) return stored as RunId;
      return this.#parentRunId() === undefined ? runId : undefined;
    }

    /** Queue name without its shard suffix, for anything a user reads. */
    #baseQueue(): string | undefined {
      const queueKey = this.#fact("queue_name");
      return queueKey === undefined ? undefined : baseQueueName(queueKey);
    }

    /**
     * Store up to the configured per-run log limit and broadcast each line to
     * WebSocket subscribers. Lines include their replay pass because code
     * between steps may log again on each pass.
     */
    #logSink(pass: number, level: string, message: string, dataJson?: string): void {
      const at = this.#now();
      this.#need("logs");
      this.#sql.exec(
        `INSERT INTO logs (pass, level, message, data, at) VALUES (?, ?, ?, ?, ?)`,
        pass,
        level,
        message,
        dataJson ?? null,
        at
      );
      this.#sql.exec(
        `DELETE FROM logs WHERE seq <= (SELECT MAX(seq) FROM logs) - ${logCap}`
      );
      this.#broadcast({ type: "log", level, message, data: dataJson, at });
    }

    /**
     * Store stream chunks by stream name and index. Replay overwrites chunks
     * at the same indices, and subscribers can apply duplicate updates safely.
     * The configured cap limits stored chunks, not live delivery.
     */
    #streamSink(stream: string, index: number, data: string): void {
      if (index < streamCap) {
        this.#need("stream_chunk");
        this.#sql.exec(
          `INSERT INTO stream_chunk (stream, idx, data, at) VALUES (?, ?, ?, ?)
           ON CONFLICT(stream, idx) DO UPDATE SET data = excluded.data, at = excluded.at`,
          stream,
          index,
          data,
          this.#now()
        );
      }
      this.#broadcast({ type: "stream", stream, index, data });
    }

    /** Remove stored chunks left after a shorter replayed stream. */
    #streamEnd(stream: string, count: number): void {
      if (this.#has("stream_chunk")) {
        this.#sql.exec(`DELETE FROM stream_chunk WHERE stream = ? AND idx >= ?`, stream, count);
      }
      this.#broadcast({ type: "stream-end", stream, count });
    }

    #metadataSink(op: "set" | "append", key: string, valueJson: string): void {
      this.#need("run_metadata");
      let stored = valueJson;
      if (op === "append") {
        const existingRow = this.#sql
          .exec(`SELECT value FROM run_metadata WHERE key = ?`, key)
          .toArray()[0] as { value: string } | undefined;
        const list = existingRow
          ? (superjson.parse(String(existingRow.value)) as unknown[])
          : [];
        const next = Array.isArray(list) ? list : [list];
        next.push(superjson.parse(valueJson));
        stored = superjson.stringify(next);
      }
      this.#sql.exec(
        `INSERT INTO run_metadata (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        key,
        stored
      );
      // An append broadcasts only the new element. A long list stays cheap on
      // the wire; subscribers apply the same absent/scalar/array rules used
      // above to reach the stored value.
      this.#broadcast(
        op === "append"
          ? { type: "metadata-append", key, value: valueJson }
          : { type: "metadata", key, value: stored }
      );
    }

    /**
     * A settled child reports its outcome to whoever is waiting for it: the
     * batch object for a member of a batch entity, and the parent run's
     * waitpoint for a single `triggerAndWait` child.
     *
     * Returns whether the notification is discharged. A run with nobody waiting
     * on it owes nothing and reports true. This is the `notify` duty, so a
     * false keeps the notify on the run's duty list and it is retried on the
     * run's own alarm: this is the ordinary success path of every
     * `triggerAndWait`, and a parent that is not woken waits forever.
     */
    async #notifyParent(result: {
      ok: boolean;
      output?: unknown;
      error?: { name: string; message: string };
    }): Promise<boolean> {
      const batchId = this.#fact("batch_id") as BatchId | undefined;
      if (batchId !== undefined) {
        return this.#notifyBatch(batchId, result);
      }
      const raw = this.#fact("parent");
      if (raw === undefined) return true;
      const parent = JSON.parse(raw) as ParentRef;
      try {
        // `completeWaitpoint` reports false for a token that already produced
        // its result rather than applying a second one, so a repeat of this
        // call is a read. Either answer discharges the duty.
        await retryDOCall(() => {
          const stub = this.#stubFor(runDOName(parent.env, parent.runId)) as RunStubApi;
          return stub.completeWaitpoint(parent.token, superjson.stringify(result), {
            keepIfEarly: true,
            chain: this.#chain + 1,
          });
        });
        return true;
      } catch (err) {
        console.error(`[runmill] parent notify for ${parent.runId} failed`, err);
        return false;
      }
    }

    /**
     * Report this run's outcome to the batch it belongs to. The batch object
     * records one row and bumps one counter, so a settling member costs O(1)
     * rather than a replay pass on the run that made the batch call.
     *
     * Rides the same duty list as the single-child notify, and reports the same
     * way. `settleBatchMember` records an outcome only for a member that has
     * not settled and re-runs the completion check either way, so a retry
     * cannot double count and cannot skip the wake of the waiting parent.
     */
    async #notifyBatch(
      batchId: BatchId,
      result: { ok: boolean; output?: unknown; error?: { name: string; message: string } }
    ): Promise<boolean> {
      const run = this.#loadRun();
      if (!run) return true;
      const env = this.#who().env;
      const stamp = run.info.data_role;
      try {
        await retryDOCall(() => {
          const stub = this.#stubFor(batchDOName(env, batchId)) as BatchStubApi;
          return stub.settleBatchMember({
            env,
            batchId,
            runId: run.id,
            ok: result.ok,
            outputJson: result.ok ? superjson.stringify(result.output) : undefined,
            error: result.error,
            ...(isRole(stamp) ? { dataRole: stamp } : {}),
            chain: this.#chain + 1,
          });
        });
        return true;
      } catch (err) {
        console.error(`[runmill] batch settle for ${batchId} failed`, err);
        return false;
      }
    }

    /**
     * Ask the batch this run is about to park on whether it already finished.
     *
     * The batch pushes its completion to the `$batch:` waitpoint entry the
     * executor creates just before the park, and that push is what wakes a
     * parent in every ordinary case. The push alone is not enough, because the
     * entry is not always there when the batch needs it. A `$spawn` whose seal
     * landed and whose response did not throws out of its pass before the entry
     * is written, which leaves a sealed batch marching toward a parent that has
     * no entry and will not have one until the step is retried. Every push
     * inside that window is answered "nothing was waiting", and those answers
     * used to be spent against a fixed notify budget: the batch recorded itself
     * notified and from then on nothing was armed that would ever ask again,
     * because the reconcile declines a batch whose members have all settled and
     * the alarm falls through to the retention prune. A wake that arrived late
     * became a wake that never arrived.
     *
     * The budget is gone (see the ladder next to `BATCH_NOTIFY_CEIL_MS`), so a
     * push in that window is now only slow rather than fatal. This method is
     * still the fast answer, and it is the only one that does not depend on the
     * batch's ladder happening to fall after the step's retry.
     *
     * So the parent asks as well, once, at the only moment where asking settles
     * the question: its entry exists and it is about to stop running. A batch
     * that has not finished says so and the push keeps the wake; a batch that
     * finished while this run was elsewhere hands back the totals it would have
     * pushed. Both sides answering is harmless, because the first completion
     * consumes the entry and the second reports that nothing was waiting.
     */
    async #pullBatchCompletion(
      tokenId: string
    ): Promise<{ tokenId: string; result: string } | undefined> {
      const batchId = tokenId.slice("$batch:".length) as BatchId;
      const who = this.#who();
      let progress: BatchProgress | undefined;
      try {
        progress = await retryDOCall(() => {
          const stub = this.#stubFor(batchDOName(who.env, batchId)) as BatchStubApi;
          return stub.batchProgress({ env: who.env, batchId });
        });
      } catch (err) {
        // Not fatal on its own. The push still owns the wake whenever the batch
        // has budget left, so a read that fails here costs nothing outside the
        // narrow window this method exists to close.
        console.error(`[runmill] batch ${batchId}: parent could not read progress`, err);
        return undefined;
      }
      if (progress === undefined || !progress.done) return undefined;
      return {
        tokenId,
        result: superjson.stringify({
          batchId,
          total: progress.total ?? progress.settled,
          succeeded: progress.succeeded,
          failed: progress.failed,
          canceled: progress.canceled,
        }),
      };
    }

    /**
     * Ask an awaited child for its outcome, for a run that has evicted a kept
     * completion: the evicted one may be this child's, whose notify was
     * answered "kept" and so will not come again. Undefined while the child
     * is still going, whose own notify then wakes this run as usual, and on
     * a failed read, which leaves the wait as it was.
     */
    async #pullChildCompletion(
      tokenId: string
    ): Promise<{ tokenId: string; result: string } | undefined> {
      const childId = tokenId.slice("$child:".length) as RunId;
      const who = this.#who();
      try {
        const result = await retryDOCall(() => {
          const stub = this.#stubFor(runDOName(who.env, childId)) as RunStubApi;
          return stub.settledOutcome();
        });
        return result === undefined ? undefined : { tokenId, result };
      } catch (err) {
        console.error(`[runmill] child ${childId}: parent could not read its outcome`, err);
        return undefined;
      }
    }

    /** The result this run's notify sends its parent, once it has settled. */
    async settledOutcome(): Promise<string | undefined> {
      this.#ensure("run");
      if (!this.#named()) return undefined;
      this.#assertRole("run", "settledOutcome");
      const run = this.#loadRun();
      if (!run || !isTerminalStatus(run.status)) return undefined;
      return superjson.stringify(await this.#terminalResult(run));
    }

    /**
     * Tell the batch that this run took its completion, so it stops owing one.
     *
     * Best effort on purpose. The batch reaches the same conclusion on its own
     * the moment it reads this run terminal, so a failure here costs a few
     * seconds of a batch believing it still has a wake to deliver, and never
     * costs the wake itself.
     */
    async #ackBatchWake(tokenId: string): Promise<void> {
      const batchId = tokenId.slice("$batch:".length) as BatchId;
      const who = this.#who();
      try {
        await retryDOCall(() => {
          const stub = this.#stubFor(batchDOName(who.env, batchId)) as BatchStubApi;
          return stub.batchWakeTaken({ env: who.env, batchId });
        });
      } catch (err) {
        console.error(`[runmill] batch ${batchId}: could not acknowledge the wake`, err);
      }
    }

    /**
     * Tell every batch this run is still waiting on that the wait is over.
     * Cancellation semantics, decided once and applied here and in the batch
     * object's alarm loop:
     *
     *   - the batch is sealed if the caller never sealed it, so its total is
     *     whatever was streamed in;
     *   - members not yet created are marked canceled and never enqueued;
     *   - members already created are canceled through the ordinary run cancel
     *     path, one drain tick at a time;
     *   - members that already reached a terminal state keep their outcomes;
     *   - every cancellation counts toward the batch's `canceled` total;
     *   - the batch still settles, so nothing is left dangling, but it skips
     *     completing the parent's waitpoint because the parent is terminal.
     *
     * Reports whether every open batch was reached, as the `cancel-batches`
     * duty. `cancelBatch` seals and unwinds a batch that is already sealed or
     * already unwinding without changing it, so a retry is free.
     */
    async #cancelOpenBatches(): Promise<boolean> {
      const env = this.#who().env;
      let reached = true;
      for (const entry of this.#memo().all()) {
        if (entry.kind !== "token" || entry.status !== "pending") continue;
        const tokenId = entry.tokenId;
        if (tokenId === undefined || !tokenId.startsWith("$batch:")) continue;
        const batchId = tokenId.slice("$batch:".length) as BatchId;
        try {
          await retryDOCall(() => {
            const stub = this.#stubFor(batchDOName(env, batchId)) as BatchStubApi;
            return stub.cancelBatch({ env, batchId });
          });
        } catch (err) {
          console.error(`[runmill] batch cancel for ${batchId} failed`, err);
          reached = false;
        }
      }
      return reached;
    }

    /**
     * Emit `run.failed` without allowing alert errors to block finalization.
     * Reports whether the event is discharged, as the `alert` duty: a
     * deployment with no matching rule owes nothing.
     */
    async #alertRunFailed(run: RunRow, error: SerializedError): Promise<boolean> {
      if (!alertRules.some((r) => r.on === "run.failed")) return true;
      const who = this.#who();
      const event: AlertEvent = {
        type: "run.failed",
        taskId: run.taskId,
        runId: run.id,
        queue: this.#baseQueue(),
        error: { name: error.name, message: error.message },
        at: this.#now(),
      };
      try {
        await retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(who.env)) as AlertStubApi;
          return hub.notifyAlert({ env: who.env, event });
        });
        return true;
      } catch (err) {
        console.error(`[runmill] run.failed alert for ${run.id} failed`, err);
        return false;
      }
    }

    /**
     * A parked run wants to execute again because an alarm fired or a
     * waitpoint completed.
     * A queued run must acquire a new slot before it resumes. If no slot is
     * available, the queue marks it pending and resumes it during dispatch.
     */
    async #wake(duties: "wait" | "redrive" = "redrive"): Promise<void> {
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) {
        // A terminal run needs its retention alarm, and it is another chance
        // for a duty list whose alarm was lost. `advanceClock` deletes pending
        // alarms before waking the object, so both are restored here.
        if (run) {
          if (await this.#driveDuties(duties)) return;
          await this.#armPruneAlarm();
        }
        return;
      }
      // A run waiting for its task asks whether the task is back before it
      // goes near its queue, and when it is, the queue puts it back in line
      // rather than handing it a slot. See `#pendingVersionWake`.
      if (run.status === "pending-version" && !(await this.#pendingVersionWake(run))) return;
      const queue = this.#queueStub();
      // The lease of the slot the queue grants, for the pass that runs on it.
      let lease: number | undefined;
      if (queue) {
        let granted: number | boolean;
        try {
          // A fresh stub per attempt, because a reset invalidates the old one.
          granted = await retryDOCall(() => this.#queueStub()!.acquire(run.id));
        } catch (err) {
          // A FAILED acquire is not a denial, and the difference decides
          // everything below. The wake that got here has already consumed what
          // caused it: the token is committed as completed, the sleep memo is
          // resolved, the wait timeout has passed. The queue item is "parked",
          // which the queue's lease watchdog does not scan, so no other party
          // is going to try again. Without the retry armed here the run stays
          // "waiting" forever with a completed step behind it.
          console.error(`[runmill] wake acquire for ${run.id} failed`, err);
          await this.#armResumeRetry();
          return;
        }
        // A denial is a legitimate answer from a queue at capacity. `acquire`
        // put the item back in "pending" and dispatch will `resume()` the run
        // when a lane slot frees, so this path must NOT retry: it would spin
        // against a full queue and race the dispatch that is already coming.
        // The item stays in line because `release` never parks a pending
        // item, and a resume that is lost on its way here is caught by the
        // queue's lost-dispatch sweep (see `checkDispatch`).
        if (granted === false) {
          this.#clearResumeRetry();
          return; // surfaced as queued-mid-run; queue will resume()
        }
        if (typeof granted === "number") lease = granted;
      }
      this.#clearResumeRetry();
      await this.#replayPass({ requested: true, lease });
    }

    /**
     * Park a run whose task nothing serves: no task of that id in this
     * Worker's registry and no app registered for it. This runs from a pass,
     * so the run holds its queue slot here, and gives it back.
     *
     * The run keeps no timer of its own for this. Its queue shard owns the
     * check: the release marks the item, and a shard holding marked items
     * checks for their tasks on a ladder of its own and puts the items of a
     * task that is back in line (see `#checkPendingVersion`). A restarted
     * queue instance checks too, on its first dispatch, and an app
     * registration wakes the shards of the queues its tasks use. Every one of
     * them ends in the same place: the item goes back to `pending`, and
     * admission starts it like any other item, under the lane's concurrency,
     * the rate limit, and a pause.
     *
     * The release has to be confirmed, because the whole recovery rests on
     * the queue knowing what the item waits for. See `#releasePendingVersion`.
     */
    async #parkPendingVersion(run: RunRow): Promise<void> {
      // A run parking again after a wake that found nothing changed keeps its
      // index row: the status is the same, and writing it again would only
      // cost a row.
      if (run.status !== "pending-version") {
        if (this.#meta("pv_since") === undefined) this.#setMeta("pv_since", String(this.#now()));
        this.#update({ status: "pending-version" });
        await this.#indexWrite();
      }
      await this.#releasePendingVersion(run);
    }

    /**
     * Give the slot back with the `pending-version` mark, and keep trying
     * until the queue confirms it holds the item that way.
     *
     * An unconfirmed release is the one state nothing else would ever repair:
     * a release that failed may or may not have landed. So the run marks
     * itself unconfirmed and arms its resume retry, and each retry releases
     * again (see `#pendingVersionWake`) until the queue answers. The retry
     * backs off to five minutes, and it is the only timer a parked run keeps.
     *
     * A queue that holds no item for the run, which only a run started
     * without one has, answers `tracked: false`. Releasing again cannot
     * change that, so it counts as an answer.
     */
    async #releasePendingVersion(run: RunRow): Promise<void> {
      if (!this.#queueStub()) return;
      let confirmed = false;
      try {
        const reply = await retryDOCall(() =>
          this.#queueStub()!.release(run.id, undefined, true, this.#passReport(), undefined, this.#chain + 1)
        );
        confirmed = reply.pendingVersion || !reply.tracked;
        if (!reply.tracked) {
          console.warn(
            `[runmill] run ${run.id}: its queue holds no item for it, so only a wake addressed ` +
              `to the run itself can bring it back once its task returns`
          );
        }
      } catch (err) {
        console.error(`[runmill] slot release for pending-version ${run.id} failed`, err);
      }
      if (confirmed) {
        if (this.#meta("pv_unconfirmed") !== undefined) {
          this.#dropMeta("pv_unconfirmed");
        }
        this.#clearResumeRetry();
        return;
      }
      this.#setMeta("pv_unconfirmed", "1");
      await this.#armResumeRetry();
    }

    /**
     * What this run tells its queue about its passes when it parks. The queue
     * keeps it on the item for the pre-deploy check.
     */
    #passReport(): QueuePassReport {
      const latest = this.#versionAt(Number.MAX_SAFE_INTEGER);
      const report: QueuePassReport = { drifted: this.#hasDrift() };
      if (latest?.id !== undefined) report.codeVersion = latest.id;
      if (latest?.tag) report.codeTag = latest.tag;
      return report;
    }

    /**
     * A wake addressed to this one `pending-version` run: a completed token,
     * or its resume retry. Returns true only when the wake should go on as an
     * ordinary one, which is when a pass is already running here.
     *
     * The run holds no slot while it is parked, so nothing here asks for one.
     * If the task is still missing there is nothing to do, beyond releasing
     * again when the queue never confirmed the mark. If the task is back, the
     * run asks its queue to put its own item back in line, marked or not, so
     * an item whose marking release never landed is reached too. The run
     * then starts through admission like any other, and a paused queue or a
     * spent rate limit holds it. A lookup that could not be answered decides
     * nothing and is retried.
     */
    async #pendingVersionWake(run: RunRow): Promise<boolean> {
      // A pass already running here proves the task is back. The wake goes
      // on, so `#replayPass` can hold it for that pass the way it holds any
      // wake that arrives mid-pass.
      if (this.#localPass || this.#activeSession()) return true;
      const found = registry[run.taskId] !== undefined ? "local" : await this.#findAppTask(run.taskId);
      // Another wake may have run a pass, or a cancel landed, while the app
      // registry answered.
      const current = this.#loadRun();
      if (!current || current.status !== "pending-version") return false;
      if (found === "unknown") {
        await this.#armResumeRetry();
        return false;
      }
      if (found === "missing") {
        if (this.#meta("pv_unconfirmed") !== undefined) await this.#releasePendingVersion(current);
        return false;
      }
      if (!this.#queueStub()) {
        // A run started without a queue has no line to go back into.
        this.#clearResumeRetry();
        await this.#replayPass({ requested: true });
        return false;
      }
      let tracked: boolean;
      try {
        ({ tracked } = await retryDOCall(() => this.#queueStub()!.requeuePendingVersion(run.id, this.#chain + 1)));
      } catch (err) {
        // Nothing else may know the task is back for this run, so it owns the
        // retry, the same way a failed acquire does.
        console.error(`[runmill] requeue of pending-version ${run.id} failed`, err);
        await this.#armResumeRetry();
        return false;
      }
      this.#clearResumeRetry();
      // The item is back in line, so whatever the queue thought of the mark
      // no longer matters.
      if (this.#meta("pv_unconfirmed") !== undefined) {
        this.#dropMeta("pv_unconfirmed");
      }
      // A queue that holds no item for the run cannot dispatch it, and an
      // untracked run needs no slot, so it runs here.
      if (!tracked) await this.#replayPass({ requested: true });
      return false;
    }

    /**
     * Say the run is running again once its task is found: the status
     * otherwise stays `pending-version` until the pass settles, which for a
     * long pass reads as a run that is still stuck.
     */
    async #leavePendingVersion(run: RunRow): Promise<void> {
      if (this.#meta("pv_since") !== undefined || this.#meta("pv_unconfirmed") !== undefined) {
        this.#dropMeta("pv_since", "pv_unconfirmed");
      }
      if (run.status !== "pending-version") return;
      this.#update({ status: "running" });
      await this.#indexWrite();
    }

    /** The snapshot's view of the parking. Only a `pending-version` run has one. */
    #pendingVersionInfo(run: RunRow): RunPendingVersionInfo | undefined {
      if (run.status !== "pending-version") return undefined;
      const since = this.#meta("pv_since");
      return since === undefined ? undefined : { since: Number(since) };
    }

    /**
     * Arm the run's own retry of a resume that could not reach its queue.
     *
     * The run object owns this rather than the queue. Only the run knows that
     * its token completed and that it is trying to resume; from the queue's
     * side the item is "parked", which is a legitimate long-term state (a run
     * can wait on a token for days) and is indistinguishable from a run that is
     * still happily waiting. Telling the two apart from the queue would mean
     * either scanning every parked item on every dispatch, which runs on every
     * enqueue, admit, release, and finish, or asking each parked run what it
     * believes, which is one cross-object call per parked item. The run has the
     * answer locally and already owns an alarm, so the retry lives here.
     */
    async #armResumeRetry(): Promise<void> {
      const attempts = Number(this.#meta("resume_retry") ?? 0) + 1;
      this.#setMeta("resume_retry", String(attempts));
      await this.#armAlarmAt(Date.now() + runRetryBackoff(attempts));
    }

    /** Reset the resume backoff once a wake gets an answer from the queue. */
    #clearResumeRetry(): void {
      if (this.#meta("resume_retry") === undefined) return;
      this.#dropMeta("resume_retry");
    }

    #loadRun(): RunRow | undefined {
      if (!this.#ready) this.#ensure();
      if (!this.#stored) return undefined;
      if (this.#runRecord === undefined) {
        this.#runRecord = this.#readRunRecord() ?? null;
      } else if (runRowCheckOn()) {
        const fresh = this.#readRunRecord() ?? null;
        if (canonicalJson(fresh) !== canonicalJson(this.#runRecord)) {
          throw new Error(
            `run record cache is stale: something wrote the run record around \`#putRun\`\n` +
              `cached ${JSON.stringify(this.#runRecord)}\nstored ${JSON.stringify(fresh)}`
          );
        }
      }
      return this.#runRecord === null ? undefined : this.#runRecord;
    }

    #readRunRecord(): RunRow | undefined {
      const stored = this.#kv.get<RunKeyValue>(RUN_KEY);
      return stored === undefined || isCancelRecord(stored) ? undefined : unpackRun(stored);
    }

    /**
     * Write the run record whole: the one place it is written (see
     * `run-store.ts`). Fields set to undefined are left out.
     */
    #putRun(run: RunRow): void {
      if (this.#payloadBytes === undefined || this.#payloadBytes.text !== run.payload) {
        this.#payloadBytes = { text: run.payload, bytes: utf8(run.payload) };
      }
      this.#kv.put(RUN_KEY, packRun(run, this.#payloadBytes.bytes));
      this.#runRecord = run;
      this.#stored = true;
    }

    /** The cancel that came before the run's first start, if one did (see `CancelRecord`). */
    #cancelRecord(): CancelRecord | undefined {
      if (!this.#ready) this.#ensure();
      if (!this.#stored || this.#object?.role !== "run") return undefined;
      const held = this.#kv.get<RunKeyValue>(RUN_KEY);
      return held !== undefined && isCancelRecord(held) ? held : undefined;
    }

    /**
     * Keep a cancel that came before the run's first start: the object's
     * first write, so it carries the format (see `RUN_KEY`).
     */
    #putCancelRecord(record: Omit<CancelRecord, "format">): void {
      this.#kv.put(RUN_KEY, { format: ENGINE_FORMAT_VERSION, ...record } satisfies CancelRecord);
      this.#runRecord = null;
      this.#stored = true;
    }

    /** Change fields of the run record; a run with none stays so. */
    #patchRun(fields: Partial<RunRow>): void {
      const run = this.#loadRun();
      if (run !== undefined) this.#putRun({ ...run, ...fields });
    }

    /** A fact the run was started with (see `RUN_INFO_KEYS`). Undefined before the run's first start. */
    #fact(key: RunInfoKey): string | undefined {
      return this.#loadRun()?.info[key];
    }

    /** One record per task body attempt, oldest first. */
    #attemptRecords(): RunAttemptRecord[] {
      return attemptRows(this.#sql, this.#tableAccess(), this.#loadRun()?.attempt).map(attemptRecord);
    }

    /**
     * Task body attempts opened so far, counting one still in flight. The run
     * row's own counter records retries consumed rather than attempts, so the
     * attempt records are the source here, as they are for the snapshot.
     */
    #attemptCount(): number {
      return attemptRows(this.#sql, this.#tableAccess(), this.#loadRun()?.attempt).length;
    }

    /**
     * The run row's attempt once `close` has ended it, or undefined when it
     * stays as it is. A parked run leaves its attempt open, because a sleep or
     * a token wait happens inside the attempt; `attempt` names the one to
     * close, and without it (a run stopped from outside) whichever is open.
     */
    #closedAttempt(run: RunRow, close: AttemptClose): AttemptRow | undefined {
      const row = run.attempt;
      if (row === undefined || (row.ended_at !== null && row.ended_at !== undefined)) return undefined;
      if (close.attempt !== undefined && row.attempt !== close.attempt) return undefined;
      return { ...row, ended_at: this.#now(), error: close.error ? JSON.stringify(close.error) : null };
    }

    /**
     * The pass an app frame belongs to, for the memo and span writes it
     * makes. A step frame carries the app's clock (`at`), and its write closes
     * the span it settles at that time, as a pass run here does; the `span`
     * frame that follows then finds the span closed and writes nothing.
     */
    #appSpans(pass: number, attempt: number, at?: number): PassSpans {
      return {
        log: this.#spanLog(),
        pass,
        attempt,
        now: () => at ?? this.#now(),
        durableStarts: this.#followsCut(pass),
      };
    }

    /** The spans of this run (see `run-store.ts`), one log per instance. */
    #spanLog(): SpanLog {
      this.#spans ??= new SpanLog(
        this.#sql,
        new MemoRows(this.#kv),
        this.#tableAccess(),
        spanCap,
        () => this.#setMeta("spans_truncated", "1"),
        () => this.#meta("spans_truncated") === "1"
      );
      return this.#spans;
    }

    /** Record a run this run started. `waited` marks a `triggerAndWait` child. */
    #recordChild(child: { runId: RunId; taskId: string; createdAt: number; waited: boolean }): void {
      this.#need("run_child");
      this.#sql.exec(
        `INSERT INTO run_child (run_id, task_id, created_at, waited) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET waited = excluded.waited WHERE excluded.waited > run_child.waited`,
        child.runId,
        child.taskId,
        child.createdAt,
        child.waited ? 1 : 0
      );
    }

    #childRows(): RunChildRef[] {
      return this.#read("run_child", `SELECT * FROM run_child ORDER BY created_at, run_id`).map((raw) => {
          const r = raw as Record<string, unknown>;
          return {
            runId: String(r.run_id) as RunId,
            taskId: String(r.task_id),
            createdAt: Number(r.created_at),
            waited: !!r.waited,
          };
        });
    }

    #update(fields: {
      status: RunStatus;
      output?: string;
      error?: SerializedError;
      runAttempts?: number;
      /** Value sent to live subscribers when `output` holds a spill reference. */
      liveOutput?: string;
      /**
       * What this run owes the rest of the engine now that it is terminal.
       * Committed with the status flip so the list can never be lost between
       * the two: a run that reads terminal always has a duty list to drive.
       */
      duties?: readonly RunDuty[];
      /** The body attempt this ends, with the error that ended it. */
      closeAttempt?: AttemptClose;
      /**
       * The wait on a directory token the run parks on, whose object may take
       * a row for it: kept on the record (`regs`) for the status writes that
       * look for registrations to undo (see `#endedTokenWaits`).
       */
      tokenWait?: { key: string; tokenId: string };
      /** The pass whose settle this is, raised into the pass log's `end`. */
      closesPass?: number;
      /** The `by` of the cancel this write records, kept as `canceledBy`. */
      canceledBy?: string;
    }): void {
      // A terminal status is final, so this write refuses to leave one. Every
      // caller already checks, but every one of those checks is separated from
      // this call by at least one await (a spilled output, the executor's own
      // unwind), and a Durable Object keeps delivering events across an await.
      // Making the last word belong to the write itself is what keeps the
      // guard below true rather than merely intended.
      const before = this.#loadRun();
      if (before && isTerminalStatus(before.status)) return;
      // The status, the finish stamp, the attempt it ends and the duty list
      // are one row, written by one statement. A terminal status is the
      // object's own non-reentrant guard: `cancel`, `#wake`, and
      // `#replayPass` all short-circuit on it, and the check above holds the
      // line for whatever was already past them when it landed. A run that
      // reads terminal has its `finishedAt`. The duty list is in the same
      // write for the same reason and one more: everything the terminal
      // sequence owes elsewhere (the index row, the queue release, the parent
      // notify, the alert, retention) is driven off that list, so a status
      // that committed without it would leave a terminal run owing work
      // nothing knows about.
      //
      // `updated_at` only moves forward, and always does: it is the stamp of
      // the run's next index write (see `#indexWrite`).
      const now = this.#now();
      const terminal = isTerminalStatus(fields.status);
      const attempt =
        before && fields.closeAttempt ? this.#closedAttempt(before, fields.closeAttempt) : undefined;
      // What the calls in flight take on (see `CallerDuties`): a duty one
      // of their callers does from the reply is not the run's to drive.
      const settling = terminal && fields.duties !== undefined;
      const replyFinishes = settling && this.#replyFinishes();
      const replyIndexes = settling && this.#replyIndexes();
      const rawDuties = settling
        ? fields.duties!.filter((d) => {
            if (d === "finish") return before?.info.queue_name !== undefined && !replyFinishes;
            if (d === "index") return !replyIndexes;
            if (d === "notify") {
              if (before?.info.batch_id !== undefined) return !replyIndexes;
              return before?.info.parent !== undefined;
            }
            if (d === "alert") return alertRules.some((r) => r.on === "run.failed");
            return true;
          })
        : undefined;
      const taker = rawDuties !== undefined && !replyIndexes ? this.#inlineTaker() : undefined;
      const inlineOnlyIndex =
        taker !== undefined && replyFinishes && rawDuties!.length === 1 && rawDuties![0] === "index";
      const inlineIndexAndFinish =
        taker !== undefined &&
        !replyFinishes &&
        rawDuties!.length === 2 &&
        rawDuties![0] === "index" &&
        rawDuties![1] === "finish" &&
        before?.info.queue_name !== undefined;
      if (inlineOnlyIndex) taker.inlineIndex = true;
      if (inlineIndexAndFinish) {
        taker.inlineIndex = true;
        taker.inlineFinish = true;
      }
      const duties: DutyRecord | undefined =
        rawDuties !== undefined ? { p: inlineOnlyIndex || inlineIndexAndFinish ? [] : rawDuties, a: 0 } : undefined;
      const pruneAt =
        terminal && before
          ? (before.pruneAt ??
              Date.now() + this.#retentionMs(fields.status as "completed" | "failed" | "canceled", before.taskId))
          : before?.pruneAt;
      // The pass this settles, as the latest settled. Read with the row
      // above and written in the same synchronous step, so nothing can have
      // raised it in between.
      // A status that ends the run also writes down a pass cut off before
      // it, which no later pass would: a run canceled, or failed by the
      // lease watchdog, while it waited to be dispatched again after a reset.
      let passLog: PassLog | undefined;
      const log = before?.passLog;
      if (log !== undefined && fields.closesPass !== undefined && (log.end ?? 0) < fields.closesPass) {
        passLog = { ...log, end: fields.closesPass };
      }
      const found = terminal && before ? this.#cutOff(before, now) : undefined;
      if (found !== undefined) passLog = this.#withCut(passLog ?? log!, found);
      // The token waits this write sees ended leave the record with it, and
      // their rows on the token objects are undone once it is committed.
      let regs = before?.regs;
      if (fields.tokenWait !== undefined) regs = { ...regs, [fields.tokenWait.key]: fields.tokenWait.tokenId };
      const ended = regs === undefined ? [] : this.#endedTokenWaits(regs, terminal);
      if (ended.length > 0) {
        regs = { ...regs };
        for (const { key } of ended) delete regs[key];
      }
      if (regs !== undefined && Object.keys(regs).length === 0) regs = undefined;
      let updatedAt = now;
      const needsTx =
        coupledWriteInjector() !== undefined || (terminal && this.#has("kept_completion"));
      const writeRun = () => {
        if (before) {
          updatedAt = Math.max(now, before.updatedAt + 1);
          this.#putRun({
            ...before,
            status: fields.status,
            output: fields.output,
            error: fields.error,
            runAttempts: fields.runAttempts ?? before.runAttempts,
            updatedAt,
            finishedAt: terminal ? (before.finishedAt ?? now) : before.finishedAt,
            pruneAt,
            attempt: attempt ?? before.attempt,
            duties: duties ?? before.duties,
            passLog: passLog ?? before.passLog,
            regs,
            canceledBy: fields.canceledBy ?? before.canceledBy,
          });
        }
        // The record is in key-value storage and the rows below in SQL: one
        // status write all the same, which a fault between them undoes whole.
        if (!this.#coupledWriteFault("run-status")) return;
        if (terminal) {
          // A settled run parks on nothing again, so nothing it kept can
          // still be applied.
          if (this.#has("kept_completion")) this.#sql.exec(`DELETE FROM kept_completion`);
        }
      };
      if (needsTx) this.#tx(writeRun);
      else writeRun();
      this.#releaseTokenWaits(ended);
      this.#broadcast({
        type: "status",
        status: fields.status,
        error: fields.error,
        output: fields.liveOutput ?? fields.output,
        updatedAt,
      });
    }

    /**
     * The waits in `regs` that ended without their token: timed out, or still
     * open when the run settles or is canceled (`settling`). A row a
     * completion would find is otherwise only removed by that completion, so
     * a token whose waits keep timing out collects one row per run for good,
     * and every completion pays an offer to each of them. A wait the token
     * completed ended too, and its token object removed its own row.
     *
     * Read on every status write, which is where a pass ends and where a
     * cancel lands: one read per wait in `regs`, which holds the waits on a
     * directory token the run parked on and that are open, so the cost does
     * not grow with the run's steps.
     */
    #endedTokenWaits(regs: Record<string, string>, settling: boolean): EndedTokenWait[] {
      const store = this.#memo();
      const ended: EndedTokenWait[] = [];
      for (const [key, tokenId] of Object.entries(regs)) {
        const status = store.status(key);
        if (status === "pending" && !settling) continue;
        // A wait its token completed has no row to undo: the token object
        // removed its own.
        ended.push({ key, tokenId, open: status !== undefined && status !== "completed" });
      }
      return ended;
    }

    /**
     * Undo the waiter rows this run left on token objects for waits that
     * ended (see `#endedTokenWaits`), once the status write that saw them
     * end is committed. Best effort and never awaited: a row left behind
     * costs the token one offer, which this run answers by saying it is not
     * waiting.
     */
    #releaseTokenWaits(ended: EndedTokenWait[]): void {
      if (ended.length === 0) return;
      const run = this.#loadRun();
      const { env } = this.#who();
      for (const { key: waitKey, tokenId, open } of ended) {
        if (!open || run === undefined) continue;
        const token = this.#stubFor(tokenDOName(env, tokenId)) as TokenStubApi;
        this.ctx.waitUntil(
          token.unregisterToken({ env, key: tokenId, runId: run.id, waitKey }).catch((err: unknown) => {
            console.error(`[runmill] token "${tokenId}": removing the ended wait ${waitKey} failed`, err);
          })
        );
      }
    }

    /**
     * Write the run status to its index row. Await and retry the write so a
     * Durable Object reset cannot lose a final status. The row lives in one
     * index object for the run's whole life, the one `index_state.at` names,
     * keyed by `index_state.listedAt`, so every write replaces the row the
     * last one left: both are recorded by the start that stores the run, the
     * write before its first index write, and the bucket is that of
     * `listedAt`. A retried or repeated write, or one after a reset, carries
     * the same key and lands on the same row. A run deleted while its write was
     * out (`#runGone`) removes the row that write put there, which no one
     * else knows about.
     *
     * Returns whether every row landed. An index failure still never changes
     * the run's execution result, which is why this reports rather than throws:
     * the terminal duty list is what acts on a false, by keeping the write on
     * the list and retrying it on the run's own alarm.
     */
    /** Build the batch member settlement payload for `run`, if it belongs to a batch. */
    async #batchNotifySpec(run: RunRow): Promise<BatchNotifySpec | undefined> {
      const batchId = run.info.batch_id as BatchId | undefined;
      if (batchId === undefined) return undefined;
      const env = this.#who().env;
      const stamp = isRole(run.info.data_role) ? { dataRole: run.info.data_role } : {};
      if (run.status === "completed") {
        return {
          env,
          batchId,
          runId: run.id,
          ok: true,
          outputJson: run.output === undefined ? undefined : await this.#resolve(run.output),
          ...stamp,
        };
      }
      const err = run.error ?? CANCEL_ERROR;
      return {
        env,
        batchId,
        runId: run.id,
        ok: false,
        error: { name: err.name, message: err.message },
        ...stamp,
      };
    }

    /** Build the index & tag write payload for `run`, without performing I/O. */
    #indexWriteSpec(run: RunRow): IndexWriteSpec {
      const updatedAt = run.updatedAt;
      const env = this.#who().env;
      const { name, listedAt } = this.#indexPlace(run);
      const key = name.split(":").slice(-2).join(":");
      const latestVersion = this.#versionAt(Number.MAX_SAFE_INTEGER);
      const row: IndexRow = {
        runId: run.id,
        taskId: run.taskId,
        status: run.status,
        queue: this.#baseQueue(),
        errorName: run.error?.name,
        createdAt: run.createdAt,
        listedAt,
        updatedAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        parentRunId: this.#parentRunId(),
        concurrencyKey: this.#fact("concurrency_key"),
        scheduleKey: this.#fact("schedule_key"),
        tags: run.tags.length ? run.tags : undefined,
        attempts: this.#attemptCount(),
        batchKey: this.#fact("batch_id") as BatchId | undefined,
        drifted: this.#hasDrift() ? true : undefined,
        codeVersion: latestVersion?.id,
        codeTag: latestVersion?.tag,
        pruneAt: run.pruneAt,
      };
      return { env, at: name, key, row, tags: run.tags };
    }

    async #indexWrite(): Promise<boolean> {
      // A run being deleted writes no rows; see `#wipeRun`.
      if (this.#wiping) return true;
      const run = this.#loadRun();
      if (!run) return true;
      const { env, at: name, key, row } = this.#indexWriteSpec(run);
      const listedAt = row.listedAt;
      let landed = true;
      let indexCleaned = false;
      const writeIndex = async () => {
        try {
          await retryDOCall(() => {
            const stub = this.#stubFor(name) as IndexStubApi;
            return stub.upsertIndexRun({ env, key, row });
          });
        } catch (err) {
          // An index failure must not change the run's execution result.
          console.error(`[runmill] index write for ${run.id} failed`, err);
          landed = false;
        }
        if (this.#runGone()) {
          // Deleted while the write was out: the row it put there is no one's.
          indexCleaned = true;
          try {
            await retryDOCall(() => (this.#stubFor(name) as IndexStubApi).deleteIndexRun(run.id, listedAt));
          } catch (err) {
            console.error(`[runmill] index cleanup for ${run.id} failed`, err);
            landed = false;
          }
        }
      };
      if (run.tags.length === 0) {
        await writeIndex();
        return landed;
      }
      // Write the index row and every tag object in parallel: they are
      // independent Durable Objects, and each drops writes older than the row
      // it holds. If the run is deleted while any branch is still in flight,
      // clean up every branch that returned before `#runGone()` flipped.
      const cleanedTags = new Set<string>();
      await Promise.all([
        writeIndex(),
        ...run.tags.map(async (tag) => {
          try {
            await retryDOCall(() => {
              const stub = this.#stubFor(tagDOName(env, tag)) as TagStubApi;
              return stub.upsertTagRun({ env, key: tag, row });
            });
            if (this.#runGone()) {
              cleanedTags.add(tag);
              await retryDOCall(() =>
                (this.#stubFor(tagDOName(env, tag)) as TagStubApi).deleteTagRun(run.id, listedAt)
              );
            }
          } catch (err) {
            console.error(`[runmill] tag write "${tag}" for ${run.id} failed`, err);
            landed = false;
          }
        }),
      ]);
      if (this.#runGone()) {
        const cleanups: Promise<void>[] = [];
        if (!indexCleaned) {
          cleanups.push(
            retryDOCall(() => (this.#stubFor(name) as IndexStubApi).deleteIndexRun(run.id, listedAt)).catch((err) => {
              console.error(`[runmill] index cleanup for ${run.id} failed`, err);
              landed = false;
            })
          );
        }
        for (const tag of run.tags) {
          if (cleanedTags.has(tag)) continue;
          cleanups.push(
            retryDOCall(() =>
              (this.#stubFor(tagDOName(env, tag)) as TagStubApi).deleteTagRun(run.id, listedAt)
            ).catch((err) => {
              console.error(`[runmill] tag cleanup "${tag}" for ${run.id} failed`, err);
              landed = false;
            })
          );
        }
        if (cleanups.length > 0) await Promise.all(cleanups);
      }
      return landed;
    }

    /**
     * Flush a terminal run's index write inline on its own isolate when the
     * queue holds the lease (`callerFinishes && !callerIndexes`), for the
     * call a settle left it to (`#flushInline`). On the
     * healthy path this avoids a 3rd run KV write and keeps Index DO RPCs off
     * the Queue DO; on failure it records the `"index"` duty and arms retry.
     */
    async #flushInlineIndex(): Promise<void> {
      const landed = await this.#indexWrite();
      if (!landed && !this.#runGone()) {
        const cur = this.#loadRun();
        if (cur && isTerminalStatus(cur.status)) {
          const rec = this.#loadDuties(cur);
          if (!rec.p.includes("index")) {
            const attempts = rec.a + 1;
            this.#patchRun({ duties: { p: [...rec.p, "index"], a: attempts } });
            await this.#armAlarmAt(Date.now() + runRetryBackoff(attempts));
          }
        }
      }
    }

    /**
     * Flush a terminal run's `queue.finish()` inline after `#flushInlineIndex()`
     * when the queue shard requested an incoming RPC to refresh its `IoContext`
     * (`!callerFinishes && !callerIndexes`). Keeps Run DO at 2 KV writes and
     * 0 alarms; on failure records the `"finish"` duty and arms retry.
     */
    async #flushInlineFinish(): Promise<void> {
      if (this.#runGone()) return;
      const cur = this.#loadRun();
      if (!cur || !isTerminalStatus(cur.status)) return;
      const queue = this.#queueStub();
      if (!queue) return;
      const status = cur.status as "completed" | "failed" | "canceled";
      try {
        await retryDOCall(() => this.#queueStub()!.finish(cur.id, status, this.#chain + 1));
      } catch (err) {
        console.error(`[runmill] inline finish for ${cur.id} failed`, err);
        if (!this.#runGone()) {
          const latest = this.#loadRun();
          if (latest && isTerminalStatus(latest.status)) {
            const rec = this.#loadDuties(latest);
            if (!rec.p.includes("finish")) {
              const attempts = rec.a + 1;
              this.#patchRun({ duties: { p: [...rec.p, "finish"], a: attempts } });
              await this.#armAlarmAt(Date.now() + runRetryBackoff(attempts));
            }
          }
        }
      }
    }

    /** The index object the row of a run listed at `listedAt` is written to. */
    #indexTarget(runId: RunId, listedAt: number): { name: string; bucket: number; shard: number } {
      const shards = opts.index?.shards ?? DEFAULT_INDEX_SHARDS;
      const bucketMs = opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
      const bucket = Math.floor(listedAt / bucketMs);
      const shard = shardOf(runId, shards);
      return { name: indexDOName(this.#who().env, bucket, shard), bucket, shard };
    }

    /**
     * Where the run's index row is, and the time that keys it there, as its
     * start recorded them on the run record.
     */
    #indexPlace(run: RunRow): { name: string; listedAt: number } {
      return { name: run.indexState.at, listedAt: run.indexState.listedAt };
    }

    /**
     * True once the run has been deleted (retention or `destroy`), which can
     * happen while one of its index writes is out. Its storage is then gone,
     * and a read of it either finds no identity or throws.
     */
    #runGone(): boolean {
      if (this.#wiping) return true;
      try {
        return !this.#named();
      } catch {
        return true;
      }
    }

    // Terminal duties
    //
    // Everything a run owes the rest of the engine once it settles used to be a
    // chain: index write, then `queue.finish`, then the parent notify, then
    // retention, then the alert, each one behind the last one's `await`. A
    // single failed hop, including one that actually landed and was reported as
    // failed, skipped every step after it with no path back, and a parent
    // waiting on a `triggerAndWait` child was stranded forever.
    //
    // It is a list instead. The list is committed with the terminal status flip
    // (see `#update`, which writes it on the run row), every entry runs with
    // its own containment so one failure cannot block the rest, and while any
    // remain the run arms its own retry alarm. The run object is the right
    // owner: it is the only party that knows what it owes, and it owns an alarm.
    //
    // Every duty is idempotent, so the list is written back once per pass, not
    // once per duty: a reset mid-pass repeats the duties that landed before
    // it, which each of them takes.

    /**
     * The duty list for this run. Every status that settles a run writes one,
     * so only a run that has not settled has none, and owes nothing.
     */
    #loadDuties(run: RunRow | undefined = this.#loadRun()): DutyRecord {
      return run?.duties ?? { p: [], a: 0 };
    }

    /**
     * Run every outstanding duty once, clearing each as it lands, and arm a
     * backoff retry while any remain. Returns true when the list is not empty
     * afterwards, which also means this method has taken ownership of the run's
     * alarm and the caller must not arm a later one over it.
     *
     * Single-flight: a caller that arrives while a pass is out never runs the
     * duties a second time alongside it (two passes each sent the alert, the
     * queue finish, and the parent notify). It asks for one more pass after
     * the one in flight instead. The run's own settle paths, which record the
     * list and then drive it, and a test's clock advance (`"wait"`) then wait
     * for the passes and get their answer. A re-drive (`"redrive"`: a read, a
     * wake, a re-dispatch, the alarm) returns at once, true while anything is
     * owed, which tells it the duties own the alarm: the pass arms its own
     * retry, and its last duty arms retention.
     *
     * A re-drive must not wait, because it can be the far end of one of the
     * pass's own calls. A parent's `cancel-batches` duty cancels its children,
     * each child's cancel waits for the child's own duties, and the child's
     * `notify` reaches the parent, which re-drives: had that waited for the
     * parent's pass, neither would ever return.
     *
     * A list is recorded once, when the run settles, and a pass works only on
     * a settled run, so no list can arrive under a pass that has read one. A
     * pass that started on a run still live (a touch) and found nothing can
     * meet the settle that records it, though: the settle's drive then asks
     * for one more pass, and the pass goes again whenever one was asked for.
     *
     * Safe to call on any run: a run that has not settled owes nothing here.
     */
    #driveDuties(caller: "wait" | "redrive"): Promise<boolean> {
      if (this.#dutyPass) {
        // What the pass in flight will answer, short of the duties it lands:
        // a run that has not settled, or owes nothing, leaves the alarm free.
        const run = this.#loadRun();
        const owes = !!run && isTerminalStatus(run.status) && this.#loadDuties(run).p.length > 0;
        if (owes) this.#dutyAgain = true;
        return caller === "wait" ? this.#dutyPass : Promise.resolve(owes);
      }
      const run = this.#loadRun();
      if (!run || !isTerminalStatus(run.status) || this.#loadDuties(run).p.length === 0) {
        return Promise.resolve(false);
      }
      const pass = (async () => {
        try {
          for (;;) {
            this.#dutyAgain = false;
            const owes = await this.#dutyPassOnce();
            if (!this.#dutyAgain) return owes;
          }
        } finally {
          this.#dutyPass = undefined;
        }
      })();
      this.#dutyPass = pass;
      return pass;
    }

    /** One pass over the duty list, see `#driveDuties`. */
    async #dutyPassOnce(): Promise<boolean> {
      const run = this.#loadRun();
      if (!run || !isTerminalStatus(run.status)) return false;
      const record = this.#loadDuties(run);
      if (record.p.length === 0) return false;
      const status = run.status as "completed" | "failed" | "canceled";
      // Retention starts with the first pass; a later one keeps its time.
      const pruneAt = run.pruneAt ?? Date.now() + this.#retentionMs(status, run.taskId);
      const piggybackIndex =
        record.p.includes("finish") && record.p.includes("index") && this.#queueStub() !== undefined && !this.#wiping;
      // Arm the retry alarm before running duties unless this is the first pass
      // of a queued run whose ONLY owed duties are `finish` + `index` (carried
      // atomically in `queue.finish(..., indexWrite)` while the queue shard
      // holds the run's executing lease). That saves `setAlarm` + `deleteAlarm`
      // on every healthy multi-pass run without risking stranding `notify`,
      // `alert`, or `cancel-batches`.
      let retryAt: number | undefined;
      if (record.a > 0 || !piggybackIndex || record.p.length > 2) {
        retryAt = Date.now() + runRetryBackoff(record.a + 1);
        await this.#armAlarmAt(retryAt);
      }
      // Run every outstanding duty concurrently: each targets an independent
      // Durable Object (index/tags, queue shard, parent/batch, alerts).
      // When both "finish" and "index" are owed on a queued run, piggyback the
      // index write onto `queue.finish(...)` so the queue shard batches it with
      // other completions instead of firing individual index/tag RPCs here.
      const results = await Promise.all(
        record.p.map(async (duty) => {
          try {
            if (duty === "index" && piggybackIndex) return true;
            if (duty === "finish" && piggybackIndex) {
              const iw = this.#indexWriteSpec(run);
              await retryDOCall(() => this.#queueStub()!.finish(run.id, status, this.#chain + 1, iw));
              return true;
            }
            return await this.#runDuty(duty, run, status);
          } catch (err) {
            // Containment per duty. A duty that throws past its own retries is
            // one this run still owes; the ones alongside it are not.
            console.error(`[runmill] terminal duty "${duty}" for ${run.id} failed`, err);
            return false;
          }
        })
      );
      const remaining: RunDuty[] = [];
      for (let i = 0; i < record.p.length; i++) {
        if (!results[i]) remaining.push(record.p[i]!);
      }
      // If a piggybacked finish failed, keep "index" on remaining too.
      if (piggybackIndex && remaining.includes("finish") && !remaining.includes("index")) {
        remaining.push("index");
      }
      // A run deleted while a duty was out (`destroy`) has nothing to write to.
      if (this.#runGone()) return false;
      if (remaining.length === 0) {
        // One write: the list is empty, and retention has its time.
        const finalPruneAt = this.#loadRun()?.pruneAt ?? pruneAt;
        this.#patchRun({ duties: { p: [], a: 0 }, pruneAt: finalPruneAt });
        // Retention is driven by the index shard's single hourly alarm rather
        // than one alarm per run DO. Clear any duty-retry or wake alarm we set.
        if (
          (retryAt !== undefined && (await this.#storedAlarm()) === retryAt) ||
          (this.#alarmArmedHere && this.#alarmAt !== null && this.#alarmAt !== undefined)
        ) {
          await this.#deleteAlarm();
        }
        return false;
      }
      const attempts = record.a + 1;
      this.#patchRun({ duties: { p: remaining, a: attempts }, pruneAt: this.#loadRun()?.pruneAt ?? pruneAt });
      await this.#armAlarmAt(Date.now() + runRetryBackoff(attempts));
      return true;
    }

    /**
     * Perform one duty. Returns whether it is discharged; anything this run no
     * longer owes (no queue, no parent, no matching alert rule) counts as
     * discharged, because there is nothing left to retry.
     */
    async #runDuty(
      duty: RunDuty,
      run: RunRow,
      status: "completed" | "failed" | "canceled"
    ): Promise<boolean> {
      switch (duty) {
        case "index":
          return this.#indexWrite();
        case "finish": {
          const queue = this.#queueStub();
          if (!queue) return true;
          // A fresh stub per attempt, because a reset invalidates the old one.
          await retryDOCall(() => this.#queueStub()!.finish(run.id, status, this.#chain + 1));
          return true;
        }
        case "notify":
          return this.#notifyParent(await this.#terminalResult(run));
        case "cancel-batches":
          return this.#cancelOpenBatches();
        case "alert":
          return this.#alertRunFailed(run, run.error ?? CANCEL_ERROR);
      }
    }

    /**
     * What this run reports to whoever waits for it, rebuilt from the run row
     * rather than carried on the duty list. The row already holds the outcome,
     * and a completed run's output can be large or spilled: copying it into the
     * duty record would store it twice.
     */
    async #terminalResult(
      run: RunRow
    ): Promise<{ ok: boolean; output?: unknown; error?: { name: string; message: string } }> {
      if (run.status === "completed") {
        return {
          ok: true,
          output:
            run.output === undefined
              ? undefined
              : superjson.parse(await this.#resolve(run.output)),
        };
      }
      const error = run.error ?? CANCEL_ERROR;
      return { ok: false, error: { name: error.name, message: error.message } };
    }

    /**
     * Re-drive a settled run's duty list whenever the run is touched, so a
     * dropped alarm is not the end of it. `advanceClock` deletes pending alarms
     * outright, and a read or wake gives the duties another chance.
     */
    async #reDriveDuties(): Promise<void> {
      // The common case is a terminal run with nothing outstanding, which costs
      // one row read. A run that never settled costs the same.
      const duties = this.#loadRun()?.duties;
      if (duties !== undefined && duties.p.length === 0) return;
      await this.#driveDuties("redrive");
    }

    /**
     * Schedule deletion when a run reaches a terminal state. Retention uses
     * wall time so advancing a test clock cannot delete a run mid-assertion.
     */
    async #armPruneAlarm(): Promise<void> {
      const run = this.#loadRun();
      if (!run || !isTerminalStatus(run.status)) return;
      if (run.pruneAt === undefined) {
        const at = Date.now() + this.#retentionMs(run.status as "completed" | "failed" | "canceled", run.taskId);
        this.#patchRun({ pruneAt: at });
      }
      // Retention is driven by the index shard's single hourly alarm rather
      // than one alarm per run DO.
    }

    /**
     * How long a run of `taskId` that settled as `status` is kept: the task's
     * own period when this Worker registers the task and gives one, else the
     * engine's. A task served by an app, or one a deploy removed, uses the
     * engine's.
     */
    #retentionMs(status: "completed" | "failed" | "canceled", taskId: string): number {
      const own = taskRetention.get(taskId);
      // Canceled runs expire on the completed-run period.
      if (status === "failed") return own?.failedMs ?? retention.failedMs;
      return own?.completedMs ?? retention.completedMs;
    }

    /**
     * Give a freshly written cancellation record its own expiry.
     *
     * The record lives on an object that holds nothing else: no run row, no
     * index row, no role. Retention cannot reach it, because retention starts
     * from a terminal run. So the write arms the alarm itself, on wall time
     * rather than the virtual clock, and `#pruneCancelRecord` wipes the object
     * when it fires. That is what keeps a mistyped run id in a bulk selection
     * from leaving an object behind forever.
     *
     * The record and its expiry are one write, made once. A second cancel
     * of the same id finds the record already there, returns early, and
     * never reaches this.
     */
    async #keepCancelRecord(by?: string): Promise<void> {
      const at = Date.now() + cancelRecordTtlMs;
      this.#putCancelRecord(by === undefined ? { pruneAt: at } : { pruneAt: at, by });
      await this.#armAlarmAt(at);
    }

    /**
     * Delete the storage of a run canceled before it was dispatched. Such an
     * object holds only the cancellation record, so retention removes it
     * without archiving or index cleanup.
     */
    async #pruneCancelRecord(): Promise<void> {
      const at = this.#cancelRecord()?.pruneAt;
      if (at === undefined) return;
      if (Date.now() < at) {
        await this.#setAlarm(at);
        return;
      }
      await this.#clearStorage();
    }

    /**
     * Archive a summary when configured, remove the run's index and tag rows,
     * and delete its Durable Object storage. Later requests then see an
     * uninitialized run.
     *
     * A run stays listed until it is deleted. Its rows go only with it: here,
     * or after it in an environment destroy (see `destroy`), and nothing
     * decides that a row has expired. So a run whose archive is refused, or
     * whose rows cannot all be deleted, is
     * kept with its rows, and the prune is tried again later (see
     * `pruneRetryDelay`). A step tried again does no harm: the archive is
     * written once (`archived`), a delete of a row already gone deletes
     * nothing, and a row written back is the run's own.
     */
    async pruneRun(callerDeletesIndex = false): Promise<{ pruned: boolean; retryAt?: number }> {
      this.#ensure("run");
      if (!this.#named()) return { pruned: true };
      const run = this.#loadRun();
      if (!run) return { pruned: true };
      if (!isTerminalStatus(run.status)) return { pruned: false };
      const at = run.pruneAt;
      if (at === undefined || Date.now() < at) {
        return { pruned: false, retryAt: at };
      }
      const env = this.#who().env;
      if ((await this.#archiveRun(env, run)) && (await this.#wipeRun(env, run, callerDeletesIndex))) {
        return { pruned: true };
      }
      return { pruned: false, retryAt: Date.now() + pruneRetryDelay(Date.now() - at) };
    }

    async #maybePrune(): Promise<boolean> {
      const run = this.#loadRun();
      if (!run || !isTerminalStatus(run.status)) return false;
      const at = run.pruneAt;
      if (at === undefined) return false;
      if (Date.now() >= at) {
        const env = this.#who().env;
        if ((await this.#archiveRun(env, run)) && (await this.#wipeRun(env, run))) return true;
        // Keep the run until its archive and its row deletes succeed.
        await this.#armAlarmAt(Date.now() + pruneRetryDelay(Date.now() - at));
        return true;
      }
      // Retention is driven by the index shard's alarm; nothing to arm on the run DO.
      return true;
    }

    /**
     * Write the run's summary to the configured archive bucket, once: the run
     * records that it did (`archived`) in the same step, and a later attempt
     * skips it. Returns false only when a configured archive refused the
     * write, which means the run must stay where it is.
     *
     * A spilled value that R2 says is gone (a bucket lifecycle rule, say)
     * does not refuse the archive: the summary keeps its reference in place
     * and names it under `unreadable`. Refusing would keep the run, and its
     * rows, for good. One this deployment has no `payloads` option or
     * binding to read refuses it for `ARCHIVE_UNCONFIGURED_GRACE_MS` past
     * the run's prune time, and is archived the same way after that. A read
     * error refuses it.
     */
    async #archiveRun(env: string, run: RunRow): Promise<boolean> {
      if (retention.archiveTo === undefined || run.archived) return true;
      const bucket = (this.env as Record<string, unknown>)[retention.archiveTo] as
        | { put(key: string, value: string): Promise<unknown> }
        | undefined;
      if (!bucket) return true;
      try {
        const missing: Unreadable = { gone: [], unconfigured: [] };
        const snapshot = await this.#snapshot(run, missing);
        if (
          missing.unconfigured.length > 0 &&
          Date.now() - (run.pruneAt ?? Date.now()) < ARCHIVE_UNCONFIGURED_GRACE_MS
        ) {
          console.error(
            `[runmill] archive of ${run.id} waits: spilled values ${missing.unconfigured.join(", ")} ` +
              `cannot be read, because this deployment has no payloads option or binding for them`
          );
          return false;
        }
        const unreadable = [...missing.gone, ...missing.unconfigured];
        const summary = {
          env,
          archivedAt: Date.now(),
          run: snapshot,
          logs: await this.logs({ limit: logCap }),
          ...(unreadable.length > 0 ? { unreadable } : {}),
        };
        if (unreadable.length > 0) {
          console.error(
            `[runmill] archive of ${run.id}: spilled values ${unreadable.join(", ")} cannot be read; archiving their references`
          );
        }
        const month = new Date(run.createdAt).toISOString().slice(0, 7);
        await bucket.put(`runmill/${env}/runs/${month}/${run.id}.json`, JSON.stringify(summary));
        this.#patchRun({ archived: true });
        return true;
      } catch (err) {
        console.error(`[runmill] archive of ${run.id} failed`, err);
        return false;
      }
    }

    /**
     * Delete the run's tag rows, then its index row, then what it spilled to
     * R2, then its storage, for retention. Returns whether the storage was
     * deleted.
     *
     * Each row is deleted with retries, and the first that still fails stops
     * the wipe: the run is kept, and the rows already deleted are written back
     * (`#indexWrite`), so a kept run stays listed. A delete whose answer was
     * lost counts as failed, and its row is written back the same way. The
     * index row goes last because it is what a listing and an environment
     * destroy find the run by. Writing back is best-effort: a row it misses
     * is deleted and written back again by the next attempt, or deleted for
     * good by the one that succeeds. A tag subscriber sees the row removed
     * and then the run again.
     *
     * Spilled values go after the rows, so a kept run still reads its output.
     * A reset partway leaves the storage and the alarm that started the prune
     * in place, so the prune runs again and repeats the deletes.
     */
    async #wipeRun(env: string, run: RunRow, callerDeletesIndex = false): Promise<boolean> {
      // From here the run counts as gone to its own index writes. A write
      // that returned between the deletes below and `deleteAll` would find
      // the run's identity still in storage, take its row for the current
      // one, and leave it behind for good; it deletes what it wrote instead.
      this.#wiping = true;
      const { name, listedAt } = this.#indexPlace(run);
      const deletes: Array<{ what: string; send: () => Promise<void> }> = [
        ...run.tags.map((tag) => ({
          what: `tag row "${tag}"`,
          send: () => (this.#stubFor(tagDOName(env, tag)) as TagStubApi).deleteTagRun(run.id, listedAt),
        })),
        ...(callerDeletesIndex
          ? []
          : [
              {
                what: "index row",
                send: () => (this.#stubFor(name) as IndexStubApi).deleteIndexRun(run.id, listedAt),
              },
            ]),
      ];
      for (let i = 0; i < deletes.length; i++) {
        const { what, send } = deletes[i]!;
        try {
          await retryDOCall(send);
        } catch (err) {
          console.error(`[runmill] ${what} delete for ${run.id} failed; keeping the run`, err);
          this.#wiping = false;
          if (!callerDeletesIndex) {
            await this.#indexWrite();
          } else {
            // Re-list tags up to and including `i` (a dropped response means
            // tag `i` may already have been deleted on the tag DO); the caller
            // still holds the index row and updates its retry time.
            const { row } = this.#indexWriteSpec(run);
            await Promise.all(
              run.tags.slice(0, i + 1).map((tag) =>
                retryDOCall(() =>
                  (this.#stubFor(tagDOName(env, tag)) as TagStubApi).upsertTagRun({ env, key: tag, row })
                ).catch((e) => console.error(`[runmill] tag restore "${tag}" for ${run.id} failed`, e))
              )
            );
          }
          return false;
        }
      }
      // Spilled objects outlive Durable Object storage unless they are
      // deleted here. An archive already holds the resolved values.
      try {
        await this.#deleteSpilled(env, run.id);
      } catch (err) {
        console.error(`[runmill] spill cleanup for ${run.id} failed`, err);
      }
      await this.#clearStorage();
      return true;
    }

    /**
     * Delete this object's storage and forget the instance state built from
     * it, in case the isolate handles another request for the same name.
     */
    async #clearStorage(): Promise<void> {
      await this.#deleteAlarm(); // deleteAll leaves alarms in place
      await this.ctx.storage.deleteAll();
      this.#ready = false;
      this.#stored = false;
      this.#object = undefined;
      this.#tables = undefined;
      this.#name = undefined;
      this.#clockOffset = 0;
      this.#wiping = false;
      this.#spilled.clear();
      this.#spans?.reset();
      this.#eventSeq = undefined;
      this.#runRecord = undefined;
      this.#hasMemos = undefined;
      this.#payloadBytes = undefined;
      this.#defaultExecuting = undefined;
      // A queue shard's counts and depth peak in memory are of the storage
      // just deleted: kept, a stats call would report the old figures, and
      // the next bucket's close would write the old peak into the new store.
      this.#counted = freshCounts();
      this.#depthSample = undefined;
      this.#depthStored = undefined;
      this.#laneCheckAt = undefined;
      this.#laneEmptyUntil = 0;
      this.#joinedQueueDir = false;
      this.#tokenWaiterSeq = 0;
      this.#tokenKeptKnownEmpty = false;
      this.#tokenOwedKnownEmpty = false;
      this.#waitpointCount = undefined;
      this.#pausedCache = undefined;
      this.#queueConfigCache = undefined;
      this.#depthRulesCache = undefined;
      this.#batchCountsChecked = false;
      this.#queueSweepDueAt = undefined;
      this.#finishingIds.clear();
      this.#checkingDispatch.clear();
    }

    /**
     * Delete this run now, whatever its status and retention period, for an
     * environment destroy. The returned token ids name objects the run wrote
     * to but cannot reach once it is gone; its tags are on its index row.
     *
     * A configured `retention.archiveTo` still receives the run summary; a
     * refused archive is logged and does not stop the deletion, because the
     * caller asked for the run to go. The run's index and tag rows are not
     * touched: the destroyer removes them after the runs, from the index rows
     * it found the runs by. So a destroy cut off partway leaves every run it
     * did not reach listed, and a run whose deletion it is not sure of still
     * findable.
     */
    async destroy(): Promise<RunDestroyResult> {
      this.#ensure("run");
      if (this.#named()) this.#assertRole("run", "destroy");
      const run = this.#named() ? this.#loadRun() : undefined;
      if (run === undefined) {
        // A run canceled before dispatch holds only a cancellation record, and
        // a name that was never used, or only named in memory by a call that
        // wrote nothing, holds nothing at all.
        const held = this.#cancelRecord() !== undefined;
        await this.#clearStorage();
        return { destroyed: held, tokenIds: [] };
      }
      const env = this.#who().env;
      const tokenIds = this.#memo()
        .all()
        .flatMap((entry) =>
          entry.kind === "token" && entry.tokenId !== undefined && isDirectoryToken(entry.tokenId)
            ? [entry.tokenId]
            : []
        );
      await this.#archiveRun(env, run);
      try {
        await this.#deleteSpilled(env, run.id);
      } catch (err) {
        console.error(`[runmill] spill cleanup for ${run.id} failed`, err);
      }
      await this.#clearStorage();
      return { destroyed: true, tokenIds };
    }

    /**
     * Delete this object's storage whatever its role, without notifying
     * anything. Only a caller tearing down a whole environment may use it: an
     * index, tag, queue, token, or schedule object wiped on its own leaves the
     * runs that write to it pointing at rows that no longer exist.
     *
     * The run role has `destroy()`, which also removes the R2 objects a run
     * owns elsewhere; its index and tag rows are the destroyer's to remove.
     */
    async destroySelf(): Promise<{ destroyed: boolean }> {
      this.#ensure();
      // A name that was never used has no identity and nothing to report.
      const destroyed = this.#named();
      await this.#clearStorage();
      return { destroyed };
    }

    /**
     * Memo for one pass. Spilled step results are fetched before the pass so
     * the executor keeps reading results synchronously, while the database
     * rows keep holding references.
     */
    async #replayMemo(spans?: PassSpans): Promise<MemoStore> {
      const store = this.#memo(spans);
      const entries = this.#hasMemos === false ? [] : store.all();
      if (entries.length === 0) this.#hasMemos = false;
      if (spans !== undefined) {
        spans.knownKeys = new Set(entries.map((e) => e.key));
      }
      const resolved = new Map<string, { ref: string; value: string }>();
      for (const entry of entries) {
        if (entry.result === undefined || spillRef(entry.result) === undefined) continue;
        const ref = entry.result;
        const value = await this.#resolve(ref);
        resolved.set(entry.key, { ref, value });
        entry.result = value;
      }
      // Always return a snapshot-backed view so `executeReplay` does not scan
      // and UTF-8 decode every KV memo entry a second time.
      return resolved.size === 0
        ? { all: () => entries, put: (e) => store.put(e) }
        : resolvedMemoStore(store, entries, resolved);
    }

    /**
     * Record a terminal failure and release everything the run held. The
     * release is a duty list rather than a chain: the index row, the queue
     * finish, the parent notify, the `run.failed` alert (emitted only once the
     * run has exhausted its retries, which is what reaching here means), and
     * retention are each retried on their own until they land.
     */
    async #settleFailed(
      run: RunRow,
      error: SerializedError,
      runAttempts: number,
      attempt?: number,
      pass?: number
    ): Promise<void> {
      this.#update({
        status: "failed",
        error,
        runAttempts,
        duties: DUTIES_FAILED,
        ...(attempt === undefined ? {} : { closeAttempt: { attempt, error } }),
        closesPass: pass,
      });
      await this.#driveDuties("wait");
    }

    /**
     * Run one pass of this run, or hand the request to the pass in flight.
     * Reports whether the request was served: a pass opened for it, or the
     * pass in flight took it. A settled run, a run whose task nothing serves,
     * and an app registry that did not answer report false.
     */
    async #replayPass(opts: { requested?: boolean; lease?: number } = {}): Promise<boolean> {
      const run = this.#loadRun();
      if (!run) return false;
      if (isTerminalStatus(run.status)) {
        // Re-drive whatever this run still owes, in case a reset interrupted
        // the terminal sequence.
        if (await this.#driveDuties("redrive")) return false;
        // Nothing owed: re-arm retention, in case its alarm was dropped.
        await this.#armPruneAlarm();
        return false;
      }

      const task = registry[run.taskId];
      if (!task) {
        // A task this Worker does not register may live in an app that serves
        // it over HTTP. The environment's app registry says which one.
        const route = await this.#findAppTask(run.taskId);
        if (route === "unknown") {
          // The app registry did not answer, which says nothing about the
          // task. Parking on it would take a served run out of line until a
          // check, so the pass simply ends: the item is still executing, and
          // the queue's lease watchdog dispatches the run again, as it does
          // for any pass that went quiet.
          return false;
        }
        if (route === "missing") {
          // Keep a run pending when nothing serves its task. Its queue shard
          // checks for the task from here on. See `#parkPendingVersion`.
          await this.#parkPendingVersion(run);
          return false;
        }
        await this.#leavePendingVersion(run);
        return this.#remotePass(run, route, opts.requested === true, opts.lease);
      }
      await this.#leavePendingVersion(run);

      // A pass in flight on this object makes a second one a duplicate: the
      // queue's lease watchdog, a waitpoint completion, and this object's own
      // alarm can each ask for one while the first is still inside a step,
      // and the second would run that step again. The flag lives in memory
      // because a reset is exactly the case where a new pass is right: the
      // one that was running died with the instance.
      if (this.#localPass) {
        // A wake refused here is not dropped: a completion that landed
        // mid-pass is applied to the memo already, and the pass it asked for
        // starts when this one yields.
        //
        // A queue dispatch (it carries a lease) is served by the pass in
        // flight while that pass still holds its slot: the pass parks or
        // finishes on its own, and the slot goes back with it. Once the pass
        // has sent its release that is no longer so. The queue can then have
        // woken, denied, and re-admitted this run while the pass waits on the
        // release's reply, and this dispatch is the only thing that will run
        // the run again, so it is kept as a pass owed once this one yields.
        // It goes through `#wake`, which asks the queue for the slot first, so
        // a dispatch that was superseded costs one replay and nothing more. A
        // resume with no lease (from the parked sweep) is left as it was: it
        // has a keeper in the sweep that sent it.
        //
        // A wake carries the lease of the slot it was granted, which is not
        // the pass in flight's: the pass it asks for runs under it later.
        if (opts.requested || (opts.lease !== undefined && this.#passReleased)) {
          this.#rewakeRequested = true;
        } else if (opts.lease !== undefined) {
          this.#raisePassLease(opts.lease);
        }
        this.#noteDispatch(opts.lease);
        return true;
      }
      await this.#holdLocalPass((signal) => this.#localPassRun(run, task, signal, opts.lease));
      return true;
    }

    /**
     * Run `body` as this object's local pass: while it runs, a second pass
     * is a duplicate (see `#replayPass`), and a cancel aborts it. Then start
     * the pass it owes.
     */
    async #holdLocalPass(body: (signal: AbortSignal) => Promise<boolean>): Promise<void> {
      this.#localPass = true;
      this.#passReleased = false;
      const abort = new AbortController();
      this.#passAbort = abort;
      let rewake = false;
      let stillHeld = false;
      try {
        rewake = await body(abort.signal);
      } finally {
        stillHeld = !this.#passReleased;
        this.#localPass = false;
        this.#passReleased = false;
        if (this.#passAbort === abort) this.#passAbort = undefined;
      }
      await this.#afterPass(rewake, stillHeld);
    }

    /**
     * What opening a pass writes, for the run as it stands (`current`), or
     * for a new run (undefined), whose record opens its first pass: the pass
     * and attempt numbers, and the fields of the record that change. One
     * computation for both, so they cannot drift apart.
     *
     * Storing a new run and opening its pass were two writes, with the index
     * write between them. A reset there left a row with no pass, which a
     * repeat of the start then ran. Now it leaves pass 1 open and never
     * settled, as a reset inside the pass's body always has, and that is
     * recovered as quickly: the queue's check of the dispatch is told the
     * pass is abandoned and resumes the run, and a repeat of the start runs
     * it (see `#rescuesPass`).
     */
    #passOpening(
      current: RunRow | undefined,
      runAttempts: number,
      lease: number | undefined,
      code: { version: CodeVersion | undefined } | undefined,
      now: number
    ): { pass: number; attempt: number; fields: Partial<RunRow> } {
      const pass = (current?.pass ?? 0) + 1;
      // The attempt spans every pass it takes, so a run that parks and wakes
      // stays inside the record opened here until the body settles or retries.
      // A new one sends the one before it to `run_attempt`.
      const attempt = runAttempts + 1;
      let attemptRow = current?.attempt;
      if (attemptRow === undefined || attemptRow.attempt !== attempt) {
        if (attemptRow !== undefined) keepAttempt(this.#sql, this.#tableAccess(), attemptRow);
        attemptRow = { attempt, started_at: now };
      }
      // A pass run here knows its code now; an app's says so in its first frame.
      const version = code === undefined ? undefined : this.#versionChange(current, pass, code.version, now);
      // The pass before this one either settled, which raised `end` to it, or
      // was cut off: its object was reset while it ran, and what it was doing
      // went with the instance. It is written down here, where it is found,
      // so a reset costs nothing until then and a pass after a clean one pays
      // nothing at all.
      const log = current?.passLog;
      const found = current === undefined ? undefined : this.#cutOff(current, now);
      const kept = found === undefined || log === undefined ? log : this.#withCut(log, found);
      const passLog: PassLog = { pass, at: now, end: log?.end, cut: kept?.cut, trimmed: kept?.trimmed };
      return {
        pass,
        attempt,
        fields: {
          pass,
          passLease: `${pass}:${lease ?? ""}`,
          dispatchLease: (current === undefined ? lease : this.#raisedDispatch(current, lease)) ?? current?.dispatchLease,
          startedAt: current?.startedAt ?? now,
          attempt: attemptRow,
          version: version ?? current?.version,
          passLog,
        },
      };
    }

    /**
     * Whether a dispatch leased at `lease` (none from a direct start) should
     * run the run's latest pass again now, because that pass is abandoned:
     * over without having settled (`#passOver`, the rule `#cutOff` records
     * by), on a run still live, with no pass running in this instance.
     * `checkDispatch` answers such a dispatch as not landed, so the queue
     * resumes the run at its rescue interval, and a repeated start runs it.
     *
     * Only the first in a row is rescued that fast. A pass that follows one
     * that was cut off belongs to a run that keeps dying (a body that runs
     * out of memory or CPU as it starts, say), and is left to the lease
     * watchdog, a whole lease later, as every cut-off pass was before. The
     * streak is the pass log's own record of cut-off passes, so it survives
     * the resets that make it, needs no write of its own, and ends with the
     * first pass that settles. And a dispatch older than the one the row
     * holds is a late copy: running the pass under it would put the pass on
     * a lease the queue has already moved past, and its release would be set
     * aside as stale.
     *
     * And only a run whose task this Worker serves now. Whether the pass was
     * an app's is the pass's own record (`#passOver`); whether a rescue can
     * run it here is today's registry. A task a deploy removed would only
     * park as `pending-version` on the rescue's resume, which takes the
     * dispatch for one that ran no task code and hands back its rate token,
     * though the cut-off pass may have spent it. The lease watchdog's
     * re-dispatch keeps the token (see the stale-lease sweep in `#dispatch`).
     */
    #rescuesPass(run: RunRow, lease: number | undefined): boolean {
      const log = run.passLog;
      if (log === undefined || isTerminalStatus(run.status) || this.#localPass || !this.#passOver(run)) return false;
      if (registry[run.taskId] === undefined) return false;
      if (log.cut?.some((c) => c.pass === log.pass - 1)) return false;
      return lease === undefined || run.dispatchLease === undefined || lease >= run.dispatchLease;
    }

    /**
     * Start the pass a finished one owes: one a completion asked for while it
     * ran, or one its own settle found was already due.
     */
    async #afterPass(rewake: boolean, stillHeld = false): Promise<void> {
      const requested = this.#rewakeRequested;
      this.#rewakeRequested = false;
      if (!rewake && !requested) return;
      if (stillHeld) {
        const run = this.#loadRun();
        if (run && !isTerminalStatus(run.status) && run.status !== "pending-version") {
          await this.#replayPass({ requested: true, lease: run.dispatchLease });
          return;
        }
      }
      await this.#wake();
    }

    /** Execute one pass in this object, the way every pass ran before apps. */
    async #localPassRun(
      run: RunRow,
      task: TaskDefinition<any, any>,
      signal: AbortSignal,
      lease: number | undefined,
      /**
       * A pass already open: a new run's first, which `start` opened with
       * the row (see `#passOpening`).
       */
      first?: {
        opened: { pass: number; attempt: number; initialMetadata: Record<string, string> };
        version: CodeVersion | undefined;
      }
    ): Promise<boolean> {
      const who = this.#who();
      const env = testEnvOverride(who.env) ?? this.env;
      // The body runs in this object, so the code it runs is this Worker's.
      const version = first === undefined ? workerCodeVersion(env, opts.versionBinding) : first.version;
      const { pass, attempt, initialMetadata } = first?.opened ?? this.#openPass(run, lease, { version });
      const spans: PassSpans = {
        log: this.#spanLog(),
        pass,
        attempt,
        now: () => this.#now(),
        durableStarts: this.#followsCut(pass),
      };
      return this.#passHere(pass, async () => {
        let outcome: ReplayOutcome;
        try {
          outcome = await this.#executePass(run, task, signal, who, env, version, pass, attempt, initialMetadata, spans);
        } finally {
          // A step this pass left running is not running any more.
          spans.log.endPass(pass);
        }
        return this.#settlePass(run, attempt, outcome, pass);
      });
    }

    /**
     * Run `body` while this instance runs or settles `pass`: until it ends, the
     * pass is not cut off (see `#cutOff`), whatever storage says of it.
     */
    async #passHere<T>(pass: number, body: () => Promise<T>): Promise<T> {
      this.#passesHere.add(pass);
      this.#gauge("passesHere", this.#passesHere.size);
      try {
        return await body();
      } finally {
        this.#passesHere.delete(pass);
      }
    }

    async #executePass(
      run: RunRow,
      task: TaskDefinition<any, any>,
      signal: AbortSignal,
      who: ParsedDOName,
      env: unknown,
      version: CodeVersion | undefined,
      pass: number,
      attempt: number,
      initialMetadata: Record<string, string>,
      spans: PassSpans
    ): Promise<ReplayOutcome> {
      return executeReplay({
        run: task.run,
        payload: await this.#resolve(run.payload),
        store: await this.#replayMemo(spans),
        now: () => this.#now(),
        // Without a payloads option the hook below refuses values past the
        // inline limit, so the executor only calls it when one appears.
        spillThreshold: spill?.threshold ?? MAX_INLINE_BYTES,
        spillValue: (kind, value) => this.#spill(kind, run.id, value),
        retry: task.retry,
        runAttempts: run.runAttempts,
        codeVersion: version?.id,
        link: {
          chain: () => this.#chain + 1,
          recordChild: (child) => this.#recordChild({ ...child, waited: false }),
        },
        runInfo: this.#runInfo(run, who),
        initialMetadata,
        env,
        signal,
        warn: (m) => console.warn(`[runmill] run ${run.id}: ${m}`),
        injectStepFailure: (stepId, attempt) =>
          stepFailureInjector()?.({ env: who.env, taskId: run.taskId, runId: run.id, stepId, attempt }),
        // A `once` step's start is put synchronously; its callback waits
        // until the write is committed.
        commitStart: () => this.ctx.storage.sync(),
        emitLog: (level, message, dataJson) => this.#logSink(pass, level, message, dataJson),
        emitSpan: (span) => spans.log.event(spans, span),
        metadataOp: (op, key, valueJson) => this.#metadataSink(op, key, valueJson),
        emitStreamChunk: (stream, index, data) => this.#streamSink(stream, index, data),
        emitStreamEnd: (stream, count) => this.#streamEnd(stream, count),
        createBatch: (args) => this.#createBatch(run, args),
        readBatchOutcomes: (batchId, query) => this.#readBatchOutcomes(batchId, query),
        spawnChildren: (items) => this.#spawnChildren(run, items),
      });
    }

    /**
     * Open one pass: count it, stamp the first start, open the attempt record,
     * and read the metadata the body starts from. Shared by passes that run
     * here and passes an app runs.
     */
    #openPass(
      run: RunRow,
      lease: number | undefined,
      code?: { version: CodeVersion | undefined },
      dataRole?: Role
    ): { pass: number; attempt: number; initialMetadata: Record<string, string> } {
      // Read again: the caller's copy can be older than an await.
      const current = this.#loadRun() ?? run;
      const { pass, attempt, fields } = this.#passOpening(current, run.runAttempts, lease, code, this.#now());
      // One write: the pass count, the lease it holds its slot under, the
      // dispatch it serves, the first start, the attempt, the code, the pass
      // log, and for an app's task its `dataRole` stamp.
      let stamped: Partial<RunRow> = {};
      if (dataRole !== undefined && (current.info.data_role !== dataRole || current.info.data_role_pending !== undefined)) {
        const { data_role_pending: _pending, ...info } = current.info;
        stamped = { info: { ...info, data_role: dataRole } };
      }
      this.#patchRun({ ...fields, ...stamped });
      this.#spanLog().beginPass(pass);
      const initialMetadata: Record<string, string> = {};
      for (const raw of this.#read("run_metadata", `SELECT key, value FROM run_metadata ORDER BY key`)) {
        const r = raw as Record<string, unknown>;
        initialMetadata[String(r.key)] = String(r.value);
      }
      return { pass, attempt, initialMetadata };
    }

    /**
     * The run's latest pass as a cut-off pass found at `found`, when it is
     * over without having settled; undefined otherwise. The one rule for
     * whether a pass was cut off, for the writes that record it and the reads
     * that show it before any write has.
     *
     * A pass is not cut off while this instance runs or settles it, nor once
     * it settled (`end`), and is found once: one already in `cut` is not
     * found again. A local pass runs only in the instance that opened
     * it, so one that is not running here is over. An app pass is over once
     * its session is: lost, or ended without its settle written, which a
     * reset during the settle leaves (the session ends before the outcome is
     * applied). One whose session never attached ran nothing, whatever state
     * it ended in: a dispatch that failed, or a wait at the runner pool whose
     * leash ran out.
     */
    #cutOff(run: RunRow, found: number): CutPass | undefined {
      const log = run.passLog;
      if (log === undefined || !this.#passOver(run)) return undefined;
      // Written down already, by a read or a status write.
      if (log.cut?.at(-1)?.pass === log.pass) return undefined;
      return { pass: log.pass, attempt: run.attempt?.attempt ?? run.runAttempts + 1, at: log.at, found };
    }

    /**
     * Whether the run's latest pass is over without having settled, by the
     * pass's own record: the rule for `#cutOff`, and for whether a dispatch
     * runs the pass again (`#rescuesPass`). See `#cutOff` for what it says
     * of local and app passes.
     */
    #passOver(run: RunRow): boolean {
      const log = run.passLog;
      if (log === undefined || (log.end ?? 0) >= log.pass || this.#passesHere.has(log.pass)) return false;
      const session = this.#sessionRow(log.pass);
      return !(session !== undefined && (session.attachedAt === undefined || isLiveSessionState(session.state)));
    }

    /** `log` with `found` added to its cut-off passes, at most the latest `MAX_INTERRUPTED_PASSES`. */
    #withCut(log: PassLog, found: CutPass): PassLog {
      const cut = [...(log.cut ?? []), found];
      if (cut.length <= MAX_INTERRUPTED_PASSES) return { ...log, cut };
      return { ...log, cut: cut.slice(-MAX_INTERRUPTED_PASSES), trimmed: true };
    }

    /**
     * Write the latest pass down as cut off if it is, for a read about to
     * show it: from then on it shows with the time it was first found, and a
     * run that settles before another pass opens keeps it. A run with no
     * such pass, which is nearly every read, writes nothing.
     */
    #noteCutOff(): void {
      const run = this.#loadRun();
      if (!run || run.passLog === undefined || isTerminalStatus(run.status)) return;
      const found = this.#cutOff(run, this.#now());
      if (found === undefined) return;
      this.#patchRun({ passLog: this.#withCut(run.passLog, found) });
    }

    /**
     * Whether `pass` follows one that was cut off. Such a pass writes each
     * step's start (see `SpanLog.event`), so when it is cut off too, the step
     * it was in is still named: a run that dies in the same step over and
     * over shows which step that is.
     */
    #followsCut(pass: number): boolean {
      return this.#loadRun()?.passLog?.cut?.some((c) => c.pass === pass - 1) ?? false;
    }

    /**
     * Write down the code a pass runs on when it differs from the code the
     * run last ran on. A run is never pinned to a version, so this is the
     * only record of which code each pass executed; see `run_version` in the
     * schema for why it holds changes rather than one row per pass.
     *
     * A pass with no version information is recorded too, as a change to
     * "unknown", so the latest row always describes the latest pass. The
     * first pass is always recorded, known or not, so the first row always
     * describes the first pass.
     *
     * The latest change is on the run row and the ones before it in
     * `run_version`, so a pass on the code the run already ran on writes
     * nothing, and a change writes the run row and moves one row.
     */
    #recordPassVersion(pass: number, version: CodeVersion | undefined): void {
      const run = this.#loadRun();
      if (!run) return;
      const change = this.#versionChange(run, pass, version, this.#now());
      if (change !== undefined) this.#patchRun({ version: change });
    }

    /**
     * The run row's new `version` when `pass` runs on other code than the
     * run last did, with the change it replaces kept in `run_version`.
     * Undefined when nothing changes.
     */
    #versionChange(
      run: RunRow | undefined,
      pass: number,
      version: CodeVersion | undefined,
      now: number
    ): VersionRow | undefined {
      const last = run?.version;
      if (last !== undefined) {
        // A hello repeated for the same pass, or one from a pass already
        // replaced, says nothing about the code the run runs now.
        if (Number(last.pass) >= pass) return undefined;
        if (sameCodeVersion(versionFromRow(last as unknown as Record<string, unknown>), version)) return undefined;
        // Past the cap, the first change is kept, which is what the run
        // started on, and the oldest of the rest are folded into one stretch
        // of unknown code: a pass inside it resolves to unknown, never to the
        // version on either side of it (see `keepVersion`).
        keepVersion(this.#sql, this.#tableAccess(), last, MAX_VERSION_ROWS);
      }
      return {
        pass,
        version: version?.id ?? null,
        tag: version?.tag ?? null,
        source: version?.source ?? null,
        app: version?.app ?? null,
        at: now,
      };
    }

    /** Every version change, oldest first. */
    #versionList(): VersionRow[] {
      return versionRows(this.#sql, this.#tableAccess(), this.#loadRun()?.version);
    }

    #versionRows(): RunVersionChange[] {
      return this.#versionList().map((raw) => {
        const r = raw as unknown as Record<string, unknown>;
        const version = versionFromRow(r);
        const change: RunVersionChange = { pass: Number(r.pass), at: Number(r.at) };
        if (version !== undefined) change.version = version;
        return change;
      });
    }

    /** The code in effect at `pass`: the newest change at or before it. */
    #versionAt(pass: number): CodeVersion | undefined {
      const r = this.#versionList()
        .filter((v) => Number(v.pass) <= pass)
        .pop();
      return r === undefined ? undefined : versionFromRow(r as unknown as Record<string, unknown>);
    }

    /**
     * The code a drift finding on `pass` is attributed to: the version in
     * effect at that pass, and the version in effect before the latest
     * change at or before it. A finding is often first seen a pass or more
     * after the deploy that caused it (the pass right after the deploy may
     * still be behind the frontier), and blaming the pass before it would
     * name the new version twice and read as code that is not deterministic.
     *
     * Rows are written only where the version changes, so `previous` equals
     * `version` exactly when a single row covers every pass up to this one:
     * the run had seen one version by then. With no rows at all, both are
     * unknown.
     */
    #driftVersions(pass: number): { version?: CodeVersion; previous?: CodeVersion } {
      const rows = this.#versionList()
        .filter((v) => Number(v.pass) <= pass)
        .slice(-2)
        .reverse() as unknown as Record<string, unknown>[];
      if (rows.length === 0) return {};
      const version = versionFromRow(rows[0]!);
      const previous = versionFromRow(rows[rows.length - 1]!);
      const out: { version?: CodeVersion; previous?: CodeVersion } = {};
      if (version !== undefined) out.version = version;
      if (previous !== undefined) out.previous = previous;
      return out;
    }

    /** The snapshot's view of `run_version`. Absent when no pass ever reported a version. */
    #codeVersions(): RunCodeVersions | undefined {
      const history = this.#versionRows();
      if (!history.some((change) => change.version !== undefined)) return undefined;
      const versions: RunCodeVersions = { history };
      const started = history[0]?.version;
      const latest = history[history.length - 1]?.version;
      if (started !== undefined) versions.started = started;
      if (latest !== undefined) versions.latest = latest;
      return versions;
    }

    /**
     * Persist what a pass reported about drift. A finding is new only when it
     * names a step id this run has not reported for that kind yet: drift a
     * deploy caused is seen again on every pass after it, often as a
     * slightly different set (an entry reached on one pass is skipped on the
     * next), and one record says that as well as a hundred. A finding with
     * nothing new folds into the records it overlaps, which move their
     * `last_pass`. A finding past `MAX_DRIFT_RECORDS` is dropped, because the
     * first findings are the ones that explain the run.
     *
     * Ids are compared as the findings name them, which is at most
     * `MAX_DRIFT_STEP_IDS` each. Entries past that cap are counted but not
     * named, so they cannot make a finding new on their own.
     *
     * Visibility only: nothing here changes how the run executes, and the
     * outcome is applied exactly as it would be without it.
     */
    #recordDrift(run: RunRow, pass: number, drift: ReplayDrift[]): void {
      const fresh: Array<{ finding: ReplayDrift; version?: CodeVersion; previous?: CodeVersion }> = [];
      for (const finding of drift) {
        const held = this.#read("run_drift", `SELECT seq, step_ids FROM run_drift WHERE kind = ?`, finding.kind).map((raw) => {
            const r = raw as { seq: number; step_ids: string };
            return { seq: Number(r.seq), stepIds: new Set(parseStepIds(r.step_ids)) };
          });
        const reported = new Set(held.flatMap((r) => [...r.stepIds]));
        if (finding.stepIds.every((id) => reported.has(id))) {
          for (const record of held) {
            if (!finding.stepIds.some((id) => record.stepIds.has(id))) continue;
            // The count is entries this record's finding involved. A later
            // finding that names only ids this record holds is the same
            // drift seen again and may count more of it; one that spans
            // several records says nothing about this one's count.
            const covered = finding.stepIds.every((id) => record.stepIds.has(id));
            this.#sql.exec(
              `UPDATE run_drift SET last_pass = MAX(last_pass, ?), count = MAX(count, ?) WHERE seq = ?`,
              pass,
              covered ? finding.count : 0,
              record.seq
            );
          }
          continue;
        }
        const total = Number(this.#read("run_drift", `SELECT COUNT(*) AS n FROM run_drift`)[0]?.n ?? 0);
        if (total >= MAX_DRIFT_RECORDS) continue;
        this.#need("run_drift");
        const { version, previous } = this.#driftVersions(pass);
        this.#sql.exec(
          `INSERT INTO run_drift (kind, step_ids, count, pass, last_pass, version, previous_version, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          finding.kind,
          JSON.stringify(finding.stepIds),
          finding.count,
          pass,
          pass,
          version === undefined ? null : JSON.stringify(version),
          previous === undefined ? null : JSON.stringify(previous),
          this.#now()
        );
        fresh.push({ finding, version, previous });
      }
      for (const { finding, version, previous } of fresh) {
        this.#alertRunDrifted(run, pass, finding, version, previous);
      }
    }

    #driftRecords(): RunDriftRecord[] {
      return this.#read("run_drift", `SELECT * FROM run_drift ORDER BY seq ASC`).map((raw) => {
          const r = raw as Record<string, unknown>;
          const stepIds = parseStepIds(r.step_ids);
          const record: RunDriftRecord = {
            kind: r.kind as ReplayDriftKind,
            stepIds,
            count: Number(r.count),
            pass: Number(r.pass),
            lastPass: Number(r.last_pass),
            at: Number(r.at),
          };
          const version = parseVersionJson(r.version);
          const previous = parseVersionJson(r.previous_version);
          if (version !== undefined) record.version = version;
          if (previous !== undefined) record.previousVersion = previous;
          return record;
        });
    }

    #hasDrift(): boolean {
      return this.#read("run_drift", `SELECT 1 FROM run_drift LIMIT 1`).length > 0;
    }

    /**
     * Emit `run.drifted` for a finding this run had not recorded before. Best
     * effort and off the pass's path, like `queue.depth`: the run's own record
     * is the source of truth and the index marks the run either way, so a
     * lost notification costs a message, never the finding.
     */
    #alertRunDrifted(
      run: RunRow,
      pass: number,
      finding: ReplayDrift,
      version: CodeVersion | undefined,
      previous: CodeVersion | undefined
    ): void {
      if (!alertRules.some((r) => r.on === "run.drifted")) return;
      const who = this.#who();
      const event: AlertEvent = {
        type: "run.drifted",
        taskId: run.taskId,
        runId: run.id,
        kind: finding.kind,
        stepIds: finding.stepIds,
        pass,
        codeVersion: version?.id,
        previousCodeVersion: previous?.id,
        at: this.#now(),
      };
      this.ctx.waitUntil(
        retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(who.env)) as AlertStubApi;
          return hub.notifyAlert({ env: who.env, event });
        }).catch((err) => console.error(`[runmill] run.drifted alert for ${run.id} failed`, err))
      );
    }

    /** The facts `ctx.run` and `ctx.environment` report, fixed for the run. */
    #runInfo(run: RunRow, who: ParsedDOName): PassBegin["runInfo"] {
      return {
        id: run.id,
        taskId: run.taskId,
        queue: this.#baseQueue() ?? run.taskId,
        createdAt: run.createdAt,
        tags: run.tags,
        idempotencyKey: this.#fact("idem_key"),
        concurrencyKey: this.#fact("concurrency_key"),
        rootId: this.#rootRunId(run.id),
        env: testEnvName(who.env) ?? who.env,
        schedule: parseScheduleTick(this.#fact("schedule_tick")),
      };
    }

    /**
     * Stream the members of one batch into its object and seal it. This is
     * the side effect the `$spawn` memo guards, so it runs once per batch
     * however many times the run replays, and each append is keyed by ordinal
     * so a chunk retried after a reset rewrites the same rows rather than
     * adding members twice.
     */
    async #createBatch(
      run: RunRow,
      args: { batchId: BatchId; members: BatchMemberSpec[]; waitToken?: string }
    ): Promise<void> {
      const who = this.#who();
      const { batchId, members, waitToken } = args;
      const target = batchDOName(who.env, batchId);
      // Streaming happens inside the memoized step, so a batch of any size
      // leaves the parent holding `{ batchId, total }` and nothing else.
      for (let at = 0; at < members.length; at += batchAppendChunk) {
        const slice = members.slice(at, at + batchAppendChunk);
        await retryDOCall(() => {
          const stub = this.#stubFor(target) as BatchStubApi;
          return stub.appendBatchMembers({
            env: who.env,
            batchId,
            start: at,
            members: slice,
          });
        });
      }
      await retryDOCall(() => {
        const stub = this.#stubFor(target) as BatchStubApi;
        return stub.sealBatch({
          env: who.env,
          batchId,
          total: members.length,
          // Only a batch someone is waiting for names a waitpoint. A
          // fire-and-forget batch still records the run that started it,
          // so its members carry parentage and a root.
          parent:
            waitToken === undefined
              ? undefined
              : { env: who.env, runId: run.id, token: waitToken },
          parentRunId: run.id,
          rootRunId: this.#rootRunId(run.id),
          clockOffset: this.#clockOffset,
        });
      });
    }

    /** One page of a settled batch's outcomes, straight from the batch object. */
    async #readBatchOutcomes(batchId: BatchId, query: BatchOutcomeQuery): Promise<BatchOutcomePageRaw> {
      const who = this.#who();
      return retryDOCall(() => {
        const stub = this.#stubFor(batchDOName(who.env, batchId)) as BatchStubApi;
        return stub.batchOutcomes({
          env: who.env,
          batchId,
          cursor: query.cursor,
          limit: query.limit,
        });
      });
    }

    /**
     * Queue and shard count of a task a child may be started on. A task this
     * Worker registers answers from its config; a task an app serves answers
     * from the app's manifest, which is where its queue was declared.
     */
    async #childRoute(taskId: string): Promise<{ queue: string; shards: number }> {
      const local = registry[taskId];
      if (local) {
        const queue = local.queue ?? taskId;
        return { queue, shards: shardsOf(queue) };
      }
      const route = await this.#resolveAppTask(taskId);
      if (!route) throw new EngineError(`triggerAndWait: unknown task "${taskId}"`);
      return { queue: route.task.queue, shards: route.task.queueConfig?.shards ?? 1 };
    }

    /**
     * Enqueue awaited children. Items are grouped by target queue shard, then
     * chunked past platform limits. A child carries no concurrency key, so its
     * own idempotency key routes it: the same child always reaches the same
     * shard, which keeps that shard's dedup table authoritative for it.
     */
    async #spawnChildren(
      run: RunRow,
      items: Array<{ childRunId: RunId; taskId: string; payload: string }>
    ): Promise<void> {
      const who = this.#who();
      const routes = new Map<string, { queue: string; shards: number }>();
      const byShard = new Map<string, typeof items>();
      for (const item of items) {
        let route = routes.get(item.taskId);
        if (!route) routes.set(item.taskId, (route = await this.#childRoute(item.taskId)));
        const shardKey = queueShardKey(
          route.queue,
          shardIndexFor(childIdemKey(item.childRunId), route.shards)
        );
        let group = byShard.get(shardKey);
        if (!group) byShard.set(shardKey, (group = []));
        group.push(item);
      }
      await Promise.all(
        [...byShard].map(async ([shardKey, group]) => {
          const stub = this.#stubFor(queueDOName(who.env, shardKey)) as {
            enqueueMany(args: Record<string, unknown>): Promise<unknown>;
          };
          for (let at = 0; at < group.length; at += SPAWN_CHUNK) {
            const chunk = group.slice(at, at + SPAWN_CHUNK);
            await stub.enqueueMany({
              env: who.env,
              queue: shardKey,
              items: chunk.map((item) => ({
                taskId: item.taskId,
                payload: item.payload,
                runId: item.childRunId,
                idempotencyKey: childIdemKey(item.childRunId),
                parent: { env: who.env, runId: run.id, token: `$child:${item.childRunId}` },
                rootRunId: this.#rootRunId(run.id),
              })),
              chain: this.#chain + 1,
            });
            for (const item of chunk) {
              this.#recordChild({
                runId: item.childRunId,
                taskId: item.taskId,
                createdAt: this.#now(),
                waited: true,
              });
            }
          }
        })
      );
    }

    /**
     * Apply what a pass concluded. Returns true when the run needs another
     * pass right away: a token it parked on had completed while it ran.
     */
    async #settlePass(
      run: RunRow,
      attempt: number,
      outcome: ReplayOutcome,
      pass: number
    ): Promise<boolean> {
      const who = this.#who();
      // The lease this pass holds its slot under, read before anything here
      // waits. An app pass is marked ended just before it is settled, so a
      // dispatch that arrives while this settle waits opens the next pass,
      // which records a lease of its own; this one must keep its own.
      const heldLease = this.#passLease(pass);
      // This pass may not have been the only one.
      //
      // Nothing serializes replay passes: `resume` (ordinary dispatch and the
      // queue's stale-lease re-dispatch), a waitpoint completion, and this
      // object's own alarm each start one, and a Durable Object keeps
      // delivering events while an existing one is parked on a promise that is
      // not a storage operation, which is what every awaited cross-object call
      // is. The executor also reads the memo once, when the pass begins, so a
      // pass that has been running for a while holds a view of this run that a
      // later pass may have moved past: a token this pass still sees as
      // pending can have been completed, awaited, and settled meanwhile.
      //
      // A terminal status is the object's non-reentrant guard (see `#update`),
      // and the guard has to hold on the way out of a pass as well as on the
      // way in. Whatever this pass concluded, a run that settled while it ran
      // has settled: writing this outcome over that one would settle the run a
      // second time, or, for a suspension, put a finished run back into
      // "waiting" carrying the finish stamp of the terminal state it just
      // erased, with nothing left anywhere that would ever wake it again. A
      // cancel that lands mid-pass is the same case and was the only one this
      // used to check.
      const settled = this.#loadRun();
      if (settled && isTerminalStatus(settled.status)) return false;

      // Drift is written before the outcome is applied, so the index write
      // every branch below makes already carries the run's drift marker.
      const drift = outcome.drift ?? [];
      if (drift.length > 0) this.#recordDrift(run, pass, drift);

      switch (outcome.type) {
        case "completed": {
          let stored: string;
          try {
            stored = await this.#spill("output", run.id, outcome.output);
          } catch (err) {
            // An output the engine cannot store fails the run. Leaving it
            // running would let the lease sweeper produce the same result
            // again on every retry.
            const error = serializeError(err);
            await this.#settleFailed(run, error, outcome.runAttempts, attempt, pass);
            return false;
          }
          // Parents and live subscribers receive the output itself; only the
          // stored column may hold a reference.
          try {
            this.#update({
              status: "completed",
              output: stored,
              liveOutput: outcome.output,
              runAttempts: outcome.runAttempts,
              duties: DUTIES_COMPLETED,
              closeAttempt: { attempt },
              closesPass: pass,
            });
          } catch (err) {
            // The run record is one stored value, which holds the payload and
            // the output together. One that storage refuses would leave the
            // run running, to be run again by every start; it fails instead,
            // without the output, as an output too large to spill does above.
            if (!tooLargeToStore(err)) throw err;
            const error: SerializedError = {
              name: "EngineError",
              message:
                `the run's output of ${byteLength(stored)} bytes does not fit in its record next to its payload ` +
                `(storage refused the record: ${err instanceof Error ? err.message : String(err)}), so it was dropped. ` +
                `Set payloads: { spillTo } to keep large values in R2`,
            };
            await this.#settleFailed(run, error, outcome.runAttempts, attempt, pass);
            return false;
          }
          // The index write, the queue finish, the parent notify, and retention
          // are a duty list, not a chain. This is the ordinary success path of
          // every `triggerAndWait`, so a fault on the finish used to skip the
          // notify and leave the parent waiting forever.
          await this.#driveDuties("wait");
          return false;
        }
        case "failed":
          await this.#settleFailed(run, outcome.error, outcome.runAttempts, attempt, pass);
          return false;
        case "suspended": {
          const status: RunStatus =
            outcome.reason === "sleep" || outcome.reason === "token" ? "waiting" : "running";
          let resumeAt = outcome.resumeAt;
          // A detach asks for another pass at once. One that recorded no new
          // step since the last detach is an app that cannot make progress,
          // usually a deadline set inside its own margin, and asking again at
          // full speed would only burn invocations. Back off instead, and
          // start over the moment a pass gets somewhere.
          if (outcome.reason === "detach") {
            const memoCount = this.#memo().count();
            const last = this.#meta("detach_memo");
            const streak = last === String(memoCount) ? Number(this.#meta("detach_streak") ?? 0) + 1 : 0;
            this.#setMeta("detach_memo", String(memoCount));
            this.#setMeta("detach_streak", String(streak));
            if (streak > 0) {
              resumeAt = this.#now() + runRetryBackoff(streak);
              if (streak === 3) {
                console.warn(
                  `[runmill] run ${run.id}: the app keeps detaching without completing a step; ` +
                    `check that its maxRuntime leaves room for one`
                );
              }
            }
          }
          // Only a body retry ends the attempt. A sleep, a token wait, and a
          // step backoff all happen inside the attempt that is running.
          // A wait on a token a person or a Worker completes (a directory
          // token) is one its token object may take a row for.
          const parkedOn = outcome.reason === "token" && outcome.key !== undefined ? this.#memo().tokenOf(outcome.key) : undefined;
          this.#update({
            status,
            runAttempts: outcome.runAttempts,
            ...(outcome.reason === "run-retry" ? { closeAttempt: { attempt, error: outcome.error } } : {}),
            ...(parkedOn !== undefined && isDirectoryToken(parkedOn)
              ? { tokenWait: { key: outcome.key!, tokenId: parkedOn } }
              : {}),
            closesPass: pass,
          });
          // Register a user-keyed token on every pass so `wait.complete(id)`
          // can find the parked run after a reset.
          let early: EarlyCompletion | undefined;
          let dirTask: (() => Promise<void>) | undefined;
          // A completion that landed while this pass was still running could
          // not start a pass of its own, so the run owes it one now.
          let alreadyDone = false;
          if (outcome.reason === "token" && outcome.key !== undefined) {
            const entry = this.#memo().entry(outcome.key);
            const tokenId = entry?.tokenId;
            if (entry !== undefined && entry.status === "completed") {
              alreadyDone = true;
            } else if (entry !== undefined && tokenId) {
              const registered = await this.#registerParkedToken(run, entry, true);
              early = registered.early;
              dirTask = registered.dirTask;
              // A registration that did not get through leaves the token
              // object unable to find this run, and a completion buffered
              // there is owed to it by nobody. Come back soon and register
              // again, on a ladder so an object that stays out of reach is
              // not hammered. The pass that comes back finds the wait still
              // pending and its timeout not yet due, and parks again.
              if (registered.unreachable) {
                const streak = Number(this.#meta("token_reg_streak") ?? 0) + 1;
                this.#setMeta("token_reg_streak", String(streak));
                const retryAt = this.#now() + runRetryBackoff(streak);
                if (resumeAt === undefined || retryAt < resumeAt) resumeAt = retryAt;
              }
              // From the registration on, the token object can offer this run
              // a completion, and one that landed while the calls above were
              // out is already committed. Its wake is an alarm, which the
              // timeout alarm written below would replace, leaving the run
              // parked on a finished wait until the timeout. So look again,
              // and owe the pass from here as for one that landed earlier.
              const after = this.#memo().entry(outcome.key);
              if (after?.status === "completed") alreadyDone = true;
            }
          }
          // If a completion already arrived (buffered token, fast child, or
          // completed batch), apply it immediately while we still hold our
          // queue slot so we loop straight into the next pass without a
          // redundant alarm, index write, release, and re-acquire round-trip.
          if (early !== undefined) {
            const [applied] = await Promise.all([
              this.#applyEarly(early),
              dirTask !== undefined ? dirTask() : undefined,
            ]);
            if (applied) alreadyDone = true;
          }
          if (alreadyDone) {
            return true;
          }
          const parkOps: Array<Promise<unknown>> = [];
          if (resumeAt !== undefined) {
            // Memo stores virtual time; alarms are real time.
            const realAt = Math.max(Date.now() + 1, resumeAt - this.#clockOffset);
            parkOps.push(this.#setAlarm(realAt));
          }
          if (dirTask !== undefined) parkOps.push(dirTask());
          parkOps.push(this.#indexWrite());
          parkOps.push(this.#releaseSlot(run, resumeAt, this.#passLease(pass) ?? heldLease));
          await Promise.all(parkOps);
          return false;
        }
      }
      return false;
    }

    /**
     * Give this run's queue slot back until `resumeAt` (virtual time), for a
     * pass that ends without the run being done: a suspension, or an app pass
     * that failed and waits out its retry backoff. `lease` is the lease the
     * slot is held under, so the queue can set aside a copy of this release
     * that arrives after it let the run in again.
     *
     * The run's own alarm brings it back at `resumeAt` through `#wake`, which
     * asks for a slot again; a full queue puts it back in line at its
     * original position. A release that does not get through leaves the item
     * executing, and the lease watchdog's next dispatch finds the run again.
     *
     * `appFailure` names the app whose pass failed, for the queue's breaker
     * (see `breaker.ts`); a release without it says the pass ran.
     */
    async #releaseSlot(
      run: RunRow,
      resumeAt: number | undefined,
      lease: number | undefined,
      appFailure?: AppFailure
    ): Promise<void> {
      if (!this.#queueStub()) return;
      // From here the slot is the queue's again, and a dispatch the queue
      // sends this run is one this pass will not serve. Set before anything
      // here waits.
      if (this.#localPass) this.#passReleased = true;
      const report = this.#passReport();
      const nextChain = this.#chain + 1;
      await retryDOCall(() =>
        this.#queueStub()!.release(run.id, resumeAt, false, report, lease, nextChain, appFailure)
      ).catch((err) => {
        console.error(`[runmill] slot release for ${run.id} failed`, err);
      });
    }

    /**
     * Make a parked token reachable: register the run with the token object,
     * which is how `wait.complete(id)` finds it, and list the token in the
     * environment's directory. Returns a completion that had already arrived
     * and was buffered, which the caller applies. Called where a pass parks
     * on the token and where an app pass stays resident on it.
     */
    async #registerParkedToken(
      run: RunRow,
      entry: MemoEntry,
      deferDir = false
    ): Promise<{ early?: EarlyCompletion; unreachable?: true; dirTask?: () => Promise<void> }> {
      const who = this.#who();
      const tokenId = entry.tokenId;
      if (!tokenId) return {};
      if (isDirectoryToken(tokenId)) {
        let early: EarlyCompletion | undefined;
        let unreachable = false;
        // The wait a status write looks at for a registration to undo is on
        // the record before the token object can take one: both callers, a
        // park and a pass that reports it waits, wrote it with their status
        // (`tokenWait`).
        try {
          // The wait's memo key goes with the registration, so the token
          // object can hand a buffered completion to this wait again when
          // the reply carrying it is lost.
          const registered = await retryDOCall(() => {
            const dir = this.#stubFor(tokenDOName(who.env, tokenId)) as TokenStubApi;
            return dir.registerToken({
              env: who.env,
              key: tokenId,
              runId: run.id,
              waitKey: entry.key,
              createdAt: run.createdAt,
            });
          });
          // The token object now holds a row for this wait, which is
          // undone should the wait end without the token (see
          // `#endedTokenWaits`).
          if (registered.buffered !== undefined) {
            early = {
              tokenId,
              result: registered.buffered,
              waitKey: entry.key,
              ...(registered.bufferedBy === undefined ? {} : { completedBy: registered.bufferedBy }),
            };
          }
          if (this.#meta("token_reg_streak") !== undefined) {
            this.#dropMeta("token_reg_streak");
          }
        } catch (err) {
          console.error(`[runmill] token registration "${tokenId}" failed`, err);
          unreachable = true;
        }
        // Parking is where a token becomes something a person can act on, so
        // it is where the environment's directory learns about it. A token
        // whose buffered completion just arrived is already finished and
        // leaves the listing instead of entering it.
        const dirTask = early
          ? () => this.#unregisterWaitpoint(tokenId)
          : () =>
              this.#registerWaitpoint({
                tokenId,
                runId: run.id,
                taskId: run.taskId,
                createdAt: entry.createdAt,
                timeoutAt: entry.resumeAt,
              });
        if (!deferDir) {
          await dirTask();
          return unreachable ? { unreachable: true } : { early };
        }
        return unreachable ? { unreachable: true, dirTask } : { early, dirTask };
      }
      // A child or batch that finished before this run wrote the entry left
      // its completion here (see `#keepCompletion`).
      if (isEngineWaitToken(tokenId)) {
        const kept = this.#keptCompletion(tokenId);
        if (kept !== undefined) return { early: kept };
      }
      if (tokenId.startsWith("$child:") && this.#meta("kept_evicted") !== undefined) {
        return { early: await this.#pullChildCompletion(tokenId) };
      }
      if (tokenId.startsWith("$batch:")) return { early: await this.#pullBatchCompletion(tokenId) };
      return {};
    }

    /** Hand a result to every poll parked on a memo key. Reports whether any was. */
    #resolveWaiters(key: string, result: WaitPollResult): boolean {
      const list = this.#waiters.get(key);
      if (!list || list.length === 0) return false;
      this.#waiters.delete(key);
      for (const resolve of list) resolve(result);
      return true;
    }

    /** Tell every parked poll to stop: the pass they belong to is over. */
    #detachWaiters(): void {
      for (const key of [...this.#waiters.keys()]) {
        this.#resolveWaiters(key, { state: "detach" });
      }
    }

    /**
     * A resident app pass asking whether the wait under `key` is over. Answers
     * at once for a settled entry, and otherwise holds the call until a
     * completion lands or `timeoutMs` passes, in which case the app polls
     * again. Holding the call is what lets a completion reach the pass within
     * the same second, without the app spinning.
     */
    async passAwaitWait(args: {
      pass: number;
      ticket: string;
      key: string;
      timeoutMs?: number;
    }): Promise<WaitPollResult> {
      this.#assertRole("run", "passAwaitWait");
      this.#ensure();
      const run = this.#checkTicket(args.pass, args.ticket);
      // The poll is its own request and can arrive ahead of the frame that
      // records the wait, which is still in the pass's response stream. An
      // entry this object has not seen yet is held like a pending one; the
      // frame lands in the meantime, and a completion or the timeout answers.
      const entry = this.#memo().entry(args.key);
      if (entry?.status === "completed") {
        return {
          state: "completed",
          result: entry.result === undefined ? undefined : await this.#resolve(entry.result),
        };
      }
      if (entry?.status === "failed") {
        return {
          state: "failed",
          error: entry.error ?? { name: "WaitpointTimeoutError", message: "waitpoint timed out" },
        };
      }
      if (isTerminalStatus(run.status)) return { state: "detach" };
      const timeoutMs = Math.min(Math.max(args.timeoutMs ?? 25_000, 1_000), 25_000);
      return new Promise<WaitPollResult>((resolve) => {
        const list = this.#waiters.get(args.key) ?? [];
        const settle = (result: WaitPollResult) => {
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          const current = this.#waiters.get(args.key);
          if (current) {
            const at = current.indexOf(settle);
            if (at >= 0) current.splice(at, 1);
          }
          resolve({ state: "pending" });
        }, timeoutMs);
        list.push(settle);
        this.#waiters.set(args.key, list);
        this.#gauge("waiters", this.#waiters.size);
      });
    }

    // App-hosted passes
    //
    // A task an app serves runs each pass as one HTTP request from this
    // object to the app's route. The app streams frames back, and every frame
    // lands in the same tables a pass run here writes, so nothing downstream
    // can tell the two apart. What follows is the session bookkeeping around
    // that request: dispatch, liveness, loss, and the ticket the app presents
    // when it needs an answer from this object.

    /**
     * Where an app-hosted task lives, from the environment's app registry.
     * Undefined for a task no app serves and for a lookup that failed; a
     * caller that must tell those apart uses `#findAppTask`.
     */
    async #resolveAppTask(taskId: string): Promise<AppTaskRoute | undefined> {
      const found = await this.#findAppTask(taskId);
      return typeof found === "string" ? undefined : found;
    }

    /**
     * The app serving a task, `"missing"` when the registry says none does,
     * or `"unknown"` when the registry could not be read. A failed read is
     * not evidence that the task is gone, and the pending-version paths treat
     * it that way.
     */
    async #findAppTask(taskId: string): Promise<AppTaskRoute | "missing" | "unknown"> {
      const who = this.#who();
      try {
        const route = await retryDOCall(() =>
          (this.#stubFor(appsDOName(who.env)) as AppsStubApi).resolveAppTask({
            env: who.env,
            taskId,
          })
        );
        return route ?? "missing";
      } catch (err) {
        console.error(`[runmill] run ${who.key}: app registry lookup for "${taskId}" failed`, err);
        return "unknown";
      }
    }

    #sessionRow(pass?: number): SessionRow | undefined {
      const rows =
        pass === undefined
          ? this.#read("run_session", `SELECT * FROM run_session ORDER BY pass DESC LIMIT 1`)
          : this.#read("run_session", `SELECT * FROM run_session WHERE pass = ?`, pass);
      const r = rows[0] as Record<string, unknown> | undefined;
      return r === undefined ? undefined : sessionFromRow(r);
    }

    #sessionRows(): SessionRow[] {
      return this.#read("run_session", `SELECT * FROM run_session ORDER BY pass`).map((r) => sessionFromRow(r as Record<string, unknown>));
    }

    /** The public view of the latest session, for snapshots. */
    #sessionInfo(): RunSessionInfo | undefined {
      const s = this.#sessionRow();
      if (!s) return undefined;
      const { ticket: _ticket, ...info } = s;
      return info;
    }

    #markSession(
      pass: number,
      patch: { state: RunSessionState; endedAt?: number; error?: string }
    ): void {
      // Whatever the pass was polling for, the pass is over.
      this.#detachWaiters();
      const before = this.#sessionRow(pass);
      // Only a live session moves to a terminal state, so a late abort cannot
      // overwrite the loss the watchdog already recorded.
      if (before) this.#sql.exec(
        `UPDATE run_session SET state = ?, ended_at = COALESCE(?, ended_at), error = COALESCE(?, error)
           WHERE pass = ? AND state IN ('dispatching', 'queued', 'attached')`,
        patch.state,
        patch.endedAt ?? null,
        patch.error ?? null,
        pass
      );
      // A pass the pool placed or is holding gives its place back.
      if (before && isLiveSessionState(before.state) && before.appUrl.startsWith(CONNECT_URL_PREFIX)) {
        const who = this.#who();
        this.ctx.waitUntil(
          retryDOCall(() =>
            (this.#stubFor(poolDOName(who.env)) as PoolStubApi).poolRelease({ env: who.env, runId: who.key as RunId })
          ).catch((err) => console.warn(`[runmill] pool release for ${who.key} failed`, err))
        );
      }
    }

    /**
     * The session a new pass must not duplicate: one still dispatching or
     * attached and heard from inside the grace. One past the grace is lost,
     * and is recorded as such here so the caller may replace it.
     */
    #activeSession(): SessionRow | undefined {
      const s = this.#sessionRow();
      if (!s || !isLiveSessionState(s.state)) return undefined;
      const now = this.#now();
      if (s.lastSeenAt + this.#sessionGrace(s) > now) return s;
      this.#passAbort?.abort();
      this.#passAbort = undefined;
      this.#markSession(s.pass, {
        state: "lost",
        endedAt: now,
        error: `no frames from the app for ${Math.round((now - s.lastSeenAt) / 1000)}s`,
      });
      return undefined;
    }

    /**
     * How long a session may go silent. A pass waiting at the pool for a
     * runner is silent by nature, so it gets a long leash and re-asks the
     * pool when it runs out, which costs one call and changes nothing.
     */
    #sessionGrace(s: SessionRow): number {
      return scaledMs(s.state === "queued" ? sessionGraceMs * 20 : sessionGraceMs);
    }

    /**
     * Dispatch one pass to the app that serves this run's task. Reports
     * whether the request was served, as `#replayPass` does.
     *
     * A live session turns a second pass away. Unlike a local pass, it has
     * not given its slot back while it is live: an app pass parks only by
     * sending its outcome, and the session is marked ended before that
     * outcome is settled and the release goes out. So a queue dispatch that
     * reaches a live session is one the session serves, and only a wake asks
     * for a pass after it. A dispatch that arrives while an ended session's
     * release is still out finds no live session and opens a pass of its
     * own, which is the rewake `#replayPass` keeps for a local pass.
     *
     * A run whose latest pass failed waits out its retry backoff parked, with
     * its slot given back (see `#sessionFailed`). A queue dispatch that finds
     * it before the retry is due means that release did not land, and the
     * item is still executing: the lease watchdog re-dispatched it, or the
     * lost-dispatch sweep resumed it. Opening a pass for it would retry the
     * app once per lease instead of on the backoff, so the release is sent
     * again, under this dispatch's lease, marked as the same failure sent
     * again so the queue's breaker does not count it twice. A requested pass
     * (a wake) is not held back: it comes through `acquire`, which the
     * breaker gates.
     */
    async #remotePass(
      run: RunRow,
      route: AppTaskRoute,
      requested: boolean,
      lease?: number
    ): Promise<boolean> {
      if (this.#activeSession()) {
        if (requested) this.#rewakeRequested = true;
        else if (lease !== undefined) this.#raisePassLease(lease);
        this.#noteDispatch(lease);
        return true;
      }
      if (!requested && lease !== undefined) {
        const retryAt = this.#sessionRetryAt();
        if (retryAt !== undefined) {
          // Not awaited: the queue waits on nothing from it, so its call is
          // not held open across the release.
          const app = this.#sessionRow()?.app ?? route.app;
          this.ctx.waitUntil(this.#releaseSlot(run, retryAt, lease, { app, again: true }));
          return true;
        }
      }
      const who = this.#who();
      // An app's task is stamped here, on the write that opens its first
      // pass, with the manifest's `dataRole`: the stricter of it and the floor
      // the run was created with (a replay's source stamp). The `admin` it was
      // created with stood in until now. Later passes only ever raise it.
      const manifestRole = isRole(route.task.dataRole) ? route.task.dataRole : (opts.dataRole ?? DEFAULT_DATA_ROLE);
      const pending = run.info.data_role_pending;
      const stamp =
        pending !== undefined
          ? stricterRole(isRole(pending) ? pending : undefined, manifestRole)!
          : stricterRole(isRole(run.info.data_role) ? run.info.data_role : undefined, manifestRole)!;
      const { pass, attempt } = this.#openPass(run, lease, undefined, stamp);
      const ticket = newTicket();
      const now = this.#now();
      this.#need("run_session");
      this.#sql.exec(
        `INSERT INTO run_session (pass, attempt, ticket, app, app_url, state, dispatched_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?)`,
        pass,
        attempt,
        ticket,
        route.app,
        route.url,
        now,
        now
      );
      if (route.url.startsWith(CONNECT_URL_PREFIX)) {
        // The app's runners dial in. Ask the pool for one; the runner then
        // opens an executor socket to this object and the pass runs over it.
        await this.#poolDispatch(run, pass, ticket);
        this.#sessionAlarmAt = undefined;
        await this.#armSessionWatchdog(now);
        return true;
      }
      const begin = await this.#buildBegin(run, this.#sessionRow(pass)!);
      const abort = new AbortController();
      this.#passAbort = abort;
      // The request is not awaited: it lasts as long as the pass, and the
      // caller is the queue's dispatch or this object's own alarm, neither of
      // which should wait on a task body. `waitUntil` keeps this object alive
      // for the duration, which is what holding the request costs.
      this.ctx.waitUntil(this.#drivePass(run, route, pass, attempt, begin, abort));
      this.#sessionAlarmAt = undefined;
      await this.#armSessionWatchdog(now);
      return true;
    }

    /** Everything a pass needs, read from this object's storage. */
    async #buildBegin(run: RunRow, session: SessionRow): Promise<PassBegin> {
      const who = this.#who();
      const initialMetadata: Record<string, string> = {};
      for (const raw of this.#read("run_metadata", `SELECT key, value FROM run_metadata ORDER BY key`)) {
        const r = raw as Record<string, unknown>;
        initialMetadata[String(r.key)] = String(r.value);
      }
      return {
        version: 1,
        runId: run.id,
        pass: session.pass,
        attempt: session.attempt,
        ticket: session.ticket,
        taskId: run.taskId,
        payload: await this.#resolve(run.payload),
        memo: (await this.#replayMemo()).all(),
        runAttempts: run.runAttempts,
        runInfo: this.#runInfo(run, who),
        initialMetadata,
        now: this.#now(),
      };
    }

    /**
     * Ask the environment's pool for a connected runner. One with room takes
     * the pass now; otherwise the pass waits at the pool, and the session says
     * so, until capacity frees or a runner connects.
     */
    async #poolDispatch(run: RunRow, pass: number, ticket: string): Promise<void> {
      const who = this.#who();
      let result: PoolAssignment;
      try {
        result = await retryDOCall(() =>
          (this.#stubFor(poolDOName(who.env)) as PoolStubApi).poolAssign({
            env: who.env,
            runId: run.id,
            pass,
            ticket,
            taskId: run.taskId,
            app: this.#sessionRow(pass)!.app,
          })
        );
      } catch (err) {
        await this.#sessionFailed(pass, `the runner pool could not be reached: ${err instanceof Error ? err.message : err}`);
        return;
      }
      if (result.assigned) {
        this.#sql.exec(`UPDATE run_session SET instance = ? WHERE pass = ?`, result.instance, pass);
        return;
      }
      this.#sql.exec(
        `UPDATE run_session SET state = 'queued', error = ? WHERE pass = ? AND state = 'dispatching'`,
        result.reason,
        pass
      );
    }

    /**
     * The pool reports that the runner holding this pass disconnected.
     * `keepAttached` is a control socket the pool closed because its grant
     * expired: a pass already running over its own executor socket goes on,
     * and only one the runner had not yet taken is given up.
     */
    async runnerGone(args: { pass: number; instance: string; keepAttached?: boolean }): Promise<void> {
      this.#assertRole("run", "runnerGone");
      this.#ensure();
      const session = this.#sessionRow(args.pass);
      if (!session || session.instance !== args.instance) return;
      if (args.keepAttached === true && session.state === "attached") return;
      await this.#sessionFailed(args.pass, `runner ${args.instance} disconnected`);
    }

    /** Make the pass request and apply every frame the app streams back. */
    async #drivePass(
      run: RunRow,
      route: AppTaskRoute,
      pass: number,
      attempt: number,
      begin: PassBegin,
      abort: AbortController
    ): Promise<void> {
      const who = this.#who();
      const body = JSON.stringify(begin);
      // A keyless production engine has no secret to sign with: the pass
      // fails with the configuration error rather than going out signed with
      // the open-mode placeholder, which any app would accept.
      let secret: string;
      try {
        secret = protocolSecret(this.env as Record<string, unknown>, {
          open: who.env !== "production",
          envKey: opts.envKey,
        });
      } catch (err) {
        if (this.#passAbort === abort) this.#passAbort = undefined;
        await this.#sessionFailed(pass, err instanceof Error ? err.message : String(err));
        return;
      }
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: FRAME_CONTENT_TYPE,
        [HEADERS.signature]: await signPayload(secret, body),
        [HEADERS.run]: run.id,
        [HEADERS.pass]: String(pass),
        [HEADERS.env]: who.env,
      };
      if (route.bypass) headers[VERCEL_BYPASS_HEADER] = route.bypass;
      let outcomeSeen = false;
      try {
        // No redirect is followed: the pass, its signature, the bypass header
        // and the ticket go to the registered URL only, which registration
        // checked, never to wherever an answer points.
        const res = await appFetch(route.url, { method: "POST", headers, body, signal: abort.signal, redirect: "manual" });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          await this.#sessionFailed(pass, `the app answered a pass with a redirect (${res.status}), which is not followed`);
          return;
        }
        if (!res.ok || !res.body) {
          const text = res.body ? (await res.text().catch(() => "")).slice(0, 300) : "";
          await this.#sessionFailed(pass, `the app answered ${res.status}${text ? `: ${text}` : ""}`);
          return;
        }
        for await (const frame of readFrames(res.body)) {
          const session = this.#sessionRow(pass);
          if (!session || !isLiveSessionState(session.state)) break;
          if (await this.#applyFrame(run, pass, attempt, frame)) {
            outcomeSeen = true;
            break;
          }
        }
        if (!outcomeSeen) {
          try {
            await res.body.cancel();
          } catch {
            // Already closed by the app, which is the case being handled.
          }
          await this.#sessionFailed(pass, "the app closed the pass without reporting an outcome");
        }
      } catch (err) {
        if (abort.signal.aborted) {
          this.#markSession(pass, { state: "ended", endedAt: this.#now() });
          return;
        }
        await this.#sessionFailed(pass, err instanceof Error ? err.message : String(err));
      } finally {
        if (this.#passAbort === abort) this.#passAbort = undefined;
      }
    }

    /**
     * Record that a pass request did not produce an outcome and arm the retry.
     * A session that had attached is `lost`; one that never did is `failed`.
     *
     * The run waits out the backoff (15 s, 60 s, then 5 min once it has
     * climbed) parked, with its slot given back, as a step retry delay does:
     * a slot is held only while task code runs, and an app that is down runs
     * none. The alarm armed here brings the run back through `#wake`, which
     * asks for a slot again and waits at its original position when the
     * queue is full. Parked, the item is out of the lease watchdog's reach, so
     * nothing retries the app sooner than the backoff.
     *
     * The release names the app, so the queue's breaker can count the
     * failure: once runs of two different passes fail, the queue holds the
     * app's other runs and probes it on a backoff of its own instead of
     * starting them one after another into the same failure (see
     * `breaker.ts`).
     *
     * Only the run's current pass counts and releases. A pass that a newer
     * one replaced, or one whose failure lands while a local pass holds the
     * slot, has nothing of the run's to give back.
     *
     * The release is not awaited. A failure can be found inside a queue's
     * own call (a start whose pool assignment failed), which waits on
     * nothing from it; the alarm armed first is the run's way back either
     * way.
     */
    async #sessionFailed(pass: number, error: string): Promise<void> {
      const session = this.#sessionRow(pass);
      if (!session || !isLiveSessionState(session.state)) return;
      const state: RunSessionState = session.state === "attached" ? "lost" : "failed";
      const endedAt = this.#now();
      this.#markSession(pass, { state, endedAt, error });
      console.warn(`[runmill] run ${this.#who().key}: app pass ${pass} ${state}: ${error}`);
      if (this.#sessionRow()?.pass !== pass || this.#localPass) return;
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) return;
      const failures = Number(this.#meta("session_failures") ?? 0) + 1;
      this.#setMeta("session_failures", String(failures));
      const retryAt = endedAt + runRetryBackoff(failures);
      this.#setMeta("session_retry_at", `${pass}:${retryAt}`);
      await this.#armAlarmAt(retryAt - this.#clockOffset);
      this.ctx.waitUntil(this.#releaseSlot(run, retryAt, this.#passLease(pass), { app: session.app }));
    }

    /**
     * When the retry `#sessionFailed` armed for the latest pass is due, in
     * virtual time, or undefined when no retry is pending: the latest pass is
     * live, it ended some other way (a silent pass the watchdog replaces at
     * once), or its retry time has passed. Stored with the pass it is for,
     * not derived from the failure count: a later pass's end, however that
     * pass ended, never reads as the retry of an earlier one.
     */
    #sessionRetryAt(): number | undefined {
      const session = this.#sessionRow();
      if (!session || (session.state !== "failed" && session.state !== "lost")) return undefined;
      const stored = this.#meta("session_retry_at");
      if (stored === undefined) return undefined;
      const [forPass, at] = stored.split(":");
      if (Number(forPass) !== session.pass) return undefined;
      const retryAt = Number(at);
      return retryAt > this.#now() ? retryAt : undefined;
    }

    /**
     * The app has served a pass that made progress: a step, or its outcome.
     * Only then does the failure count start over. Dropped at `hello`, an app
     * that attaches and then dies retried every 200 ms forever, since each
     * pass started the ladder again.
     *
     * After failed passes, a step also tells the queue the app is serving
     * again (`renew` with the app's name), which closes the breaker that held
     * its other runs while this one was the probe. An outcome needs no call
     * of its own: the release or finish it settles into says as much.
     */
    #appProgressed(run: RunRow, pass: number, signal: boolean): void {
      // Once a pass: its later steps have nothing to add.
      if (this.#progressedPass === pass) return;
      this.#progressedPass = pass;
      if (this.#meta("session_failures") === undefined) return;
      this.#dropMeta("session_failures", "session_retry_at");
      if (!signal || !this.#queueStub()) return;
      const app = this.#sessionRow(pass)?.app;
      if (app === undefined) return;
      this.ctx.waitUntil(
        retryDOCall(() => this.#queueStub()!.renew(run.id, app)).catch((err) => {
          console.warn(`[runmill] telling the queue ${run.id}'s app is back failed`, err);
        })
      );
    }

    /**
     * Apply one frame from the app. Returns true when it was the outcome,
     * which ends the pass.
     */
    async #applyFrame(run: RunRow, pass: number, attempt: number, frame: PassFrame): Promise<boolean> {
      const now = this.#now();
      this.#sql.exec(`UPDATE run_session SET last_seen_at = ? WHERE pass = ?`, now, pass);
      await this.#armSessionWatchdog(now);
      this.#renewLease(run);
      switch (frame.t) {
        case "hello":
          this.#sql.exec(
            `UPDATE run_session SET state = 'attached', attached_at = COALESCE(attached_at, ?),
               deployment_id = COALESCE(?, deployment_id), region = COALESCE(?, region),
               instance = COALESCE(?, instance)
             WHERE pass = ? AND state IN ('dispatching', 'queued')`,
            now,
            frame.deploymentId ?? null,
            frame.region ?? null,
            frame.instance ?? null,
            pass
          );
          // The failure count stays until the pass makes progress (see
          // `#appProgressed`): an app that attaches and dies is still down.
          // The body runs in the app, so the code it runs is the app's
          // deployment, not this Worker. The first frame is where the app
          // says which one; a pass that never sends it never ran any code.
          this.#recordPassVersion(
            pass,
            appCodeVersion(this.#sessionRow(pass)?.app ?? "app", frame.deploymentId)
          );
          return false;
        case "step": {
          this.#appProgressed(run, pass, true);
          // An app's errors are cut as this engine cuts its own (see `boundError`).
          const entry: MemoEntry = { ...frame.entry };
          if (entry.error !== undefined) entry.error = boundError(entry.error);
          // The app's view of an entry can be older than this object's: a
          // completion that landed while the pass ran settled the entry here
          // before the app reached the wait and reported it pending. The
          // settled row stays; the app learns of it when it polls or parks.
          if (entry.status === "pending") {
            const current = this.#memo().status(entry.key);
            if (current !== undefined && current !== "pending") return false;
          }
          if (entry.result !== undefined) {
            try {
              entry.result = await this.#spill("step", run.id, entry.result);
            } catch (err) {
              // A result the engine cannot store fails the run, as it does for
              // a pass run here. The app is told by the request closing.
              this.#passAbort?.abort();
              await this.#passHere(pass, async () => {
                this.#markSession(pass, { state: "ended", endedAt: now });
                await this.#settlePass(
                  run,
                  attempt,
                  {
                    type: "failed",
                    error: serializeError(err),
                    aborted: false,
                    runAttempts: run.runAttempts,
                  },
                  pass
                );
              });
              return true;
            }
          }
          this.#memo(this.#appSpans(pass, attempt, frame.at)).put(entry);
          return false;
        }
        case "span":
          this.#spanLog().event(
            this.#appSpans(pass, attempt),
            frame.span.error === undefined ? frame.span : { ...frame.span, error: boundError(frame.span.error) }
          );
          return false;
        case "log":
          this.#logSink(pass, frame.level, frame.message, frame.data);
          return false;
        case "metadata":
          this.#metadataSink(frame.op, frame.key, frame.value);
          return false;
        case "stream":
          this.#streamSink(frame.stream, frame.index, frame.data);
          return false;
        case "stream-end":
          this.#streamEnd(frame.stream, frame.count);
          return false;
        case "heartbeat":
          return false;
        case "waiting": {
          // The pass is staying alive inside a wait. The run reads as waiting,
          // and a token it waits on is registered now, the way a parked pass
          // registers it, so a completion can find this run.
          const entry = this.#memo().entry(frame.key);
          const onToken = entry !== undefined && entry.status === "pending" && entry.kind === "token";
          // The status and a wait on a directory token go on the record in
          // one write, ahead of the registration that lets the token object
          // hold a row for the wait (see `#endedTokenWaits`).
          this.#update({
            status: "waiting",
            ...(onToken && entry.tokenId !== undefined && isDirectoryToken(entry.tokenId)
              ? { tokenWait: { key: entry.key, tokenId: entry.tokenId } }
              : {}),
          });
          if (onToken) {
            // A registration that fails here is retried when the pass leaves
            // the wait: it parks, and the park registers again (see
            // `#settlePass`). A resident wait lasts seconds at most.
            const { early } = await this.#registerParkedToken(run, entry);
            if (early) {
              await this.#applyEarly(early);
              this.#resolveWaiters(entry.key, { state: "completed", result: early.result });
            }
          }
          await this.#indexWrite();
          return false;
        }
        case "resumed":
          this.#update({ status: "running" });
          await this.#indexWrite();
          return false;
        case "outcome": {
          this.#appProgressed(run, pass, false);
          const rewake = await this.#passHere(pass, async () => {
            this.#markSession(pass, { state: "ended", endedAt: now });
            // A failure and a body retry both carry the app's error.
            const outcome =
              frame.outcome.type === "failed" ||
              (frame.outcome.type === "suspended" && frame.outcome.error !== undefined)
                ? { ...frame.outcome, error: withoutDetail(boundError(frame.outcome.error!)) }
                : frame.outcome;
            return this.#settlePass(run, attempt, outcome, pass);
          });
          await this.#afterPass(rewake);
          return true;
        }
        default:
          return false;
      }
    }

    /**
     * Keep the queue's lease on this run fresh while an app pass runs, so the
     * lease watchdog does not re-kick a run that is simply taking its time.
     * Renewed at a third of the lease, which is often enough to stay well
     * ahead of it and rare enough to cost nothing.
     */
    #renewLease(run: RunRow): void {
      const now = this.#now();
      const lease = scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
      if (now - this.#leaseRenewedAt < lease / 3) return;
      this.#leaseRenewedAt = now;
      const queue = this.#queueStub();
      if (!queue) return;
      this.ctx.waitUntil(
        retryDOCall(() => this.#queueStub()!.renew(run.id)).catch((err) => {
          console.warn(`[runmill] lease renewal for ${run.id} failed`, err);
        })
      );
    }

    /**
     * Arm the alarm that notices a silent session. Re-armed at most once per
     * half grace, so a busy stream does not write the alarm on every frame.
     */
    async #armSessionWatchdog(nowVirtual: number): Promise<void> {
      const due = nowVirtual + scaledMs(sessionGraceMs);
      if (this.#sessionAlarmAt !== undefined && due < this.#sessionAlarmAt + scaledMs(sessionGraceMs) / 2) return;
      this.#sessionAlarmAt = due;
      await this.#armAlarmAt(due - this.#clockOffset);
    }

    /**
     * Alarm-side check of the live session. Returns true when the alarm was
     * for a session that is still healthy, in which case there is nothing
     * else for the run's alarm to do. A session past its grace is marked lost
     * and the caller goes on to start another pass.
     */
    async #sessionWatchdog(): Promise<boolean> {
      const session = this.#sessionRow();
      if (!session) return false;
      if (!isLiveSessionState(session.state)) return this.#holdForSessionRetry();
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) return false;
      const now = this.#now();
      if (session.lastSeenAt + this.#sessionGrace(session) > now) {
        this.#sessionAlarmAt = undefined;
        await this.#armSessionWatchdog(session.lastSeenAt);
        return true;
      }
      this.#passAbort?.abort();
      this.#passAbort = undefined;
      this.#markSession(session.pass, {
        state: "lost",
        endedAt: now,
        error: `no frames from the app for ${Math.round((now - session.lastSeenAt) / 1000)}s`,
      });
      console.warn(`[runmill] run ${run.id}: app pass ${session.pass} lost; dispatching again`);
      return false;
    }

    /**
     * An alarm that comes before the retry `#sessionFailed` armed for the
     * latest pass. The watchdog `#remotePass` armed for that pass is still
     * set, and once the backoff passes `sessionGraceMs` it is the sooner of
     * the two, so waking on it started the next pass a grace apart however
     * often the app had failed, forever. The alarm goes back to the retry's
     * time instead. A run settled meanwhile has nothing to retry.
     */
    async #holdForSessionRetry(): Promise<boolean> {
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) return false;
      const retryAt = this.#sessionRetryAt();
      if (retryAt === undefined) return false;
      await this.#armAlarmAt(retryAt - this.#clockOffset);
      return true;
    }

    /** The run behind a live pass ticket, or a refusal the app can act on. */
    #checkTicket(pass: number, ticket: string): RunRow {
      return this.#checkPass(pass, ticket).run;
    }

    /** `#checkTicket`, with the pass's session row it read. */
    #checkPass(pass: number, ticket: string): { run: RunRow; session: SessionRow } {
      const session = this.#sessionRow(pass);
      if (!session || !fixedTimeEqual(session.ticket, ticket) || !isLiveSessionState(session.state)) {
        throw new EngineError(
          `stale pass ticket: pass ${pass} is not the run's live session. Stop this pass; the engine has started another.`
        );
      }
      const run = this.#loadRun();
      if (!run || isTerminalStatus(run.status)) {
        throw new EngineError("stale pass ticket: the run is no longer executing");
      }
      this.#sql.exec(`UPDATE run_session SET last_seen_at = ? WHERE pass = ?`, this.#now(), pass);
      return { run, session };
    }

    /** `triggerAndWait` from an app pass: enqueue the children it minted. */
    async passSpawnChildren(args: {
      pass: number;
      ticket: string;
      items: Array<{ childRunId: RunId; taskId: string; payload: string }>;
    }): Promise<void> {
      this.#assertRole("run", "passSpawnChildren");
      this.#ensure();
      const run = this.#checkTicket(args.pass, args.ticket);
      await this.#spawnChildren(run, args.items);
    }

    /**
     * A `once` step's start from an app pass, which runs the callback only
     * after this answers: the answer leaves once the write is committed. The
     * entry also reaches this object in no frame (see `FrameMemoStore`).
     *
     * A compare-and-set, since one pass can be running on two runners (a
     * `serve` POST delivered twice, or a `connect` runner whose assignment
     * reply was lost and retried): the start is taken only for the attempt
     * after the one stored, on a step that is pending with no start of its
     * own, or for a new step. The same start again (same attempt, start time
     * and start id, as the route's own retry of this call sends) is answered
     * as taken, without writing. The start id is what tells two runners of
     * one pass apart: each computes its clock from the same `begin.now`, so
     * their start times can match to the millisecond. Anything else is
     * refused with `step start refused`, which the app takes as "do not run
     * the callback" and ends its pass on.
     */
    async passStartStep(args: { pass: number; ticket: string; entry: MemoEntry }): Promise<void> {
      this.#assertRole("run", "passStartStep");
      this.#ensure();
      const { session } = this.#checkPass(args.pass, args.ticket);
      const entry = args.entry;
      if (!isStepStart(entry)) {
        throw new EngineError("passStartStep takes a pending step entry with its start");
      }
      const memo = this.#memo(this.#appSpans(args.pass, session.attempt));
      const current = memo.entry(entry.key);
      const pending = current?.kind === "step" && current.status === "pending";
      const same =
        pending &&
        current.attempts === entry.attempts &&
        current.startedAt === entry.startedAt &&
        current.startId === entry.startId;
      if (!same) {
        const next =
          current === undefined || (pending && current.startedAt === undefined && current.attempts === entry.attempts - 1);
        if (!next) {
          throw new EngineError(
            `step start refused: step "${entry.id}" attempt ${entry.attempts} is not the next attempt of what this run ` +
              `holds (${current.kind === "step" ? "" : `a ${current.kind}, `}${current.status}, attempt ${current.attempts}` +
              `${current.startedAt === undefined ? "" : ", started"}). Do not run the callback.`
          );
        }
        memo.put({ ...entry, result: undefined, error: entry.error === undefined ? undefined : boundError(entry.error) });
      }
      await this.ctx.storage.sync();
    }

    /** `batchTriggerAndWait` and `batchTrigger` from an app pass. */
    async passCreateBatch(args: {
      pass: number;
      ticket: string;
      batchId: BatchId;
      members: BatchMemberSpec[];
      waitToken?: string;
    }): Promise<void> {
      this.#assertRole("run", "passCreateBatch");
      this.#ensure();
      const run = this.#checkTicket(args.pass, args.ticket);
      await this.#createBatch(run, {
        batchId: args.batchId,
        members: args.members,
        waitToken: args.waitToken,
      });
    }

    /** One page of a settled batch's outcomes, read from an app pass. */
    async passBatchOutcomes(args: {
      pass: number;
      ticket: string;
      batchId: BatchId;
      cursor?: number;
      limit?: number;
    }): Promise<BatchOutcomePageRaw> {
      this.#assertRole("run", "passBatchOutcomes");
      this.#ensure();
      this.#checkTicket(args.pass, args.ticket);
      return this.#readBatchOutcomes(args.batchId, { cursor: args.cursor, limit: args.limit });
    }

    // Runner pool methods
    //
    // Runners that dial in hold a control socket here. The pool knows what
    // each one serves and how many passes it has, places a pass on the least
    // loaded runner with room, and keeps the passes nobody had room for until
    // capacity frees or a runner connects.

    #poolInstances(): Array<RunnerInstance & { key: string }> {
      // A row whose socket is gone belongs to a runner that died while this
      // object was away. Drop it, and its assignments with it. So does a row
      // keyed the way the pool keyed runners before it keyed them by app.
      const live = new Set<string>();
      for (const ws of this.ctx.getWebSockets("runner")) {
        const attachment = ws.deserializeAttachment() as RunnerAttachment | null;
        // A socket whose grant expired is closed, not offered anything.
        if (attachment?.instance && !this.#runnerExpired(ws, attachment)) live.add(attachment.instance);
      }
      const rows = this.#sql.exec(`SELECT * FROM pool_instance`).toArray() as Array<Record<string, unknown>>;
      const instances: Array<RunnerInstance & { key: string }> = [];
      const now = this.#now();
      for (const r of rows) {
        const key = String(r.instance);
        const named = runnerOfKey(key);
        if (named === undefined || !live.has(key) || Number(r.last_seen_at) + scaledMs(RUNNER_SILENCE_MS) < now) {
          this.#forgetRunner(key);
          continue;
        }
        const inFlight = Number(
          this.#sql.exec(`SELECT COUNT(*) AS n FROM pool_assignment WHERE instance = ?`, key).toArray()[0]?.n ?? 0
        );
        instances.push({
          key,
          instance: named.instance,
          app: named.app,
          capacity: Number(r.capacity),
          inFlight,
          tasks: JSON.parse(String(r.tasks)) as string[],
          sdk: r.sdk === null ? undefined : String(r.sdk),
          connectedAt: Number(r.connected_at),
        });
      }
      return instances;
    }

    /** Drop a runner (by its key) and everything it held. Its runs learn through their watchdogs. */
    #forgetRunner(key: string): void {
      this.#sql.exec(`DELETE FROM pool_instance WHERE instance = ?`, key);
      this.#sql.exec(`DELETE FROM pool_assignment WHERE instance = ?`, key);
      const socket = this.#runnerSocket(key);
      if (socket) this.#closeSocket(socket, 1011, "forgotten");
    }

    #runnerSocket(key: string): WebSocket | undefined {
      return this.ctx.getWebSockets("runner").find((ws) => {
        const attachment = ws.deserializeAttachment() as RunnerAttachment | null;
        return attachment?.instance === key;
      });
    }

    /**
     * Whether a runner's control socket is past the expiry of the credential
     * it was opened with, in which case it is closed with
     * `SOCKET_REAUTH_CODE` and its row dropped. The runner reconnects, which
     * mints a fresh grant with its key, so a revoked key's runners are
     * disconnected within a grant's lifetime. Passes it is running keep
     * their executor sockets; one it was handed and had not taken yet goes
     * back to its run. Real time, as the handler stamps it.
     */
    #runnerExpired(ws: WebSocket, attachment: RunnerAttachment): boolean {
      if (attachment.until === undefined || attachment.until > Date.now()) return false;
      const key = attachment.instance;
      // Detached first, so the close that follows finds nothing left to report.
      if (key !== undefined) ws.serializeAttachment({ ...attachment, instance: undefined } satisfies RunnerAttachment);
      this.#closeSocket(ws, SOCKET_REAUTH_CODE, "authenticate again");
      if (key !== undefined) {
        const held = this.#sql
          .exec(`SELECT run_id, pass FROM pool_assignment WHERE instance = ?`, key)
          .toArray() as Array<{ run_id: string; pass: number }>;
        // The passes it runs are no longer counted against the runner that
        // reconnects: it may be offered up to its capacity again while they
        // finish, once a grant's lifetime (a day). The runner takes what it
        // is offered, so that is a brief overshoot of its capacity, never a
        // pass lost or run twice; counting them would need the run objects'
        // executor sockets, which the pool doesn't see.
        this.#sql.exec(`DELETE FROM pool_assignment WHERE instance = ?`, key);
        this.#sql.exec(`DELETE FROM pool_instance WHERE instance = ?`, key);
        this.#tellRunsRunnerGone(key, held, { keepAttached: true });
      }
      return true;
    }

    /** Tell the runs a runner held that it is gone. */
    #tellRunsRunnerGone(
      key: string,
      held: Array<{ run_id: string; pass: number }>,
      opts: { keepAttached?: boolean } = {}
    ): void {
      const who = this.#who();
      const instance = runnerOfKey(key)?.instance ?? key;
      for (const row of held) {
        this.ctx.waitUntil(
          retryDOCall(() =>
            (this.#stubFor(runDOName(who.env, String(row.run_id) as RunId)) as RunnerGoneStubApi).runnerGone({
              pass: Number(row.pass),
              instance,
              ...(opts.keepAttached === true ? { keepAttached: true } : {}),
            })
          ).catch(() => {})
        );
      }
    }

    /**
     * Place a pass on a runner of `app`, the app that serves the task, or
     * record it as waiting. A runner of another app that lists the task is
     * never offered it.
     */
    #place(
      runId: RunId,
      pass: number,
      ticket: string,
      taskId: string,
      app: string,
      instances: Array<RunnerInstance & { key: string }>
    ): PoolAssignment {
      const who = this.#who();
      const able = instances.filter((i) => i.app === app && i.tasks.includes(taskId));
      if (able.length === 0) {
        return { assigned: false, queued: true, reason: `no connected runner of app "${app}" serves task "${taskId}"` };
      }
      const room = able
        .filter((i) => i.inFlight < i.capacity)
        .sort((a, b) => a.inFlight / a.capacity - b.inFlight / b.capacity || a.inFlight - b.inFlight);
      const message: PoolMessage = { t: "assign", runId, pass, ticket, taskId, env: who.env };
      for (const pick of room) {
        const socket = this.#runnerSocket(pick.key);
        if (socket === undefined) {
          this.#forgetRunner(pick.key);
          continue;
        }
        // Checked again before every offer: the grant may have expired since
        // the instances were read.
        if (this.#runnerExpired(socket, socket.deserializeAttachment() as RunnerAttachment)) continue;
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // The socket died between the look and the send. Forget the runner
          // and give the pass to the next one.
          this.#forgetRunner(pick.key);
          continue;
        }
        this.#sql.exec(
          `INSERT INTO pool_assignment (run_id, instance, pass, assigned_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET instance = excluded.instance, pass = excluded.pass, assigned_at = excluded.assigned_at`,
          runId,
          pick.key,
          pass,
          this.#now()
        );
        pick.inFlight += 1;
        return { assigned: true, instance: pick.instance };
      }
      return {
        assigned: false,
        queued: true,
        reason: `every runner serving task "${taskId}" is at capacity`,
      };
    }

    /** A run asking for a runner to take one pass. */
    async poolAssign(args: {
      env: string;
      runId: RunId;
      pass: number;
      ticket: string;
      taskId: string;
      app: string;
    }): Promise<PoolAssignment> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "pool", key: "hub" });
      this.#assertRole("pool", "poolAssign");
      if (typeof args.app !== "string" || args.app === "") throw new EngineError("poolAssign needs the task's app");
      // A run asking again replaces whatever it asked for before.
      this.#sql.exec(`DELETE FROM pool_waiting WHERE run_id = ?`, args.runId);
      this.#sql.exec(`DELETE FROM pool_assignment WHERE run_id = ?`, args.runId);
      const result = this.#place(args.runId, args.pass, args.ticket, args.taskId, args.app, this.#poolInstances());
      if (!result.assigned) {
        this.#sql.exec(
          `INSERT INTO pool_waiting (run_id, pass, ticket, task_id, queued_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET pass = excluded.pass, ticket = excluded.ticket, task_id = excluded.task_id, queued_at = excluded.queued_at`,
          args.runId,
          args.pass,
          args.ticket,
          // The task's app rides with its id (see `waitingTaskKey`).
          waitingTaskKey(args.app, args.taskId),
          this.#now()
        );
      }
      return result;
    }

    /** A pass ended, however it ended. Its place goes to whoever waits. */
    async poolRelease(args: { env: string; runId: RunId }): Promise<void> {
      // A pool that never held a pass has none to release.
      if (!this.#hasStorage()) return;
      this.#adopt({ env: args.env, role: "pool", key: "hub" });
      this.#assertRole("pool", "poolRelease");
      this.#sql.exec(`DELETE FROM pool_assignment WHERE run_id = ?`, args.runId);
      this.#sql.exec(`DELETE FROM pool_waiting WHERE run_id = ?`, args.runId);
      this.#dispatchWaiting();
    }

    async listRunners(args: { env: string }): Promise<RunnerInstance[]> {
      // An environment that never used this answers from no storage, and is
      // not created by being asked.
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "pool", key: "hub" });
      this.#assertRole("pool", "listRunners");
      return this.#poolInstances().map(({ key: _key, ...instance }) => instance);
    }

    /** Hand waiting passes to runners with room, oldest first. */
    #dispatchWaiting(): void {
      const instances = this.#poolInstances();
      const waiting = this.#sql
        .exec(`SELECT * FROM pool_waiting ORDER BY queued_at, run_id`)
        .toArray() as Array<Record<string, unknown>>;
      for (const w of waiting) {
        // `task_id` holds the task's app and id (`runnerKey`). A row from
        // before passes waited by app names no app: it is dropped, and its
        // run's session watchdog asks again.
        const task = waitingTaskOf(String(w.task_id));
        if (task === undefined) {
          this.#sql.exec(`DELETE FROM pool_waiting WHERE run_id = ?`, String(w.run_id));
          continue;
        }
        const result = this.#place(
          String(w.run_id) as RunId,
          Number(w.pass),
          String(w.ticket),
          task.taskId,
          task.app,
          instances
        );
        if (result.assigned) this.#sql.exec(`DELETE FROM pool_waiting WHERE run_id = ?`, String(w.run_id));
      }
    }

    async #poolMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
      if (this.#who().role !== "pool") return;
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      let parsed: RunnerMessage;
      try {
        parsed = JSON.parse(text) as RunnerMessage;
      } catch {
        return;
      }
      const attachment = ws.deserializeAttachment() as RunnerAttachment | null;
      // Checked on every message: runners send a heartbeat every 15 seconds.
      if (attachment !== null && this.#runnerExpired(ws, attachment)) return;
      if (parsed.t === "heartbeat") {
        if (attachment?.instance) {
          this.#sql.exec(
            `UPDATE pool_instance SET last_seen_at = ? WHERE instance = ?`,
            this.#now(),
            attachment.instance
          );
        }
        return;
      }
      if (parsed.t !== "register") return;
      if (!parsed.instance || !parsed.app || !Array.isArray(parsed.tasks)) {
        const error: PoolMessage = { t: "error", message: "register needs an instance, an app, and tasks" };
        ws.send(JSON.stringify(error));
        return;
      }
      // The socket was authorized for one app, and registers as that app
      // only: a runner can't take another app's passes by naming it.
      if (attachment?.app === undefined || parsed.app !== attachment.app) {
        const error: PoolMessage = {
          t: "error",
          message: `this connection is authorized for app "${attachment?.app ?? ""}", not "${parsed.app}"`,
        };
        try {
          ws.send(JSON.stringify(error));
        } catch {
          // Closed already.
        }
        this.#closeSocket(ws, 1008, "registered as another app");
        return;
      }
      const capacity = Math.max(1, Math.floor(Number(parsed.capacity) || 1));
      const key = runnerKey(attachment.app, parsed.instance);
      // A reconnecting runner with the same instance id replaces its old row
      // and drops whatever the old socket was assigned: those passes died
      // with the old process, and their runs are finding that out. Runners
      // are keyed by app, so only a runner of the same app replaces one.
      const previous = this.#runnerSocket(key);
      if (previous && previous !== ws) this.#closeSocket(previous, 1000, "replaced by a new connection");
      ws.serializeAttachment({ ...attachment, instance: key } satisfies RunnerAttachment);
      this.#sql.exec(
        `INSERT INTO pool_instance (instance, app, capacity, tasks, sdk, connected_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance) DO UPDATE SET app = excluded.app, capacity = excluded.capacity, tasks = excluded.tasks, sdk = excluded.sdk, connected_at = excluded.connected_at, last_seen_at = excluded.last_seen_at`,
        key,
        attachment.app,
        capacity,
        JSON.stringify(parsed.tasks),
        parsed.sdk ?? null,
        this.#now(),
        this.#now()
      );
      this.#sql.exec(`DELETE FROM pool_assignment WHERE instance = ?`, key);
      const registered: PoolMessage = { t: "registered", instance: parsed.instance };
      ws.send(JSON.stringify(registered));
      this.#dispatchWaiting();
    }

    /** A runner's control socket closed. Its passes are lost; tell their runs. */
    async #runnerClosed(key: string | undefined): Promise<void> {
      if (this.#who().role !== "pool" || !key) return;
      // Another socket may already carry this runner's key: a reconnect that
      // registered before the old socket's close arrived.
      if (this.#runnerSocket(key)) return;
      const held = this.#sql
        .exec(`SELECT run_id, pass FROM pool_assignment WHERE instance = ?`, key)
        .toArray() as Array<{ run_id: string; pass: number }>;
      this.#sql.exec(`DELETE FROM pool_assignment WHERE instance = ?`, key);
      this.#sql.exec(`DELETE FROM pool_instance WHERE instance = ?`, key);
      this.#tellRunsRunnerGone(key, held);
      this.#dispatchWaiting();
    }

    // Sign-in hub methods. The handler generates every secret and sends only
    // its SHA-256, and passes its own clock as `now`, so the hub decides
    // expiry by the same clock the handler does.

    /**
     * Create rows in one write: the outputs of one login. `end` is the hash of
     * a session the login replaces, which is deleted in the same write.
     *
     * What the login stood on is checked in the same write, so a row is never
     * created for something revoked a moment before, however long the
     * handler's cache still held it: each row's group must still hold (an
     * admin key's group needs the key unrevoked, a Cloudflare login's needs
     * the bootstrap open), and `parent`, the hash of the CLI session that
     * authorized the login, must still be a live CLI session. Otherwise
     * nothing is written: `revoked` for a key, `closed` for the bootstrap,
     * `ended` for the parent.
     *
     * `close`, when given, closes the Cloudflare-login bootstrap in the same
     * write, as the first admin an identity provider (`jwt` or Cloudflare
     * Access) signs in does, and deletes every Cloudflare session with it.
     * `hashes` lists what that deleted, so the caller's cache can forget them.
     *
     * A retry of a call that already committed changes nothing: a row whose
     * hash exists keeps its id, which is returned again. Each hash is of a
     * secret the handler just generated, so a hash that exists is this call's.
     */
    async authCreate(args: {
      env: string;
      now: number;
      rows: AuthRowInput[];
      end?: string;
      parent?: string;
      close?: { by: string; reason: "jwt" | "access" };
    }): Promise<{ ids: string[]; hashes?: string[]; closed?: true } | { refused: "revoked" | "closed" | "ended" }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authCreate");
      const result = this.#tx((): { ids: string[]; hashes?: string[]; closed?: true } | { refused: "revoked" | "closed" | "ended" } => {
        const done = args.rows.map((row) => this.#authRow(row.hash)?.id);
        if (args.rows.length > 0 && done.every((id) => id !== undefined)) return { ids: done as string[] };
        // The group first, so a closed bootstrap answers as closed, though
        // closing it ended the parent session too.
        for (const row of args.rows) {
          if (!this.#groupHolds(row.group, args.now)) {
            return { refused: row.group === CLOUDFLARE_SESSION_GROUP ? "closed" : "revoked" };
          }
        }
        if (args.parent !== undefined && !this.#liveSession(args.parent, args.now, "cli")) return { refused: "ended" };
        if (args.end !== undefined) this.#sql.exec(`DELETE FROM auth_session WHERE hash = ?`, args.end);
        const closed =
          args.close === undefined
            ? undefined
            : this.#closeBootstrap(args.now, args.close.by, args.close.reason === "access" ? "access" : "jwt");
        const ids = args.rows.map((row) => this.#authRow(row.hash)?.id ?? this.#insertAuthRow(row, args.now));
        this.#tieLinks(args.rows, args.parent);
        return closed === undefined
          ? { ids }
          : { ids, hashes: closed.hashes, ...(closed.closed ? { closed: true as const } : {}) };
      });
      if ("ids" in result) await this.#armAuthPrune();
      return result;
    }

    /**
     * Spend a sign-in link and create the browser session it signs in as, in
     * one write, so a link signs in once. Undefined when the link is unknown,
     * spent or expired, or when its basis is not one of `bases`, the bases
     * the handler accepts now (a link minted before the env key rotated):
     * such a link is spent, and nothing else changes. `end` is the hash of a
     * session the new one replaces.
     *
     * The session lasts until `session.expiresAt`, or the link's
     * `sessionUntil` when that is sooner.
     *
     * A retry of a call that already committed returns the session it
     * created: the session's hash is of a secret the handler just generated.
     */
    async authExchange(args: {
      env: string;
      now: number;
      link: string;
      bases: string[];
      session: Omit<AuthRowInput, "kind" | "principal" | "group" | "basis" | "sessionUntil">;
      end?: string;
    }): Promise<AuthRecord | undefined> {
      if (!this.#hasStorage()) return undefined;
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authExchange");
      const created = this.#tx(() => {
        const done = this.#authRow(args.session.hash);
        if (done !== undefined) return done.kind === "browser" ? done : undefined;
        const link = this.#authRow(args.link);
        this.#sql.exec(`DELETE FROM auth_session WHERE hash = ? AND kind = 'link'`, args.link);
        if (link === undefined || link.kind !== "link" || link.expiresAt <= args.now) return undefined;
        if (!args.bases.includes(link.basis)) return undefined;
        // A link of a key revoked, or of a bootstrap closed, since it was
        // made, or of a CLI session ended since.
        if (!this.#groupHolds(link.group, args.now)) return undefined;
        const parent = this.#read("auth_link", `SELECT parent FROM auth_link WHERE hash = ?`, args.link)[0];
        if (parent !== undefined) {
          this.#sql.exec(`DELETE FROM auth_link WHERE hash = ?`, args.link);
          if (!this.#liveSession(String(parent.parent), args.now, "cli")) return undefined;
        }
        if (args.end !== undefined) this.#sql.exec(`DELETE FROM auth_session WHERE hash = ?`, args.end);
        const expiresAt = Math.min(args.session.expiresAt, link.sessionUntil ?? Infinity);
        this.#insertAuthRow(
          {
            ...args.session,
            expiresAt,
            kind: "browser",
            principal: link.principal,
            group: link.group,
            basis: link.basis,
          },
          args.now
        );
        return this.#authRow(args.session.hash);
      });
      if (created !== undefined) await this.#armAuthPrune();
      return created === undefined ? undefined : publicAuthRecord(created);
    }

    /**
     * The session stored under `hash`, or undefined when there is none or it
     * has expired. A sign-in link is never a session. Moves `lastSeenAt`, and
     * a CLI session's idle deadline with it, when it is more than
     * `AUTH_TOUCH_MS` old.
     */
    async authLookup(args: { env: string; now: number; hash: string }): Promise<AuthRecord | undefined> {
      if (!this.#hasStorage()) return undefined;
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authLookup");
      const row = this.#authRow(args.hash);
      if (row === undefined || row.kind === "link") return undefined;
      // Expired, or standing on a key revoked or a bootstrap closed since:
      // revoking and closing delete such rows, and this catches any made
      // in between.
      if (
        row.expiresAt <= args.now ||
        (row.idleUntil !== undefined && row.idleUntil <= args.now) ||
        !this.#groupHolds(row.group, args.now)
      ) {
        this.#sql.exec(`DELETE FROM auth_session WHERE hash = ?`, args.hash);
        return undefined;
      }
      if (args.now - row.lastSeenAt <= AUTH_TOUCH_MS) return publicAuthRecord(row);
      this.#sql.exec(
        `UPDATE auth_session SET last_seen_at = ?, idle_until = CASE WHEN idle_ms IS NULL THEN NULL ELSE ? + idle_ms END
         WHERE hash = ?`,
        args.now,
        args.now,
        args.hash
      );
      const touched = this.#authRow(args.hash);
      return touched === undefined ? undefined : publicAuthRecord(touched);
    }

    /**
     * Delete sessions: the one under `hash`, the one with public id `id`, or
     * every session and sign-in link of `group`. `principal`, when given, limits the delete to
     * rows signed in as that principal id, for someone ending their own.
     * Returns the hashes deleted, so the caller's cache can forget them.
     */
    async authRevoke(args: {
      env: string;
      hash?: string;
      id?: string;
      group?: string;
      principal?: string;
    }): Promise<{ hashes: string[] }> {
      if (!this.#hasStorage()) return { hashes: [] };
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authRevoke");
      const [column, value] =
        args.hash !== undefined ? ["hash", args.hash] : args.id !== undefined ? ["id", args.id] : ["grp", args.group];
      if (value === undefined) return { hashes: [] };
      // A group revoke ("sign out everywhere") also voids the group's unspent
      // sign-in links, which would otherwise still turn into sessions.
      const kinds = column === "grp" ? "" : ` AND kind != 'link'`;
      const rows = this.#sql
        .exec(`SELECT hash, principal FROM auth_session WHERE ${column} = ?${kinds}`, value)
        .toArray()
        .filter((r) => args.principal === undefined || principalIdOf(String(r.principal)) === args.principal)
        .map((r) => String(r.hash));
      this.#tx(() => {
        for (const hash of rows) this.#sql.exec(`DELETE FROM auth_session WHERE hash = ?`, hash);
      });
      return { hashes: rows };
    }

    /**
     * Live sessions, newest first, without their hashes; sign-in links are not
     * listed. A session whose key expired or was revoked is not live: it is
     * deleted here, as a lookup deletes it, so lifting the key's expiry later
     * doesn't bring it back.
     */
    async authList(args: { env: string; now: number; principal?: string }): Promise<AuthRecord[]> {
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authList");
      const rows = this.#sql
        .exec(
          `SELECT * FROM auth_session WHERE kind != 'link' AND expires_at > ?
             AND (idle_until IS NULL OR idle_until > ?) ORDER BY created_at DESC, id`,
          args.now,
          args.now
        )
        .toArray();
      const live: AuthRecord[] = [];
      const holds = new Map<string, boolean>();
      for (const raw of rows) {
        const record = authRecordOf(raw);
        let ok = holds.get(record.group);
        if (ok === undefined) holds.set(record.group, (ok = this.#groupHolds(record.group, args.now)));
        if (!ok) {
          this.#sql.exec(`DELETE FROM auth_session WHERE hash = ?`, String(raw.hash));
          continue;
        }
        if (args.principal === undefined || principalIdOf(record.principal) === args.principal) live.push(record);
      }
      return live;
    }

    /**
     * Whether the Cloudflare-login bootstrap is closed. The handler caches a
     * closed answer for the isolate's life, since nothing reopens it.
     */
    async authBootstrap(args: { env: string }): Promise<AuthBootstrap> {
      if (!this.#hasStorage()) return { closed: false };
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authBootstrap");
      return this.#bootstrapState();
    }

    /**
     * Close the Cloudflare-login bootstrap by hand, and delete every session
     * and sign-in link a Cloudflare login began, in one write. `closed` is
     * whether this call closed it; a bootstrap closed already stays as it was
     * and its sessions are gone already. Returns the hashes deleted, so the
     * caller's cache can forget them.
     */
    async authCloseBootstrap(args: {
      env: string;
      now: number;
      by: string;
      /**
       * `authorize` or `jwt` when the first admin the host app's `authorize`,
       * or a `jwt` issuer, signed in closes it; by hand otherwise.
       */
      reason?: "closed" | "authorize" | "jwt";
    }): Promise<{ closed: boolean; hashes: string[] }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authCloseBootstrap");
      const reason: AuthClosureReason = args.reason === "authorize" || args.reason === "jwt" ? args.reason : "closed";
      return this.#tx(() => this.#closeBootstrap(args.now, args.by, reason));
    }

    /**
     * Sign in with a Cloudflare proof: spend the verifier's hash and create
     * the login's rows (a sign-in link and a CLI session), in one write, so a
     * verifier signs in once. Refused, with nothing written, when the
     * bootstrap is closed or the verifier is spent. The hash stays spent until
     * `spentUntil`, past the time any entry for it could be accepted.
     *
     * A retry of a call that already committed returns the ids it created:
     * each row's hash is of a secret the handler just generated.
     */
    async authCloudflareLogin(args: {
      env: string;
      now: number;
      verifier: string;
      spentUntil: number;
      rows: AuthRowInput[];
    }): Promise<{ ids: string[] } | { refused: "closed" | "spent" }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authCloudflareLogin");
      const result = this.#tx((): { ids: string[] } | { refused: "closed" | "spent" } => {
        const done = args.rows.map((row) => this.#authRow(row.hash)?.id);
        if (args.rows.length > 0 && done.every((id) => id !== undefined)) return { ids: done as string[] };
        if (this.#bootstrapState().closed) return { refused: "closed" };
        const spent = this.#read("auth_spent", `SELECT hash FROM auth_spent WHERE hash = ?`, args.verifier);
        if (spent.length > 0) return { refused: "spent" };
        this.#need("auth_spent");
        this.#sql.exec(`INSERT INTO auth_spent (hash, until) VALUES (?, ?)`, args.verifier, args.spentUntil);
        const ids = args.rows.map((row) => this.#insertAuthRow(row, args.now));
        this.#tieLinks(args.rows);
        return { ids };
      });
      if ("ids" in result) await this.#armAuthPrune();
      return result;
    }

    /**
     * Create a key: its role, its app grants and its expiry. Creating an
     * admin key closes the Cloudflare-login bootstrap and deletes every
     * session a Cloudflare login began, in the same write; `closed` says
     * whether this call closed it, and `hashes` are the sessions it deleted.
     * A key below admin closes nothing: it isn't a way back in for the owner.
     * The handler checks the rules for grants (at least `operator`; none on
     * an admin, which holds every grant); the hub checks them again.
     *
     * A retry of a call that already committed returns the key it created:
     * the hash is of a key the handler just generated.
     */
    async authKeyCreate(args: {
      env: string;
      now: number;
      key: AuthKeyInput;
      caller?: { group?: string; session?: string };
    }): Promise<{ key: AuthKeyRecord; closed: boolean; hashes: string[] } | { refused: "revoked" | "closed" | "ended" }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authKeyCreate");
      let created = false;
      const result = this.#tx((): { key: AuthKeyRecord; closed: boolean; hashes: string[] } | { refused: "revoked" | "closed" | "ended" } => {
        const existing = this.#keyRow(args.key.hash);
        if (existing !== undefined) return { key: this.#keyRecord(existing), closed: false, hashes: [] };
        if (!isRole(args.key.role)) throw new EngineError(`a key's role must be viewer, operator or admin`);
        if (args.key.apps !== undefined && (args.key.role === "viewer" || args.key.role === "admin")) {
          throw new EngineError(
            args.key.role === "admin" ? "an admin key holds every app grant" : "a key with app grants needs at least operator"
          );
        }
        // Who is creating it must still stand, as for any login: the handler
        // may hold a revoked key or an ended session in its cache. Checked
        // before this key closes the bootstrap, so a live Cloudflare session
        // still creates the first key.
        const refused = this.#callerRefused(args.caller, args.now);
        if (refused !== undefined) return { refused };
        this.#need("auth_key");
        const id = `k_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        this.#sql.exec(
          `INSERT INTO auth_key (hash, id, name, role, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          args.key.hash,
          id,
          args.key.name,
          args.key.role,
          args.key.createdBy,
          args.now
        );
        if (args.key.apps !== undefined || args.key.expiresAt !== undefined) {
          this.#need("auth_key_scope");
          this.#sql.exec(
            `INSERT INTO auth_key_scope (hash, apps, expires_at, last_used_at) VALUES (?, ?, ?, NULL)`,
            args.key.hash,
            args.key.apps === undefined ? null : JSON.stringify(args.key.apps),
            args.key.expiresAt ?? null
          );
        }
        const closure =
          args.key.role === "admin"
            ? this.#closeBootstrap(args.now, args.key.createdBy, "admin-key")
            : { closed: false, hashes: [] };
        created = true;
        return { key: this.#keyRecord(this.#keyRow(args.key.hash)!), ...closure };
      });
      // A retried create that finds its key stored raises nothing again.
      if (created && "key" in result) this.#raiseKeyCreated(args.env, result.key);
      return result;
    }

    /** Raise `auth.key-created` on the alert hub, when a rule names it. Never the key itself. */
    #raiseKeyCreated(env: string, key: AuthKeyRecord): void {
      if (!alertRules.some((r) => r.on === "auth.key-created")) return;
      let createdBy: string | undefined;
      try {
        const by = JSON.parse(key.createdBy) as { id?: unknown; name?: unknown };
        createdBy = typeof by.name === "string" ? by.name : typeof by.id === "string" ? by.id : undefined;
      } catch {
        createdBy = undefined;
      }
      const event: AlertEvent = {
        type: "auth.key-created",
        keyId: key.id,
        name: key.name,
        role: key.role,
        ...(createdBy === undefined ? {} : { createdBy }),
        at: Date.now(),
      };
      this.ctx.waitUntil(
        retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(env)) as AlertStubApi;
          return hub.notifyAlert({ env, event });
        }).catch((err) => console.error(`[runmill] auth.key-created alert failed`, err))
      );
    }

    /**
     * The key stored under `hash`, or undefined when there is none, it is
     * revoked, or it expired by `now`. Moves `lastUsedAt` when it is more
     * than `KEY_TOUCH_MS` old, so a key in use costs a write an hour at most.
     * `now` is the handler's clock; an older handler that sends none gets the
     * hub's.
     */
    async authKeyLookup(args: { env: string; hash: string; now?: number }): Promise<AuthKeyRecord | undefined> {
      if (!this.#hasStorage()) return undefined;
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authKeyLookup");
      const now = args.now ?? Date.now();
      const row = this.#keyRow(args.hash);
      if (row === undefined || row.revoked_at !== null) return undefined;
      const key = this.#keyRecord(row);
      if (key.expiresAt !== undefined && key.expiresAt <= now) return undefined;
      if (key.lastUsedAt !== undefined && now - key.lastUsedAt <= KEY_TOUCH_MS) return key;
      this.#need("auth_key_scope");
      this.#sql.exec(
        `INSERT INTO auth_key_scope (hash, apps, expires_at, last_used_at) VALUES (?, NULL, NULL, ?)
         ON CONFLICT(hash) DO UPDATE SET last_used_at = excluded.last_used_at`,
        args.hash,
        now
      );
      return { ...key, lastUsedAt: now };
    }

    /**
     * Keys that are not revoked, newest first, without their hashes. An
     * expired key is listed, with its `expiresAt`, until it is revoked: a
     * rotation shows the old key beside the new one.
     */
    async authKeyList(args: { env: string }): Promise<AuthKeyRecord[]> {
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authKeyList");
      return this.#read(
        "auth_key",
        `SELECT * FROM auth_key WHERE revoked_at IS NULL ORDER BY created_at DESC, id`
      ).map((row) => this.#keyRecord(row));
    }

    /**
     * Rename a key, or change its expiry (`null` for none): what a rotation
     * does to the old key. A key past its new expiry stops working, and its
     * sessions end at their next lookup. `hash` is the key's, so the caller's
     * cache can forget it. Undefined for a key that doesn't exist or is
     * revoked.
     */
    async authKeyUpdate(args: {
      env: string;
      now: number;
      id: string;
      patch: AuthKeyPatch;
      caller?: { group?: string; session?: string };
    }): Promise<{ key: AuthKeyRecord; hash: string } | { refused: "revoked" | "closed" | "ended" } | undefined> {
      if (!this.#hasStorage()) return undefined;
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authKeyUpdate");
      return this.#tx(() => {
        const refused = this.#callerRefused(args.caller, args.now);
        if (refused !== undefined) return { refused };
        const row = this.#read("auth_key", `SELECT * FROM auth_key WHERE id = ?`, args.id)[0];
        if (row === undefined || row.revoked_at !== null) return undefined;
        const hash = String(row.hash);
        // A key that has expired already ended its sessions: they are gone
        // for good, so lifting or moving the expiry can't bring them back.
        const expiredAt = this.#keyScope(hash)?.expires_at;
        if (expiredAt !== null && expiredAt !== undefined && Number(expiredAt) <= args.now) {
          this.#sql.exec(`DELETE FROM auth_session WHERE grp = ?`, keySessionGroup(String(row.id)));
        }
        if (args.patch.name !== undefined) {
          this.#sql.exec(`UPDATE auth_key SET name = ? WHERE hash = ?`, args.patch.name, hash);
        }
        if (args.patch.expiresAt !== undefined) {
          this.#need("auth_key_scope");
          this.#sql.exec(
            `INSERT INTO auth_key_scope (hash, apps, expires_at, last_used_at) VALUES (?, NULL, ?, NULL)
             ON CONFLICT(hash) DO UPDATE SET expires_at = excluded.expires_at`,
            hash,
            args.patch.expiresAt
          );
        }
        return { key: this.#keyRecord(this.#keyRow(hash)!), hash };
      });
    }

    /**
     * Revoke the key with public id `id`, and delete every session and
     * sign-in link that began with it, in one write. `hash` is the revoked
     * key's, and `hashes` the sessions', so the caller's caches can forget
     * them. `revoked` is false only when there is no such key: revoking a key
     * revoked already (a retry of a call that committed) answers as the first
     * call did, with its hash, so the caller still forgets it.
     */
    async authKeyRevoke(args: {
      env: string;
      now: number;
      id: string;
      by: string;
      caller?: { group?: string; session?: string };
    }): Promise<{ revoked: boolean; hash?: string; hashes: string[] } | { refused: "revoked" | "closed" | "ended" }> {
      if (!this.#hasStorage()) return { revoked: false, hashes: [] };
      this.#adopt({ env: args.env, role: "auth", key: "hub" });
      this.#assertRole("auth", "authKeyRevoke");
      return this.#tx(() => {
        const refused = this.#callerRefused(args.caller, args.now);
        if (refused !== undefined) return { refused };
        const row = this.#read("auth_key", `SELECT * FROM auth_key WHERE id = ?`, args.id)[0];
        if (row === undefined) return { revoked: false, hashes: [] };
        if (row.revoked_at === null) {
          this.#sql.exec(`UPDATE auth_key SET revoked_at = ?, revoked_by = ? WHERE id = ?`, args.now, args.by, args.id);
        }
        const group = keySessionGroup(args.id);
        const hashes = this.#sql
          .exec(`SELECT hash FROM auth_session WHERE grp = ?`, group)
          .toArray()
          .map((r) => String(r.hash));
        this.#sql.exec(`DELETE FROM auth_session WHERE grp = ?`, group);
        return { revoked: true, hash: String(row.hash), hashes };
      });
    }

    /**
     * Why the caller of a key write no longer stands, checked inside its
     * write: the handler may hold a revoked or expired key, or an ended
     * session, in its cache for up to a minute. Undefined when it stands.
     */
    #callerRefused(caller: { group?: string; session?: string } | undefined, now: number): "revoked" | "closed" | "ended" | undefined {
      if (caller?.group !== undefined && !this.#groupHolds(caller.group, now)) {
        return caller.group === CLOUDFLARE_SESSION_GROUP ? "closed" : "revoked";
      }
      if (caller?.session !== undefined && !this.#liveSession(caller.session, now)) return "ended";
      return undefined;
    }

    #bootstrapState(): AuthBootstrap {
      const row = this.#read("auth_bootstrap", `SELECT * FROM auth_bootstrap WHERE id = 1`)[0];
      if (row === undefined) return { closed: false };
      return {
        closed: true,
        closedAt: Number(row.closed_at),
        closedBy: String(row.closed_by),
        reason: String(row.reason) as AuthClosureReason,
      };
    }

    /**
     * Write the bootstrap's closure if there is none, and delete every row a
     * Cloudflare login began. Runs inside the caller's transaction.
     */
    #closeBootstrap(now: number, by: string, reason: AuthClosureReason): { closed: boolean; hashes: string[] } {
      if (this.#bootstrapState().closed) return { closed: false, hashes: [] };
      this.#need("auth_bootstrap");
      this.#sql.exec(
        `INSERT INTO auth_bootstrap (id, closed_at, closed_by, reason) VALUES (1, ?, ?, ?)`,
        now,
        by,
        reason
      );
      const hashes = this.#sql
        .exec(`SELECT hash FROM auth_session WHERE grp = ?`, CLOUDFLARE_SESSION_GROUP)
        .toArray()
        .map((r) => String(r.hash));
      this.#sql.exec(`DELETE FROM auth_session WHERE grp = ?`, CLOUDFLARE_SESSION_GROUP);
      return { closed: true, hashes };
    }

    /**
     * Whether what a session group stands on still holds at `now`: a key's
     * group (`key:<id>`) needs the key, unrevoked and unexpired; a Cloudflare
     * login's needs the bootstrap open. Every other group (the env key's) is
     * the handler's to recheck.
     */
    #groupHolds(group: string, now: number): boolean {
      if (group === CLOUDFLARE_SESSION_GROUP) return !this.#bootstrapState().closed;
      if (!group.startsWith(KEY_SESSION_GROUP_PREFIX)) return true;
      const id = group.slice(KEY_SESSION_GROUP_PREFIX.length);
      const key = this.#read("auth_key", `SELECT hash, revoked_at FROM auth_key WHERE id = ?`, id)[0];
      if (key === undefined || key.revoked_at !== null) return false;
      const expires = this.#keyScope(String(key.hash))?.expires_at;
      return expires === null || expires === undefined || Number(expires) > now;
    }

    /** A key's `auth_key_scope` row, when it has one. */
    #keyScope(hash: string): Record<string, SqlStorageValue> | undefined {
      return this.#read("auth_key_scope", `SELECT * FROM auth_key_scope WHERE hash = ?`, hash)[0];
    }

    /** A key's record, with its scope. */
    #keyRecord(row: Record<string, SqlStorageValue>): AuthKeyRecord {
      return authKeyOf(row, this.#keyScope(String(row.hash)));
    }

    /**
     * Whether `hash` is a session (of `kind`, when given) that is live at
     * `now`, and still stands on what it began with. A link is never one.
     */
    /**
     * Tie each sign-in link among `rows` to the CLI session it stands on, so
     * the link stops working once that session ends (`runmill logout`, or
     * an admin ending it): the CLI session that minted it, `parent`, or the
     * one the same login created beside it.
     */
    #tieLinks(rows: AuthRowInput[], parent?: string): void {
      const links = rows.filter((row) => row.kind === "link");
      const on = parent ?? rows.find((row) => row.kind === "cli")?.hash;
      if (on === undefined || links.length === 0) return;
      this.#need("auth_link");
      for (const link of links) {
        this.#sql.exec(`INSERT OR REPLACE INTO auth_link (hash, parent) VALUES (?, ?)`, link.hash, on);
      }
    }

    #liveSession(hash: string, now: number, kind?: "browser" | "cli"): boolean {
      const row = this.#authRow(hash);
      return (
        row !== undefined &&
        row.kind !== "link" &&
        (kind === undefined || row.kind === kind) &&
        row.expiresAt > now &&
        (row.idleUntil === undefined || row.idleUntil > now) &&
        this.#groupHolds(row.group, now)
      );
    }

    #keyRow(hash: string): Record<string, SqlStorageValue> | undefined {
      return this.#read("auth_key", `SELECT * FROM auth_key WHERE hash = ?`, hash)[0];
    }

    #insertAuthRow(row: AuthRowInput, now: number): string {
      const id = `s_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
      this.#sql.exec(
        `INSERT INTO auth_session
           (hash, id, kind, principal, grp, basis, created_at, last_seen_at, expires_at, idle_ms, idle_until,
            session_until, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.hash,
        id,
        row.kind,
        row.principal,
        row.group,
        row.basis,
        now,
        now,
        row.expiresAt,
        row.idleMs ?? null,
        row.idleMs === undefined ? null : now + row.idleMs,
        row.sessionUntil ?? null,
        row.userAgent ?? null
      );
      return id;
    }

    /** A row with what only the hub reads of it: its hash and a link's ceiling. Never returned as is. */
    #authRow(hash: string): (AuthRecord & { hash: string; sessionUntil?: number }) | undefined {
      const raw = this.#sql.exec(`SELECT * FROM auth_session WHERE hash = ?`, hash).toArray()[0];
      if (raw === undefined) return undefined;
      const until = raw.session_until;
      return { ...authRecordOf(raw), hash, ...(until === null || until === undefined ? {} : { sessionUntil: Number(until) }) };
    }

    /** Arm the prune alarm, keeping one that is already set sooner. */
    async #armAuthPrune(): Promise<void> {
      await this.#armAlarmAt(Date.now() + scaledMs(AUTH_PRUNE_MS));
    }

    /** Delete expired rows, and come back while any are left. */
    async #authAlarm(): Promise<void> {
      if (!this.#hasStorage()) return;
      // The handler stamps rows by its own clock, which is real time.
      const now = Date.now();
      this.#sql.exec(
        `DELETE FROM auth_session WHERE expires_at <= ? OR (idle_until IS NOT NULL AND idle_until <= ?)`,
        now,
        now
      );
      if (this.#has("auth_spent")) this.#sql.exec(`DELETE FROM auth_spent WHERE until <= ?`, now);
      // A link's parent row outlives nothing: it goes with the link.
      if (this.#has("auth_link")) {
        this.#sql.exec(`DELETE FROM auth_link WHERE hash NOT IN (SELECT hash FROM auth_session)`);
      }
      const left =
        Number(this.#sql.exec(`SELECT COUNT(*) AS n FROM auth_session`).toArray()[0]?.n ?? 0) +
        Number(this.#read("auth_spent", `SELECT COUNT(*) AS n FROM auth_spent`)[0]?.n ?? 0);
      if (left > 0) await this.#setAlarm(Date.now() + scaledMs(AUTH_PRUNE_MS));
    }

    // Audit log methods. The handler appends an entry after the action it
    // records succeeds, and lists them for `GET /api/audit`. Nothing updates
    // an entry, and nothing deletes one but the age prune (design §8.3).

    /**
     * Append entries, in order. Each gets the next `seq` and an `at` no
     * earlier than the entry before it, so the oldest rows are always the
     * lowest seqs and the prune only ever removes a prefix. At `maxEntries`
     * the log stops accepting entries instead of evicting any: those that
     * don't fit are refused (`full`), the caller writes them to the Worker's
     * log, and the first refusal raises `audit.full`. `retentionMs` is the
     * deployment's `audit.retention`, which the prune alarm reads.
     */
    async auditAppend(args: {
      env: string;
      entries: AuditEntryInput[];
      retentionMs: number;
      maxEntries: number;
    }): Promise<AuditAppendResult> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "audit", key: "hub" });
      this.#assertRole("audit", "auditAppend");
      const entries = args.entries.slice(0, AUDIT_APPEND_MAX);
      if (entries.length === 0) return { seqs: [] };
      const cap = Math.max(0, Math.floor(args.maxEntries));
      let raise: number | undefined;
      const result = this.#tx((): AuditAppendResult => {
        const low = this.#sql.exec(`SELECT seq FROM audit_entry ORDER BY seq LIMIT 1`).toArray()[0];
        const high = this.#sql.exec(`SELECT seq, at FROM audit_entry ORDER BY seq DESC LIMIT 1`).toArray()[0];
        // An empty log continues after the last seq the prune removed, so
        // a seq is never handed out twice.
        const lastSeq = high === undefined ? Number(this.#meta("audit_seq_floor") ?? 0) : Number(high.seq);
        let lastAt = high === undefined ? 0 : Number(high.at);
        const held = low === undefined ? 0 : lastSeq - Number(low.seq) + 1;
        let room = Math.max(0, cap - held);
        let nextSeq = lastSeq;
        const seqs: number[] = [];
        let refused = false;
        for (const { fold, ...entry } of entries) {
          const target = `${entry.target.kind}:${entry.target.id}`;
          // A machine's repeat folds into its entry from this hour: one row
          // rewritten, its indexes untouched, and nothing added to the count.
          if (fold === true) {
            const folded = this.#foldAuditEntry(entry, target);
            if (folded !== undefined) {
              seqs.push(folded);
              continue;
            }
          }
          if (room === 0) {
            refused = true;
            break;
          }
          room -= 1;
          const seq = ++nextSeq;
          lastAt = Math.max(lastAt, Math.floor(entry.at));
          this.#sql.exec(
            `INSERT INTO audit_entry (seq, at, actor, action, target, entry) VALUES (?, ?, ?, ?, ?, ?)`,
            seq,
            lastAt,
            entry.actor.id,
            entry.action,
            target,
            JSON.stringify({ ...entry, at: lastAt })
          );
          seqs.push(seq);
        }
        if (this.#meta("audit_retention_ms") !== String(args.retentionMs)) {
          this.#setMeta("audit_retention_ms", String(args.retentionMs));
        }
        const full = this.#meta("audit_full") !== undefined;
        if (!refused) {
          // Room again: the next fill raises `audit.full` again.
          if (full) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'audit_full'`);
          return { seqs };
        }
        // Refused for space. The alert goes out once each time the log
        // fills: the flag is cleared by the next append that fits.
        if (!full) {
          this.#setMeta("audit_full", String(Date.now()));
          raise = nextSeq - lastSeq + held;
        }
        return { seqs, full: true };
      });
      await this.#armAlarmAt(Date.now() + scaledMs(AUDIT_PRUNE_MS));
      if (raise !== undefined) this.#raiseAuditFull(args.env, raise, cap);
      return result;
    }

    /**
     * Fold `entry` into the newest entry of the same action, actor and
     * target from the same clock hour, among the target's last few, and
     * return its seq; undefined when there is none to fold into.
     */
    #foldAuditEntry(entry: Omit<AuditEntryInput, "fold">, target: string): number | undefined {
      const hour = Math.floor(entry.at / AUDIT_FOLD_MS);
      const rows = this.#sql
        .exec(
          `SELECT seq, at, actor, action, entry FROM audit_entry WHERE target = ? ORDER BY seq DESC LIMIT ?`,
          target,
          AUDIT_FOLD_LOOKBACK
        )
        .toArray();
      for (const row of rows) {
        if (String(row.actor) !== entry.actor.id || String(row.action) !== entry.action) continue;
        if (Math.floor(Number(row.at) / AUDIT_FOLD_MS) !== hour) continue;
        const stored = JSON.parse(String(row.entry)) as Omit<AuditEntry, "seq">;
        const next: Omit<AuditEntry, "seq"> = {
          ...stored,
          count: (stored.count ?? 1) + 1,
          last: Math.max(stored.last ?? stored.at, Math.floor(entry.at)),
          ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        };
        this.#sql.exec(`UPDATE audit_entry SET entry = ? WHERE seq = ?`, JSON.stringify(next), Number(row.seq));
        return Number(row.seq);
      }
      return undefined;
    }

    /** Raise `audit.full` on the alert hub, when a rule names it. */
    #raiseAuditFull(env: string, entries: number, cap: number): void {
      console.error(
        `[runmill] the audit log of "${env}" holds ${entries} entries, its cap of ${cap}: new entries go to the Worker's log ` +
          `until older ones age out (raise audit.maxEntries or lower audit.retention to change this)`
      );
      if (!alertRules.some((r) => r.on === "audit.full")) return;
      const event: AlertEvent = { type: "audit.full", entries, cap, at: Date.now() };
      this.ctx.waitUntil(
        retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(env)) as AlertStubApi;
          return hub.notifyAlert({ env, event });
        }).catch((err) => console.error(`[runmill] audit.full alert failed`, err))
      );
    }

    /**
     * Entries newest first, filtered by `query`. One call reads at most
     * `AUDIT_SCAN_MAX` rows, so a filter that matches little stops early and
     * answers a `next` to go on from; a page with no `next` is the last.
     */
    async auditList(args: { env: string; query: AuditQuery }): Promise<AuditPage> {
      if (!this.#hasStorage()) return { entries: [] };
      this.#adopt({ env: args.env, role: "audit", key: "hub" });
      this.#assertRole("audit", "auditList");
      const q = args.query;
      const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), AUDIT_LIST_MAX);
      const where: string[] = [];
      const params: SqlStorageValue[] = [];
      if (q.before !== undefined) {
        where.push(`seq < ?`);
        params.push(q.before);
      }
      // The target and actor filters are seeks on their indexes.
      if (q.target !== undefined) {
        where.push(`target = ?`);
        params.push(q.target);
      } else if (q.actor !== undefined) {
        where.push(`actor = ?`);
        params.push(q.actor);
      }
      const cursor = this.#sql.exec(
        `SELECT seq, at, actor, action, entry FROM audit_entry ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY seq DESC LIMIT ?`,
        ...params,
        AUDIT_SCAN_MAX
      );
      const family = q.action !== undefined && q.action.endsWith(".");
      const entries: AuditEntry[] = [];
      let scanned = 0;
      let lowest: number | undefined;
      let exhausted = true;
      for (const row of cursor) {
        scanned++;
        lowest = Number(row.seq);
        const at = Number(row.at);
        // `at` never decreases with `seq`, so everything past here is older.
        if (q.since !== undefined && at < q.since) break;
        if (q.until !== undefined && at >= q.until) continue;
        if (q.target !== undefined && q.actor !== undefined && String(row.actor) !== q.actor) continue;
        if (q.action !== undefined) {
          const action = String(row.action);
          if (family ? !action.startsWith(q.action) : action !== q.action) continue;
        }
        entries.push({ ...(JSON.parse(String(row.entry)) as AuditEntryInput), seq: lowest });
        if (entries.length === limit) {
          exhausted = false;
          break;
        }
      }
      if (exhausted && scanned === AUDIT_SCAN_MAX) exhausted = false;
      // A full page, or a scan that stopped at its budget, may have more.
      return !exhausted && lowest !== undefined ? { entries, next: lowest } : { entries };
    }

    /**
     * Delete entries older than the retention, oldest first, a batch at a
     * time, and come back while any are left. Age is the only reason an
     * entry is removed.
     */
    async #auditAlarm(): Promise<void> {
      if (!this.#hasStorage()) return;
      const retention = Number(this.#meta("audit_retention_ms") ?? AUDIT_DEFAULT_RETENTION_MS);
      const cutoff = Date.now() - (Number.isFinite(retention) ? retention : AUDIT_DEFAULT_RETENTION_MS);
      const high = this.#sql.exec(`SELECT seq FROM audit_entry ORDER BY seq DESC LIMIT 1`).toArray()[0];
      // The lowest seqs are the oldest (`auditAppend`), so this removes a
      // prefix, and the seq range stays contiguous.
      const deleted = this.#tx(() => {
        const rows = this.#sql
          .exec(
            `DELETE FROM audit_entry WHERE seq IN (SELECT seq FROM audit_entry ORDER BY seq LIMIT ?) AND at < ? RETURNING seq`,
            AUDIT_PRUNE_BATCH,
            cutoff
          )
          .toArray().length;
        if (rows > 0 && high !== undefined) {
          // Kept so an emptied log goes on from the next seq.
          if (this.#sql.exec(`SELECT 1 FROM audit_entry LIMIT 1`).toArray().length === 0) {
            this.#setMeta("audit_seq_floor", String(high.seq));
          }
        }
        return rows;
      });
      if (deleted === AUDIT_PRUNE_BATCH) {
        await this.#setAlarm(Date.now());
        return;
      }
      if (this.#sql.exec(`SELECT 1 FROM audit_entry LIMIT 1`).toArray().length > 0) {
        await this.#setAlarm(Date.now() + scaledMs(AUDIT_PRUNE_MS));
      }
    }

    // App registry methods

    /**
     * Record an app and the tasks it serves. A task id belongs to one app per
     * environment, and the check is here because this object is the only
     * place that sees every app. A registration that changes nothing is
     * reported as such so a caller can skip the queue and schedule fan-out.
     */
    async registerApp(args: {
      env: string;
      manifest: AppManifest;
      bypass?: string;
    }): Promise<{ changed: boolean; owed?: string }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "registerApp");
      let manifest = args.manifest;
      if (!manifest.app || !manifest.url) throw new EngineError("app manifest needs a name and a url");
      // A connected runner's URL names its own app and no other: the pool
      // hands that app's passes only to runners authorized for it.
      if (manifest.url.startsWith(CONNECT_URL_PREFIX) && manifest.url !== `${CONNECT_URL_PREFIX}${manifest.app}`) {
        throw new EngineError(`app "${manifest.app}" may name only "${CONNECT_URL_PREFIX}${manifest.app}" as a connect: URL`);
      }
      for (const task of manifest.tasks) {
        // `::` separates a dynamic schedule's task id from its own id, so a
        // task id holding it could reach another task's schedule object.
        if (typeof task.id !== "string" || task.id === "" || task.id.includes("::")) {
          throw new EngineError(
            `task id ${JSON.stringify(task.id)} is not allowed in an app manifest: it must be non-empty and hold no "::"`
          );
        }
        if (task.dataRole !== undefined && !isRole(task.dataRole)) {
          throw new EngineError(
            `task "${task.id}": dataRole must be "viewer", "operator" or "admin" (got ${JSON.stringify(task.dataRole)})`
          );
        }
        // A task's queue is a name, or absent for its id. Anything else
        // would be stored and then fail the owner record's write.
        if (task.queue !== undefined && (typeof task.queue !== "string" || task.queue === "")) {
          throw new EngineError(`task "${task.id}": queue must be a non-empty string (got ${JSON.stringify(task.queue)})`);
        }
      }
      // A task without a queue runs on its id, and is stored with it named.
      if (manifest.tasks.some((t) => t.queue === undefined)) {
        manifest = { ...manifest, tasks: manifest.tasks.map((t) => (t.queue === undefined ? { ...t, queue: t.id } : t)) };
      }
      // `queues` is a plain object when present: anything else would be
      // stored, then fail the steps owed after it and leave the app unsettled.
      if (manifest.queues !== undefined && (manifest.queues === null || typeof manifest.queues !== "object" || Array.isArray(manifest.queues))) {
        throw new EngineError(`app "${manifest.app}": the manifest's queues must be an object of queue settings`);
      }
      // Every queue the manifest declares settings for: its `queues`, and
      // each task's own `queueConfig`, which reaches the queue's shards too.
      const declared: Array<[string, QueueConfig]> = [
        ...Object.entries(manifest.queues ?? {}),
        ...manifest.tasks.filter((t) => t.queueConfig !== undefined).map((t): [string, QueueConfig] => [t.queue, t.queueConfig!]),
      ];
      // Refused before anything is stored, so the queues are not configured
      // with a limit their shards would then refuse one by one.
      for (const [queue, config] of declared) checkQueueConfig(queue, config);
      // One read of every other app's manifest serves the checks below.
      const others: AppManifest[] = [];
      let existing: { manifest: string; bypass: string | null } | undefined;
      for (const raw of this.#sql.exec(`SELECT name, manifest, bypass FROM app_registry`).toArray()) {
        const r = raw as { name: string; manifest: string; bypass: string | null };
        if (r.name === manifest.app) existing = { manifest: r.manifest, bypass: r.bypass };
        else others.push(JSON.parse(String(r.manifest)) as AppManifest);
      }
      // A queue's settings are declared in one place. The Worker owns every
      // queue its configuration names or one of its tasks runs on (a task's
      // default queue is its id), and a manifest may only repeat the Worker's
      // own declared settings for it exactly, which changes nothing. Every
      // other queue is owned by the app recorded for it in `app_queue_owner`:
      // the first app whose registration used or declared it while nobody
      // owned it. Another app may use it but not declare its settings, so one
      // app's registration can't change another app's limits, or the
      // Worker's. An app keeps its queues while it uses or declares them, and
      // releases them when a registration drops them or the app is removed;
      // a released queue goes to the next app that registers with it.
      const workerQueues = this.#workerQueues();
      const owners = this.#queueOwners(workerQueues);
      for (const [queue, config] of declared) {
        if (workerQueues.has(queue)) {
          const worker = opts.queues?.[queue];
          if (worker !== undefined && sameQueueSettings(worker, config)) continue;
          throw new EngineError(
            `queue "${queue}" belongs to the Worker; app "${manifest.app}" can't declare ${worker === undefined ? "settings" : "other settings"} for it (queue owned)`
          );
        }
        const owner = owners.get(queue);
        if (owner !== undefined && owner !== manifest.app) {
          throw new EngineError(
            `queue "${queue}" belongs to app "${owner}"; app "${manifest.app}" can't declare its settings (queue owned)`
          );
        }
      }
      // The queues this registration holds a stake in, outside the Worker's.
      const staked = new Set<string>([...manifest.tasks.map((t) => t.queue), ...declared.map(([q]) => q)]);
      for (const other of others) {
        for (const task of other.tasks) {
          if (manifest.tasks.some((t) => t.id === task.id)) {
            throw new EngineError(
              `task "${task.id}" is already served by app "${other.app}"; a task id belongs to one app`
            );
          }
        }
      }
      if (registry[manifest.tasks.find((t) => registry[t.id] !== undefined)?.id ?? ""]) {
        const clash = manifest.tasks.find((t) => registry[t.id] !== undefined)!;
        throw new EngineError(
          `task "${clash.id}" is registered in this Worker; an app cannot serve it too`
        );
      }
      const stored = JSON.stringify(manifest);
      const changed = existing === undefined || existing.manifest !== stored;
      const now = this.#now();
      const owedKey = `app_owed:${manifest.app}`;
      // All of it or none: a throw part way leaves no registry row, no owner
      // claim and no release behind, and no debt to go with them.
      this.#tx(() => {
        this.#sql.exec(
          `INSERT INTO app_registry (name, url, deployment_id, branch, sdk, manifest, bypass, registered_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             url = excluded.url,
             deployment_id = excluded.deployment_id,
             branch = excluded.branch,
             sdk = excluded.sdk,
             manifest = excluded.manifest,
             bypass = COALESCE(excluded.bypass, app_registry.bypass),
             updated_at = excluded.updated_at`,
          manifest.app,
          manifest.url,
          manifest.deploymentId ?? null,
          manifest.branch ?? null,
          manifest.sdk ?? null,
          stored,
          args.bypass ?? null,
          now,
          now
        );
        // Claimed in the same write as the registration, with no await since
        // the check above, so two registrations racing for a queue have one
        // winner. A queue this app no longer uses or declares is released, and
        // a row for a queue the Worker now owns is stale and goes.
        this.#need("app_queue_owner");
        for (const queue of staked) {
          if (workerQueues.has(queue)) {
            this.#sql.exec(`DELETE FROM app_queue_owner WHERE queue = ?`, queue);
            continue;
          }
          if (!owners.has(queue)) {
            this.#sql.exec(`INSERT INTO app_queue_owner (queue, app, since) VALUES (?, ?, ?)`, queue, manifest.app, now);
          }
        }
        for (const raw of this.#sql.exec(`SELECT queue FROM app_queue_owner WHERE app = ?`, manifest.app).toArray()) {
          const queue = String(raw.queue);
          if (!staked.has(queue)) this.#sql.exec(`DELETE FROM app_queue_owner WHERE queue = ?`, queue);
        }
        // Test seam: a throw here must take the writes above with it.
        this.#coupledWriteFault("app-register");
        // A changed manifest owes the steps the Worker takes after this call:
        // queue limits and schedules. (Waking the runs parked for its tasks is
        // not owed: the queue shards' own checks find a missed wake.)
        // Storing the manifest and comparing it happen here in one go, so a
        // registration whose later steps failed would otherwise look unchanged
        // to its retry and skip them for good. The debt stays until the Worker
        // confirms it with `settleApp`, and every registration until then is
        // handed it again.
        if (changed) this.#setMeta(owedKey, crypto.randomUUID());
      });
      const owed = this.#meta(owedKey);
      return owed === undefined ? { changed } : { changed, owed };
    }

    /**
     * Confirm that the steps owed by a registration are done. A stamp from an
     * older registration does not clear a newer one's debt.
     */
    async settleApp(args: { env: string; app: string; owed: string }): Promise<void> {
      // Nothing is owed where no app was ever registered.
      if (!this.#hasStorage()) return;
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "settleApp");
      const key = `app_owed:${args.app}`;
      if (this.#meta(key) === args.owed) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, key);
    }

    async listApps(args: { env: string }): Promise<AppRecord[]> {
      // An environment that never used this answers from no storage, and is
      // not created by being asked.
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "listApps");
      return this.#appRows();
    }

    /** The app serving a task, with what a pass needs to reach it. */
    async resolveAppTask(args: { env: string; taskId: string }): Promise<AppTaskRoute | undefined> {
      // No app was ever registered here, so none serves the task.
      if (!this.#hasStorage()) return undefined;
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "resolveAppTask");
      for (const raw of this.#sql.exec(`SELECT * FROM app_registry`).toArray()) {
        const r = raw as Record<string, unknown>;
        const manifest = JSON.parse(String(r.manifest)) as AppManifest;
        const task = manifest.tasks.find((t) => t.id === args.taskId);
        if (!task) continue;
        return {
          app: manifest.app,
          url: String(r.url),
          deploymentId: r.deployment_id === null ? undefined : String(r.deployment_id),
          bypass: r.bypass === null ? undefined : String(r.bypass),
          task,
        };
      }
      return undefined;
    }

    /**
     * Which of `taskIds` some registered app serves, in one read. A queue
     * shard asks this for the tasks its `pending-version` items wait for, so
     * a check costs one call however many tasks are missing.
     */
    async appTasksServed(args: { env: string; taskIds: string[] }): Promise<string[]> {
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "appTasksServed");
      const wanted = new Set(args.taskIds);
      const served = new Set<string>();
      for (const raw of this.#sql.exec(`SELECT manifest FROM app_registry`).toArray()) {
        const manifest = JSON.parse(String((raw as Record<string, unknown>).manifest)) as AppManifest;
        for (const task of manifest.tasks) if (wanted.has(task.id)) served.add(task.id);
      }
      return [...served];
    }

    async removeApp(args: { env: string; app: string }): Promise<boolean> {
      if (!this.#hasStorage()) return false;
      this.#adopt({ env: args.env, role: "apps", key: "hub" });
      this.#assertRole("apps", "removeApp");
      const before = this.#sql.exec(`SELECT COUNT(*) AS n FROM app_registry WHERE name = ?`, args.app).toArray()[0];
      this.#sql.exec(`DELETE FROM app_registry WHERE name = ?`, args.app);
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, `app_owed:${args.app}`);
      // Its queues are free for the next app that registers with them.
      if (this.#has("app_queue_owner")) this.#sql.exec(`DELETE FROM app_queue_owner WHERE app = ?`, args.app);
      return Number(before?.n ?? 0) > 0;
    }

    /** The queues the Worker owns: those its configuration names, and those its tasks run on. */
    #workerQueues(): Set<string> {
      const queues = new Set<string>(Object.keys(opts.queues ?? {}));
      for (const [id, def] of Object.entries(registry)) queues.add(def.queue ?? id);
      return queues;
    }

    /**
     * Each app-owned queue's owner, from `app_queue_owner`. A hub that has
     * apps but no table yet (one from before ownership was recorded) fills
     * it first from its registry, deterministically: apps that declare a
     * queue's settings claim it before apps that only use it, each group in
     * order of first registration, then by name. That keeps the owners a
     * hub had in practice, and gives one winner where two apps both declared
     * a queue. Rows for queues the Worker owns are ignored.
     */
    #queueOwners(workerQueues: Set<string>): Map<string, string> {
      if (!this.#has("app_queue_owner")) {
        this.#need("app_queue_owner");
        const apps = this.#sql
          .exec(`SELECT name, manifest, registered_at FROM app_registry ORDER BY registered_at, name`)
          .toArray()
          .map((r) => ({ manifest: JSON.parse(String(r.manifest)) as AppManifest, at: Number(r.registered_at) }));
        const claim = (queue: string, app: string, at: number) => {
          if (workerQueues.has(queue)) return;
          this.#sql.exec(`INSERT OR IGNORE INTO app_queue_owner (queue, app, since) VALUES (?, ?, ?)`, queue, app, at);
        };
        for (const { manifest, at } of apps) {
          for (const queue of Object.keys(manifest.queues ?? {})) claim(queue, manifest.app, at);
          for (const t of manifest.tasks) if (t.queueConfig !== undefined) claim(t.queue ?? t.id, manifest.app, at);
        }
        for (const { manifest, at } of apps) for (const t of manifest.tasks) claim(t.queue ?? t.id, manifest.app, at);
      }
      const owners = new Map<string, string>();
      for (const raw of this.#sql.exec(`SELECT queue, app FROM app_queue_owner`).toArray()) {
        const queue = String(raw.queue);
        if (!workerQueues.has(queue)) owners.set(queue, String(raw.app));
      }
      return owners;
    }

    #appRows(): AppRecord[] {
      return this.#sql
        .exec(`SELECT * FROM app_registry ORDER BY name`)
        .toArray()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          const manifest = JSON.parse(String(r.manifest)) as AppManifest;
          return {
            app: manifest.app,
            url: String(r.url),
            deploymentId: r.deployment_id === null ? undefined : String(r.deployment_id),
            branch: r.branch === null ? undefined : String(r.branch),
            sdk: r.sdk === null ? undefined : String(r.sdk),
            tasks: manifest.tasks,
            registeredAt: Number(r.registered_at),
            updatedAt: Number(r.updated_at),
            hasBypass: r.bypass !== null && r.bypass !== undefined,
            ...(this.#meta(`app_owed:${manifest.app}`) !== undefined ? { settling: true } : {}),
          };
        });
    }

    // Queue methods

    /**
     * Configuration of the queue this shard belongs to. A shard's key carries
     * the `#i` suffix, and the config is stored under the base queue name.
     */
    #queueConfig(): QueueConfig | undefined {
      const configured = opts.queues?.[baseQueueName(this.#who().key)];
      if (configured) return configured;
      // A queue an app declared has its limits pushed here at registration,
      // because this Worker's config never saw them.
      if (this.#queueConfigCache === undefined) {
        const stored = this.#meta("queue_config");
        this.#queueConfigCache = stored === undefined ? null : (JSON.parse(stored) as QueueConfig);
      }
      return this.#queueConfigCache ?? undefined;
    }

    /**
     * Record the limits an app declared for this queue. Called on every shard
     * when the app registers; a queue this Worker also configures keeps the
     * Worker's numbers.
     */
    async configureQueue(args: { env: string; queue: string; config: QueueConfig }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "queue", key: args.queue });
      this.#assertRole("queue", "configureQueue");
      checkQueueConfig(args.queue, args.config);
      this.#setMeta("queue_config", JSON.stringify(args.config));
      this.#queueConfigCache = args.config;
    }

    /**
     * Refresh an executing item's lease while an app pass is still reporting.
     *
     * `appOk` names the run's app when the renewal is also the run saying its
     * pass reached a step after failed ones: the app is serving again, so its
     * breaker closes and the runs it held are admitted (see `breaker.ts`).
     */
    async renew(runId: RunId, appOk?: string): Promise<void> {
      this.#assertRole("queue", "renew");
      this.#ensure();
      // Only a pass that is running renews, so a renewal acknowledges the
      // dispatch that started it, as a park or a slot request does.
      this.#sql.exec(
        `UPDATE queue_item SET leased_at = ?, dispatch_ack = 1 WHERE run_id = ? AND state = 'executing'`,
        this.#now(),
        runId
      );
      if (appOk !== undefined && this.#breakerVerdict(runId, "succeeded")) await this.#dispatch();
    }

    /**
     * Every shard of a queue divides the queue's total budget evenly. A shard
     * does not know its own index and does not need to: the split depends only
     * on the shard count. Rounding up keeps every shard able to run something,
     * so a sharded queue may exceed its configured concurrency by up to
     * `shards - 1`.
     */
    #concurrency(): number {
      const config = this.#queueConfig();
      const total = config?.concurrency ?? opts.defaultConcurrency ?? DEFAULT_CONCURRENCY;
      return Math.ceil(total / (config?.shards ?? 1));
    }

    /**
     * Per-shard slice of the queue's rate limit. Each shard meters its own
     * window: exact global rate limiting across shards is not attempted.
     * Rounding up means a sharded queue may exceed `max` by up to
     * `shards - 1` starts per window.
     */
    #rateLimit(): { max: number; per: number } | undefined {
      const config = this.#queueConfig();
      const rate = config?.rateLimit;
      if (!rate) return undefined;
      const shards = config?.shards ?? 1;
      return shards === 1 ? rate : { max: Math.ceil(rate.max / shards), per: rate.per };
    }

    #paused(): boolean {
      if (this.#pausedCache === undefined) {
        this.#pausedCache = this.#meta("paused") !== undefined;
      }
      return this.#pausedCache;
    }

    /**
     * Admission timestamps still inside the window, oldest first. Entries that
     * left the window no longer hold a token.
     */
    #rateWindow(now: number, per: number): number[] {
      const raw = this.#meta("rate_admits");
      if (raw === undefined) return [];
      return (JSON.parse(raw) as number[]).filter((at) => at > now - per);
    }

    /**
     * Spend `count` tokens at `now`. Only the newest `max` timestamps can ever
     * restrict a later admission, so older entries are dropped.
     */
    #rateSpend(now: number, count: number, rate: { max: number; per: number }): void {
      this.#rateSpendAt(now, Array<number>(count).fill(now), rate);
    }

    /** Spend one token for each time in `at`, the times their items record. */
    #rateSpendAt(now: number, at: readonly number[], rate: { max: number; per: number }): void {
      const window = this.#rateWindow(now, rate.per);
      window.push(...at);
      this.#setMeta("rate_admits", JSON.stringify(window.slice(-rate.max)));
    }

    /**
     * Give back the token a dispatch spent at `at`, for a dispatch that ran
     * no task code. A token that already left the window, or was dropped as
     * too old to restrict anything, is simply not there to take out.
     */
    #rateRefund(at: number): void {
      const raw = this.#meta("rate_admits");
      if (raw === undefined) return;
      const window = JSON.parse(raw) as number[];
      const i = window.lastIndexOf(at);
      if (i === -1) return;
      window.splice(i, 1);
      this.#setMeta("rate_admits", JSON.stringify(window));
    }

    async enqueue(item: {
      env: string;
      /**
       * Queue key of the addressed object, including a `#i` shard suffix. It
       * must match the Durable Object name the caller resolved, because the
       * object adopts this key as its identity.
       */
      queue: string;
      taskId: string;
      payload: string;
      runId?: RunId;
      /** ms before the run may start. */
      delay?: number;
      /** Virtual time shift in milliseconds. Higher values dispatch sooner. */
      priority?: number;
      /**
       * Deduplication key. A caller's key is stored per task (`task:` form),
       * so another task on this shard using the same key gets its own run;
       * an engine key (`child:`, `sched:`) is stored as sent. While the key is
       * valid, another enqueue returns the original run id. A failed run
       * clears the key.
       */
      idempotencyKey?: string;
      idempotencyTtl?: number;
      /**
       * `runId` is derived from the run that triggered it, so a repeat of the
       * same call names it again. The run also holds `child:<runId>`, which a
       * failed run keeps, and a repeat is answered with the run whatever
       * became of it. Needed only beside a caller's own key: without one the
       * caller sends the `child:` key as the key.
       */
      derived?: boolean;
      parent?: ParentRef;
      /** Tags used to filter runs and subscribe to their status changes. */
      tags?: string[];
      /** Source run when this item was enqueued by a replay. */
      replayOf?: RunId;
      /**
       * Fairness lane. Items sharing a key share one concurrency budget, and
       * every distinct key receives the queue's full limit.
       */
      concurrencyKey?: string;
      /**
       * Run that triggered this one without awaiting it. The child is recorded
       * on that run, which is how a trace links a fire-and-forget child, and
       * stamped on the new run so the index can tell children from roots.
       */
      parentRunId?: RunId;
      /**
       * Top of the triggering run's parent chain. A run cannot read its
       * parent's root without a sub-request, so the triggering side passes it
       * down with the item.
       */
      rootRunId?: RunId;
      /**
       * Batch trigger that produced this item. One id covers every member of
       * one batch call, which is what groups them in listings.
       */
      batchId?: BatchId;
      /**
       * The schedule tick this item is for, which the run reports as
       * `ctx.schedule`. A schedule sends it with each tick; a replay sends the
       * source run's, so the replay reports the same tick.
       */
      scheduleTick?: ScheduleTick;
      /**
       * False when the parent records the child itself, from this call's
       * reply: a trigger made by a body in a pass that runs inside the engine
       * (see `EngineLink`). Defaults to on.
       */
      recordOnParent?: boolean;
      /**
       * Engine calls between this one and the head of its call chain. A task
       * body's trigger sends one more than its run's (see `EngineLink`).
       */
      chain?: number;
      /**
       * Who started the run through a request, as `StoredInitiator` text,
       * which the run keeps as its `initiator`. Absent for a trigger from
       * code, which is most of them, and then nothing is stored.
       */
      initiator?: string;
    }): Promise<{ runId: RunId; deduplicated: boolean }> {
      this.#ensure("queue");
      this.#adopt({ env: item.env, role: "queue", key: item.queue });
      this.#assertRole("queue", "enqueue");
      // Before any transaction opens, so a rolled-back admission never takes
      // the column back with it (see `#initiatorColumn`).
      if (item.initiator !== undefined) this.#initiatorColumn();
      this.#chain = item.chain ?? 0;
      const admitted = this.#admit(
        this.#needsSpill(item.payload) ? await this.#spillTriggerPayload(item) : item,
        { chain: item.chain }
      );
      if (item.parentRunId !== undefined && !admitted.deduplicated && item.recordOnParent !== false) {
        this.#notifyParents([
          {
            parentRunId: item.parentRunId,
            runId: admitted.runId,
            taskId: item.taskId,
            createdAt: this.#now(),
          },
        ]);
      }
      if (admitted.lease !== undefined) {
        this.#startAdmitted(admitted.runId, admitted.lease, item.chain, admitted.row, admitted.heldKey);
      } else if (admitted.existed) {
        this.#restartLostStart(admitted.runId, item.chain);
      }
      await this.#dispatch(item.chain, {
        nothingDue: admitted.lease !== undefined,
        defaultFull: admitted.defaultFull === true,
        backgroundSweeps: true,
      });
      return { runId: admitted.runId, deduplicated: admitted.deduplicated };
    }

    /**
     * Send the start of a run again for a repeated enqueue, when the start
     * the first one caused may have been lost: its item is executing, no pass
     * has acknowledged the dispatch, and an earlier instance leased it. An
     * enqueue retried because a reset cut off its reply has usually lost the
     * start as well (the item is stored before the start goes out), and
     * without this it would wait for the lost-dispatch check.
     *
     * The start carries the stored lease, so it is the same dispatch again:
     * a run whose row landed without its pass runs that pass, and one that
     * has a pass, or has settled, answers without running anything. A repeat
     * reaching the instance that leased the item sends nothing, since that
     * instance's own start is out, and each later instance sends the start
     * once, for the first repeat it takes while the dispatch is still
     * unacknowledged. One read by primary key, and no write.
     *
     * A repeat `DISPATCH_CHAIN_MAX` deep sends nothing, as no other call at
     * that depth starts a run: the lost-dispatch check, whose alarm is armed
     * for the item's unacknowledged lease, starts it from a chain of its own.
     */
    #restartLostStart(runId: RunId, chain: number | undefined): void {
      if ((chain ?? 0) >= DISPATCH_CHAIN_MAX || this.#restarted.has(runId)) return;
      const owed = this.#sql
        .exec(
          `SELECT leased_at, dispatch_lease AS lease FROM queue_item
             WHERE run_id = ? AND state = 'executing' AND dispatch_ack = 0 AND leased_at IS NOT NULL`,
          runId
        )
        .toArray()[0] as { leased_at: number; lease: number } | undefined;
      if (owed === undefined || Number(owed.leased_at) - this.#clockOffset >= this.#bornAt) return;
      this.#restarted.add(runId);
      this.#gauge("restarted", this.#restarted.size);
      const row = this.#loadItem(runId)!;
      this.#kickAdmitted(runId, row, Number(owed.lease), Number(owed.leased_at), chain ?? 0, false);
    }

    /**
     * Start the run of an item `#admit` stored executing, as the dispatch
     * that admitted it would have. The item is durable before the start is
     * sent; a start that never lands is the lost-dispatch sweep's, as for
     * any admission.
     */
    #startAdmitted(
      runId: RunId,
      lease: number,
      chain: number | undefined,
      inMemoryRow?: QueueRow,
      heldKey?: string
    ): void {
      const row = inMemoryRow ?? this.#loadItem(runId);
      if (row === undefined) return;
      this.#kickAdmitted(runId, row, lease, lease, chain ?? 0, false, inMemoryRow !== undefined ? heldKey : undefined, inMemoryRow !== undefined);
    }

    /** Enqueue a batch with one RPC and one dispatch pass. */
    async enqueueMany(args: {
      env: string;
      /** Queue key of the addressed object, including a `#i` shard suffix. */
      queue: string;
      items: Array<{
        taskId: string;
        payload: string;
        runId?: RunId;
        delay?: number;
        priority?: number;
        idempotencyKey?: string;
        idempotencyTtl?: number;
        parent?: ParentRef;
        tags?: string[];
        replayOf?: RunId;
        concurrencyKey?: string;
        parentRunId?: RunId;
        rootRunId?: RunId;
        batchId?: BatchId;
        /**
         * Whether to record the new run on `parentRunId`'s child listing. A
         * batch object turns it off past the first members it creates, so a
         * batch with no size limit cannot grow the parent's storage without
         * bound. Defaults to on, which is what every ordinary trigger wants.
         */
        recordOnParent?: boolean;
        /** Record the child as one its parent parks on. */
        waited?: boolean;
        scheduleTick?: ScheduleTick;
        /** Who started the run through a request (see `enqueue`). */
        initiator?: string;
      }>;
      /**
       * Engine calls between this one and the start of its call chain: a run
       * spawning children from its pass sends one more than the pass's own
       * (see `DISPATCH_CHAIN_MAX`).
       */
      chain?: number;
    }): Promise<{ runIds: RunId[] }> {
      this.#ensure("queue");
      // Nothing to enqueue on a shard that holds nothing: no storage is made
      // for it. One that exists still runs its dispatch pass below.
      if (args.items.length === 0 && !this.#hasStorage("queue")) return { runIds: [] };
      this.#adopt({ env: args.env, role: "queue", key: args.queue });
      this.#assertRole("queue", "enqueueMany");
      if (args.items.some((item) => item.initiator !== undefined)) this.#initiatorColumn();
      this.#flushPendingDirectDeletes();
      this.#chain = args.chain ?? 0;
      const runIds: RunId[] = [];
      const started: Array<{ runId: RunId; lease?: number; score: number; tokenAt?: number; row?: QueueRow; heldKey?: string }> = [];
      // Runs whose items were here already, whose start may have been lost.
      const again: RunId[] = [];
      const spawned: Array<{
        parentRunId: RunId;
        runId: RunId;
        taskId: string;
        createdAt: number;
        waited?: boolean;
      }> = [];
      const anySpill = args.items.some((item) => this.#needsSpill(item.payload));
      const now = this.#now();
      const together =
        args.items.length > 1 &&
        !anySpill &&
        this.#allStartAtOnce(
          args.items.map((item) => ({
            lane: item.concurrencyKey,
            score: now + (item.delay ?? 0) - (item.priority ?? 0),
            taskId: item.taskId,
          })),
          now,
          args.chain
        );
      // Items started together spend their rate tokens in one write after the
      // loop, in the transaction that stores them (no item goes to R2 then,
      // so nothing in it awaits).
      const admitNow =
        args.items.length === 1
          ? { chain: args.chain }
          : together
            ? { chain: args.chain, checked: true, spendLater: true }
            : undefined;
      // A label the SDK would refuse can still come through the raw queue
      // API; refuse the whole call before any item is stored.
      for (const item of args.items) validateRunLabels(item.tags, item.concurrencyKey, item.idempotencyKey);
      const admitOne = (item: (typeof args.items)[number], admit: (typeof args.items)[number]) => {
        const admitted = this.#admit(admit, admitNow);
        if (admitted.lease !== undefined) {
          started.push({ ...admitted, score: now + (item.delay ?? 0) - (item.priority ?? 0) });
        }
        runIds.push(admitted.runId);
        if (admitted.existed) again.push(admitted.runId);
        if (
          item.parentRunId !== undefined &&
          !admitted.deduplicated &&
          item.recordOnParent !== false
        ) {
          spawned.push({
            parentRunId: item.parentRunId,
            runId: admitted.runId,
            taskId: item.taskId,
            createdAt: this.#now(),
            waited: item.waited,
          });
        }
      };
      const settle = async () => {
        this.#notifyParents(spawned);
        // Started in admission order, as the dispatch would have: by score,
        // then by arrival.
        started.sort((a, b) => a.score - b.score);
        for (const { runId, lease, row, heldKey } of started) this.#startAdmitted(runId, lease!, args.chain, row, heldKey);
        for (const runId of new Set(again)) this.#restartLostStart(runId, args.chain);
        const nothingDue =
          again.length === 0 &&
          ((together && started.length > 0) || (args.items.length === 1 && started.length === 1));
        await this.#dispatch(args.chain, { nothingDue, backgroundSweeps: true });
      };
      if (together) {
        // Items started together are stored, and their tokens spent, in one
        // transaction: an item that throws as it is stored (past its key cap,
        // or on a storage fault) takes the others back with it, rather than
        // leaving them executing with no start sent and no token spent.
        this.#tx(() => {
          for (const item of args.items) admitOne(item, item);
          const tokens = started.flatMap((s) => (s.tokenAt === undefined ? [] : [s.tokenAt]));
          const rate = tokens.length > 0 ? this.#rateLimit() : undefined;
          if (rate) this.#rateSpendAt(this.#now(), tokens, rate);
        });
      } else {
        try {
          if (!anySpill && args.items.length > 1) {
            // Batch non-spilling inserts in one transaction when no item can
            // trigger a key-cap throw mid-loop: either no item has a caller key,
            // or every key is a unique `child:<runId>` key (batch/spawn).
            const safeBatch = args.items.every(
              (item) =>
                item.idempotencyKey === undefined ||
                (item.runId !== undefined && item.idempotencyKey === childIdemKey(item.runId))
            );
            if (safeBatch) {
              this.#tx(() => {
                for (const item of args.items) admitOne(item, item);
              });
            } else {
              for (const item of args.items) admitOne(item, item);
            }
          } else {
            for (const item of args.items) {
              // Awaiting between admissions lets other events interleave, so only
              // an item that has to reach R2 takes the asynchronous path.
              admitOne(item, this.#needsSpill(item.payload) ? await this.#spillTriggerPayload(item) : item);
            }
          }
        } catch (err) {
          // Each of these items is stored as it is admitted, so the ones
          // before the item that threw (past its key cap, or on a payload R2
          // would not take) are in. They are settled as a call that ended
          // there would be: left to the next pass, they would wait for
          // whatever the shard's alarm happened to be armed for.
          await settle().catch((settleErr) =>
            console.error(`[runmill] queue ${this.#who().key}: settling the items stored before a refused one failed`, settleErr)
          );
          throw err;
        }
      }
      await settle();
      return { runIds };
    }

    /**
     * Tell each parent about the runs it triggered. The call is deferred
     * because the parent is blocked on this enqueue while its task body runs:
     * awaiting a call back into it here would deadlock.
     */
    #notifyParents(
      spawned: Array<{
        parentRunId: RunId;
        runId: RunId;
        taskId: string;
        createdAt: number;
        waited?: boolean;
      }>
    ): void {
      if (spawned.length === 0) return;
      const env = this.#who().env;
      const byParent = new Map<RunId, typeof spawned>();
      for (const child of spawned) {
        let group = byParent.get(child.parentRunId);
        if (!group) byParent.set(child.parentRunId, (group = []));
        group.push(child);
      }
      for (const [parentRunId, group] of byParent) {
        const notify = retryDOCall(() => {
          const stub = this.#stubFor(runDOName(env, parentRunId)) as RunStubApi;
          return stub.recordChildren({
            env,
            runId: parentRunId,
            children: group.map((c) => ({
              runId: c.runId,
              taskId: c.taskId,
              createdAt: c.createdAt,
              waited: c.waited,
            })),
          });
        });
        this.ctx.waitUntil(
          notify.catch((err) =>
            console.error(`[runmill] child record for parent ${parentRunId} failed`, err)
          )
        );
      }
    }

    /** Whether a value has to leave SQLite, checked without touching R2. */
    #needsSpill(value: string): boolean {
      // A reference is a replay's, which the new run copies (`#ownSpill`).
      if (spillRef(value) !== undefined) return true;
      return byteLength(value) > (spill?.threshold ?? MAX_INLINE_BYTES);
    }

    /**
     * Move an oversized trigger payload to R2 before the synchronous insert.
     * The spilled object is keyed by run id, so the run id is fixed here
     * instead of inside `#admit`. A deduplicated enqueue creates no run, so
     * its key is checked first and nothing is written for it.
     */
    async #spillTriggerPayload<
      T extends { taskId: string; payload: string; runId?: RunId; idempotencyKey?: string },
    >(item: T): Promise<T> {
      if (
        item.idempotencyKey !== undefined &&
        this.#keyedRun(item.taskId, item.idempotencyKey) !== undefined
      ) {
        return item;
      }
      const runId = item.runId ?? newRunId();
      const payload = await this.#spill("payload", runId, item.payload);
      return payload === item.payload ? { ...item, runId } : { ...item, runId, payload };
    }

    /** Run id held by an enqueue's idempotency key for `taskId`, if it has not expired. */
    #keyedRun(taskId: string, key: string): RunId | undefined {
      return this.#dedupRun(storedIdemKey(taskId, key));
    }

    /** Run id held by a deduplication key that has not expired. */
    #dedupRun(key: string): RunId | undefined {
      const hit = this.#read("idem", `SELECT run_id, expires_at FROM idem WHERE key = ?`, key)[0] as
        | { run_id: string; expires_at: number }
        | undefined;
      if (!hit || Number(hit.expires_at) <= this.#now()) return undefined;
      return String(hit.run_id) as RunId;
    }

    /**
     * Give `queue_item` its `initiator` column, once per instance, on the
     * first item that carries one. A shard created at format 1 before the
     * column existed lacks it; adding a nullable column changes nothing an
     * older or a newer engine reads (see `queue_item` in `layout.ts`).
     *
     * Called at the top of `enqueue` and `enqueueMany`, outside every
     * transaction: an `ALTER TABLE` inside one is rolled back with it, and
     * this instance would then believe in a column the table no longer has.
     * `#tx` forgets what it knows of the column on any rollback, too.
     */
    #initiatorColumn(): void {
      if (this.#hasInitiatorColumn) return;
      const ddl = String(
        this.#sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'queue_item'`).toArray()[0]?.sql ?? ""
      );
      if (!/\binitiator\b/.test(ddl)) this.#sql.exec(`ALTER TABLE queue_item ADD COLUMN initiator TEXT`);
      this.#hasInitiatorColumn = true;
    }

    #admit(item: {
      taskId: string;
      payload: string;
      runId?: RunId;
      delay?: number;
      priority?: number;
      idempotencyKey?: string;
      idempotencyTtl?: number;
      derived?: boolean;
      parent?: ParentRef;
      tags?: string[];
      replayOf?: RunId;
      concurrencyKey?: string;
      parentRunId?: RunId;
      rootRunId?: RunId;
      batchId?: BatchId;
      scheduleTick?: ScheduleTick;
      initiator?: string;
    }, admitNow?: {
      chain?: number;
      checked?: boolean;
      /** The caller spends the rate tokens of every item it started, once. */
      spendLater?: boolean;
    }): {
      runId: RunId;
      deduplicated: boolean;
      lease?: number;
      /** The run's item was here already: found by a key, or by its run id. */
      existed?: boolean;
      /** The rate token the item holds, left for the caller to spend (`spendLater`). */
      tokenAt?: number;
      /** In-memory row for a directly admitted item, avoiding a re-SELECT. */
      row?: QueueRow;
      /** Idempotency key held by a directly admitted item, avoiding an `idem` SELECT. */
      heldKey?: string;
      /** True when a default-lane item was stored pending solely because all default-lane slots are full. */
      defaultFull?: boolean;
    } {
      validateRunLabels(item.tags, item.concurrencyKey, item.idempotencyKey);
      this.#lastEnqueueAt = Date.now();
      this.#enqueues += 1;
      const now = this.#now();
      // If buffered direct deletes would bring the default lane below limit,
      // flush them before `#startsAtOnce` checks slot capacity.
      if (
        this.#pendingDirectDeletes.length > 0 &&
        item.concurrencyKey === undefined &&
        this.#defaultExecuting !== undefined &&
        this.#defaultExecuting >= this.#concurrency()
      ) {
        this.#flushPendingDirectDeletes();
      }
      // A derived run this shard admitted before is the run a repeat of the
      // call that derived it asks for, before any caller's key is read.
      const derivedKey =
        item.derived && item.runId !== undefined ? childIdemKey(item.runId) : undefined;
      for (const key of [derivedKey, item.idempotencyKey]) {
        if (key === undefined) continue;
        const hit = this.#keyedRun(item.taskId, key);
        if (hit !== undefined) return { runId: hit, deduplicated: true, existed: true };
      }
      const runId = item.runId ?? newRunId();
      const score = now + (item.delay ?? 0) - (item.priority ?? 0);
      // An item the dispatch that follows would start at once is stored
      // executing, under the lease that dispatch would have given it; see
      // `#startsAtOnce` for when that holds. The caller starts its run.
      const direct =
        admitNow !== undefined &&
        (admitNow.checked === true || this.#startsAtOnce(item.concurrencyKey, score, now, admitNow.chain, item.taskId));
      const rate = direct ? this.#rateLimit() : undefined;
      let lease: number | undefined;
      let existed = false;
      let heldKey: string | undefined;
      let piggybackDeletes: RunId[] | undefined;
      this.#tx(() => {
        const keys = [item.idempotencyKey, derivedKey]
          .filter((key): key is string => key !== undefined)
          .map((key) => storedIdemKey(item.taskId, key))
          .filter((key, i, all) => all.indexOf(key) === i);
        if (keys.length === 0 && this.#pendingDirectDeletes.length > 0) {
          piggybackDeletes = this.#pendingDirectDeletes;
          this.#drainDirectDeletesInTx(piggybackDeletes);
        }
        if (keys.length > 0) this.#need("idem");
        for (const key of keys) {
          this.#sql.exec(
            `INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET run_id = excluded.run_id, expires_at = excluded.expires_at`,
            key,
            runId,
            now + (item.idempotencyTtl ?? DEFAULT_IDEMPOTENCY_TTL_MS)
          );
        }
        if (keys.length > 0 && !this.#coupledWriteFault("queue-admit")) return;
        // Arrival order among equal scores (see `queue-shape.ts`). When
        // starting directly, `#allStartAtOnce` already proved no pending item
        // has `score <= now`, so no pending item can tie on `score` and the
        // SQL probe is unnecessary.
        const seq = direct
          ? Math.max(this.#seqLast + 1, Date.now() * 1024)
          : nextSeq(this.#sql, this.#seqLast, score, Date.now());
        // The key read back at dispatch and release: a caller's before a
        // derived run's `child:` one.
        const itemKey = keys.find((k) => !k.startsWith(CHILD_KEY_PREFIX)) ?? keys[0] ?? null;
        heldKey = itemKey ?? undefined;
        const executingDefault = direct && item.concurrencyKey === undefined;
        const inserted = this.#moving(
          runId,
          () => {
            // An item with no initiator is written exactly as before, so a
            // trigger from code costs no byte more.
            const withInitiator = item.initiator !== undefined;
            const cur = this.#sql.exec(
              `INSERT OR IGNORE INTO queue_item (run_id, task_id, payload, score, state, started, parent, enqueued_at, tags, replay_of, concurrency_key, parent_run_id, root_run_id, batch_id, schedule_tick, leased_at, dispatch_lease, token_at, dispatch_ack, seq, idem_key${withInitiator ? ", initiator" : ""})
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?${withInitiator ? ", ?" : ""})`,
              runId,
              item.taskId,
              item.payload,
              score,
              direct ? "executing" : "pending",
              direct ? 1 : 0,
              item.parent ? JSON.stringify(item.parent) : null,
              now,
              item.tags && item.tags.length ? JSON.stringify(item.tags) : null,
              item.replayOf ?? null,
              item.concurrencyKey ?? null,
              item.parentRunId ?? null,
              item.rootRunId ?? null,
              item.batchId ?? null,
              item.scheduleTick === undefined ? null : JSON.stringify(item.scheduleTick),
              direct ? now : null,
              direct ? now : null,
              direct && rate ? now : null,
              seq,
              itemKey,
              ...(withInitiator ? [item.initiator!] : [])
            );
            cur.toArray();
            return cur;
          },
          executingDefault ? (cur) => (cur.rowsWritten > 0 ? 1 : 0) : 0
        );
        this.#seqLast = seq;
        // The run id's item was already here: the keys above are bound to its
        // run now, and the item keeps every key it holds, so its release
        // frees them all (see `itemKeys`).
        existed = inserted.rowsWritten === 0;
        if (!direct && !existed) this.#bumpPendingCount(1);
        // A lane admission skipped as all held may have something to admit now.
        if (!direct && !existed) this.#lineJoined(item.concurrencyKey, item.taskId);
        // A keyed item is something the lane check reads (see `#laneCheckEmpty`).
        if (item.concurrencyKey !== undefined) this.#laneEmptyUntil = 0;
        if (existed && keys.length > 0) this.#addItemKeys(runId, keys);
        if (direct && inserted.rowsWritten > 0) {
          if (rate && admitNow?.spendLater !== true) this.#rateSpend(now, 1, rate);
          lease = now;
        }
      });
      if (piggybackDeletes !== undefined) {
        this.#pendingDirectDeletes = [];
        this.#gauge("pendingDirectDeletes", 0);
        this.#clearDirectDeleteTimer();
      }
      if (lease !== undefined) {
        const row: QueueRow = {
          runId,
          taskId: item.taskId,
          payload: item.payload,
          score,
          state: "executing",
          started: true,
          parent: item.parent,
          tags: item.tags && item.tags.length ? item.tags : undefined,
          replayOf: item.replayOf,
          concurrencyKey: item.concurrencyKey,
          parentRunId: item.parentRunId,
          rootRunId: item.rootRunId,
          batchId: item.batchId,
          scheduleTick: item.scheduleTick,
          enqueuedAt: now,
          dispatchLease: lease,
          idemKey: heldKey,
          ...(item.initiator === undefined ? {} : { initiator: item.initiator }),
        };
        return rate && admitNow?.spendLater === true
          ? { runId, deduplicated: false, lease, tokenAt: now, row, heldKey }
          : { runId, deduplicated: false, lease, row, heldKey };
      }
      const defaultFull =
        !direct &&
        !existed &&
        item.concurrencyKey === undefined &&
        score <= now &&
        this.#defaultExecuting !== undefined &&
        this.#defaultExecuting >= this.#concurrency() &&
        !this.#paused();
      return existed
        ? { runId, deduplicated: false, existed }
        : defaultFull
          ? { runId, deduplicated: false, defaultFull: true }
          : { runId, deduplicated: false };
    }

    /**
     * Whether the dispatch that follows an enqueue would start the new item
     * at once, so `#admit` can store it executing instead of waiting.
     *
     * That dispatch admits from everything due, by lane and in admission
     * order. When nothing else is due, and nothing the dispatch does before
     * it admits can change that, the new item is the only one it could take,
     * and it takes it when the item is due, the queue is not paused, its lane
     * has room and the rate window has a token. The things a dispatch does
     * before admitting are the pending-version check, which can put items
     * back in line, and the lane record check, which can correct the room a
     * lane is read to have: when either is due the item waits and the
     * dispatch admits as it always did. So does a call too deep in its chain
     * to start a run (see `DISPATCH_CHAIN_MAX`).
     *
     * Items a breaker holds are due but the dispatch passes over them, so
     * they do not count as something else due when every one of them is in a
     * lane admission knows admits nothing (`#onlyHeldDue`). An item of a
     * held task is never started this way: it waits in line for its probe.
     *
     * The saving is the waiting item's index entries and a second write of
     * the item: a run on a quiet queue is written once, already executing.
     */
    #startsAtOnce(lane: Lane, score: number, now: number, chain: number | undefined, taskId: string): boolean {
      return this.#allStartAtOnce([{ lane, score, taskId }], now, chain);
    }

    /**
     * `#startsAtOnce` for every item of one call at once: whether the
     * dispatch that follows would start them all. It would when each is due,
     * each lane has room for all of its new items, and the rate window has a
     * token for each, since admission then takes every due item there is
     * and the order it visits them in changes nothing it takes. When any
     * one would wait, they all wait and the dispatch admits them as it
     * always did.
     */
    #allStartAtOnce(
      items: ReadonlyArray<{ lane: Lane; score: number; taskId: string }>,
      now: number,
      chain: number | undefined
    ): boolean {
      if ((chain ?? 0) >= DISPATCH_CHAIN_MAX) return false;
      if (directStartIsOff(this.#who().env)) return false;
      // A run of an app whose breaker is open waits in line, where admission
      // holds it or lets it through as the probe (see `breaker.ts`).
      if (this.#breakers.anyOpen && items.some((item) => this.#breakers.covers(item.taskId))) return false;
      if (items.some((item) => item.score > now)) return false;
      if (this.#paused()) return false;
      if (this.#pendingVersionCheckDue(now)) return false;
      if (this.#laneCheckDue()) return false;
      if (anyDue(this.#sql, now) && !this.#onlyHeldDue(now)) return false;
      const wanted = new Map<string, { lane: Lane; n: number }>();
      for (const { lane } of items) {
        const key = laneKey(lane);
        const at = wanted.get(key) ?? { lane, n: 0 };
        at.n++;
        wanted.set(key, at);
      }
      const limit = this.#concurrency();
      for (const { lane, n } of wanted.values()) {
        if (this.#laneExecuting(lane, limit) + n > limit) return false;
      }
      const rate = this.#rateLimit();
      return rate === undefined || this.#rateWindow(now, rate.per).length + items.length <= rate.max;
    }

    /**
     * Whether every due waiting item is one admission would pass over, in a
     * lane it knows admits nothing (see `HeldLanes`), so an enqueue of a task
     * no breaker holds can start at once as it would on a queue with nothing
     * due. Not for a lane holding items of an app whose probe is due: the
     * dispatch may let one of them through.
     */
    #onlyHeldDue(now: number): boolean {
      if (!this.#breakers.anyOpen || this.#heldLanes.size === 0) return false;
      this.#expireBreakers(now);
      const gate = this.#breakers.gate(now);
      if (gate === undefined) return false;
      this.#refreshHeldLanes(now);
      const limit = this.#concurrency();
      return this.#heldLanes.coversDue(this.#sql, now, limit, () => this.#defaultLaneExecuting(limit), gate);
    }

    /** Bring `#heldLanes` up to now (see `HeldLanes.refresh`). */
    #refreshHeldLanes(now: number): void {
      this.#heldLanes.refresh(this.#sql, now, this.#breakers.generation, (taskId) => this.#breakers.holder(taskId));
    }

    /**
     * A waiting item of `taskId` was put in `lane`. A lane admission skipped
     * as all held (see `HeldLanes`) is read again from now on when the task
     * is not held, and when its app's probe is due when it is.
     */
    #lineJoined(lane: Lane, taskId: string): void {
      const app = this.#breakers.holder(taskId);
      if (app === undefined) this.#heldLanes.drop(lane);
      else this.#heldLanes.join(lane, app);
    }

    /**
     * Waiting items were deleted from their lanes. A lane admission skipped
     * as all held may have had an item it can take past its read's reach,
     * which the delete brings within it, so the lane is read again.
     */
    #lineLeft(rows: ReadonlyArray<Record<string, SqlStorageValue>>): void {
      for (const r of rows) if (r.state === "pending") this.#heldLanes.drop(laneOf(r.concurrency_key));
    }

    /**
     * Start the run of an item just admitted, without awaiting its pass:
     * awaiting from the queue would block the run's release and finish
     * callbacks. `resume` for an item whose run has run a pass before.
     */
    #kickAdmitted(
      runId: RunId,
      row: QueueRow,
      lease: number,
      now: number,
      chain: number,
      resume: boolean,
      knownKey?: string,
      hasKnownKey = false,
      fromBacklog = false
    ): void {
      const kicked = chain + 1;
      // Only batch members piggyback index/batch-settle writes onto the queue
      // shard (cutting batchTriggerAndWait DO requests by ~75%). Single runs
      // flush their own terminal index write inline on their own isolate so
      // queue slots and the Queue DO output gate never wait on Index DOs.
      const callerIndexes = row.batchId !== undefined;
      const flatRoot = !resume && row.parent === undefined && row.batchId === undefined;
      // Rotate Queue DO's `IoContext` via `queue.finish()` on every Nth
      // backlog-admitted flat root run (never on direct-admit enqueues) so
      // pure-drain backlogs stay well below Cloudflare's 6-concurrent-subrequest
      // per-invocation limit without adding RPCs to non-backlog workloads.
      let refreshIoCtx = false;
      if (fromBacklog && flatRoot) {
        const stride =
          Date.now() - this.#lastEnqueueAt < scaledMs(IO_CONTEXT_FLOOD_WINDOW_MS)
            ? IO_CONTEXT_REFRESH_FLOOD_STRIDE
            : IO_CONTEXT_REFRESH_STRIDE;
        this.#ioCtxKicks += 1;
        if (this.#ioCtxKicks >= stride) {
          this.#ioCtxKicks = 0;
          refreshIoCtx = true;
        }
      }
      const callerFinishes = !refreshIoCtx;
      const enqueuesAtKick = this.#enqueues;
      // Compute start args once outside the retry callback when not resuming.
      const startPayload = resume
        ? undefined
        : {
            ...this.#startArgs(runId, row, now, knownKey, hasKnownKey),
            lease,
            chain: kicked,
            brief: true,
            callerFinishes,
            callerIndexes,
          };
      // Create a stub for each attempt because a reset invalidates the old stub.
      const kick = retryDOCall(async () => {
        const stub = this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
        const reply = resume
          ? await stub.resume({ lease, chain: kicked, callerFinishes: true, callerIndexes })
          : await stub.start(startPayload!);
        const replyChain = flatRoot ? this.#chain : Math.max(this.#chain, kicked + 1);
        await this.#finishSettled(runId, reply, replyChain, callerFinishes, enqueuesAtKick);
      });
      this.ctx.waitUntil(
        kick.catch((err) => console.error(`[runmill] queue ${this.#who().key}: dispatch of ${runId} failed`, err))
      );
    }

    /**
     * Deduplication key this shard holds for a run, whoever set it; `idem`
     * has no index of keys by run. A run holds at most two keys, a caller's
     * and a derived run's `child:` one, and its item names the caller's
     * first; the answer is that key while this shard still holds it for the
     * run, else the `child:` key
     * if it is held. A key purged at expiry, or taken over by a later run
     * after it, is not the run's any more, exactly as when it was read back
     * by run id. At most two reads by primary key, and none for an item
     * admitted without a key.
     */
    #heldItemKey(runId: RunId, row: QueueRow): string | undefined {
      const keys = itemKeys(row.idemKey);
      if (keys.length === 0) return undefined;
      const held = (key: string) =>
        this.#read("idem", `SELECT 1 AS n FROM idem WHERE key = ? AND run_id = ?`, key, runId).length > 0;
      for (const key of keys) if (!key.startsWith(CHILD_KEY_PREFIX) && held(key)) return key;
      const child = childIdemKey(runId);
      return held(child) ? child : undefined;
    }

    /**
     * Add to an item the keys an enqueue just bound to its run that it
     * does not hold yet. A write only when there is one: a retried enqueue
     * with the keys it was admitted under changes nothing.
     *
     * The list is one column, so it is capped at `ITEM_KEYS_MAX`: only the
     * raw queue API sends a run id whose item is already here with another
     * key, and an item holding hundreds would be kilobytes rewritten on each
     * new one. A call past the cap throws inside the admission's transaction,
     * so none of its keys is bound.
     */
    #addItemKeys(runId: RunId, keys: readonly string[]): void {
      const row = this.#loadItem(runId);
      if (row === undefined) return;
      const held = itemKeys(row.idemKey);
      const added = keys.filter((k) => !held.includes(k));
      if (added.length === 0) return;
      if (held.length + added.length > ITEM_KEYS_MAX) {
        throw new EngineError(
          `a queued run holds at most ${ITEM_KEYS_MAX} idempotency keys; ${runId} already holds ${held.length}`
        );
      }
      this.#sql.exec(`UPDATE queue_item SET idem_key = ? WHERE run_id = ?`, itemKeysText([...held, ...added]), runId);
    }

    /**
     * Delete expired deduplication keys, a bounded batch at a time, so the
     * table holds the keys that can still deduplicate rather than every key
     * the shard ever stored. A key past its expiry already deduplicates
     * nothing (`#dedupRun` ignores it), so deleting it changes no answer.
     *
     * Two readers do not check expiry: dispatch, which reads a run's key
     * back to stamp the run with its user key and schedule origin, and the
     * batch probe in `queueAdmitted`, which falls back to asking the run. A
     * run still queued keeps its key for the first, expired or not; it is
     * purged once the run's item is gone. Candidates are taken oldest expiry
     * first through `idem_expiry`, so a cleanup deletes at most one batch,
     * and reads that batch plus the expired keys of queued runs ahead of it.
     * The batches that follow a full one start where it ended, so a deep
     * backlog's held keys are read once per sweep rather than once per batch;
     * a key expiring behind that point, or freed there by its run leaving,
     * waits for the next sweep, after the pause.
     */
    #purgeExpiredKeys(): void {
      const real = Date.now();
      if (real < this.#idemPurgeAfter) return;
      if (!this.#has("idem")) return;
      // Keys of queued runs are passed over inside the read, not after it, so
      // a batch is always the oldest keys that can go: however many held
      // keys sit at the front, the ones behind them are still reached.
      const candidates = this.#sql
        .exec(
          `SELECT key, expires_at FROM idem INDEXED BY idem_expiry
             WHERE expires_at <= ? AND expires_at >= ?
               AND NOT EXISTS (SELECT 1 FROM queue_item AS q WHERE q.run_id = idem.run_id)
             ORDER BY expires_at LIMIT ?`,
          this.#now(),
          this.#idemPurgeFrom,
          IDEM_PURGE_BATCH
        )
        .toArray();
      for (const row of candidates) this.#sql.exec(`DELETE FROM idem WHERE key = ?`, row.key);
      // A full batch may have left more behind, so the next dispatch goes
      // again from where this one ended. A short one took everything that
      // can go for now.
      const full = candidates.length === IDEM_PURGE_BATCH;
      this.#idemPurgeAfter = full ? 0 : real + scaledMs(IDEM_PURGE_INTERVAL_MS);
      this.#idemPurgeFrom = full ? Number(candidates[candidates.length - 1]!.expires_at) : 0;
    }

    /**
     * Grant a new queue slot when a parked run asks to resume. A wake spends
     * no rate token and ignores the paused flag: the rate limit meters new
     * work, and a queue full of parked runs would otherwise never drain.
     */
    async acquire(runId: RunId): Promise<number | boolean> {
      this.#assertRole("queue", "acquire");
      this.#flushPendingDirectDeletes();
      this.#ensure("queue");
      const raw = this.#sql
        .exec(
          `SELECT state, concurrency_key, dispatch_lease, task_id, score, seq FROM queue_item WHERE run_id = ?`,
          runId
        )
        .toArray()[0] as Record<string, unknown> | undefined;
      if (!raw) return true; // An untracked run does not need a queue lease.
      const state = String(raw.state) as QueueRow["state"];
      const concurrencyKey = raw.concurrency_key === null ? undefined : String(raw.concurrency_key);
      const dispatchLease = raw.dispatch_lease === null ? undefined : Number(raw.dispatch_lease);
      // A keyed run back from a park is in its lane again (see `#laneCheckEmpty`).
      if (concurrencyKey !== undefined) this.#laneEmptyUntil = 0;
      if (state === "executing") {
        const now = this.#now();
        const lease = dispatchLease !== undefined && dispatchLease >= now ? dispatchLease + 1 : now;
        this.#sql.exec(
          `UPDATE queue_item SET leased_at = ?, dispatch_lease = ? WHERE run_id = ?`,
          now,
          lease,
          runId
        );
        return lease;
      }
      // A resuming run competes only inside its own lane. A run of a task
      // whose app's breaker is open waits in line with the rest of that
      // app's runs, unless it is the probe (see `breaker.ts`).
      const limit = this.#concurrency();
      if (this.#breakers.anyOpen) this.#expireBreakers(this.#now());
      if (
        this.#laneExecuting(concurrencyKey, limit) < limit &&
        (!this.#breakers.anyOpen ||
          this.#breakers.mayResume(
            String(raw.task_id),
            runId,
            { score: Number(raw.score), seq: Number(raw.seq) },
            this.#now()
          ))
      ) {
        const now = this.#now();
        const lease = dispatchLease !== undefined && dispatchLease >= now ? dispatchLease + 1 : now;
        this.#moving(
          runId,
          () =>
            this.#sql.exec(
              `UPDATE queue_item SET state = 'executing', resume_at = NULL, pending_version = NULL, dispatch_ack = 1,
                   leased_at = ?, dispatch_lease = ? WHERE run_id = ?`,
              now,
              lease,
              runId
            ),
          concurrencyKey === undefined ? 1 : 0
        );
        if (state === "pending") this.#bumpPendingCount(-1);
        return lease;
      }
      // Keep the original score so a resumed run retains its queue position.
      this.#setPending(runId, concurrencyKey, String(raw.task_id));
      if (state === "parked") this.#bumpPendingCount(1);
      return false;
    }

    /**
     * Release a run's slot as soon as it suspends.
     *
     * `resumeAt` is when the run expects to be back, for the waits that know:
     * a sleep, a step retry backoff, and a token wait with a timeout. It is
     * recorded so the parked sweep in `#dispatch` can tell a run that is late
     * from one that is simply waiting. A caller that omits it (a token wait
     * with no timeout) parks with NULL and is left to its completion, which
     * is the only thing that can end that wait.
     *
     * `pendingVersion` marks a run whose task nothing serves. It parks with no
     * resume time, because no amount of waiting makes it due, and this shard
     * checks for the task from then on. See `#checkPendingVersion`. The reply
     * says so, and the run releases again until it hears it.
     *
     * `pass` is what the run says about its own passes: the code its latest
     * one ran on and whether it drifted. It is kept on the item for
     * `queuePreflight`.
     *
     * An item waiting for admission (`pending`) is never parked here. Only
     * the run's own `acquire` puts an item there, after the park this release
     * describes, so a release that finds one is a late copy of an earlier
     * park: the run sends each release inside a retry, and a copy whose first
     * attempt landed and whose reply was lost arrives again. Parking the item
     * then would take a run that already consumed its wake out of line with
     * nothing left to bring it back. An executing item parks, and so does a
     * parked one: a run re-kicked by the parked sweep runs its pass without
     * leaving `parked`, and a `pending-version` run releases again until a
     * queue confirms the mark.
     *
     * `chain` counts the engine calls between this one and the start of its
     * call chain, for the dispatch the freed slot runs (see
     * `DISPATCH_CHAIN_MAX`).
     *
     * `lease` is the lease number the parking pass held its slot under. A
     * late copy can also find the item executing again, or parked by a newer
     * pass: the queue admitted the run again after the first copy landed. A
     * release that carries a lease older than the item's is that copy, and
     * parking on it would give back the slot of the pass running now (the
     * lane then runs one over its limit) or overwrite the resume time the
     * newer park recorded. So it parks nothing. A release without a lease
     * (a pass that served no dispatch) parks as it is. A `pending-version`
     * release is never set aside: its run waits for the confirmation in the
     * reply.
     */
    async release(
      runId: RunId,
      resumeAt: number | undefined,
      pendingVersion: boolean,
      pass: QueuePassReport,
      lease?: number,
      chain?: number,
      appFailure?: AppFailure
    ): Promise<QueueReleaseReply> {
      this.#assertRole("queue", "release");
      this.#flushPendingDirectDeletes();
      this.#ensure("queue");
      this.#chain = chain ?? 0;
      const raw = this.#sql
        .exec(`SELECT state, concurrency_key, dispatch_lease, task_id FROM queue_item WHERE run_id = ?`, runId)
        .toArray()[0] as Record<string, unknown> | undefined;
      const tracked = raw !== undefined;
      const itemState = raw === undefined ? undefined : (String(raw.state) as QueueRow["state"]);
      const itemKey = raw === undefined || raw.concurrency_key === null ? undefined : String(raw.concurrency_key);
      const itemLease = raw === undefined || raw.dispatch_lease === null ? undefined : Number(raw.dispatch_lease);
      const superseded =
        lease !== undefined && !pendingVersion && itemLease !== undefined && itemLease > lease;
      if (superseded) {
        console.warn(
          `[runmill] queue ${this.#who().key}: release of ${runId} from lease ${lease} arrived after ` +
            `lease ${itemLease}; ignoring it`
        );
      } else if (raw !== undefined && itemState !== "pending") {
        this.#park(runId, resumeAt, pendingVersion, pass, itemState === "executing" && itemKey === undefined);
        // What the park says about the run's app (see `breaker.ts`): a pass
        // that failed, or a pass that ran and parked. A failure sent again
        // (`again`) and a pending-version park say nothing either way.
        if (appFailure !== undefined) {
          if (!appFailure.again) this.#breakerVerdict(runId, { failed: appFailure.app }, String(raw.task_id));
        } else if (!pendingVersion) {
          this.#breakerVerdict(runId, "succeeded", String(raw.task_id));
        } else if (this.#breakers.anyOpen) {
          // A probe that found its task missing says nothing of the app; the
          // next probe may go.
          this.#breakers.forget(runId);
        }
      }
      await this.#dispatch(chain);
      // A `pending-version` release that found the item in line is confirmed
      // as well: the line dispatches the run, which is all the mark is for.
      return { tracked, pendingVersion: tracked && pendingVersion };
    }

    /**
     * Put this shard's runs that wait for one of `taskIds` back in line, for an
     * app registration that serves those tasks. The runs go through admission
     * like any queued item, so the lane's concurrency holds however many come
     * back at once. Repeated calls are safe: an item moves once, and a run
     * whose task is still missing parks again on its next pass.
     *
     * A registration asks every shard of every queue the app's tasks use,
     * most of which never held one of their runs. A shard that never stored
     * anything answers without creating storage, so the call stays a read.
     */
    async wakePendingVersion(args: { env: string; queue: string; taskIds: string[] }): Promise<number> {
      if (!this.#hasStorage()) return 0;
      this.#ensure();
      // A queue that never received work holds nothing to wake.
      if (!this.#named()) return 0;
      this.#assertRole("queue", "wakePendingVersion");
      const woken = this.#requeuePendingVersion(args.taskIds);
      if (woken > 0) await this.#dispatch();
      return woken;
    }

    /**
     * A `pending-version` run that was woken directly, by a completed token or
     * its own retry, found its task back. Its own item goes back in line
     * whether or not it carries the mark, because a release whose mark never
     * landed leaves it without one, and the run is the only party that knows
     * what that item waits for. Every marked item of the same task on this
     * shard goes with it: they wait on the same thing. Admission then starts
     * them under the lane's concurrency, the rate limit, and a pause.
     *
     * The run's own item is given the mark first and then moved with the
     * rest, so it is metered and recorded as put back like any of them: if
     * its pass does not find the task after all, its next park is known for
     * a run this shard sent back and not taken for a task newly missing.
     *
     * `tracked` is false when this shard holds no item for the run, which only
     * an untracked run has; that run goes ahead on its own.
     */
    async requeuePendingVersion(runId: RunId, chain?: number): Promise<{ tracked: boolean }> {
      this.#assertRole("queue", "requeuePendingVersion");
      this.#ensure();
      this.#chain = chain ?? 0;
      const item = this.#loadItem(runId);
      if (!item) return { tracked: false };
      this.#sql.exec(`UPDATE queue_item SET pending_version = 1 WHERE run_id = ? AND state = 'parked'`, runId);
      const moved = this.#requeuePendingVersion([item.taskId]);
      if (moved > 0) await this.#dispatch(chain);
      return { tracked: true };
    }

    /**
     * Whether this object has ever stored anything. Reading it creates
     * nothing, which is the point: a call that only asks must not bring a
     * queue shard into existence.
     */
    #hasStorage(expectedRole?: DORole): boolean {
      this.#ensure(expectedRole);
      return this.#stored;
    }

    /**
     * Move parked pending-version items of these tasks back to `pending`,
     * keeping their score so they keep their place. Returns how many moved.
     * Each is metered: its next admission spends a rate token (see
     * `#admitDue`).
     * A shard left with no marked item stops its check ladder.
     */
    #requeuePendingVersion(taskIds: string[]): number {
      if (taskIds.length === 0) return 0;
      const marks = taskIds.map(() => "?").join(", ");
      const where = `pending_version = 1 AND state = 'parked' AND task_id IN (${marks})`;
      // Counted and moved without an await between them, so nothing else can
      // move an item in the gap.
      const n = Number(
        this.#sql.exec(`SELECT COUNT(*) AS n FROM queue_item WHERE ${where}`, ...taskIds).toArray()[0]?.n ?? 0
      );
      if (n === 0) return 0;
      const moved = this.#sql
        .exec(`SELECT DISTINCT task_id FROM queue_item WHERE ${where}`, ...taskIds)
        .toArray()
        .map((r) => String((r as Record<string, unknown>).task_id));
      this.#sql.exec(
        `UPDATE queue_item SET state = 'pending', pending_version = NULL, resume_at = NULL, metered = 1
           WHERE ${where}`,
        ...taskIds
      );
      this.#bumpPendingCount(n);
      // Items back in line in any lane: what admission knew about held lanes goes.
      this.#heldLanes.clear();
      this.#noteRequeued(moved, this.#now());
      this.#settlePendingVersionLadder();
      return n;
    }

    /**
     * Remember which tasks this shard just put back in line, and on which
     * rung of its check ladder, so a run that parks again soon after does
     * not start the ladder over. See `#markPendingVersion`.
     *
     * Held in `_rm_meta` as `{ taskId: [at, rung] }`. An entry is dropped
     * on a later write once it no longer matters (see `#requeuedTasks`), so
     * the map stays as small as the set of tasks requeued lately.
     */
    #noteRequeued(taskIds: string[], now: number): void {
      if (taskIds.length === 0) return;
      const rung = Number(this.#meta("pv_check_rung") ?? 0);
      const held = this.#requeuedTasks(now);
      for (const taskId of taskIds) held[taskId] = [now, rung];
      this.#setMeta("pv_requeued", JSON.stringify(held));
    }

    /**
     * Requeue records that still say something: the task was put back in
     * line within the interval of the rung the record was made on, or one of
     * its runs has not run a pass since it parked. The second holds however
     * long such a run waits in line, behind a full lane, a spent rate limit,
     * or a pause, so a run that parks again after a long wait is still
     * recognized as one this shard sent back, not as a task newly missing.
     */
    #requeuedTasks(now: number): Record<string, [number, number]> {
      const raw = this.#meta("pv_requeued");
      if (raw === undefined) return {};
      const out: Record<string, [number, number]> = {};
      for (const [taskId, [at, rung]] of Object.entries(JSON.parse(raw) as Record<string, [number, number]>)) {
        const unproven = () =>
          this.#sql.exec(`SELECT 1 FROM queue_item WHERE metered = 1 AND task_id = ? LIMIT 1`, taskId).toArray()
            .length > 0;
        if (now - at <= pvCheckDelay(rung) || unproven()) out[taskId] = [at, rung];
      }
      return out;
    }

    /** Task ids this shard holds parked `pending-version` items of. */
    #pendingVersionTasks(): string[] {
      return this.#sql
        .exec(`SELECT DISTINCT task_id FROM queue_item WHERE pending_version = 1`)
        .toArray()
        .map((r) => String((r as Record<string, unknown>).task_id));
    }

    /**
     * Drop the check ladder once nothing on this shard is marked. Any path
     * that removes a marked item may leave the ladder armed for nothing, and
     * the check itself tidies up then, so this is an early stop rather than
     * the only one.
     */
    #settlePendingVersionLadder(): void {
      if (this.#meta("pv_check_at") === undefined) return;
      const any = this.#sql.exec(`SELECT 1 FROM queue_item WHERE pending_version = 1 LIMIT 1`).toArray();
      if (any.length > 0) return;
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key IN ('pv_check_at', 'pv_check_rung')`);
    }

    /**
     * A task just became marked on this shard: the first of its runs here
     * parked because nothing serves it.
     *
     * Usually that is a task that just went missing, the one most likely to
     * be fixed soon, so the check ladder starts over at its first rung and
     * the operator is told: one warning in the Worker's logs and a
     * `task.missing` alert. An item of a task already marked changes
     * nothing, so a producer that keeps triggering a removed task does not
     * hold the shard on its first rung or repeat the alert. An earlier check
     * already armed is kept.
     *
     * The exception is a task this shard put back in line within the
     * interval of the rung it was on, or whose runs it put back have not all
     * run a pass since. Under a gradual deployment the shard
     * can run code that registers the task while the runs land on code that
     * does not, and every check would requeue them only for them to park
     * again. Starting over each time would repeat that every minute for as
     * long as the split lasts, at the cost of a dispatch and a lane slot per
     * run. The ladder resumes at the rung the requeue was made on instead,
     * so it keeps climbing, and nothing new is announced.
     */
    #markPendingVersion(taskId: string, runId: RunId, now: number): void {
      const recent = this.#requeuedTasks(now)[taskId];
      if (recent !== undefined) {
        if (this.#meta("pv_check_at") === undefined) {
          this.#setMeta("pv_check_rung", String(recent[1]));
          this.#setMeta("pv_check_at", String(now + pvCheckDelay(recent[1])));
        }
        return;
      }
      const at = now + pvCheckDelay(0);
      const armed = this.#meta("pv_check_at");
      this.#setMeta("pv_check_rung", "0");
      if (armed === undefined || Number(armed) > at) this.#setMeta("pv_check_at", String(at));
      const queue = baseQueueName(this.#who().key);
      console.warn(
        `[runmill] queue ${this.#who().key}: runs of task "${taskId}" are parked as pending-version ` +
          `because nothing deployed serves the task. They resume when a deploy or an app serves it again.`
      );
      if (!alertRules.some((r) => r.on === "task.missing")) return;
      const env = this.#who().env;
      const event: AlertEvent = { type: "task.missing", taskId, queue, runId, at: now };
      this.ctx.waitUntil(
        retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(env)) as AlertStubApi;
          return hub.notifyAlert({ env, event });
        }).catch((err) => console.error(`[runmill] task.missing alert for "${taskId}" failed`, err))
      );
    }

    /**
     * This shard's own check for the tasks its `pending-version` items wait
     * for, when the ladder says one is due. See the ladder's constants.
     *
     * The check is also due on the first dispatch of every instance that
     * holds such items. An object only picks up new code in a fresh
     * instance: after a plain deploy every instance is replaced, and under a
     * gradual deployment an object moves when it is next assigned to the new
     * version. So a fresh instance is the first moment this shard may run
     * code that brings a missing task back. A shard with no marked item pays
     * one indexed read for that, once per instance. A queue that has nothing
     * to dispatch gets no event, so this can come late or not at all; the
     * ladder covers that.
     *
     * The registry of this instance answers first, then one read of the app
     * registry covers every task it does not register. Items of a task found
     * served go back in line through the same move an app registration makes.
     * An app registry that does not answer is not a verdict: those items stay
     * marked and the next rung tries again. The rung is claimed before the
     * read, so two dispatches that overlap on the read make one check.
     *
     * It runs inside a dispatch, so a check that is due costs that one
     * dispatch an app registry read, at most once per rung.
     */
    async #checkPendingVersion(now: number): Promise<void> {
      if (!this.#pendingVersionCheckDue(now)) return;
      const waiting = this.#pendingVersionTasks();
      if (waiting.length === 0) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key IN ('pv_check_at', 'pv_check_rung')`);
        return;
      }
      const rung = Number(this.#meta("pv_check_rung") ?? 0) + 1;
      this.#setMeta("pv_check_rung", String(rung));
      this.#setMeta("pv_check_at", String(now + pvCheckDelay(rung)));
      const back = waiting.filter((taskId) => registry[taskId] !== undefined);
      const rest = waiting.filter((taskId) => registry[taskId] === undefined);
      if (rest.length > 0) {
        const env = this.#who().env;
        try {
          const served = await retryDOCall(() =>
            (this.#stubFor(appsDOName(env)) as AppsStubApi).appTasksServed({ env, taskIds: rest })
          );
          back.push(...served.filter((taskId) => rest.includes(taskId)));
        } catch (err) {
          console.warn(
            `[runmill] queue ${this.#who().key}: app registry unavailable for the pending-version check; ` +
              `trying again at the next one`,
            err
          );
        }
      }
      const woken = this.#requeuePendingVersion(back);
      if (woken > 0) {
        console.log(
          `[runmill] queue ${this.#who().key}: ${woken} run(s) waiting for ` +
            `${back.join(", ")} are back in line now that the task is served`
        );
      }
    }

    /**
     * Whether this shard's pending-version check is due at `now`, with the
     * first-dispatch-of-an-instance rule of `#checkPendingVersion` applied.
     */
    #pendingVersionCheckDue(now: number): boolean {
      if (!this.#pendingVersionStartChecked) {
        this.#pendingVersionStartChecked = true;
        const any = this.#sql.exec(`SELECT 1 FROM queue_item WHERE pending_version = 1 LIMIT 1`).toArray();
        if (any.length > 0) this.#setMeta("pv_check_at", String(now));
      }
      const due = this.#meta("pv_check_at");
      return due !== undefined && Number(due) <= now;
    }

    /**
     * `chain` counts the engine calls between this one and the start of its
     * call chain, which the dispatch this runs continues (see
     * `DISPATCH_CHAIN_MAX`). A finish without one counts as the head of a
     * chain.
     */
    async finish(
      runId: RunId,
      status: "completed" | "failed" | "canceled",
      chain?: number,
      indexWrite?: IndexWriteSpec
    ): Promise<void> {
      this.#assertRole("queue", "finish");
      this.#ensure("queue");
      this.#chain = chain ?? 0;
      // A run that finished ran its body, so its app is serving; a canceled
      // probe says nothing, and the next probe may go (see `breaker.ts`).
      if (this.#breakers.size > 0) {
        if (status === "canceled") this.#breakers.forget(runId);
        else this.#breakerVerdict(runId, "succeeded");
      }
      if (indexWrite !== undefined) {
        await this.#finishSettled(runId, { status, indexWrite }, chain ?? 0, true);
        await this.#dispatch(chain);
        return;
      }
      await this.#completeDirectFinish(runId, status, chain ?? 0, true);
    }

    /**
     * Delete a settled run's queue item and (on the warm default-lane path)
     * admit its replacement in a single SQLite transaction (one output gate on
     * Cloudflare), skipping extra dispatch awaits when the live alarm already
     * covers the next sweep window.
     */
    async #completeDirectFinish(
      runId: RunId,
      status: "completed" | "failed" | "canceled",
      chain: number,
      awaitDispatch: boolean
    ): Promise<void> {
      const now = this.#now();
      const rate = this.#rateLimit();
      const paused = this.#paused();
      const keyedEmpty = this.#joinedQueueDir ? this.#laneCheckEmpty() : false;
      const toKick: Array<{ runId: RunId; row: QueueRow; lease: number }> = [];
      let deletedAny = false;
      let fastDispatched = false;
      const dispatchChain = Math.max(chain, this.#chain);
      const bufferedDeletes = this.#pendingDirectDeletes.length > 0 ? this.#pendingDirectDeletes : undefined;
      this.#tx(() => {
        if (bufferedDeletes !== undefined) {
          this.#drainDirectDeletesInTx(bufferedDeletes);
        }
        if (status !== "completed") this.#releaseCallerKeys(runId);
        const deleted = this.#moving(
          runId,
          () =>
            this.#sql
              .exec(`DELETE FROM queue_item WHERE run_id = ? RETURNING state, concurrency_key`, runId)
              .toArray(),
          (rows) => (rows.length > 0 && rows[0]!.state === "executing" && rows[0]!.concurrency_key === null ? -1 : 0)
        );
        if (deleted.length === 0) return;
        if (deleted[0]!.state === "pending") this.#bumpPendingCount(-1);
        this.#lineLeft(deleted);
        deletedAny = true;
        if (
          this.#joinedQueueDir &&
          !paused &&
          dispatchChain < DISPATCH_CHAIN_MAX &&
          keyedEmpty &&
          !this.#pendingVersionCheckDue(now) &&
          !this.#laneCheckDue()
        ) {
          const due = this.#admitDue(now, true);
          this.#handedOff = false;
          if (due.length > 0) {
            const fresh = due.filter((item) => item.fresh).length;
            if (rate && fresh > 0) this.#rateSpend(now, fresh, rate);
            for (const { runId: nextId, fresh: spent, raw } of due) {
              const row = this.#queueRow(raw);
              const lease =
                row.dispatchLease !== undefined && row.dispatchLease >= now ? row.dispatchLease + 1 : now;
              this.#moving(
                nextId,
                () =>
                  this.#sql.exec(
                    `UPDATE queue_item SET state = 'executing', started = 1, leased_at = ?, dispatch_lease = ?,
                         resume_at = NULL, token_at = ?, dispatch_ack = 0 WHERE run_id = ?`,
                    now,
                    lease,
                    rate && spent ? now : null,
                    nextId
                  ),
                row.concurrencyKey === undefined ? 1 : 0
              );
              toKick.push({ runId: nextId, row, lease });
            }
            this.#bumpPendingCount(-due.length);
          }
          fastDispatched = true;
        }
      });
      if (bufferedDeletes !== undefined) {
        this.#pendingDirectDeletes = [];
        this.#gauge("pendingDirectDeletes", 0);
        this.#clearDirectDeleteTimer();
      }
      for (const { runId: nextId, row, lease } of toKick) {
        this.#kickAdmitted(nextId, row, lease, now, dispatchChain, row.started, undefined, false, true);
      }
      if (!deletedAny) return;
      if (fastDispatched) {
        // Proactively reset `#chain` via an immediate alarm while all slots stay
        // full, so pure-drain backlogs cycle 0 -> 2 -> 4 -> 6 -> 0 without ever
        // pausing to drain slots to zero or dumping a full shard into one alarm.
        if (dispatchChain >= DISPATCH_CHAIN_MAX - 2 && toKick.length > 0) {
          await this.#armQueueAlarm(Date.now() + 1);
        }
        const leaseTimeoutMs = scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
        const lostDispatchMs = this.#lostDispatchMs(leaseTimeoutMs);
        const alarmCovered =
          this.#queueSweepDueAt !== undefined &&
          now < this.#queueSweepDueAt &&
          this.#alarmCovers(now + lostDispatchMs - this.#clockOffset);
        if (alarmCovered) {
          this.#purgeExpiredKeys();
          this.#checkDepth(
            this.#sampleDepth({
              executing: this.#defaultExecuting,
            })
          );
          return;
        }
      }
      if (awaitDispatch) {
        await this.#dispatch(dispatchChain);
      } else {
        this.#requestDispatch(dispatchChain);
      }
    }

    /** Delete the keys a run holds, except the `child:` key of a derived run. */
    #releaseCallerKeys(runId: RunId): void {
      // The keys of its own an item can hold besides its `child:` key are
      // the ones it keeps (see `#admit` and `itemKeys`); a key a later run
      // took over after it expired is that run's now, and stays.
      const keys = itemKeys(this.#loadItem(runId)?.idemKey).filter((k) => !k.startsWith(CHILD_KEY_PREFIX));
      if (keys.length === 0 || !this.#has("idem")) return;
      for (const key of keys) this.#sql.exec(`DELETE FROM idem WHERE key = ? AND run_id = ?`, key, runId);
    }

    /**
     * Finish the item a dispatch reached a settled run for.
     *
     * A settled run never runs a pass again, so it never calls `finish`
     * again either: an item that names it, however it got there, would be
     * re-dispatched by the lease watchdog every lease period for good, and
     * would hold its slot all that time. Whatever admitted it, the run's
     * reply to the dispatch says it has settled, and that is when the item
     * goes. The answer comes to the queue that sent the dispatch, which is
     * the one holding the item, even when the run itself was first started
     * through another shard.
     *
     * A run that settled during the dispatch's own pass answers the same way.
     * Its own finish has usually landed by then, and with the item gone there
     * is nothing to do; one still on its way finds nothing left to delete.
     */
    #clearDirectDeleteTimer(): void {
      if (this.#directDeleteTimer !== undefined) {
        clearTimeout(this.#directDeleteTimer);
        this.#directDeleteTimer = undefined;
      }
      if (this.#directDeleteResolve !== undefined) {
        const resolve = this.#directDeleteResolve;
        this.#directDeleteResolve = undefined;
        resolve();
      }
    }

    /** Execute buffered `DELETE FROM queue_item` inside an already-open `#tx`. */
    #drainDirectDeletesInTx(batch: readonly RunId[]): void {
      if (batch.length === 0) return;
      const placeholders = batch.map(() => "?").join(", ");
      const deleted = this.#moving(
        batch[0]!,
        () =>
          this.#sql
            .exec(`DELETE FROM queue_item WHERE run_id IN (${placeholders}) RETURNING state, concurrency_key`, ...batch)
            .toArray(),
        (rows) => -rows.filter((r) => r.state === "executing" && r.concurrency_key === null).length
      );
      let pendingDeleted = 0;
      for (const r of deleted) if (r.state === "pending") pendingDeleted++;
      if (pendingDeleted > 0) this.#bumpPendingCount(-pendingDeleted);
      this.#lineLeft(deleted);
    }

    /** Flush any buffered direct-admit deletes synchronously in a single `#tx`. */
    #flushPendingDirectDeletes(): void {
      if (this.#pendingDirectDeletes.length === 0) {
        this.#clearDirectDeleteTimer();
        return;
      }
      const batch = this.#pendingDirectDeletes;
      this.#tx(() => this.#drainDirectDeletesInTx(batch));
      this.#pendingDirectDeletes = [];
      this.#gauge("pendingDirectDeletes", 0);
      this.#clearDirectDeleteTimer();
    }

    async #finishSettled(
      runId: RunId,
      reply: { status?: RunStatus; indexWrite?: IndexWriteSpec; batchNotify?: BatchNotifySpec } | void,
      chain = 0,
      direct = false,
      enqueuesAtKick?: number
    ): Promise<void> {
      const status = reply?.status;
      if (status !== "completed" && status !== "failed" && status !== "canceled") return;
      // A probe whose start found its run already settled (canceled before
      // it began, say) ran no pass: the next probe may go.
      if (this.#breakers.anyOpen) this.#breakers.forget(runId);
      if (reply?.indexWrite === undefined && reply?.batchNotify === undefined) {
        if (!direct) {
          if (this.#sql.exec(`SELECT 1 FROM queue_item WHERE run_id = ?`, runId).toArray().length === 0) return;
        } else if (
          status === "completed" &&
          this.#joinedQueueDir &&
          !this.#paused() &&
          this.#laneCheckEmpty() &&
          this.#counted.pending.at !== undefined &&
          this.#counted.pending.n === 0 &&
          this.#defaultExecuting !== undefined &&
          this.#defaultExecuting < this.#concurrency() - 2 &&
          Date.now() - this.#lastEnqueueAt < scaledMs(DIRECT_DELETE_WINDOW_MS) &&
          // Only when another enqueue has come in since this run was kicked:
          // a run alone on its shard has nothing to piggyback on, and whether
          // its finish fell inside the window or not was a race between its
          // own enqueue and its own pass. Buffering it then cost a dispatch
          // that the direct delete below skips, and left that dispatch's
          // empty sweep state for the next enqueue to rebuild.
          (enqueuesAtKick === undefined || this.#enqueues > enqueuesAtKick) &&
          this.#pendingDirectDeletes.length + 1 < DIRECT_DELETE_MAX
        ) {
          const now = this.#now();
          const leaseTimeoutMs = scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
          const lostDispatchMs = this.#lostDispatchMs(leaseTimeoutMs);
          if (
            this.#queueSweepDueAt !== undefined &&
            now < this.#queueSweepDueAt &&
            this.#alarmCovers(now + lostDispatchMs - this.#clockOffset)
          ) {
            this.#pendingDirectDeletes.push(runId);
            this.#gauge("pendingDirectDeletes", this.#pendingDirectDeletes.length);
            if (this.#directDeleteTimer === undefined) {
              const wait = new Promise<void>((resolve) => {
                this.#directDeleteResolve = resolve;
                this.#directDeleteTimer = setTimeout(() => {
                  this.#directDeleteTimer = undefined;
                  this.#flushPendingDirectDeletes();
                  this.#requestDispatch(chain);
                }, scaledMs(DIRECT_DELETE_FLUSH_MS));
              });
              this.ctx.waitUntil(wait);
            }
            return;
          }
        }
        await this.#completeDirectFinish(runId, status, chain, !direct);
        return;
      }
      if (this.#finishingIds.has(runId)) return;
      this.#finishingIds.add(runId);
      this.#gauge("finishingIds", this.#finishingIds.size);
      return new Promise<void>((resolve) => {
        if (reply?.batchNotify !== undefined) {
          this.#pendingBatchFinishes.push({
            runId,
            status,
            chain,
            indexWrite: reply.indexWrite,
            batchNotify: reply.batchNotify,
            resolve,
          });
          this.#gauge("pendingBatchFinishes", this.#pendingBatchFinishes.length);
          if (this.#batchFinishTimer === undefined) {
            this.#batchFinishTimer = setTimeout(() => {
              this.#batchFinishTimer = undefined;
              void this.#drainBatchFinishSlice();
            }, 0);
          }
          return;
        }
        this.#pendingFinishes.push({
          runId,
          status,
          chain,
          indexWrite: reply?.indexWrite,
          resolve,
        });
        this.#gauge("pendingFinishes", this.#pendingFinishes.length);
        if (this.#activeFinishFlushes === 0) {
          this.#scheduleFinishWorker();
        } else if (
          this.#pendingFinishes.length >= FINISH_BATCH_EAGER &&
          this.#activeFinishFlushes < MAX_CONCURRENT_FINISH_FLUSHES
        ) {
          void this.#runFinishWorker();
        }
      });
    }

    #scheduleFinishWorker(): void {
      if (this.#finishMicrotaskScheduled) return;
      this.#finishMicrotaskScheduled = true;
      queueMicrotask(() => {
        this.#finishMicrotaskScheduled = false;
        if (this.#pendingFinishes.length > 0 && this.#activeFinishFlushes < MAX_CONCURRENT_FINISH_FLUSHES) {
          void this.#runFinishWorker();
        }
      });
    }

    /**
     * Drain non-batch settled runs in bounded concurrent slices. Up to
     * `MAX_CONCURRENT_FINISH_FLUSHES` workers run concurrently so a slow index
     * or tag shard never stalls slot release for unrelated runs, and no worker
     * ever awaits `#dispatch()` (dispatch runs coalesced in the background).
     */
    async #runFinishWorker(): Promise<void> {
      this.#activeFinishFlushes += 1;
      try {
        while (this.#pendingFinishes.length > 0) {
          const batch = this.#pendingFinishes.splice(0, FINISH_BATCH_MAX);
          this.#gauge("pendingFinishes", this.#pendingFinishes.length);
          await this.#flushFinishSlice(batch);
        }
      } finally {
        this.#activeFinishFlushes -= 1;
        if (this.#pendingFinishes.length > 0 && this.#activeFinishFlushes === 0) {
          this.#scheduleFinishWorker();
        }
      }
    }

    /**
     * Drain batch-member settled runs independently per macrotask slice so
     * concurrent members coalesce into one `settleBatchMembers` RPC while
     * reentrant finishes (parent waking and finishing on the same queue) never
     * deadlock.
     */
    async #drainBatchFinishSlice(): Promise<void> {
      const batch = this.#pendingBatchFinishes.splice(0, 64);
      this.#gauge("pendingBatchFinishes", this.#pendingBatchFinishes.length);
      if (batch.length === 0) return;
      if (this.#pendingBatchFinishes.length > 0 && this.#batchFinishTimer === undefined) {
        this.#batchFinishTimer = setTimeout(() => {
          this.#batchFinishTimer = undefined;
          void this.#drainBatchFinishSlice();
        }, 0);
      }
      await this.#flushFinishSlice(batch);
    }

    /** Coalesce background `#dispatch` triggers from concurrent finish slices. */
    #requestDispatch(chain: number): void {
      if (!this.#dispatchPendingChain) {
        this.#dispatchNextChain = chain;
        this.#dispatchPendingChain = true;
      } else if (chain < this.#dispatchNextChain) {
        this.#dispatchNextChain = chain;
      }
      if (this.#dispatchInFlight) {
        this.#dispatchAgain = true;
        return;
      }
      if (this.#dispatchScheduled) return;
      this.#dispatchScheduled = true;
      queueMicrotask(() => {
        this.#dispatchScheduled = false;
        this.ctx.waitUntil(this.#runCoalescedDispatch());
      });
    }

    async #runCoalescedDispatch(): Promise<void> {
      if (this.#dispatchInFlight) {
        this.#dispatchAgain = true;
        return;
      }
      this.#dispatchInFlight = true;
      try {
        for (;;) {
          this.#dispatchAgain = false;
          const chain = this.#dispatchPendingChain ? this.#dispatchNextChain : 0;
          this.#dispatchNextChain = 0;
          this.#dispatchPendingChain = false;
          await this.#dispatch(chain);
          if (!this.#dispatchAgain) return;
        }
      } catch (err) {
        console.error(`[runmill] queue ${this.#who().key}: coalesced dispatch failed`, err);
      } finally {
        this.#dispatchInFlight = false;
      }
    }

    async #flushFinishSlice(
      batch: Array<{
        runId: RunId;
        status: "completed" | "failed" | "canceled";
        chain: number;
        indexWrite?: IndexWriteSpec;
        batchNotify?: BatchNotifySpec;
        resolve: () => void;
      }>
    ): Promise<void> {
      try {
        const failedIds = new Set<RunId>();
        const byIndex = new Map<string, { env: string; key: string; rows: IndexRow[]; runIds: RunId[] }>();
        const byTag = new Map<string, { env: string; tag: string; rows: IndexRow[]; runIds: RunId[] }>();
        const byBatch = new Map<
          string,
          {
            env: string;
            batchId: BatchId;
            chain: number;
            members: Array<{
              runId: RunId;
              ok: boolean;
              outputJson?: string;
              error?: { name: string; message: string };
              dataRole?: Role;
            }>;
          }
        >();
        for (const item of batch) {
          const iw = item.indexWrite;
          if (iw !== undefined) {
            let ig = byIndex.get(iw.at);
            if (ig === undefined) {
              ig = { env: iw.env, key: iw.key, rows: [], runIds: [] };
              byIndex.set(iw.at, ig);
            }
            ig.rows.push(iw.row);
            ig.runIds.push(item.runId);
            for (const tag of iw.tags) {
              const tagName = tagDOName(iw.env, tag);
              let tg = byTag.get(tagName);
              if (tg === undefined) {
                tg = { env: iw.env, tag, rows: [], runIds: [] };
                byTag.set(tagName, tg);
              }
              tg.rows.push(iw.row);
              tg.runIds.push(item.runId);
            }
          }
          const bn = item.batchNotify;
          if (bn !== undefined) {
            const batchName = batchDOName(bn.env, bn.batchId);
            let bg = byBatch.get(batchName);
            if (bg === undefined) {
              bg = { env: bn.env, batchId: bn.batchId, chain: item.chain + 1, members: [] };
              byBatch.set(batchName, bg);
            }
            if (item.chain + 1 < bg.chain) bg.chain = item.chain + 1;
            bg.members.push({
              runId: bn.runId,
              ok: bn.ok,
              outputJson: bn.outputJson,
              error: bn.error,
              ...(bn.dataRole !== undefined ? { dataRole: bn.dataRole } : {}),
            });
          }
        }
        const flushes: Array<Promise<void>> = [];
        for (const [targetName, g] of byIndex) {
          flushes.push(
            retryDOCall(() => {
              const stub = this.#stubFor(targetName) as IndexStubApi;
              return g.rows.length === 1
                ? stub.upsertIndexRun({ env: g.env, key: g.key, row: g.rows[0]! })
                : stub.upsertIndexRuns({ env: g.env, key: g.key, rows: g.rows });
            }).catch((err) => {
              console.error(`[runmill] batched index write to ${targetName} failed`, err);
              for (const id of g.runIds) failedIds.add(id);
            })
          );
        }
        for (const [targetName, g] of byTag) {
          flushes.push(
            retryDOCall(() => {
              const stub = this.#stubFor(targetName) as TagStubApi;
              return g.rows.length === 1
                ? stub.upsertTagRun({ env: g.env, key: g.tag, row: g.rows[0]! })
                : stub.upsertTagRuns({ env: g.env, key: g.tag, rows: g.rows });
            }).catch((err) => {
              console.error(`[runmill] batched tag write to ${targetName} failed`, err);
              for (const id of g.runIds) failedIds.add(id);
            })
          );
        }
        for (const [targetName, g] of byBatch) {
          flushes.push(
            retryDOCall(() => {
              const stub = this.#stubFor(targetName) as BatchStubApi;
              if (g.members.length === 1) {
                const m = g.members[0]!;
                return stub.settleBatchMember({
                  env: g.env,
                  batchId: g.batchId,
                  runId: m.runId,
                  ok: m.ok,
                  outputJson: m.outputJson,
                  error: m.error,
                  dataRole: m.dataRole,
                  chain: g.chain,
                });
              }
              return stub.settleBatchMembers({
                env: g.env,
                batchId: g.batchId,
                members: g.members,
                chain: g.chain,
              });
            }).catch((err) => {
              console.error(`[runmill] batched settle to ${targetName} failed`, err);
              for (const m of g.members) failedIds.add(m.runId);
            })
          );
        }
        if (flushes.length > 0) await Promise.all(flushes);
        let anyDeleted = false;
        let minChain = Number.POSITIVE_INFINITY;
        const now = this.#now();
        const rate = this.#rateLimit();
        const paused = this.#paused();
        const keyedEmpty = this.#joinedQueueDir ? this.#laneCheckEmpty() : false;
        const toKick: Array<{ runId: RunId; row: QueueRow; lease: number }> = [];
        let fastDispatched = false;
        let dispatchChain = 0;
        this.#tx(() => {
          for (const item of batch) {
            if (failedIds.has(item.runId)) continue;
            if (item.status !== "completed") this.#releaseCallerKeys(item.runId);
            const deleted = this.#moving(
              item.runId,
              () =>
                this.#sql
                  .exec(`DELETE FROM queue_item WHERE run_id = ? RETURNING state, concurrency_key`, item.runId)
                  .toArray(),
              (rows) => (rows.length > 0 && rows[0]!.state === "executing" && rows[0]!.concurrency_key === null ? -1 : 0)
            );
            if (deleted.length > 0) {
              if (deleted[0]!.state === "pending") this.#bumpPendingCount(-1);
              this.#lineLeft(deleted);
              anyDeleted = true;
              if (item.chain < minChain) minChain = item.chain;
            }
          }
          dispatchChain = Math.max(Number.isFinite(minChain) ? minChain : 0, this.#chain);
          // Combine finish deletes and replacement admissions into one SQLite
          // transaction (one output gate on Cloudflare) on the warm default-lane path.
          if (
            anyDeleted &&
            flushes.length === 0 &&
            this.#joinedQueueDir &&
            !paused &&
            dispatchChain < DISPATCH_CHAIN_MAX &&
            keyedEmpty &&
            !this.#pendingVersionCheckDue(now) &&
            !this.#laneCheckDue()
          ) {
            const due = this.#admitDue(now, true);
            this.#handedOff = false;
            if (due.length > 0) {
              const fresh = due.filter((item) => item.fresh).length;
              if (rate && fresh > 0) this.#rateSpend(now, fresh, rate);
              for (const { runId, fresh: spent, raw } of due) {
                const row = this.#queueRow(raw);
                const lease =
                  row.dispatchLease !== undefined && row.dispatchLease >= now ? row.dispatchLease + 1 : now;
                this.#moving(
                  runId,
                  () =>
                    this.#sql.exec(
                      `UPDATE queue_item SET state = 'executing', started = 1, leased_at = ?, dispatch_lease = ?,
                           resume_at = NULL, token_at = ?, dispatch_ack = 0 WHERE run_id = ?`,
                      now,
                      lease,
                      rate && spent ? now : null,
                      runId
                    ),
                  row.concurrencyKey === undefined ? 1 : 0
                );
                toKick.push({ runId, row, lease });
              }
              this.#bumpPendingCount(-due.length);
            }
            fastDispatched = true;
          }
        });
        for (const { runId, row, lease } of toKick) {
          this.#kickAdmitted(runId, row, lease, now, dispatchChain, row.started, undefined, false, true);
        }
        if (anyDeleted) {
          if (fastDispatched) {
            const leaseTimeoutMs = scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
            const lostDispatchMs = this.#lostDispatchMs(leaseTimeoutMs);
            const alarmCovered =
              this.#queueSweepDueAt !== undefined &&
              now < this.#queueSweepDueAt &&
              this.#alarmCovers(now + lostDispatchMs - this.#clockOffset);
            if (alarmCovered) {
              this.#purgeExpiredKeys();
              this.#checkDepth(
                this.#sampleDepth({
                  executing: this.#defaultExecuting,
                })
              );
            } else {
              this.#requestDispatch(dispatchChain);
            }
          } else {
            this.#requestDispatch(dispatchChain);
          }
        }
      } finally {
        for (const item of batch) {
          this.#finishingIds.delete(item.runId);
          item.resolve();
        }
        this.#gauge("finishingIds", this.#finishingIds.size);
      }
    }

    /**
     * Cancel a run whose item has not started executing, and take the item
     * out of line. Returns false when this queue holds no such item, which
     * lets a caller sweep every queue without knowing where the run was
     * routed.
     *
     * The run is settled as canceled the way any canceled run is, so a parent
     * awaiting it, its batch, its index row and its alerts all hear of it:
     * the cancel is planted on the run object, and the run is started from
     * it, which makes it a run born canceled that owes all of those, and whose
     * own `finish` removes the item. Deleting the item alone left a parent
     * waiting on that child forever. The item stays until the run answers, so
     * a lost reply or a reset in between leaves it to be dispatched, which
     * ends the same way.
     */
    async cancelPending(runId: RunId): Promise<boolean> {
      this.#ensure();
      // A queue that never received work holds nothing to cancel.
      if (!this.#named()) return false;
      this.#assertRole("queue", "cancelPending");
      this.#flushPendingDirectDeletes();
      const row = this.#loadItem(runId);
      if (!row || row.state === "executing") return false;
      const stub = () => this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi & RunCancelStubApi;
      await retryDOCall(() => stub().cancel());
      const reply = await retryDOCall(() => stub().start({ ...this.#startArgs(runId, row, this.#now()), brief: true }));
      await this.#finishSettled(runId, reply);
      return true;
    }

    /**
     * Stop admitting work. Enqueues still record and deduplicate items, runs
     * already executing keep their leases, and a parked run may still take a
     * slot back: refusing it would strand the run in the middle of its body.
     *
     * The suffix keeps these apart from the run role's `resume`, because one
     * class serves every role.
     */
    async pauseQueue(): Promise<QueueStats> {
      this.#ensure();
      // A queue that never received work can still be paused ahead of time.
      if (this.#named()) this.#assertRole("queue", "pauseQueue");
      // A queue can be paused before anything was enqueued on it; the pause
      // is kept in a queue's storage, which the first enqueue then names.
      if (!this.#hasStorage()) this.#create("queue");
      this.#setMeta("paused", "1");
      this.#pausedCache = true;
      return this.stats();
    }

    /** Admit work again, starting with everything already due. */
    async resumeQueue(): Promise<QueueStats> {
      this.#ensure();
      if (this.#named()) this.#assertRole("queue", "resumeQueue");
      if (this.#hasStorage()) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'paused'`);
      this.#pausedCache = false;
      if (this.#named()) await this.#dispatch();
      return this.stats();
    }

    /**
     * Which of `runIds` this shard has already admitted. Read only: it writes
     * nothing and it adopts nothing, so asking about a shard that was never
     * contacted answers "none" instead of bringing a queue into existence.
     *
     * A batch whose enqueue kept throwing uses this to tell a response that was
     * lost over work that landed apart from work that never landed. Both the
     * live item and the idempotency record count as admitted: an item is
     * deleted when its run finishes, and the `child:<runId>` record outlives it,
     * so between them a run that was ever admitted is still visible here.
     */
    async queueAdmitted(args: { env: string; queue: string; runIds: RunId[] }): Promise<RunId[]> {
      this.#ensure();
      if (!this.#named()) return [];
      this.#assertRole("queue", "queueAdmitted");
      this.#flushPendingDirectDeletes();
      const found: RunId[] = [];
      for (const runId of args.runIds) {
        const item = this.#sql
          .exec(`SELECT 1 AS n FROM queue_item WHERE run_id = ? LIMIT 1`, runId)
          .toArray();
        if (item.length > 0) {
          found.push(runId);
          continue;
        }
        const admitted = this.#read("idem", `SELECT 1 AS n FROM idem WHERE key = ? LIMIT 1`, childIdemKey(runId));
        if (admitted.length > 0) found.push(runId);
      }
      return found;
    }

    async stats(): Promise<QueueStats> {
      this.#ensure();
      // The test harness may inspect queue names that were never contacted.
      if (!this.#named()) {
        return {
          pending: 0,
          executing: 0,
          parked: 0,
          duePending: 0,
          lanes: 0,
          paused: this.#paused(),
        };
      }
      this.#assertRole("queue", "stats");
      this.#flushPendingDirectDeletes();
      // A dashboard polls this on every shard, so no figure reads the
      // backlog on every call. Each figure is paced on its own size, as the
      // depth sample's counts are, and shares their last results: a figure
      // of n is at most n milliseconds old, and zero is always counted. So
      // the figures of one call can come from different moments, and need
      // not add up (`duePending` above `pending`, say). `lanes` is counted a
      // seek or two per lane, up to `LANES_COUNTED` (see `countLanes`).
      const now = this.#now();
      return {
        pending: this.#paced(this.#counted.pending, () => countWaiting(this.#sql)),
        executing: this.#paced(this.#counted.executing, () => countExecuting(this.#sql)),
        parked: this.#paced(this.#counted.parked, () => countParked(this.#sql)),
        duePending: this.#paced(this.#counted.due, () => countDue(this.#sql, now)),
        lanes: this.#paced(this.#counted.lanes, () => countLanes(this.#sql)),
        paused: this.#paused(),
      };
    }

    /**
     * Put this shard on the environment's queue directory, once.
     *
     * Every dispatch tries until it lands, and nothing waits on it: an enqueue
     * admits its item first and dispatches after, so a directory that is down
     * costs the pre-deploy check its view of this shard, never a trigger. A
     * failure backs off for `QUEUE_DIR_RETRY_MS` on this queue's clock, and
     * the dispatch alarm is armed for the retry, so a shard that sees no
     * further traffic still joins once the directory answers.
     *
     * The window this leaves is between a shard's first item and its join
     * landing. A shard of a queue this deployment configures is read by the
     * check anyway; only a shard reachable through the directory alone, such
     * as the default queue of a task since removed, can be missed in it.
     */
    async #joinQueueDir(): Promise<void> {
      if (this.#joinedQueueDir) return;
      if (this.#meta("queue_dir") !== undefined) {
        this.#joinedQueueDir = true;
        return;
      }
      if (this.#queueDirRetryAt !== undefined && this.#queueDirRetryAt > this.#now()) return;
      const { env, key } = this.#who();
      try {
        await retryDOCall(() =>
          (this.#stubFor(queueDirDOName(env)) as QueueDirStubApi).queueDirAdd({ env, shardKey: key })
        );
      } catch (err) {
        this.#queueDirRetryAt = this.#now() + scaledMs(QUEUE_DIR_RETRY_MS);
        console.warn(`[runmill] queue ${key} could not join the queue directory; trying again`, err);
        return;
      }
      this.#queueDirRetryAt = undefined;
      this.#setMeta("queue_dir", "1");
      this.#joinedQueueDir = true;
    }

    /**
     * This shard's items grouped for a pre-deploy check: by task, where the
     * runs stand, whether they were ever dispatched, the code their latest
     * pass ran on as they last reported it, and drift. The reply is a handful
     * of rows however many items the shard holds, and a shard holds only runs
     * that have not settled, so this reads nothing else.
     *
     * Only an item that was never dispatched counts as not started. Anything
     * else may be executing or hold recorded steps, and a check that gates a
     * deploy must err towards counting it: an item executing is in flight
     * whatever its run last reported, and so is one waiting for a slot to
     * resume or parked for any reason.
     *
     * Times are converted from this queue's clock to real time, so a report
     * can compare them with when it was made.
     *
     * A shard that never stored anything answers with nothing and stays that
     * way: a check reads every shard configuration names, and most of a
     * sharded queue's shards may never have been used.
     */
    async queuePreflight(args: { env: string; queue: string; taskIds?: string[] }): Promise<PreflightGroup[]> {
      if (!this.#hasStorage()) return [];
      this.#ensure();
      if (!this.#named()) return [];
      this.#assertRole("queue", "queuePreflight");
      this.#flushPendingDirectDeletes();
      const params: unknown[] = [];
      let where = "";
      if (args.taskIds && args.taskIds.length > 0) {
        where = `WHERE task_id IN (${args.taskIds.map(() => "?").join(", ")})`;
        params.push(...args.taskIds);
      }
      // A run parked on a wait with no end time: not `pending-version`, which
      // is not a wait, and no resume time.
      const openWait = `state = 'parked' AND pending_version IS NULL AND resume_at IS NULL`;
      const rows = this.#sql
        .exec(
          `SELECT task_id,
                  CASE WHEN state = 'executing' THEN 'running'
                       WHEN state = 'parked' AND pending_version = 1 THEN 'pending-version'
                       WHEN state = 'pending' AND started = 0 THEN 'queued'
                       ELSE 'waiting' END AS phase,
                  code_version, code_tag, drifted IS NOT NULL AS drift,
                  COUNT(*) AS n,
                  MAX(CASE WHEN state = 'parked' AND pending_version IS NULL THEN resume_at END) AS last_resume,
                  SUM(CASE WHEN ${openWait} THEN 1 ELSE 0 END) AS open_waits,
                  MIN(CASE WHEN ${openWait} THEN parked_at END) AS oldest_open
             FROM queue_item ${where}
            GROUP BY task_id, phase, code_version, code_tag, drift`,
          ...params
        )
        .toArray();
      const real = (at: unknown): number | undefined =>
        at === null || at === undefined ? undefined : Number(at) - this.#clockOffset;
      return rows.map((raw) => {
        const r = raw as Record<string, unknown>;
        const group: PreflightGroup = {
          taskId: String(r.task_id),
          state: r.phase as PreflightGroup["state"],
          drifted: Number(r.drift) === 1,
          runs: Number(r.n),
          openWaits: Number(r.open_waits),
        };
        const version = nullableText(r.code_version);
        if (version !== undefined) group.codeVersion = version;
        const tag = nullableText(r.code_tag);
        if (tag !== undefined) group.codeTag = tag;
        const lastResume = real(r.last_resume);
        if (lastResume !== undefined) group.lastResumeAt = lastResume;
        const oldestOpen = real(r.oldest_open);
        if (oldestOpen !== undefined) group.oldestOpenWaitAt = oldestOpen;
        return group;
      });
    }

    // Queue directory methods

    async queueDirAdd(args: { env: string; shardKey: string }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "queuedir", key: "hub" });
      this.#assertRole("queuedir", "queueDirAdd");
      this.#sql.exec(
        `INSERT OR IGNORE INTO queue_dir (shard_key, added_at) VALUES (?, ?)`,
        args.shardKey,
        Date.now()
      );
    }

    /**
     * Every queue shard that has admitted work in this environment. An
     * environment that never queued anything has no directory, and asking
     * does not create one.
     */
    async queueDirList(args: { env: string }): Promise<string[]> {
      if (!this.#hasStorage()) return [];
      this.#ensure();
      if (!this.#named()) return [];
      this.#adopt({ env: args.env, role: "queuedir", key: "hub" });
      this.#assertRole("queuedir", "queueDirList");
      return this.#sql
        .exec(`SELECT shard_key FROM queue_dir ORDER BY shard_key`)
        .toArray()
        .map((r) => String((r as Record<string, unknown>).shard_key));
    }

    /**
     * When the first queue shard joined, which is before it admitted anything:
     * no run of this environment was listed earlier. Undefined when none has.
     */
    async queueDirSince(args: { env: string }): Promise<number | undefined> {
      if (!this.#hasStorage("queuedir")) return undefined;
      this.#adopt({ env: args.env, role: "queuedir", key: "hub" });
      this.#assertRole("queuedir", "queueDirSince");
      const at = this.#sql.exec(`SELECT MIN(added_at) AS at FROM queue_dir`).toArray()[0]?.at;
      return at === null || at === undefined ? undefined : Number(at);
    }

    // Index directory methods

    /**
     * Record one index object. The directory remembers when it was created,
     * which bounds where index objects that never joined can be (see
     * `legacyIndexRange`).
     */
    async indexDirAdd(args: { env: string; bucket: number; shard: number }): Promise<void> {
      const existed = this.#hasStorage("indexdir");
      this.#adopt({ env: args.env, role: "indexdir", key: "hub" });
      this.#assertRole("indexdir", "indexDirAdd");
      const now = Date.now();
      this.#tx(() => {
        if (!existed) this.#setMeta("index_dir_opened", String(now));
        this.#sql.exec(
          `INSERT INTO index_dir (bucket, shard, added_at) VALUES (?, ?, ?)
           ON CONFLICT(bucket, shard) DO UPDATE SET added_at = excluded.added_at`,
          args.bucket,
          args.shard,
          now
        );
      });
    }

    /**
     * The index objects listed from `from` on, in walk order, up to
     * `lastBucket`, at most `limit`, and when the directory was created. An
     * environment with no directory answers with nothing, and asking does not
     * create one.
     */
    async indexDirList(args: {
      env: string;
      from: IndexPlace;
      lastBucket: number;
      limit: number;
    }): Promise<{ openedAt?: number; places: IndexPlace[] }> {
      if (!this.#hasStorage("indexdir")) return { places: [] };
      this.#adopt({ env: args.env, role: "indexdir", key: "hub" });
      this.#assertRole("indexdir", "indexDirList");
      const opened = this.#meta("index_dir_opened");
      const places = this.#sql
        .exec(
          `SELECT bucket, shard FROM index_dir
            WHERE (bucket, shard) >= (?, ?) AND bucket <= ?
            ORDER BY bucket, shard LIMIT ?`,
          args.from.bucket,
          args.from.shard,
          args.lastBucket,
          args.limit
        )
        .toArray()
        .map((r) => ({ bucket: Number(r.bucket), shard: Number(r.shard) }));
      return opened === undefined ? { places } : { openedAt: Number(opened), places };
    }

    /**
     * For an environment destroy: where index objects that never joined the
     * directory can be (see `legacyIndexBounds`), and the directory's clock,
     * which the destroy's prune compares join times with.
     *
     * The bounds are worked out the first time a destroy asks, from
     * `firstAdmittedAt` and the directory's opening, and kept: the destroy
     * that asks then wipes the queue directory `firstAdmittedAt` came from, so
     * a later destroy, after the environment was used again, would work out
     * narrower ones that leave the older objects out. Only a finished destroy
     * narrows them, by what it walked (see `indexDirPrune`). Asking creates
     * the directory when it has none, and its opening is then this call.
     */
    async indexDirPlan(args: {
      env: string;
      firstAdmittedAt?: number;
    }): Promise<{ at: number; bounds: TimeSpan[] }> {
      const existed = this.#hasStorage("indexdir");
      this.#adopt({ env: args.env, role: "indexdir", key: "hub" });
      this.#assertRole("indexdir", "indexDirPlan");
      const at = Date.now();
      const kept = this.#meta("index_dir_legacy");
      if (kept !== undefined) return { at, bounds: JSON.parse(kept) as TimeSpan[] };
      const opened = existed ? this.#meta("index_dir_opened") : undefined;
      const bounds = legacyIndexBounds({
        bucketMs: opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS,
        now: at,
        firstAdmittedAt: args.firstAdmittedAt,
        dirOpenedAt: opened === undefined ? undefined : Number(opened),
      });
      this.#tx(() => {
        if (opened === undefined) this.#setMeta("index_dir_opened", String(at));
        this.#setMeta("index_dir_legacy", JSON.stringify(bounds === undefined ? [] : [bounds]));
      });
      return { at, bounds: bounds === undefined ? [] : [bounds] };
    }

    /**
     * Forget one index object, which retention has just emptied and is about
     * to reclaim (see `#reclaimIndex`), so the directory does not list every
     * hour an environment ever indexed.
     */
    async indexDirRemove(args: { env: string; bucket: number; shard: number }): Promise<void> {
      if (!this.#hasStorage("indexdir")) return;
      this.#adopt({ env: args.env, role: "indexdir", key: "hub" });
      this.#assertRole("indexdir", "indexDirRemove");
      this.#sql.exec(`DELETE FROM index_dir WHERE bucket = ? AND shard = ?`, args.bucket, args.shard);
    }

    /**
     * For an environment destroy: forget the index objects strictly between
     * `firstBucket` and `lastBucket`, which the destroy wiped whole, that last
     * joined before `before`, a time on this directory's clock (see
     * `indexDirPlan`). An object of the window's two edge buckets can keep
     * rows listed outside the window, and stays. One that joined again after
     * the destroy began created its storage again, and stays too.
     *
     * The legacy bounds lose `walked`, the part of the window the destroy
     * walked before it planned (see `withoutWalked`): it visited every object
     * of the bounds there. Taking it out again on a later call changes
     * nothing.
     *
     * At most `DESTROY_ROWS_PER_CALL` go per call; `more` says the caller has
     * to come back. The directory itself stays, with its opening and its
     * legacy bounds, even with nothing left to list: they are what the next
     * destroy of the environment has to go on.
     */
    async indexDirPrune(args: {
      env: string;
      firstBucket: number;
      lastBucket: number;
      before: number;
      walked: TimeSpan;
    }): Promise<{ more: boolean }> {
      if (!this.#hasStorage("indexdir")) return { more: false };
      this.#adopt({ env: args.env, role: "indexdir", key: "hub" });
      this.#assertRole("indexdir", "indexDirPrune");
      const kept = this.#meta("index_dir_legacy");
      if (kept !== undefined) {
        this.#setMeta("index_dir_legacy", JSON.stringify(withoutWalked(JSON.parse(kept) as TimeSpan[], args.walked)));
      }
      const pruned = `bucket > ? AND bucket < ? AND added_at < ?`;
      const at = [args.firstBucket, args.lastBucket, args.before];
      this.#sql.exec(
        `DELETE FROM index_dir WHERE (bucket, shard) IN (
           SELECT bucket, shard FROM index_dir WHERE ${pruned} ORDER BY bucket, shard LIMIT ?
         )`,
        ...at,
        DESTROY_ROWS_PER_CALL
      );
      return { more: this.#sql.exec(`SELECT 1 FROM index_dir WHERE ${pruned} LIMIT 1`, ...at).toArray().length > 0 };
    }

    #queueRow(r: Record<string, unknown>): QueueRow {
      return {
        runId: String(r.run_id) as RunId,
        taskId: String(r.task_id),
        payload: String(r.payload),
        score: Number(r.score),
        state: r.state as QueueRow["state"],
        started: !!r.started,
        parent: r.parent === null ? undefined : (JSON.parse(String(r.parent)) as ParentRef),
        tags:
          r.tags === null || r.tags === undefined
            ? undefined
            : (JSON.parse(String(r.tags)) as string[]),
        replayOf:
          r.replay_of === null || r.replay_of === undefined ? undefined : (String(r.replay_of) as RunId),
        concurrencyKey: laneOf(r.concurrency_key),
        parentRunId: nullableText(r.parent_run_id) as RunId | undefined,
        rootRunId: nullableText(r.root_run_id) as RunId | undefined,
        batchId: nullableText(r.batch_id) as BatchId | undefined,
        scheduleTick: parseScheduleTick(r.schedule_tick),
        enqueuedAt: Number(r.enqueued_at),
        resumeAt: r.resume_at === null || r.resume_at === undefined ? undefined : Number(r.resume_at),
        dispatchLease:
          r.dispatch_lease === null || r.dispatch_lease === undefined ? undefined : Number(r.dispatch_lease),
        idemKey: nullableText(r.idem_key),
        // A shard created before the column has none until it is first
        // handed an initiator (see `#initiatorColumn`).
        initiator: nullableText(r.initiator),
      };
    }

    #loadItem(runId: RunId): QueueRow | undefined {
      const rows = this.#sql.exec(`SELECT * FROM queue_item WHERE run_id = ?`, runId).toArray();
      if (!rows.length) return undefined;
      return this.#queueRow(rows[0] as Record<string, unknown>);
    }

    /**
     * The lease number for a new dispatch or grant of an item. It is the
     * time, but it always moves forward, so two leases given in the same
     * millisecond are still told apart, and a queue clock that has stepped
     * back cannot issue one below the last. Read from storage rather than
     * from a row the caller holds: the lost-dispatch sweep waits on the run
     * between reading the item and re-dispatching it, and a slot granted
     * meanwhile has moved the number on.
     */
    #nextLease(runId: RunId, now: number): number {
      const held = this.#sql
        .exec(`SELECT dispatch_lease AS held FROM queue_item WHERE run_id = ?`, runId)
        .toArray()[0]?.held;
      return held !== null && held !== undefined && Number(held) >= now ? Number(held) + 1 : now;
    }

    /**
     * Put back in line an item that is waiting or parked, when its run asks
     * for a slot and its lane is full. The recorded resume time belongs to
     * the park it is leaving, so it clears here: an item waiting for
     * admission is watched by the admission path, and a stale resume time
     * would put it in the parked sweep as well. The item is not executing
     * before or after (`acquire` takes an executing item's path first), so
     * no lane's executing count moves and this is not a `#moving` write.
     *
     * The request is proof that the run object exists, so it acknowledges
     * the dispatch. A run that parks and resumes therefore never costs the
     * lost-dispatch scan a single read, however long it lives. A run that is
     * denied and waits in line is acknowledged here, and its admission
     * clears that again: the resume admission sends is a dispatch of its own.
     *
     * A lane admission skipped as all held (see `HeldLanes`) is read again
     * once a run of a task no breaker holds is back in it (`#lineJoined`).
     */
    #setPending(runId: RunId, lane: Lane, taskId: string): void {
      this.#sql.exec(
        `UPDATE queue_item SET state = 'pending', resume_at = NULL, pending_version = NULL, dispatch_ack = 1
           WHERE run_id = ? AND state <> 'executing'`,
        runId
      );
      this.#lineJoined(lane, taskId);
    }

    /**
     * Run `write`, a statement that may move the item of `runId` into or out
     * of `executing`, and move this instance's count of the default lane's
     * executing items by what it did: the item is read before and after, by
     * its key, two rows. Before the count is first taken there is nothing to
     * move, and nothing is read.
     *
     * Every write that can move an item into or out of `executing`, or add
     * or remove one, goes through here: the enqueue's insert, a grant of a
     * slot in `acquire`, `#park`, admission's start in `#dispatch`, and the
     * delete in `finish`. The writes of `state` that cannot are listed with
     * their reasons in `test/default-lane-writes.test.ts`, which holds every
     * other write of `queue_item` in this file to this rule.
     */
    #moving<T>(runId: RunId, write: () => T, delta?: number | ((out: T) => number)): T {
      if (this.#defaultExecuting === undefined) return write();
      if (delta !== undefined) {
        const out = write();
        this.#defaultExecuting += typeof delta === "function" ? delta(out) : delta;
        return out;
      }
      const before = this.#defaultLaneHolds(runId);
      const out = write();
      this.#defaultExecuting += Number(this.#defaultLaneHolds(runId)) - Number(before);
      return out;
    }

    /** Whether `runId`'s item is executing on the default lane. One row, by key. */
    #defaultLaneHolds(runId: RunId): boolean {
      return (
        this.#sql
          .exec(`SELECT 1 FROM queue_item WHERE run_id = ? AND state = 'executing' AND concurrency_key IS NULL`, runId)
          .toArray().length > 0
      );
    }

    /**
     * The default lane's executing items, up to `limit`: counted from
     * storage on this instance's first ask, and from then on the count
     * `#moving` keeps, counted again once it has stood for
     * `defaultRecountMs`. That is longer the more items it holds, so a
     * recount reads at most a row every 10 ms, and much shorter when the
     * lane reads full, the one case a count too high does harm: it holds
     * the lane shut with work waiting. The count is meant never to drift, so
     * one that did is a bug in the engine, put right and raised as the lane
     * check raises a record it corrects. Nothing is written: the count and
     * the time it was taken are this instance's alone.
     */
    #defaultLaneExecuting(limit: number): number {
      const now = Date.now();
      const held = this.#defaultExecuting;
      if (held === undefined) {
        this.#defaultExecuting = countDefaultExecuting(this.#sql);
        this.#defaultCountedAt = now;
      } else if (
        now >= this.#defaultCountedAt + defaultRecountMs(held, held >= limit) ||
        defaultLaneRecountOn(this.#who().env)
      ) {
        const counted = countDefaultExecuting(this.#sql);
        this.#defaultExecuting = counted;
        this.#defaultCountedAt = now;
        if (counted !== held) {
          const detail = `the default lane's executing count disagreed with the queue and was corrected: ${held} -> ${counted}`;
          noteDefaultLaneDrift(this.#who().env, `${this.#who().key}: ${detail}`);
          this.#raiseLaneFault(detail);
        }
      }
      return Math.min(this.#defaultExecuting!, limit);
    }

    /** A lane's executing items, up to `limit`: see `laneExecuting` and `#defaultLaneExecuting`. */
    #laneExecuting(lane: Lane, limit: number): number {
      return lane === undefined ? this.#defaultLaneExecuting(limit) : laneExecuting(this.#sql, lane, limit);
    }

    /**
     * Park an item and record when its run expects to come back. The time is
     * the queue's own virtual clock, the same clock `score` is on, because the
     * run takes its offset from this queue when it starts.
     *
     * Parking is a run telling this queue it is alive, so it acknowledges the
     * dispatch for the same reason `#setPending` does.
     */
    #park(
      runId: RunId,
      resumeAt: number | undefined,
      pendingVersion: boolean,
      pass: QueuePassReport,
      wasExecutingDefault?: boolean
    ): void {
      if (pendingVersion) {
        // Read before the write, so an item parking again for a task already
        // marked here, its own included, is not mistaken for a new one.
        const row = this.#sql
          .exec(`SELECT task_id, token_at FROM queue_item WHERE run_id = ?`, runId)
          .toArray()[0];
        const taskId = row === undefined ? undefined : String(row.task_id);
        // The dispatch that ends here ran no task code, so the token it
        // spent goes back to the window.
        if (row !== undefined && row.token_at !== null && row.token_at !== undefined) {
          this.#rateRefund(Number(row.token_at));
        }
        const marked =
          taskId === undefined
            ? [1]
            : this.#sql
                .exec(`SELECT 1 FROM queue_item WHERE pending_version = 1 AND task_id = ? LIMIT 1`, taskId)
                .toArray();
        if (taskId !== undefined && marked.length === 0) this.#markPendingVersion(taskId, runId, this.#now());
      }
      // `metered` follows the park: a run waiting for its task owes a token
      // when it comes back, because the dispatch that found the task missing
      // gave its token back. Any other park is of a run whose dispatch kept
      // its token, so it comes back without spending another: a wait, a retry
      // delay, and an app pass that failed (which ran on a dispatch that was
      // metered, whether or not the app ran the body). What the run reports
      // about its pass goes in the same statement, so a park is one write of
      // the item.
      this.#moving(
        runId,
        () =>
          this.#sql.exec(
            `UPDATE queue_item SET state = 'parked', resume_at = ?, pending_version = ?, dispatch_ack = 1,
                 parked_at = ?, token_at = NULL, metered = ?, code_version = ?, code_tag = ?, drifted = ?
               WHERE run_id = ?`,
            resumeAt ?? null,
            pendingVersion ? 1 : null,
            this.#now(),
            pendingVersion ? 1 : null,
            pass.codeVersion ?? null,
            pass.codeTag ?? null,
            pass.drifted ? 1 : null,
            runId
          ),
        wasExecutingDefault === undefined ? undefined : wasExecutingDefault ? -1 : 0
      );
    }

    /**
     * Pick the due pending items that may start now. Each lane holds up to the
     * queue's concurrency limit, and admission gives every lane one item per
     * round, so a deep backlog in one lane cannot starve another. Lanes are
     * visited in order of their oldest due item, and items inside a lane in
     * score order, which leaves a queue without concurrency keys on pure score
     * order.
     *
     * A configured rate limit caps the whole round: admitting a fresh item
     * needs both a lane slot and a token from the queue-wide window. An item
     * whose run has run a pass before needs only the slot. `fresh` says which
     * kind each admitted item is, so the caller spends tokens for the first.
     *
     * Fresh is an item never dispatched, and an item put back in line after
     * its run parked as `pending-version` (`metered`). That run's earlier
     * dispatch ran no task code and gave its token back, so this is the start
     * the rate limit is there to pace: however many runs a missing task left
     * parked, they come back at the configured rate.
     *
     * The walk itself is `admitDue` in `admission.ts`, which reads only the
     * lanes and items it can admit rather than every due item, and takes each
     * lane's executing count from its record rather than counting.
     */
    #admitDue(
      now: number,
      keyedEmpty = false,
      take = true
    ): Array<{ runId: RunId; fresh: boolean; raw: Record<string, SqlStorageValue> }> {
      const limit = this.#concurrency();
      const rate = this.#rateLimit();
      const budget = rate
        ? Math.max(0, rate.max - this.#rateWindow(now, rate.per).length)
        : Number.POSITIVE_INFINITY;
      this.#defaultReadFull = false;
      // Items of an app whose breaker is open are passed over where they
      // stand, and spend no token; the one let through as its probe is
      // recorded once the caller takes it (`take`).
      this.#expireBreakers(now);
      const gate = this.#breakers.gate(now);
      if (gate === undefined) this.#heldLanes.clear();
      else this.#refreshHeldLanes(now);
      const rows = admitDueWithRows(this.#sql, now, {
        limit,
        budget,
        keyedEmpty,
        defaultExecuting: () => this.#defaultLaneExecuting(limit),
        onDefaultFullDue: () => {
          this.#defaultReadFull = true;
        },
        gate,
        held: this.#heldLanes,
      });
      if (gate !== undefined) this.#gauge("heldLanes", this.#heldLanes.size);
      if (gate !== undefined && take) {
        this.#breakers.admitted(
          rows.map((r) => ({
            runId: r.runId,
            taskId: String(r.raw.task_id),
            score: Number(r.raw.score),
            seq: Number(r.raw.seq),
          })),
          now
        );
      }
      return rows;
    }

    /** Close the breakers that have failed open (see `AppBreakers.expire`). */
    #expireBreakers(now: number): void {
      if (this.#breakers.size === 0) return;
      this.#breakers.expire(now, scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS));
      this.#gaugeBreakers();
    }

    #gaugeBreakers(): void {
      this.#gauge("breakers", this.#breakers.size);
      this.#gauge("breakerTasks", this.#breakers.taskCount);
    }

    /**
     * Apply what a run's call says about its app to the app's breaker: a
     * failed pass (`failed`), or a pass that showed the app working
     * (`succeeded`). Reads the item's task only when there is a breaker to
     * apply it to, or a failure to count, so a shard with none pays nothing.
     * Returns whether a breaker closed, which makes its held items
     * admissible.
     */
    #breakerVerdict(runId: RunId, verdict: { failed: string } | "succeeded", taskId?: string): boolean {
      if (verdict === "succeeded" && this.#breakers.size === 0) return false;
      const task =
        taskId ??
        (this.#sql.exec(`SELECT task_id FROM queue_item WHERE run_id = ?`, runId).toArray()[0]?.task_id as
          | string
          | undefined);
      if (task === undefined || task === null) return false;
      const now = this.#now();
      let closed = false;
      if (verdict === "succeeded") {
        closed = this.#breakers.succeeded(String(task)) === "closed";
        if (closed) console.warn(`[runmill] queue ${this.#who().key}: task ${task} is served again; admitting its runs`);
      } else if (this.#breakers.failed(verdict.failed, String(task), runId, now) === "opened") {
        console.warn(
          `[runmill] queue ${this.#who().key}: app ${verdict.failed} keeps failing passes; holding its runs ` +
            `and probing it on a backoff`
        );
      }
      this.#gaugeBreakers();
      return closed;
    }

    /**
     * Everything `start()` needs about one queued item. Three paths dispatch a
     * run (a fresh admission, the lost-dispatch rescue, and the stale-lease
     * re-kick) and they must all describe the run identically, because `start`
     * is idempotent on the run id and the first description to land wins.
     */
    #startArgs(runId: RunId, row: QueueRow, now: number, knownKey?: string, hasKnownKey = false) {
      // One read serves both stamps that come from the key; direct starts
      // already hold the key in memory and skip the `idem` lookup.
      const key = hasKnownKey ? knownKey : this.#heldItemKey(runId, row);
      return {
        env: this.#who().env,
        runId,
        taskId: row.taskId,
        payload: row.payload,
        queue: this.#who().key,
        parent: row.parent,
        clockOffset: this.#clockOffset,
        tags: row.tags,
        idempotencyKey: userIdemKey(key),
        replayOf: row.replayOf,
        concurrencyKey: row.concurrencyKey,
        scheduleKey: scheduleKeyOf(key),
        scheduleTick: row.scheduleTick,
        parentRunId: row.parentRunId,
        rootRunId: row.rootRunId,
        batchId: row.batchId,
        createdAt: row.enqueuedAt,
        dequeuedAt: now,
        ...(row.initiator === undefined ? {} : { initiator: row.initiator }),
      };
    }

    /**
     * Interval after which an unacknowledged lease is checked, in the queue's
     * own clock units.
     */
    #lostDispatchMs(leaseTimeoutMs: number): number {
      return Math.max(scaledMs(LOST_DISPATCH_MIN_MS), Math.floor(leaseTimeoutMs / LOST_DISPATCH_DIVISOR));
    }

    /** Whether `runId` is executing on dispatch `lease`, not yet acknowledged. */
    #owesDispatch(runId: RunId, lease: number): boolean {
      return (
        this.#sql
          .exec(
            `SELECT 1 FROM queue_item WHERE run_id = ? AND state = 'executing' AND dispatch_ack = 0
               AND dispatch_lease = ?`,
            runId,
            lease
          )
          .toArray().length > 0
      );
    }

    /**
     * Recover dispatches that never reached their run object.
     *
     * A lease records that this queue tried to start a run. It cannot record
     * that the run started, because the dispatch is not awaited, so an item
     * whose dispatch was lost is indistinguishable in storage from one whose
     * run is quietly working. `dispatch_ack` is what tells them apart: it is
     * set once this queue has evidence the run object exists, and until then
     * the item is a candidate.
     *
     * The evidence is cheap and it is collected at most once per dispatch. A
     * run that reports in on its own, by parking, by asking for its slot
     * back, or by renewing its lease, sets the flag without any call at all.
     * Only a run that is still holding its lease `#lostDispatchMs` later, and
     * has not reported in since it was admitted, is read. The read asks the
     * run whether a pass opened for this dispatch (`checkDispatch`), because
     * existence is not enough: a run admitted from the line after its wake
     * was denied existed all along, and its resume can be lost like a start.
     * The answer either finds the pass (set the flag, never look again),
     * finds the run without one (resume it), or finds nothing (start it).
     *
     * Two properties matter and both are load bearing:
     *
     * - **A healthy queue does no work here.** Runs that finish or park inside
     *   the interval leave the table before the scan can see them, so the scan
     *   selects nothing and not a single call is made. The guard is the
     *   emptiness of the candidate set, checked in SQL before any stub exists.
     * - **A long run costs one extra read, ever.** A run that legitimately
     *   executes for minutes without suspending is read once, acknowledged,
     *   and left alone. It is never re-read and it is never re-kicked here.
     *
     * A lease that was acknowledged and then died is a different failure and
     * keeps its own recovery: the stale-lease sweep below, on the full lease
     * timeout, which re-kicks with `start` and `resume` because the run object
     * exists and needs another pass rather than a first one.
     *
     * A run that cannot be read is asked again on a backoff that starts at
     * the rescue interval and doubles up to the lease timeout, rather than on
     * every dispatch: its overdue lease would otherwise set the queue's next
     * wake in the past, and the alarm would come straight back to ask again
     * for as long as the run stayed unreadable. Returns the earliest time one
     * of those is due again when nothing else overdue is left to read now.
     */
    async #sweepLostDispatch(now: number, leaseTimeoutMs: number, chain: number): Promise<number | undefined> {
      const overdue = this.#sql
        .exec(
          // A range on the lease time rather than `leased_at + interval`, so
          // `queue_item_lease` seeks to the overdue items instead of
          // reading every unacknowledged one: the oldest of each of its two
          // runs (see `LEASES`), merged.
          `SELECT run_id, dispatch_lease AS lease, leased_at FROM (${([0, 1] as const)
            .map(
              (half) => `SELECT * FROM (SELECT run_id, dispatch_lease, leased_at FROM ${leaseRun(half)}
                 AND dispatch_ack = 0 AND leased_at IS NOT NULL AND leased_at <= ?1 ORDER BY leased_at LIMIT ?2)`
            )
            .join(" UNION ALL ")})
           ORDER BY leased_at ASC LIMIT ?2`,
          now - this.#lostDispatchMs(leaseTimeoutMs),
          LOST_DISPATCH_SWEEP_LIMIT
        )
        .toArray()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          return { runId: String(r.run_id) as RunId, lease: Number(r.lease) };
        });
      if (overdue.length === 0) {
        this.#unreadable.clear();
        return undefined;
      }
      let deferred: number | undefined;
      let progressed = false;
      const targets: Array<{ runId: RunId; lease: number; key: string; row: QueueRow }> = [];
      for (const { runId, lease } of overdue) {
        if (this.#finishingIds.has(runId)) continue;
        const key = `${runId}:${lease}`;
        if (this.#checkingDispatch.has(key)) continue;
        const backoff = this.#unreadable.get(key);
        if (backoff !== undefined && backoff.retryAt > now) {
          deferred = Math.min(deferred ?? backoff.retryAt, backoff.retryAt);
          continue;
        }
        const row = this.#loadItem(runId);
        // The item settled while this pass was running. Nothing to rescue.
        if (!row || row.state !== "executing") {
          this.#unreadable.delete(key);
          progressed = true;
          continue;
        }
        this.#checkingDispatch.add(key);
        targets.push({ runId, lease, key, row });
      }
      this.#gauge("checkingDispatch", this.#checkingDispatch.size);
      if (targets.length === 0) {
        return overdue.length === LOST_DISPATCH_SWEEP_LIMIT && progressed ? undefined : deferred;
      }
      try {
        await Promise.all(
          targets.map(async ({ runId, lease, key, row }) => {
            const landed = await this.#readDispatch(runId, lease);
            // The read awaited, and the item may have moved on meanwhile: parked
            // by its pass, settled, or dispatched again. The answer is about the
            // dispatch asked after, so it is acted on only while the item still
            // holds that dispatch unacknowledged. A pass that parked in the gap
            // answers "no pass" for a dispatch that needs none, and resuming it
            // would run the run outside admission.
            if (!this.#owesDispatch(runId, lease)) {
              this.#unreadable.delete(key);
              progressed = true;
              return;
            }
            if (landed === undefined) {
              const backoff = this.#unreadable.get(key);
              const streak = (backoff?.streak ?? 0) + 1;
              const retryAt = now + Math.min(leaseTimeoutMs, this.#lostDispatchMs(leaseTimeoutMs) * 2 ** (streak - 1));
              this.#unreadable.set(key, { streak, retryAt });
              this.#gauge("unreadable", this.#unreadable.size);
              deferred = Math.min(deferred ?? retryAt, retryAt);
              return;
            }
            this.#unreadable.delete(key);
            progressed = true;
            if (typeof landed === "object") {
              // The run has settled, so whatever dispatch this lease was for, the
              // reply that would have cleared the item was lost. Finish it, as a
              // start or resume reaching a settled run does.
              this.ctx.waitUntil(
                this.#finishSettled(
                  runId,
                  { status: landed.settled, indexWrite: landed.indexWrite, batchNotify: landed.batchNotify },
                  chain,
                  true
                ).catch((err) =>
                  console.error(`[runmill] queue ${this.#who().key}: finishing settled ${runId} failed`, err)
                )
              );
              return;
            }
            if (landed === true) {
              // The dispatch landed. Record it so this run is never read again,
              // and leave it to the lease timeout if it later goes quiet.
              this.#ackDispatch(runId);
              return;
            }
            if (landed === "idle") {
              // The run exists and no pass opened for this dispatch: a resume
              // that never arrived, or a start whose row landed without its
              // pass. Either way the run needs a pass, which `resume` runs, or
              // which the run keeps for when the pass in flight yields. The lease is
              // refreshed so a second loss is caught one interval later, and it
              // is a new one, which a release from a pass before it cannot park.
              const fresh = this.#nextLease(runId, now);
              this.#sql.exec(
                `UPDATE queue_item SET leased_at = ?, dispatch_lease = ? WHERE run_id = ?`,
                now,
                fresh,
                runId
              );
              console.warn(
                `[runmill] queue ${this.#who().key}: dispatch of ${runId} reached no pass; resuming it again`
              );
              noteQueueEvent(this.#who().env, `lost-dispatch:${row.concurrencyKey === undefined ? "default" : "keyed"}`);
              const callerIndexes = row.batchId !== undefined;
              const kick = retryDOCall(async () => {
                const stub = this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
                await this.#finishSettled(
                  runId,
                  await stub.resume({ lease: fresh, chain: chain + 1, callerFinishes: true, callerIndexes }),
                  chain + 2,
                  true
                );
              });
              this.ctx.waitUntil(
                kick.catch((err) =>
                  console.error(`[runmill] queue ${this.#who().key}: rescue of ${runId} failed`, err)
                )
              );
              return;
            }
            // No object holds this run, so the dispatch was lost between this
            // queue and it. Starting it again is the whole repair: `start` creates
            // the run and runs its first pass, exactly as the lost call would
            // have. Refresh the lease so a second loss is caught one interval
            // later rather than immediately.
            const fresh = this.#nextLease(runId, now);
            this.#sql.exec(
              `UPDATE queue_item SET leased_at = ?, dispatch_lease = ? WHERE run_id = ?`,
              now,
              fresh,
              runId
            );
            console.warn(
              `[runmill] queue ${this.#who().key}: dispatch of ${runId} never landed; starting it again`
            );
            const callerIndexes = row.batchId !== undefined;
            const replyChain = row.parent === undefined && row.batchId === undefined ? chain : chain + 2;
            const kick = retryDOCall(async () => {
              const stub = this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
              const reply = await stub.start({
                ...this.#startArgs(runId, row, now),
                lease: fresh,
                chain: chain + 1,
                brief: true,
                callerFinishes: true,
                callerIndexes,
              });
              await this.#finishSettled(runId, reply, replyChain, true);
            });
            this.ctx.waitUntil(
              kick.catch((err) =>
                console.error(`[runmill] queue ${this.#who().key}: rescue of ${runId} failed`, err)
              )
            );
          })
        );
      } finally {
        for (const t of targets) this.#checkingDispatch.delete(t.key);
        this.#gauge("checkingDispatch", this.#checkingDispatch.size);
      }
      // A full read that got somewhere may have left overdue leases past its
      // limit, which the next dispatch should reach at once.
      return overdue.length === LOST_DISPATCH_SWEEP_LIMIT && progressed ? undefined : deferred;
    }

    /**
     * Ask a run whether the dispatch leased at `lease` reached a pass: true
     * when it did, `"idle"` when the run exists and no pass opened for it,
     * `"missing"` when no object holds the run, and undefined when the
     * answer could not be had.
     *
     * Never throws: this runs inside the dispatch pass, and a throw here
     * would take the admissions and the alarm re-arm with it, so one
     * unreadable run would stop the whole queue.
     */
    async #readDispatch(
      runId: RunId,
      lease: number
    ): Promise<
      true | "idle" | "missing" | { settled: RunStatus; indexWrite?: IndexWriteSpec; batchNotify?: BatchNotifySpec } | undefined
    > {
      const stub = () => this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
      const unreadable = (err: unknown): undefined => {
        // The read failed for some other reason, so this tells us nothing
        // about whether the run is there. Leave the lease unacknowledged and
        // try again next pass rather than guessing.
        console.warn(
          `[runmill] queue ${this.#who().key}: could not read ${runId} to check its dispatch`,
          err
        );
        return undefined;
      };
      try {
        const answer = await retryDOCall(() => stub().checkDispatch({ lease }));
        if (typeof answer === "object") return answer;
        return answer ? true : "idle";
      } catch (err) {
        if (isMissingRunError(err)) return "missing";
        return unreadable(err);
      }
    }

    /**
     * Record that the run behind this item is known to exist, which takes it
     * out of the lost-dispatch scan for good. Called when the run reports in
     * by itself and when a rescue read finds it.
     */
    #ackDispatch(runId: RunId): void {
      this.#sql.exec(`UPDATE queue_item SET dispatch_ack = 1 WHERE run_id = ?`, runId);
    }

    /**
     * Fill free lane slots with due pending items. Start each run without
     * awaiting its pass. Awaiting from the queue would block the run's release
     * and finish callbacks, causing a deadlock.
     *
     * `chain` is how many engine calls this pass sits from the alarm or Worker
     * request its call chain began at, and every call the pass makes to a run
     * carries one more. A pass `DISPATCH_CHAIN_MAX` deep calls no run at all:
     * what it would have admitted, rescued, or re-kicked stays as storage
     * has it, and the alarm, armed for now, does it from a chain of its own.
     * Nothing is owed in memory, so a reset before the alarm loses nothing.
     */
    async #dispatch(
      chain = 0,
      hint?: { nothingDue?: boolean; defaultFull?: boolean; backgroundSweeps?: boolean }
    ): Promise<void> {
      const deep = chain >= DISPATCH_CHAIN_MAX;
      // Only skip the pre-admission checks if we already joined the queue dir
      // (so `#joinQueueDir` will not await and let other events interleave).
      const fastDirect = hint?.nothingDue === true && this.#joinedQueueDir;
      const keyedEmptyInitial = this.#joinedQueueDir ? this.#laneCheckEmpty() : false;
      const fastBacklogFull =
        !fastDirect &&
        hint?.defaultFull === true &&
        this.#joinedQueueDir &&
        keyedEmptyInitial &&
        !this.#paused();
      if (!this.#joinedQueueDir) await this.#joinQueueDir();
      if (!fastDirect && !fastBacklogFull) await this.#checkPendingVersion(this.#now());
      const now = this.#now();
      const rate = this.#rateLimit();
      const paused = this.#paused();
      // Before admission, so a record it corrects is admitted from at once.
      if (!fastDirect && !fastBacklogFull) await this.#checkLanes();
      const keyedEmpty = fastBacklogFull ? true : this.#laneCheckEmpty();
      const leaseTimeoutMs = scaledMs(opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
      const leaseTimeout = leaseTimeoutMs;
      const lostDispatchMs = this.#lostDispatchMs(leaseTimeout);

      // Fast path for both direct-admit enqueues and full-default-lane backlog
      // enqueues when no sweep is overdue and a live alarm already covers the
      // next recovery window: 0 awaits, 0 extra SQL reads.
      if (
        (fastDirect || fastBacklogFull) &&
        !deep &&
        !this.#handedOff &&
        this.#queueSweepDueAt !== undefined &&
        now < this.#queueSweepDueAt &&
        this.#alarmCovers(now + lostDispatchMs - this.#clockOffset)
      ) {
        this.#purgeExpiredKeys();
        this.#checkDepth(
          this.#sampleDepth({
            pending:
              fastDirect && this.#counted.pending.at !== undefined && this.#counted.pending.n === 0
                ? 0
                : undefined,
            executing: keyedEmpty && this.#defaultExecuting !== undefined ? this.#defaultExecuting : undefined,
          })
        );
        return;
      }

      // A paused queue admits nothing. Stale leases and the alarm below still
      // run so in-flight work keeps its recovery path.
      if (this.#pendingDirectDeletes.length > 0) this.#flushPendingDirectDeletes();
      if (paused) this.#expireBreakers(now);
      const admissible = paused || fastDirect || fastBacklogFull ? [] : this.#admitDue(now, keyedEmpty, !deep);
      // Taken before anything is awaited, so another pass's admission cannot
      // stand in for this one's (see the recount's wake below).
      const defaultFull = !paused && !fastDirect && (fastBacklogFull || this.#defaultReadFull);
      if (defaultFull) noteQueueEvent(this.#who().env, "default-full-due");
      // Admission writes nothing until an item is taken, so a pass too deep
      // to start the runs leaves them all waiting for the alarm.
      const due = deep ? [] : admissible;
      // Nothing is awaited between here and the items below being taken, so
      // a pass that can start runs leaves none handed off, and a deep one
      // with any to start hands them off. A paused queue has none to start.
      this.#handedOff = deep && admissible.length > 0;
      const kicked = chain + 1;
      // Only fresh admissions spend tokens. Waking a parked run, admitting an
      // item whose run has run a pass before, and re-kicking a stale lease
      // repeat work that was already admitted once.
      if (due.length > 0) {
        const fresh = due.filter((item) => item.fresh).length;
        const toKick: Array<{ runId: RunId; row: QueueRow; lease: number }> = [];
        this.#tx(() => {
          if (rate && fresh > 0) this.#rateSpend(now, fresh, rate);
          for (const { runId, fresh: spent, raw } of due) {
            const row = this.#queueRow(raw);
            const lease = row.dispatchLease !== undefined && row.dispatchLease >= now ? row.dispatchLease + 1 : now;
            this.#moving(
              runId,
              () =>
                this.#sql.exec(
                  `UPDATE queue_item SET state = 'executing', started = 1, leased_at = ?, dispatch_lease = ?,
                       resume_at = NULL, token_at = ?, dispatch_ack = 0 WHERE run_id = ?`,
                  now,
                  lease,
                  rate && spent ? now : null,
                  runId
                ),
              row.concurrencyKey === undefined ? 1 : 0
            );
            toKick.push({ runId, row, lease });
          }
          this.#bumpPendingCount(-due.length);
        });
        for (const { runId, row, lease } of toKick) {
          this.#kickAdmitted(runId, row, lease, now, chain, row.started, undefined, false, true);
        }
      }

      // Single consolidated SQL snapshot for leases, parked, waiting, and pv_check_at.
      let snap = dispatchSnapshot(this.#sql, now, fastDirect, keyedEmpty);
      let unreadableRetryAt: number | undefined;
      if (!deep && snap.unacked !== undefined && snap.unacked <= now - lostDispatchMs) {
        if (hint?.backgroundSweeps) {
          this.ctx.waitUntil(
            this.#sweepLostDispatch(now, leaseTimeoutMs, chain).catch((err) =>
              console.error(`[runmill] queue ${this.#who().key}: background lost-dispatch sweep failed`, err)
            )
          );
        } else {
          unreadableRetryAt = await this.#sweepLostDispatch(now, leaseTimeoutMs, chain);
          // `#sweepLostDispatch` awaits cross-DO calls, so re-read snapshot after it.
          snap = dispatchSnapshot(this.#sql, now, false, this.#laneCheckEmpty());
        }
      }
      let leases: { oldest?: number; unacked?: number } = { oldest: snap.oldest, unacked: snap.unacked };
      const stale =
        deep || leases.oldest === undefined || leases.oldest > now - leaseTimeout
          ? []
          : this.#sql
              .exec(
                `SELECT run_id FROM queue_item INDEXED BY queue_item_lease
                   WHERE ${LEASES} AND (concurrency_key IS NULL) IN (0, 1) AND dispatch_ack IN (0, 1)
                   AND leased_at IS NOT NULL AND leased_at <= ?`,
                now - leaseTimeout
              )
              .toArray()
              .map((r) => String((r as Record<string, unknown>).run_id) as RunId);
      for (const runId of stale) {
        const row = this.#loadItem(runId)!;
        noteQueueEvent(this.#who().env, `stale-lease:${row.concurrencyKey === undefined ? "default" : "keyed"}`);
        const lease = row.dispatchLease !== undefined && row.dispatchLease >= now ? row.dispatchLease + 1 : now;
        this.#sql.exec(
          `UPDATE queue_item SET leased_at = ?, dispatch_lease = ?, token_at = NULL, dispatch_ack = 0
             WHERE run_id = ?`,
          now,
          lease,
          runId
        );
        console.warn(`[runmill] queue ${this.#who().key}: lease for ${runId} expired; re-dispatching`);
        const callerIndexes = row.batchId !== undefined;
        const startReplyChain = row.parent === undefined && row.batchId === undefined ? chain : kicked + 1;
        const kick = retryDOCall(async () => {
          const stub = this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
          const reply = await stub.start({
            ...this.#startArgs(runId, row, now),
            lease,
            chain: kicked,
            brief: true,
            callerFinishes: true,
            callerIndexes,
          });
          if (reply !== undefined && isTerminalStatus(reply.status)) {
            return this.#finishSettled(runId, reply, startReplyChain, true);
          }
          if (reply?.dispatchServed !== true) {
            await this.#finishSettled(
              runId,
              await stub.resume({ lease, chain: kicked, callerFinishes: true, callerIndexes }),
              kicked + 1,
              true
            );
          }
        });
        this.ctx.waitUntil(
          kick.catch((err) =>
            console.error(`[runmill] queue ${this.#who().key}: redispatch of ${runId} failed`, err)
          )
        );
      }

      // A re-dispatch moved the leases it renewed.
      if (stale.length > 0) leases = this.#oldestLeases();

      let minParked = snap.minParked;
      const parkedGraceMs = scaledMs(PARKED_GRACE_MS);
      if (!deep && minParked !== undefined && minParked <= now - parkedGraceMs) {
        await this.#sweepParked(now, chain);
        const parked = this.#sql
          .exec(
            `SELECT MIN(resume_at) AS r FROM queue_item INDEXED BY queue_item_park
               WHERE state = 'parked' AND resume_at IS NOT NULL`
          )
          .toArray()[0];
        minParked = parked && parked.r !== null ? Number(parked.r) : undefined;
      }

      // Set the alarm to the next pending score, lease expiry, rate token, or
      // parked item falling past its grace.
      const waiting = { nextScore: snap.nextScore, anyDue: snap.anyDue };
      const nextScore = waiting.nextScore;
      const nextLease = leases.oldest === undefined ? undefined : leases.oldest + leaseTimeout;
      const nextParked = minParked !== undefined ? minParked + parkedGraceMs : undefined;
      let nextUnacked =
        leases.unacked === undefined ? undefined : leases.unacked + lostDispatchMs;
      if (nextUnacked !== undefined && nextUnacked <= now && unreadableRetryAt !== undefined) {
        const younger = minLease(this.#sql, `dispatch_ack = 0 AND leased_at > ?1`, now - lostDispatchMs);
        nextUnacked = younger === undefined ? unreadableRetryAt : Math.min(unreadableRetryAt, younger + lostDispatchMs);
      }
      const pvCheck = snap.pvCheck;
      const stuck = waiting.anyDue && due.length === 0 && !paused;
      const laneCheck =
        stuck && this.#laneCheckAt !== undefined && !keyedEmpty
          ? this.#laneCheckAt + this.#clockOffset
          : undefined;
      const defaultRecount =
        stuck && defaultFull && this.#defaultExecuting !== undefined
          ? this.#defaultCountedAt + defaultRecountMs(this.#defaultExecuting, false) + this.#clockOffset
          : undefined;
      const handoff = this.#handedOff ? now : undefined;
      const pvCheckNum = pvCheck === undefined ? undefined : Number(pvCheck);
      let nextSweep = nextUnacked;
      if (nextLease !== undefined && (nextSweep === undefined || nextLease < nextSweep)) nextSweep = nextLease;
      if (nextParked !== undefined && (nextSweep === undefined || nextParked < nextSweep)) nextSweep = nextParked;
      if (pvCheckNum !== undefined && (nextSweep === undefined || pvCheckNum < nextSweep)) nextSweep = pvCheckNum;
      this.#queueSweepDueAt = nextSweep;
      const wake = [
        handoff,
        nextScore,
        nextLease,
        nextParked,
        nextUnacked,
        this.#nextRateWake(now, rate, paused, waiting.anyDue),
        pvCheckNum,
        this.#queueDirRetryAt,
        laneCheck,
        defaultRecount,
        this.#breakers.anyOpen ? this.#breakers.nextWake(now, leaseTimeout) : undefined,
      ].filter((at): at is number => at !== undefined);
      if (wake.length > 0) {
        const targetAlarm = Math.max(Date.now() + 1, Math.min(...wake) - this.#clockOffset);
        if (!this.#alarmCovers(targetAlarm)) {
          await this.#armQueueAlarm(targetAlarm);
        }
      }
      this.#purgeExpiredKeys();
      const depthHint = {
        pending: !waiting.anyDue && waiting.nextScore === undefined ? 0 : undefined,
        executing:
          leases.oldest === undefined
            ? 0
            : keyedEmpty && this.#defaultExecuting !== undefined
              ? this.#defaultExecuting
              : undefined,
      };
      this.#checkDepth(this.#sampleDepth(depthHint));
    }

    /**
     * Arm the queue's alarm for `at`, unless one is already set for then or
     * sooner and is still ahead of the clock. A wake that comes early is a
     * dispatch pass with nothing due yet: it reads what is due and arms again
     * for the next thing, so the alarm a pass wants is always reached. A
     * queue taking runs faster than its nearest check comes due keeps the
     * alarm it has instead of moving it out on every dispatch, a row written
     * each time. The alarm a firing runs for is no longer set while it runs,
     * so its own pass arms anew.
     *
     * An alarm at or before now is not kept: it is overdue, and it may be
     * dead (see `#storedAlarm`). One about to fire is set again for a row,
     * which costs nothing in correctness; one that will never fire would
     * leave every delayed item, lease check and parked sweep waiting for
     * unrelated traffic. Nor is one this instance did not arm, once (see
     * `#alarmArmedHere`).
     */
    /**
     * Whether an alarm armed by this live instance already covers `at` —
     * including a recently-overdue alarm still waiting for Cloudflare's alarm
     * scheduler (avoids re-calling `setAlarm(Date.now() + 1)` and postponing it).
     */
    #alarmCovers(at: number): boolean {
      if (!this.#alarmArmedHere || this.#alarmAt === null || this.#alarmAt === undefined) return false;
      if (this.#alarmAt > at) return false;
      const now = Date.now();
      return this.#alarmAt > now || now - this.#alarmAt < scaledMs(ALARM_OVERDUE_REARM_MS);
    }

    async #armQueueAlarm(at: number): Promise<void> {
      if (this.#alarmCovers(at)) return;
      const pending = await this.#storedAlarm();
      if (pending !== null && pending > Date.now() && pending <= at && this.#alarmArmedHere) return;
      await this.#setAlarm(at);
    }

    /**
     * The alarm time storage reports. On Cloudflare a time it reports ahead
     * of the clock does fire, also after the object was evicted or its Worker
     * redeployed, and a spent alarm is reported as none (measured, 13 December
     * 2026). On local workerd it is not proof the alarm will fire: an alarm
     * whose handler threw through all its retries goes on being reported at
     * its old time, and a stored alarm is reported after a restart and never
     * fired. A caller that skips `setAlarm` because
     * of it keeps only a time still ahead of the clock, and only one this
     * instance armed (`#alarmArmedHere`).
     */
    async #storedAlarm(): Promise<number | null> {
      if (this.#alarmArmedHere && this.#alarmAt !== undefined) {
        if (this.#alarmAt === null) {
          const dead = this.#named() ? deadAlarmAt(this.#who().env, this.ctx.id.toString()) : undefined;
          return dead ?? null;
        }
        // An alarm whose time has already passed may have fired or stalled;
        // check storage once it is at or behind the clock.
        if (this.#alarmAt > Date.now()) return this.#alarmAt;
      }
      const epoch = this.#alarmEpoch;
      const live = await this.ctx.storage.getAlarm();
      if (live !== null) {
        noteAlarmLive(this.ctx.id.toString());
        if (this.#alarmEpoch === epoch) this.#alarmAt = live;
        return live;
      }
      if (this.#alarmEpoch === epoch) this.#alarmAt = null;
      const dead = this.#named() ? deadAlarmAt(this.#who().env, this.ctx.id.toString()) : undefined;
      return dead ?? null;
    }

    /**
     * The oldest lease among executing items, and the oldest one not
     * acknowledged, from four seeks on `queue_item_lease` (each value of
     * `dispatch_ack` in each of its two runs, see `minLease`) rather than a
     * read of every executing item.
     */
    #oldestLeases(): { oldest?: number; unacked?: number } {
      const unacked = minLease(this.#sql, `dispatch_ack = 0 AND leased_at IS NOT NULL`);
      const acked = minLease(this.#sql, `dispatch_ack = 1 AND leased_at IS NOT NULL`);
      const oldest = unacked === undefined ? acked : acked === undefined ? unacked : Math.min(unacked, acked);
      return { oldest, unacked };
    }

    /**
     * Check the lane records against `queue_item` a share at a time and
     * correct any that drifted (see `checkLaneRange`). The lane triggers
     * keep them in step, so a check finds nothing unless
     * something wrote around them; the check is what keeps a shard from
     * staying wrong if one ever does. A record too high would hold its lane
     * back for good, and one too low would run it over its limit.
     *
     * A share reads at most `LANE_CHECK_ROWS` rows and goes on from the lane
     * the last one stopped at, which is kept in storage with the time the
     * next share is due. Shares come a millisecond per row read apart, at
     * least `LANE_CHECK_STEP_MS`, and a pass that reaches the last lane waits
     * `LANE_CHECK_MS` before the next one starts. So a dispatch pays for a
     * bounded share however many lanes the shard holds, and the shard as a
     * whole spends about a row per millisecond on the check while a pass is
     * under way.
     *
     * The next share's time is written, and made durable, before the share
     * runs: a share that throws or takes its instance down is tried again
     * then, not on every dispatch, so it cannot stop the shard dispatching.
     *
     * The triggers are meant to make drift impossible, so a record put right
     * here is a bug in the engine, and it is raised as an `engine.fault`
     * alert as well as logged.
     */
    async #checkLanes(): Promise<void> {
      if (!this.#laneCheckDue()) return;
      const real = Date.now();
      this.#laneCheckAt = real + scaledMs(LANE_CHECK_MS);
      this.#setMeta("lane_check_at", String(this.#laneCheckAt));
      await this.ctx.storage.sync();
      const after = this.#meta("lane_check_cursor");
      let result: ReturnType<typeof checkLaneRange>;
      try {
        if (laneCheckFaultEnvName() === this.#who().env) throw new Error("lane check fault (test)");
        result = checkLaneRange(this.#sql, after, LANE_CHECK_ROWS);
      } catch (err) {
        console.error(`[runmill] queue ${this.#who().key}: lane record check failed`, err);
        return;
      }
      const { next, rowsRead, fixed } = result;
      if (next === undefined) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'lane_check_cursor'`);
      else this.#setMeta("lane_check_cursor", next);
      this.#laneCheckAt =
        next === undefined
          ? Date.now() + scaledMs(LANE_CHECK_MS)
          : Date.now() + scaledMs(Math.max(LANE_CHECK_STEP_MS, rowsRead * LANE_CHECK_MS_PER_ROW));
      this.#setMeta("lane_check_at", String(this.#laneCheckAt));
      if (fixed.length === 0) return;
      this.#raiseLaneFault(
        `${fixed.length} lane record(s) disagreed with the queue and were corrected: ` +
          fixed
            .slice(0, 5)
            .map((f) => `${JSON.stringify(f.lane ?? null)} ${JSON.stringify(f.was ?? null)} -> ${JSON.stringify(f.now ?? null)}`)
            .join("; ")
      );
    }

    /** Log a lane count the queue corrected, and raise it as an `engine.fault` alert. */
    #raiseLaneFault(detail: string): void {
      console.error(`[runmill] queue ${this.#who().key}: ${detail}`);
      if (!alertRules.some((r) => r.on === "engine.fault")) return;
      const env = this.#who().env;
      const event: AlertEvent = {
        type: "engine.fault",
        kind: "queue.lane-record",
        queue: baseQueueName(this.#who().key),
        detail,
        at: this.#now(),
      };
      this.ctx.waitUntil(
        retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(env)) as AlertStubApi;
          return hub.notifyAlert({ env, event });
        }).catch((err) => console.error(`[runmill] engine.fault alert failed`, err))
      );
    }

    /**
     * Whether a share of the lane record check is due. The check reads and
     * corrects keyed lanes only (the default lane has no record), so a shard
     * holding no record and no keyed item waiting or executing has nothing a
     * share could read or correct (parked items belong to no lane), and its
     * share waits, and writes nothing, until it holds something: three
     * seeks, at most once an interval (see `#laneCheckEmpty`). A shard whose
     * work is all on the default lane never runs one. A probe that throws
     * reads as due, so the share runs and its own failure path (see
     * `#checkLanes`) puts it off an interval.
     */
    #laneCheckDue(): boolean {
      this.#laneCheckAt ??= Number(this.#meta("lane_check_at") ?? 0);
      if (Date.now() < this.#laneCheckAt) return false;
      return !this.#laneCheckEmpty();
    }

    /**
     * Whether the shard holds nothing the lane check reads, by the probe of
     * `#laneCheckHolds`. A probe that finds nothing stands, in this
     * instance's memory, for `LANE_CHECK_MS` or until the instance stores a
     * keyed item or grants a keyed run its slot back, whichever is first. So
     * a shard whose work is all on the default lane pays its three seeks
     * once an interval rather than on every dispatch, and keyed work it
     * takes is checked as soon as it would have been. Keyed work that
     * reaches a lane another way, a parked run requeued for its task coming
     * back, waits up to the interval for its first share, as it would
     * behind a share just run.
     */
    #laneCheckEmpty(): boolean {
      const real = Date.now();
      if (real < this.#laneEmptyUntil) return true;
      if (this.#laneCheckHolds()) return false;
      this.#laneEmptyUntil = real + scaledMs(LANE_CHECK_MS);
      return true;
    }

    /** Whether the shard holds anything the lane check reads: see `#laneCheckDue`. */
    #laneCheckHolds(): boolean {
      try {
        return (
          this.#sql
            .exec(
              `SELECT EXISTS (SELECT 1 FROM queue_lane WHERE lane > '')
                   OR EXISTS (SELECT 1 FROM queue_item INDEXED BY queue_item_due
                                WHERE state = 'pending' AND concurrency_key IS NOT NULL)
                   OR EXISTS (SELECT 1 FROM queue_item INDEXED BY queue_item_executing
                                WHERE state = 'executing' AND concurrency_key IS NOT NULL) AS held`
            )
            .toArray()[0]?.held === 1
        );
      } catch {
        return true;
      }
    }

    /**
     * Re-kick parked runs that are past due.
     *
     * A run that suspends on a timed wait parks its queue item and depends on
     * one thing to come back: its own alarm. Every other queue state has a
     * second path behind it, and this is that path. An alarm can be lost, and
     * the loss is not exotic: local `wrangler dev` does not re-schedule
     * persisted alarms after a restart, so every run mid-sleep at that moment
     * is stranded, and the platform can drop one too. Without a sweep the run
     * is unreachable by construction. A sleeper reads as `waiting` forever, and
     * a run in a step retry backoff is worse: it reads as `running` with its
     * lease already released, so the lease watchdog cannot see it either.
     *
     * The shape is the alert hub's schedule watchdog, moved onto the item that
     * already records what it is waiting for. Overdue means the recorded resume
     * time plus a grace period has passed, which keeps a healthy wake in
     * flight from being raced. The re-kick is the stale-lease re-kick: `start`
     * to restore identity if the object reset, then `resume` to drive a pass,
     * both idempotent, both through a stub built inside the retry so a reset
     * does not poison every attempt.
     *
     * The resume time is pushed forward whether or not the kick lands, so a run
     * that stays dead is reported once per grace period rather than on every
     * dispatch. A run that recovers overwrites it by parking again, or takes
     * its item with it when it finishes.
     *
     * Items with no recorded resume time are not in this sweep and are not
     * meant to be. That is a token wait with no timeout, which is not late and
     * never will be: no elapsed time makes it due, so there is nothing here to
     * detect. Its recovery is delivery of the completion, through the token
     * object that holds the id and buffers a result that arrives early.
     */
    async #sweepParked(now: number, chain: number): Promise<void> {
      // The grace is subtracted here rather than added to `resume_at` in the
      // predicate, so the comparison stays a plain range over the column. That
      // is what lets `queue_item_park` answer it: `resume_at + ? <= ?` is an
      // expression, which SQLite cannot seek on, so it would read every parked
      // row on the queue and test each one. Written this way the index seeks to
      // the oldest parked item and stops at the first one that is not yet due,
      // which is the difference between a queue with thousands of healthy
      // parked runs paying for the overdue ones and paying for all of them.
      const dueBefore = now - scaledMs(PARKED_GRACE_MS);
      const overdue = this.#sql
        .exec(
          `SELECT run_id FROM queue_item
             WHERE state = 'parked' AND resume_at IS NOT NULL AND resume_at <= ?
             ORDER BY resume_at ASC LIMIT ?`,
          dueBefore,
          PARKED_SWEEP_LIMIT
        )
        .toArray()
        .map((r) => String((r as Record<string, unknown>).run_id) as RunId);
      for (const runId of overdue) {
        const row = this.#loadItem(runId)!;
        // The re-kick is a dispatch like any other and takes a lease of its
        // own, which its pass carries back on its release. Without one, a
        // copy of that release arriving after the run was let in again (an
        // app pass's settle can still be out when the next pass opens) could
        // not be told from a current one and would park the newer pass.
        const lease = this.#nextLease(runId, now);
        this.#sql.exec(
          `UPDATE queue_item SET resume_at = ?, dispatch_lease = ? WHERE run_id = ?`,
          now,
          lease,
          runId
        );
        console.warn(
          `[runmill] queue ${this.#who().key}: parked run ${runId} is past its resume time ` +
            `by ${now - (row.resumeAt ?? now)}ms; re-kicking`
        );
        const kick = retryDOCall(async () => {
          const stub = this.#stubFor(runDOName(this.#who().env, runId)) as RunStubApi;
          const reply = await stub.start({
            ...this.#startArgs(runId, row, now),
            lease,
            chain: chain + 1,
            brief: true,
            callerFinishes: true,
            callerIndexes: true,
          });
          if (reply !== undefined && isTerminalStatus(reply.status)) {
            return this.#finishSettled(runId, reply, chain + 2, true);
          }
          // A start that ran a pass for this lease (it found the run's latest
          // pass abandoned) has done what the resume would do, and a second
          // pass straight after it would skip whatever backoff the first one
          // parked on.
          if (reply?.dispatchServed !== true) {
            await this.#finishSettled(
              runId,
              await stub.resume({ lease, chain: chain + 1, callerFinishes: true, callerIndexes: true }),
              chain + 2,
              true
            );
          }
        });
        this.ctx.waitUntil(
          kick.catch((err) =>
            console.error(`[runmill] queue ${this.#who().key}: re-kick of parked ${runId} failed`, err)
          )
        );
      }
    }

    /**
     * Record this shard's depth into its ring buffer. Every path that changes
     * the queue ends in a dispatch, so enqueue bursts, admissions, releases,
     * finishes, and the queue's own alarm all leave a sample without adding an
     * alarm of their own. Readings inside one sample bucket collapse to their
     * peak, so a burst that drains within the bucket still shows its height.
     * Returns the waiting count it used, exact or the paced one standing in.
     *
     * The peak is kept in memory and written when it matters rather than on
     * every reading that raises it, which on a busy queue was a row for most
     * enqueues: a bucket's row is written when the bucket opens, again when a
     * reading doubles what the row holds, when the shard empties, and when
     * the next bucket opens (the closing peak of the one before). `depthSeries`
     * adds the peak in memory to what it reads. So the stored peak is exact
     * unless the instance is lost inside the bucket, and even then holds at
     * least half of the peak it saw: a burst that rises from nothing costs
     * about a row per doubling of its height in all. A new instance reads
     * the bucket's row before it writes (one row read), and writes only
     * what a reading would add to it.
     */
    #sampleDepth(known?: { pending?: number; executing?: number }): number {
      const at = Math.floor(this.#now() / QUEUE_DEPTH_SAMPLE_MS) * QUEUE_DEPTH_SAMPLE_MS;
      let last = this.#depthSample;
      const sameBucket = last !== undefined && last.at === at;
      const pending =
        known?.pending !== undefined
          ? ((this.#counted.pending.n = known.pending), (this.#counted.pending.at = Date.now()), known.pending)
          : this.#paced(this.#counted.pending, () => countWaiting(this.#sql), !sameBucket);
      const executing =
        known?.executing !== undefined
          ? ((this.#counted.executing.n = known.executing), (this.#counted.executing.at = Date.now()), known.executing)
          : this.#paced(this.#counted.executing, () => countExecuting(this.#sql), !sameBucket);
      if (!sameBucket) {
        // The bucket before closes with its peak, then this one opens. A new
        // instance may find this bucket's row already written, by the
        // instance before it: that row is what the bucket holds, and this
        // reading is weighed against it as any later reading in the bucket
        // is, rather than written over it. A quiet shard's object is evicted
        // between most runs, and writing the row blind cost it a row a run.
        if (last !== undefined) this.#storeDepth(last);
        const found = last === undefined ? this.#storedDepth(at) : undefined;
        if (found === undefined) {
          this.#depthSample = { at, pending, executing };
          this.#storeDepth(this.#depthSample);
          this.#trimDepth();
          return pending;
        }
        this.#depthStored = found;
        last = found;
      }
      const peak = {
        at,
        pending: Math.max(pending, last!.pending),
        executing: Math.max(executing, last!.executing),
      };
      this.#depthSample = peak;
      const stored = this.#depthStored;
      const doubled = (now: number, held: number | undefined) => now > 0 && now >= 2 * (held ?? 0);
      const held = stored?.at === at ? stored : undefined;
      if (
        doubled(pending, held?.pending) ||
        doubled(executing, held?.executing) ||
        (pending === 0 && executing === 0)
      ) {
        this.#storeDepth(peak);
      }
      return pending;
    }

    /**
     * A count paced on its own size: the last result while it is younger, in
     * milliseconds of real time, than the number it found; `count` again
     * once it is that old, when it found nothing, or when `fresh`. So a
     * figure of n is at most n milliseconds old (10 seconds at 10,000), zero
     * is always counted, and a count that reads a row per item costs the
     * shard about a row per millisecond however large it gets. On a queue
     * that changes faster than that, the depth sample's peak of the counts
     * taken in a bucket can show a swing between two counts lower than it
     * peaked.
     */
    #paced(held: PacedCount, count: () => number, fresh = false): number {
      const real = Date.now();
      if (!fresh && held.at !== undefined && held.n > 0 && real - held.at < scaledMs(held.n)) {
        return held.n;
      }
      held.n = count();
      held.at = real;
      return held.n;
    }

    /** Keep a cached paced pending count current across local queue_item mutations without extra SQL reads. */
    #bumpPendingCount(delta: number): void {
      if (delta === 0 || this.#counted.pending.at === undefined) return;
      this.#counted.pending.n = Math.max(0, this.#counted.pending.n + delta);
    }

    /** The stored row of the bucket at `at`, if one is: one row read. */
    #storedDepth(at: number): QueueDepthSample | undefined {
      const row = this.#sql.exec(`SELECT pending, executing FROM queue_depth WHERE at = ?`, at).toArray()[0];
      return row === undefined ? undefined : { at, pending: Number(row.pending), executing: Number(row.executing) };
    }

    /**
     * Raise a bucket's stored row to `sample`, unless this instance already
     * stored that much for it. The row only ever rises: another instance may
     * have written the bucket first, and its peak stands.
     */
    #storeDepth(sample: QueueDepthSample): void {
      const stored = this.#depthStored;
      if (
        stored !== undefined &&
        stored.at === sample.at &&
        sample.pending <= stored.pending &&
        sample.executing <= stored.executing
      ) {
        return;
      }
      this.#sql.exec(
        `INSERT INTO queue_depth (at, pending, executing) VALUES (?, ?, ?)
         ON CONFLICT(at) DO UPDATE SET
           pending = MAX(pending, excluded.pending),
           executing = MAX(executing, excluded.executing)`,
        sample.at,
        sample.pending,
        sample.executing
      );
      this.#depthStored = { ...sample };
    }

    /** Keep the newest `QUEUE_DEPTH_SAMPLES` rows. Rows only accumulate when a bucket opens. */
    #trimDepth(): void {
      const kept = Number(this.#sql.exec(`SELECT COUNT(*) AS n FROM queue_depth`).toArray()[0]!.n);
      if (kept > QUEUE_DEPTH_SAMPLES) {
        this.#sql.exec(
          `DELETE FROM queue_depth WHERE at NOT IN
             (SELECT at FROM queue_depth ORDER BY at DESC LIMIT ?)`,
          QUEUE_DEPTH_SAMPLES
        );
      }
    }

    /**
     * This shard's depth ring buffer, oldest first. A shard that never
     * received work reports an empty series instead of failing, the same way
     * `stats` reports zeros for it.
     */
    async depthSeries(args: { since?: number; limit?: number } = {}): Promise<QueueDepthSample[]> {
      this.#ensure();
      if (!this.#named()) return [];
      this.#assertRole("queue", "depthSeries");
      const limit = Math.min(args.limit ?? QUEUE_DEPTH_SAMPLES, QUEUE_DEPTH_SAMPLES);
      const rows = this.#sql
        .exec(
          `SELECT at, pending, executing FROM queue_depth WHERE at >= ?
           ORDER BY at DESC LIMIT ?`,
          args.since ?? 0,
          limit
        )
        .toArray()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          return {
            at: Number(r.at),
            pending: Number(r.pending),
            executing: Number(r.executing),
          };
        });
      // The newest bucket's peak may not be stored yet (see `#sampleDepth`).
      const peak = this.#depthSample;
      const held = peak === undefined ? undefined : rows.find((r) => r.at === peak.at);
      if (held !== undefined) {
        held.pending = Math.max(held.pending, peak!.pending);
        held.executing = Math.max(held.executing, peak!.executing);
      }
      return rows.reverse();
    }

    /** Rules watching this shard, with the depth this shard must reach. */
    #depthRules(base: string): Array<{ index: number; threshold: number }> {
      if (this.#depthRulesCache !== undefined) return this.#depthRulesCache;
      const matches: Array<{ index: number; threshold: number }> = [];
      for (let i = 0; i < alertRules.length; i++) {
        const rule = alertRules[i]!;
        if (rule.on !== "queue.depth") continue;
        if (rule.queue !== undefined && rule.queue !== base) continue;
        matches.push({ index: i, threshold: shardThreshold(rule, base) });
      }
      this.#depthRulesCache = matches;
      return matches;
    }

    /**
     * Emit `queue.depth` when this shard's pending depth crosses a threshold
     * from below. The crossing latches until depth falls back under the
     * threshold, so a queue that stays deep alerts once instead of on every
     * enqueue. The hub call is deferred: a dispatch that is itself part of a
     * hub-initiated chain would deadlock on a reentrant call.
     *
     * `depth` is the depth sample's reading, so the check reads nothing of
     * its own. That reading is paced (see `#paced`), so an alert fires or
     * clears at most one pacing interval (a millisecond per item last
     * counted, and never past the sample bucket) after the depth crossed.
     */
    #checkDepth(depth: number): void {
      const base = baseQueueName(this.#who().key);
      const rules = this.#depthRules(base);
      if (rules.length === 0) return;
      const raw = this.#meta("depth_alerted");
      const latched = new Set<number>(raw === undefined ? [] : (JSON.parse(raw) as number[]));
      const crossed: number[] = [];
      let changed = false;
      for (const rule of rules) {
        if (depth >= rule.threshold) {
          if (latched.has(rule.index)) continue;
          latched.add(rule.index);
          crossed.push(rule.threshold);
          changed = true;
        } else if (latched.delete(rule.index)) {
          changed = true;
        }
      }
      if (changed) this.#setMeta("depth_alerted", JSON.stringify([...latched]));
      if (crossed.length === 0) return;
      const env = this.#who().env;
      for (const threshold of crossed) {
        const event: AlertEvent = {
          type: "queue.depth",
          queue: base,
          depth,
          threshold,
          at: this.#now(),
        };
        const notify = retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(env)) as AlertStubApi;
          return hub.notifyAlert({ env, event });
        });
        this.ctx.waitUntil(
          notify.catch((err) =>
            console.error(`[runmill] queue.depth alert for "${base}" failed`, err)
          )
        );
      }
    }

    /**
     * When due work is held back by the rate limit, nothing else will wake the
     * queue: no item becomes due and no run finishes. The oldest admission in
     * the window frees a token exactly one window after it was spent.
     */
    #nextRateWake(
      now: number,
      rate: { max: number; per: number } | undefined,
      paused: boolean,
      anyDue: boolean
    ): number | undefined {
      if (!rate || paused) return undefined;
      if (!anyDue) return undefined;
      const window = this.#rateWindow(now, rate.per);
      if (window.length < rate.max) return undefined;
      return window[window.length - rate.max]! + rate.per;
    }

    // Index methods

    async upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void> {
      await this.#joinIndexDir(args.env, args.key);
      this.#adopt({ env: args.env, role: "index", key: args.key });
      this.#writeIndexRow(args.row);
      if (args.row.pruneAt !== undefined) {
        await this.#armAlarmAt(args.row.pruneAt);
      }
    }

    /** Batch-insert or update index rows in one transaction with one alarm check. */
    async upsertIndexRuns(args: { env: string; key: string; rows: IndexRow[] }): Promise<void> {
      await this.#joinIndexDir(args.env, args.key);
      this.#adopt({ env: args.env, role: "index", key: args.key });
      let minPruneAt: number | undefined;
      this.#tx(() => {
        for (const row of args.rows) {
          this.#writeIndexRow(row);
          if (row.pruneAt !== undefined && (minPruneAt === undefined || row.pruneAt < minPruneAt)) {
            minPruneAt = row.pruneAt;
          }
        }
      });
      if (minPruneAt !== undefined) {
        await this.#armAlarmAt(minPruneAt);
      }
    }

    /**
     * Put this index object on the environment's index directory, before it
     * creates its storage: once per object, not once per row. An object that
     * already has storage joined when it created it, so this costs nothing on
     * every later write.
     *
     * Joining first is what makes the directory complete: an object can
     * exist without rows (a join whose write then failed), never with rows
     * and unlisted. A join that fails fails the write, which the run retries
     * as it retries any failed index write. Writes that arrive together at a
     * new object share one join.
     *
     * A write that arrives while retention reclaims the object waits for the
     * reclaim, which has taken the object off the directory: it then finds no
     * storage, and joins again.
     */
    async #joinIndexDir(env: string, key: string): Promise<void> {
      if (this.#indexReclaim !== undefined) await this.#indexReclaim;
      if (this.#hasStorage("index") || indexDirIsOff(env)) return;
      const [bucket, shard] = key.split(":").map(Number) as [number, number];
      this.#indexDirJoin ??= retryDOCall(() =>
        (this.#stubFor(indexDirDOName(env)) as IndexDirStubApi).indexDirAdd({ env, bucket, shard })
      ).finally(() => {
        this.#indexDirJoin = undefined;
      });
      await this.#indexDirJoin;
    }

    /**
     * Sweep expired terminal runs listed on this hourly index shard. One alarm
     * per hourly shard replaces one alarm per run DO.
     */
    async #indexAlarm(): Promise<void> {
      if (!this.#hasStorage()) return;
      const { env } = this.#who();
      const now = Date.now();
      const CHUNK = 50;
      const expired = this.#sql
        .exec(
          `SELECT run_id, listed_at, prune_at FROM index_run
             WHERE prune_at IS NOT NULL AND prune_at <= ?
             LIMIT ?`,
          now,
          CHUNK
        )
        .toArray()
        .map((r) => ({
          runId: String(r.run_id) as RunId,
          listedAt: Number(r.listed_at),
          pruneAt: Number(r.prune_at),
        }));
      let anyPruned = false;
      let retryAt: number | undefined;
      const noteRetry = (at: number) => {
        if (retryAt === undefined || at < retryAt) retryAt = at;
      };
      if (expired.length > 0) {
        let next = 0;
        const CONCURRENCY = 16;
        const worker = async () => {
          for (;;) {
            const idx = next++;
            if (idx >= expired.length) return;
            const item = expired[idx]!;
            try {
              const res = await retryDOCall(() =>
                (this.#stubFor(runDOName(env, item.runId)) as RunStubApi).pruneRun(true)
              );
              if (res.pruned) {
                anyPruned = true;
                // Ensure the index row is gone even if the run was already wiped earlier.
                this.#deleteRow(item.runId, item.listedAt);
              } else if (res.retryAt !== undefined) {
                noteRetry(res.retryAt);
                this.#sql.exec(
                  `UPDATE index_run SET prune_at = ? WHERE listed_at = ? AND run_id = ?`,
                  res.retryAt,
                  item.listedAt,
                  item.runId
                );
              }
            } catch (err) {
              if (isMissingRunError(err)) {
                anyPruned = true;
                this.#deleteRow(item.runId, item.listedAt);
              } else {
                noteRetry(Date.now() + pruneRetryDelay(Date.now() - item.pruneAt));
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, expired.length) }, worker));
      }
      if (expired.length === CHUNK && anyPruned) {
        await this.#setAlarm(Date.now() + 1);
        return;
      }
      const nextRow = this.#sql
        .exec(`SELECT MIN(prune_at) AS next FROM index_run WHERE prune_at IS NOT NULL AND prune_at > ?`, now)
        .toArray()[0];
      const nextDue = nextRow?.next !== null && nextRow?.next !== undefined ? Number(nextRow.next) : undefined;
      const wake =
        nextDue === undefined ? retryAt : retryAt === undefined ? nextDue : Math.min(nextDue, retryAt);
      if (wake !== undefined) {
        await this.#setAlarm(Math.max(Date.now() + 1, wake));
        return;
      }
      // If no rows remain in this hourly index shard, reclaim the entire object.
      const anyLeft = this.#sql.exec(`SELECT 1 FROM index_run LIMIT 1`).toArray().length > 0;
      if (!anyLeft) {
        this.#indexReclaim ??= this.#reclaimIndex().finally(() => {
          this.#indexReclaim = undefined;
        });
        await this.#indexReclaim;
      }
    }

    /**
     * Take an empty index object off the index directory, then delete its
     * storage. In that order, a destroy reading the directory can find an
     * object with no storage, which costs it one wake, but never one with rows
     * that is not listed: a write that arrives meanwhile waits for this (see
     * `#joinIndexDir`), so the object is still empty when its storage goes.
     *
     * A directory that does not answer keeps the entry, which is harmless, and
     * the storage goes anyway, as it did before the directory.
     */
    async #reclaimIndex(): Promise<void> {
      const { env, key } = this.#who();
      if (!indexDirIsOff(env)) {
        const [bucket, shard] = key.split(":").map(Number) as [number, number];
        try {
          await retryDOCall(() =>
            (this.#stubFor(indexDirDOName(env)) as IndexDirStubApi).indexDirRemove({ env, bucket, shard })
          );
        } catch (err) {
          console.warn(`[runmill] index ${key} could not leave the index directory; reclaiming anyway`, err);
        }
      }
      if (this.#sql.exec(`SELECT 1 FROM index_run LIMIT 1`).toArray().length === 0) {
        await this.#clearStorage();
      }
    }

    /**
     * Shared by the index and tag roles, which store the same row shape.
     *
     * A run's writes can arrive out of order: a new run's first pass runs
     * alongside its first write and can settle the run before that write
     * lands, and a retried `running` write can land after `completed`. So
     * a write older than the stored row is dropped, and so is a live status
     * over a finished one, which no run ever goes back from. Returns whether
     * the write was kept.
     */
    #writeIndexRow(r: IndexRow): boolean {
      // A row is keyed by when the run was first listed, which every write
      // carries and which never changes (see `index_run` in `layout.ts`).
      // A run's schedule never changes either, and is not written again: an
      // update that names a column of `index_run_schedule` rewrites the
      // row's entry there, a second row for every write of a scheduled run.
      const cursor = this.#sql.exec(
        `INSERT INTO index_run
           (run_id, task_id, status, queue, error_name, created_at, listed_at, updated_at, started_at,
            finished_at, parent_run_id, concurrency_key, schedule_key, tags, attempts, batch_key, drifted,
            code_version, code_tag, prune_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(listed_at, run_id) DO UPDATE SET
           status = excluded.status,
           queue = excluded.queue,
           error_name = excluded.error_name,
           updated_at = excluded.updated_at,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           parent_run_id = excluded.parent_run_id,
           concurrency_key = excluded.concurrency_key,
           tags = excluded.tags,
           attempts = excluded.attempts,
           batch_key = excluded.batch_key,
           drifted = excluded.drifted,
           code_version = excluded.code_version,
           code_tag = excluded.code_tag,
           prune_at = COALESCE(index_run.prune_at, excluded.prune_at)
         WHERE excluded.updated_at >= index_run.updated_at
           AND (index_run.status NOT IN ('completed', 'canceled', 'failed')
                OR excluded.status IN ('completed', 'canceled', 'failed'))
           AND NOT (index_run.status IN ('completed', 'canceled', 'failed')
                AND excluded.status = index_run.status
                AND excluded.updated_at = index_run.updated_at
                AND (index_run.prune_at IS NOT NULL OR excluded.prune_at IS NULL))`,
        r.runId,
        r.taskId,
        r.status,
        r.queue ?? null,
        r.errorName ?? null,
        r.createdAt,
        r.listedAt,
        r.updatedAt,
        r.startedAt ?? null,
        r.finishedAt ?? null,
        r.parentRunId ?? null,
        r.concurrencyKey ?? null,
        r.scheduleKey ?? null,
        r.tags && r.tags.length ? JSON.stringify(r.tags) : null,
        r.attempts ?? null,
        r.batchKey ?? null,
        r.drifted === true ? 1 : null,
        r.codeVersion ?? null,
        r.codeTag ?? null,
        r.pruneAt ?? null
      );
      cursor.toArray();
      return cursor.rowsWritten > 0;
    }

    /** Read one stored index or tag row from a `.raw()` tuple back into its wire shape. */
    #readIndexRowRaw(r: SqlStorageValue[]): IndexRow {
      return {
        runId: String(r[0]) as RunId,
        taskId: String(r[1]),
        status: r[2] as RunStatus,
        queue: r[3] === null ? undefined : String(r[3]),
        errorName: r[4] === null ? undefined : String(r[4]),
        createdAt: Number(r[5]),
        listedAt: Number(r[6]),
        updatedAt: Number(r[7]),
        startedAt: r[8] === null || r[8] === undefined ? undefined : Number(r[8]),
        finishedAt: r[9] === null || r[9] === undefined ? undefined : Number(r[9]),
        parentRunId: nullableText(r[10]) as RunId | undefined,
        concurrencyKey: nullableText(r[11]),
        scheduleKey: nullableText(r[12]),
        tags: tagsColumn(r[13]),
        attempts: r[14] === null || r[14] === undefined ? undefined : Number(r[14]),
        batchKey: nullableText(r[15]) as BatchId | undefined,
        drifted: r[16] === 1 ? true : undefined,
        codeVersion: nullableText(r[17]),
        codeTag: nullableText(r[18]),
      };
    }

    /**
     * Delete a run's row. `listedAt` is the run's, which finds the row by
     * its key. The object refuses a call without it rather than look
     * through every row for the id.
     */
    async deleteIndexRun(runId: RunId, listedAt: number): Promise<void> {
      // A shard that never stored a row has none to delete, and stays empty.
      if (!this.#hasStorage()) return;
      this.#deleteRow(runId, listedAt);
    }

    /** Delete one index or tag row, by its key. */
    #deleteRow(runId: RunId, listedAt: number): void {
      if (typeof listedAt !== "number" || !Number.isFinite(listedAt)) {
        throw new EngineError(
          `deleting index row ${runId} needs the run's listing time, which keys a row here; without it the delete would read every row`
        );
      }
      this.#sql.exec(`DELETE FROM index_run WHERE listed_at = ? AND run_id = ?`, listedAt, runId);
    }

    /**
     * For an environment destroy: remove this index or tag object's rows
     * listed between `since` and `until`, both inclusive, which are the rows
     * of the runs the destroy deleted. A row listed outside the window is a
     * run the destroy did not reach, which is kept and keeps its row.
     *
     * An object with no row outside the window is wiped whole, which deletes
     * no row one by one: two probes on the key find that out. Otherwise at
     * most `DESTROY_ROWS_PER_CALL` rows go per call, each a billed write, and
     * `more` says the caller has to come back for the rest.
     */
    async deleteListedRows(args: { since: number; until: number }): Promise<{ destroyed: boolean; more: boolean }> {
      if (!this.#hasStorage()) return { destroyed: false, more: false };
      const role = this.#who().role;
      if (role !== "index" && role !== "tag") {
        throw new EngineError(`deleteListedRows() called on a ${role} DO`);
      }
      const any = (where: string, ...at: number[]) =>
        this.#sql.exec(`SELECT 1 FROM index_run WHERE ${where} LIMIT 1`, ...at).toArray().length > 0;
      if (!any(`listed_at < ?`, args.since) && !any(`listed_at > ?`, args.until)) {
        await this.#clearStorage();
        return { destroyed: true, more: false };
      }
      this.#sql.exec(
        `DELETE FROM index_run WHERE (listed_at, run_id) IN (
           SELECT listed_at, run_id FROM index_run WHERE listed_at >= ? AND listed_at <= ?
           ORDER BY listed_at, run_id LIMIT ?
         )`,
        args.since,
        args.until,
        DESTROY_ROWS_PER_CALL
      );
      return { destroyed: false, more: any(`listed_at >= ? AND listed_at <= ?`, args.since, args.until) };
    }

    /** Append the optional row filters, shared by the index and tag reads. */
    #rowFilters(
      args: {
        rootOnly?: boolean;
        concurrencyKey?: string;
        scheduleKey?: string;
        batchKey?: BatchId;
        drifted?: boolean;
        codeVersion?: string;
      },
      where: string[],
      params: (string | number)[]
    ): void {
      if (args.rootOnly === true) where.push(`parent_run_id IS NULL`);
      if (args.concurrencyKey !== undefined) {
        where.push(`concurrency_key = ?`);
        params.push(args.concurrencyKey);
      }
      if (args.scheduleKey !== undefined) {
        where.push(`schedule_key = ?`);
        params.push(args.scheduleKey);
      }
      if (args.batchKey !== undefined) {
        where.push(`batch_key = ?`);
        params.push(args.batchKey);
      }
      if (args.drifted === true) where.push(`drifted = 1`);
      if (args.codeVersion !== undefined) {
        where.push(`code_version = ?`);
        params.push(args.codeVersion);
      }
    }

    async indexQuery(args: {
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
      /**
       * Only rows below this point: listed before `at`, or at `at` with a run
       * id below `runId` ("" takes none at `at`). A listing's next page.
       */
      before?: { at: number; runId: string };
      limit: number;
    }): Promise<IndexRow[]> {
      // A bucket nothing was ever written to answers empty without being
      // created. A listing reads every bucket its window touches, and the
      // schema of each empty one would otherwise be written and stored for
      // good: a fresh object is about 180 rows and 400 KB.
      if (!this.#hasStorage("index")) return [];
      this.#adopt({ env: args.env, role: "index", key: args.key });
      this.#assertRole("index", "indexQuery");
      // Below a row, the window ends at that row's time (see `#newestRows`).
      const until = args.before === undefined ? args.until : Math.min(args.until, args.before.at);
      const where: string[] = [`listed_at >= ?`, `listed_at <= ?`];
      const params: (string | number)[] = [args.since, until];
      if (args.status) {
        where.push(`status = ?`);
        params.push(args.status);
      }
      if (args.taskId) {
        where.push(`task_id = ?`);
        params.push(args.taskId);
      }
      this.#rowFilters(args, where, params);
      return this.#newestRows(where, params, args.before, args.limit);
    }

    /**
     * The newest listed `limit` index rows matching `where`, newest first,
     * and rows listed in the same millisecond by run id, highest first, so a
     * page boundary inside one millisecond is a position the next page
     * resumes from (`before`). That is the order of the primary key, read
     * backwards, so the rows come off it as they are, and a page reads the rows it returns and the
     * ones its filters pass over, never the whole window.
     */
    #newestRows(
      where: string[],
      params: (string | number)[],
      before: { at: number; runId: string } | undefined,
      limit: number
    ): IndexRow[] {
      where = [...where];
      params = [...params];
      if (before !== undefined) {
        // Bounded by the row's time as a plain range too, so the read seeks
        // to it rather than reading down from the end (see `indexScan`). A
        // caller with a window of its own ends it there as well
        // (`indexQuery`): of two upper bounds, the plan may seek by either.
        where.push(`listed_at <= ?`, `(listed_at, run_id) < (?, ?)`);
        params.push(before.at, before.at, before.runId);
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const out: IndexRow[] = [];
      for (const row of this.#sql
        .exec(
          `SELECT run_id, task_id, status, queue, error_name, created_at, listed_at, updated_at,
                  started_at, finished_at, parent_run_id, concurrency_key, schedule_key, tags,
                  attempts, batch_key, drifted, code_version, code_tag
           FROM index_run ${clause} ORDER BY listed_at DESC, run_id DESC LIMIT ?`,
          ...params,
          limit
        )
        .raw()) {
        out.push(this.#readIndexRowRaw(row));
      }
      return out;
    }

    /**
     * One page of this shard's rows in listing order, oldest first, for a
     * caller that walks a shard to its end rather than taking the newest few.
     *
     * `indexQuery` answers a listing: newest first, capped, one call per shard.
     * A bulk action resolving a filter, or a destroy, reads every row of a
     * shard instead, a page at a time. A row never moves in this order (its
     * listing time and id never change), so `after`, the last row of the
     * previous page, is a stable cursor: the same page read twice returns the
     * same rows, and a walk resumed after a reset continues where it stopped,
     * whatever rows it deleted meanwhile.
     */
    async indexScan(args: {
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
      /** Exclusive lower bound: the last row of the previous page. Omit for the first page. */
      after?: IndexScanCursor;
      limit: number;
    }): Promise<IndexRow[]> {
      // A resolve walks buckets that may hold nothing at all, and one that
      // was never written is not created by being asked (see `indexQuery`).
      if (!this.#hasStorage("index")) return [];
      this.#adopt({ env: args.env, role: "index", key: args.key });
      this.#assertRole("index", "indexScan");
      // A page after a row starts the range at that row's time, not at the
      // window's start: with a plain range and a row value both, SQLite
      // seeks by the range and filters by the row value, so every page would
      // read the shard again from the window's start.
      const from = args.after === undefined ? args.since : Math.max(args.since, args.after.listedAt);
      const where: string[] = [`listed_at >= ?`, `listed_at <= ?`];
      const params: (string | number)[] = [from, args.until];
      if (args.status) {
        where.push(`status = ?`);
        params.push(args.status);
      }
      if (args.taskId) {
        where.push(`task_id = ?`);
        params.push(args.taskId);
      }
      this.#rowFilters(args, where, params);
      if (args.after !== undefined) {
        where.push(`(listed_at, run_id) > (?, ?)`);
        params.push(args.after.listedAt, args.after.runId);
      }
      params.push(args.limit);
      const out: IndexRow[] = [];
      for (const row of this.#sql
        .exec(
          `SELECT run_id, task_id, status, queue, error_name, created_at, listed_at, updated_at,
                  started_at, finished_at, parent_run_id, concurrency_key, schedule_key, tags,
                  attempts, batch_key, drifted, code_version, code_tag
           FROM index_run WHERE ${where.join(" AND ")}
           ORDER BY listed_at ASC, run_id ASC LIMIT ?`,
          ...params
        )
        .raw()) {
        out.push(this.#readIndexRowRaw(row));
      }
      return out;
    }

    /**
     * Aggregate this shard's rows for the metrics plane. Counts are grouped
     * inside the object and durations are sampled, so the reply stays a fixed
     * small size no matter how many runs the shard holds. The caller merges
     * one slice per index object.
     */
    async indexMetrics(args: {
      env: string;
      key: string;
      since: number;
      until: number;
      /** Series bucket width. Bucket indexes are relative to `since`. */
      bucketMs: number;
    }): Promise<IndexMetricsSlice> {
      // A bucket never written is not created by being asked (see `indexQuery`).
      if (!this.#hasStorage("index")) {
        return { buckets: [], tasks: [], samples: [], capped: false };
      }
      this.#adopt({ env: args.env, role: "index", key: args.key });
      this.#assertRole("index", "indexMetrics");
      // Single reverse PK scan: collects bucket/status counts, per-task totals,
      // and the newest duration samples in one pass instead of two separate
      // queries, saving up to `METRICS_SAMPLES_PER_SHARD + 1` row reads per shard.
      const width = Math.max(1, args.bucketMs);
      const STATUS_NAMES: readonly RunStatus[] = [
        "running",
        "waiting",
        "completed",
        "failed",
        "canceled",
        "pending-version",
      ];
      const byBucket = new Map<number, number[]>();
      const byTask = new Map<string, number>();
      const samples: Array<{ taskId: string; at: number; durationMs: number }> = [];
      const perTask = new Map<string, number>();
      let capped = false;
      for (const row of this.#sql
        .exec(
          `SELECT listed_at, status, task_id, started_at, finished_at FROM index_run
           WHERE listed_at >= ? AND listed_at <= ?
           ORDER BY listed_at DESC, run_id DESC`,
          args.since,
          args.until
        )
        .raw()) {
        const listedAt = Number(row[0]);
        const bucket = Math.trunc((listedAt - args.since) / width);
        const status = row[1] as RunStatus;
        let si: number;
        switch (status) {
          case "running": si = 0; break;
          case "waiting": si = 1; break;
          case "completed": si = 2; break;
          case "failed": si = 3; break;
          case "canceled": si = 4; break;
          default: si = 5; break;
        }
        let counts = byBucket.get(bucket);
        if (counts === undefined) {
          counts = [0, 0, 0, 0, 0, 0];
          byBucket.set(bucket, counts);
        }
        counts[si]!++;
        const taskId = row[2] as string;
        byTask.set(taskId, (byTask.get(taskId) ?? 0) + 1);
        const startedAt = row[3];
        const finishedAt = row[4];
        if (startedAt !== null && finishedAt !== null) {
          if (samples.length >= METRICS_SAMPLES_PER_SHARD) {
            capped = true;
          } else {
            const taken = perTask.get(taskId) ?? 0;
            if (taken >= METRICS_SAMPLES_PER_TASK_PER_SHARD) {
              capped = true;
            } else {
              const durationMs = Number(finishedAt) - Number(startedAt);
              if (durationMs >= 0) {
                perTask.set(taskId, taken + 1);
                samples.push({ taskId, at: listedAt, durationMs });
              }
            }
          }
        }
      }
      const buckets: IndexMetricsSlice["buckets"] = [];
      for (const [bucket, counts] of byBucket) {
        for (let i = 0; i < 6; i++) {
          const count = counts[i]!;
          if (count > 0) buckets.push({ bucket, status: STATUS_NAMES[i]!, count });
        }
      }
      const tasks: IndexMetricsSlice["tasks"] = [];
      for (const [taskId, runs] of byTask) tasks.push({ taskId, runs });
      return { buckets, tasks, samples, capped };
    }

    // Schedule methods
    //
    // A schedule object holds one recurrence and fires it on its alarm. A
    // dynamic schedule (one created at runtime, with an `id`) also keeps a row
    // on two directories: its owner's `schedowner` object, when it has an
    // `externalId`, and the `schedshard` object its key hashes to. Those rows
    // are how `schedules.list` finds it.
    //
    // The schedule owes the directories every change of its state, the way a
    // run owes its terminal duties. A change records what is owed in the same
    // transaction as the change itself, sends it before the call returns, and
    // keeps whatever did not land on its alarm until it does. The alarm is
    // shared with the ticks: `#armScheduleAlarm` sets it for whichever is due
    // first, and every wake does both. A tick never writes to a directory.

    /**
     * Apply a schedule specification.
     *
     * Code-defined schedules call this on every deployment with `active` set:
     * `active: false` disables the schedule in this environment but retains its
     * specification. A dynamic schedule (one with an `id`) is replaced whole by
     * each call, except that leaving `active` unset keeps the schedule as it
     * was, so a paused schedule stays paused.
     */
    async configureSchedule(args: ConfigureScheduleArgs): Promise<ScheduleState | ScheduleRefusal> {
      // Refused before anything is stored, so a refused call leaves no trace.
      const refusal = this.#refuseOtherVersion(args);
      if (refusal !== undefined) return refusal;
      this.#ensure();
      this.#adopt({ env: args.env, role: "schedule", key: args.key });
      this.#assertRole("schedule", "configureSchedule");
      this.#validateScheduleArgs(args);
      // The payload is stored before anything else is read, because storing
      // a large one awaits R2 and other calls run meanwhile: what this call
      // replaces is read after it, in the same synchronous stretch as the
      // write.
      const payloadJson =
        args.payloadJson === undefined ? undefined : await this.#storeSchedulePayload(args.payloadJson);
      let committed = false;
      try {
        return await this.#configureScheduleStored(args, payloadJson, () => (committed = true));
      } finally {
        this.#payloadSettled(payloadJson, committed);
      }
    }

    /**
     * Change some of a dynamic schedule's fields and keep the rest, as one
     * step of this object: two updates of different fields both land. A
     * field left out is kept; `null` clears `timezone`, `externalId` and
     * `concurrencyKey`; passing `cron` or `everyMs` replaces the recurrence.
     * The tick is kept or restarted as `configureSchedule` keeps it. Answers
     * `{ active: false }` with no task when there is no such schedule.
     */
    async updateSchedule(args: {
      env: string;
      key: string;
      changes: ScheduleChanges;
    }): Promise<ScheduleState> {
      if (this.#neverStored()) return { active: false };
      this.#ensure();
      if (!this.#named()) return { active: false };
      this.#assertRole("schedule", "updateSchedule");
      const { changes } = args;
      const payloadJson =
        changes.payloadJson === undefined ? undefined : await this.#storeSchedulePayload(changes.payloadJson);
      let committed = false;
      try {
        // From here to the commit nothing is awaited, so the fields kept are
        // the ones the write replaces.
        const prev = this.#loadScheduleSpec();
        if (prev === undefined) return { active: false };
        if (prev.id === undefined) {
          throw new EngineError(`schedule "${args.key}" is defined in code; change it in code`);
        }
        const recurrence =
          changes.cron !== undefined || changes.everyMs !== undefined
            ? { cron: changes.cron, everyMs: changes.everyMs }
            : { cron: prev.cron, everyMs: prev.everyMs };
        const keep = <T>(change: T | null | undefined, kept: T | undefined) =>
          change === null ? undefined : change !== undefined ? change : kept;
        const merged: ConfigureScheduleArgs = {
          env: args.env,
          key: args.key,
          taskId: prev.taskId,
          queue: prev.queue,
          ...recurrence,
          timezone: keep(changes.timezone, prev.timezone),
          active: changes.active,
          payloadJson: payloadJson ?? prev.payloadJson,
          id: prev.id,
          externalId: keep(changes.externalId, prev.externalId),
          tags: changes.tags ?? prev.tags,
          concurrencyKey: keep(changes.concurrencyKey, prev.concurrencyKey),
        };
        this.#validateScheduleArgs(merged, {
          keepsRecurrence: changes.cron === undefined && changes.everyMs === undefined,
        });
        return await this.#configureScheduleStored(merged, merged.payloadJson, () => (committed = true));
      } finally {
        this.#payloadSettled(payloadJson, committed);
      }
    }

    /**
     * Everything `configureSchedule` checks before it stores anything. A
     * dynamic schedule is held to the instance's interval floor whatever
     * called it, unless `keepsRecurrence` says the call leaves a recurrence
     * already accepted as it was.
     */
    #validateScheduleArgs(args: ConfigureScheduleArgs, opts: { keepsRecurrence?: boolean } = {}): void {
      // Whether or not the schedule is to be active: a paused schedule with a
      // recurrence that cannot run would fail every later resume.
      validateRecurrence(args, {
        what: `schedule "${args.key}"`,
        exactlyOne: args.id !== undefined,
        minIntervalMs: args.id !== undefined && !opts.keepsRecurrence ? scheduleSettings?.minIntervalMs : undefined,
      });
      if (args.id !== undefined) {
        validateRunLabels(args.tags, args.concurrencyKey);
        validateScheduleIds({ id: args.id, externalId: args.externalId }, `schedule "${args.key}"`);
      }
    }

    async #configureScheduleStored(
      args: ConfigureScheduleArgs,
      payloadJson: string | undefined,
      onCommit: () => void
    ): Promise<ScheduleState> {
      const prev = this.#loadScheduleSpec();
      const now = this.#now();
      const active = args.active ?? prev?.active ?? true;
      // Creating again with the same recurrence and time zone is how a caller
      // updates everything else (the payload, the owner, the labels), and an
      // app may do it on every boot. That must not restart the interval or
      // move the next tick, or a schedule updated more often than it fires
      // never fires. A new recurrence or time zone restarts it, and so does a
      // create that resumes a paused schedule, as a resume does.
      const sameRecurrence =
        prev !== undefined &&
        prev.cron === args.cron &&
        prev.everyMs === args.everyMs &&
        prev.timezone === args.timezone;
      const keepsTick = sameRecurrence && (prev.active === active || !active);
      const spec: ScheduleSpec = {
        taskId: args.taskId,
        queue: args.queue,
        cron: args.cron,
        everyMs: args.everyMs,
        timezone: args.timezone,
        active,
        anchor: keepsTick ? prev.anchor : now,
        payloadJson,
      };
      if (args.id !== undefined) {
        spec.id = args.id;
        if (args.externalId !== undefined) spec.externalId = args.externalId;
        if (args.tags !== undefined && args.tags.length > 0) spec.tags = args.tags;
        if (args.concurrencyKey !== undefined) spec.concurrencyKey = args.concurrencyKey;
        spec.createdAt = prev?.createdAt ?? now;
        spec.updatedAt = now;
      }
      // Worked out before anything is stored, so a cron with no future run is
      // refused rather than saved.
      const heldRaw = keepsTick && prev.active ? this.#tickMeta("next") : undefined;
      const next = !spec.active
        ? undefined
        : heldRaw !== undefined
          ? Number(heldRaw)
          : this.#nextTick(spec, now);
      await this.#commitSchedule(
        () => {
          if (spec.id !== undefined) this.#oweDirectoryState(spec, prev, now);
          this.#setMeta("schedule_spec", JSON.stringify(spec));
          this.#setTicks({ next: next ?? null });
          this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_clear_at'`);
          // A tick that was failing is one this change replaced, unless it kept it.
          if (heldRaw === undefined) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_tick_fail'`);
          // The payload's copy is the schedule's now, and the one it
          // replaced is owed a delete.
          this.#unowePayloadDrop(payloadJson);
          if (prev?.payloadJson !== payloadJson) {
            this.#owePayloadDrop(prev?.payloadJson);
            this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_payload_missing'`);
          }
          // A next tick this change did not keep needs a lease of its own,
          // whatever the held one says: a shorter recurrence would otherwise
          // keep a lease taken for a tick a day out.
          return next === undefined ? "drop" : { taskId: spec.taskId, next, force: heldRaw === undefined };
        },
        { committed: onCommit }
      );
      return this.#scheduleStateRead();
    }

    /**
     * What a dynamic schedule stores for its payload: the payload itself, or,
     * above the spill threshold, a reference to a copy in R2. Without an R2
     * binding the limit is the one a trigger payload has.
     */
    async #storeSchedulePayload(payloadJson: string): Promise<string> {
      const bytes = byteLength(payloadJson);
      if (!spill) {
        if (bytes > MAX_INLINE_BYTES) {
          throw new PayloadTooLargeError(
            `schedule "${this.#who().key}": payload of ${bytes} bytes exceeds the ${MAX_INLINE_BYTES} byte limit ` +
              `for inline storage. Set payloads: { spillTo: "<R2 binding>" } to keep large values in R2`
          );
        }
        return payloadJson;
      }
      if (bytes <= spill.threshold) return payloadJson;
      const key = scheduleSpillKey(this.#who().env, this.#who().key);
      const stored = spillRefString({ key, bytes });
      // Owed a delete from before it is written until the change that
      // stores it commits, so a reset in between, or a change that fails,
      // leaves no copy behind for good: the alarm deletes it. While this
      // call is out, the alarm leaves it alone.
      this.#spillInFlight.add(key);
      this.#gauge("spillInFlight", this.#spillInFlight.size);
      this.#owePayloadDrop(stored);
      try {
        await this.#armScheduleAlarm();
        await spillBucket(this.env, spill.binding).put(key, payloadJson);
      } catch (err) {
        this.#spillInFlight.delete(key);
        throw err;
      }
      return stored;
    }

    /** A change that stored `payloadJson` (see above) has committed it, or given up. */
    #payloadSettled(payloadJson: string | undefined, committed: boolean): void {
      const ref = payloadJson === undefined ? undefined : spillRef(payloadJson);
      if (ref === undefined) return;
      this.#spillInFlight.delete(ref.key);
      // One that did not commit is still owed its delete, and the alarm
      // armed when it was written sends it.
      if (!committed) this.#spilled.delete(ref.key);
    }

    /**
     * Owe a delete of a payload's R2 copy, now that nothing refers to it. The
     * delete is sent with the directory writes, and retried on the alarm with
     * them until it lands. A tick that read the old reference before the change
     * and finds the copy gone sees the change and stands down.
     */
    #owePayloadDrop(stored: string | undefined): void {
      const ref = stored === undefined ? undefined : spillRef(stored);
      if (ref === undefined || !spill) return;
      this.#spilled.delete(ref.key);
      const owed = this.#loadDirOwed() ?? { ops: {}, a: 0 };
      owed.ops[`spill:${ref.key}`] = { op: "drop", v: 0 };
      const at = Date.now() + scaledMs(SCHEDULE_DIR_FIRST_RETRY_MS);
      this.#saveDirOwed({ ...owed, at: owed.at === undefined ? at : Math.min(owed.at, at) });
    }

    /** The copy `stored` refers to is in use: it is owed no delete. */
    #unowePayloadDrop(stored: string | undefined): void {
      const ref = stored === undefined ? undefined : spillRef(stored);
      const owed = ref === undefined ? undefined : this.#loadDirOwed();
      if (owed === undefined || !(`spill:${ref!.key}` in owed.ops)) return;
      delete owed.ops[`spill:${ref!.key}`];
      this.#saveDirOwed(owed);
    }

    /**
     * A schedule payload as it is to be enqueued, read back from R2 when it
     * is kept there, or undefined when that copy is gone. Anything else that
     * goes wrong reading it throws.
     */
    async #schedulePayload(stored: string): Promise<string | undefined> {
      const ref = spillRef(stored);
      if (ref === undefined) return stored;
      const cached = this.#spilled.get(ref.key);
      if (cached !== undefined) return cached;
      if (!spill) return this.#resolve(stored);
      const object = await spillBucket(this.env, spill.binding).get(ref.key);
      if (!object) return undefined;
      const value = await object.text();
      this.#spilled.set(ref.key, value);
      this.#gauge("spilled", this.#spilled.size);
      return value;
    }

    /**
     * The schedule's state with its payload read back from R2 if it is kept
     * there, or marked missing when that copy is gone.
     */
    async #scheduleStateRead(): Promise<ScheduleState> {
      const state = this.#scheduleStateNow();
      if (state.payloadJson === undefined || spillRef(state.payloadJson) === undefined) return state;
      const payloadJson = await this.#schedulePayload(state.payloadJson);
      return payloadJson === undefined
        ? { ...state, payloadJson: undefined, payloadMissing: true }
        : { ...state, payloadJson };
    }

    /**
     * Pause or resume a dynamic schedule. A paused schedule fires nothing and
     * has no next tick, so the time it spends paused is never reported as
     * missed. Resuming restarts the recurrence from now: an interval counts
     * from the moment of the resume, and a cron fires at its next match after
     * it. Asking for the state the schedule is already in changes nothing,
     * and finishes anything the change that put it there left undone.
     */
    async setScheduleActive(args: { active: boolean }): Promise<ScheduleState> {
      if (this.#neverStored()) return { active: false };
      this.#ensure();
      if (!this.#named()) return { active: false };
      this.#assertRole("schedule", "setScheduleActive");
      const prev = this.#loadScheduleSpec();
      if (prev === undefined) return this.#scheduleStateNow();
      if (prev.id === undefined) {
        throw new EngineError(
          `schedule "${this.#who().key}" is defined in code; use its \`enabled\` option to turn it off`
        );
      }
      if (prev.active === args.active) {
        // Nothing to change, but whatever the change that put it in this
        // state still owes is settled here: the alarm, the hub's lease and the
        // directories. A reset after that change committed and before it
        // finished leaves them owed, and the caller's retry lands here.
        const nextRaw = this.#tickMeta("next");
        await this.#settleSchedule(
          !prev.active
            ? "drop"
            : nextRaw !== undefined
              ? { taskId: prev.taskId, next: Number(nextRaw) }
              : undefined
        );
        return this.#scheduleStateRead();
      }
      const now = this.#now();
      const spec: ScheduleSpec = {
        ...prev,
        active: args.active,
        anchor: args.active ? now : prev.anchor,
        updatedAt: now,
      };
      const next = spec.active ? this.#nextTick(spec, now) : undefined;
      await this.#commitSchedule(() => {
        this.#oweDirectoryState(spec, prev, now);
        this.#setMeta("schedule_spec", JSON.stringify(spec));
        this.#setTicks({ next: next ?? null });
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_tick_fail'`);
        return next === undefined ? "drop" : { taskId: spec.taskId, next, force: true };
      });
      return this.#scheduleStateRead();
    }

    /**
     * Deactivate a code-defined schedule that the reconciling Worker's code
     * no longer defines, keeping its specification, and mark it `removedAt`.
     * A reconcile that defines it again reactivates it. Answers whether this
     * call retired it.
     *
     * The same rule as `configureSchedule`: given a `version`, the object
     * refuses, storing nothing, unless it runs that Worker version. During a
     * gradual deployment an object on the new version is retired only by the
     * new version's code, so the old version cannot take away a schedule the
     * new one added; after a rollback the objects run the old version again,
     * and its code retires what only the newer version defined. A dynamic
     * schedule is never retired here: the caller lists only code-defined
     * keys, and this refuses any dynamic one that reaches it.
     *
     * Stricter than configuring in one way: an object that knows its version
     * refuses a caller that names none. Code on this Worker always has the
     * same version binding as the object, so such a caller is another Worker
     * binding the class, whose registry says nothing about this one's
     * schedules, and retiring is the direction that takes one away.
     */
    async retireSchedule(args: { env: string; key: string; version?: string }): Promise<boolean | ScheduleRefusal> {
      const refusal = this.#refuseOtherVersion(args);
      if (refusal !== undefined) return refusal;
      if (args.version === undefined) {
        const own = workerCodeVersion(testEnvOverride(args.env) ?? this.env, opts.versionBinding)?.id;
        if (own !== undefined) return { refused: true, key: args.key, runs: own };
      }
      if (this.#neverStored()) return false;
      this.#ensure();
      if (!this.#named()) return false;
      this.#assertRole("schedule", "retireSchedule");
      const prev = this.#loadScheduleSpec();
      // Retired already: if the lease removal that told the hub never landed,
      // the hub's sweep kicks the schedule once the lease runs out, and
      // records the retirement from its answer (`#recordKick`).
      if (prev === undefined || prev.id !== undefined || !prev.active) return false;
      const spec: ScheduleSpec = { ...prev, active: false, removedAt: this.#now() };
      await this.#commitSchedule(() => {
        this.#setMeta("schedule_spec", JSON.stringify(spec));
        this.#setTicks({ next: null });
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_tick_fail'`);
        return { retired: retiredRecord(spec) };
      });
      return true;
    }

    /**
     * A refusal when the caller's code runs on another Worker version than
     * this object, for the calls a reconcile makes. Either side without a
     * version (local dev, tests) is never refused.
     */
    #refuseOtherVersion(args: { env: string; key: string; version?: string }): ScheduleRefusal | undefined {
      if (args.version === undefined) return undefined;
      const own = workerCodeVersion(testEnvOverride(args.env) ?? this.env, opts.versionBinding)?.id;
      return own !== undefined && own !== args.version ? { refused: true, key: args.key, runs: own } : undefined;
    }

    async scheduleState(): Promise<ScheduleState> {
      // A schedule absent from this environment has no stored state or ticks,
      // and reading it must not store any.
      if (this.#neverStored()) return { active: false };
      this.#ensure();
      if (!this.#named()) return { active: false };
      this.#assertRole("schedule", "scheduleState");
      return this.#scheduleStateRead();
    }

    #scheduleStateNow(): ScheduleState {
      const spec = this.#loadScheduleSpec();
      const pending = Object.keys(this.#loadDirOwed()?.ops ?? {}).some((target) => !target.startsWith("spill:"));
      if (!spec) return pending ? { active: false, directoryPending: true } : { active: false };
      const nextRaw = this.#tickMeta("next");
      const lastRaw = this.#tickMeta("last");
      return {
        active: spec.active,
        taskId: spec.taskId,
        cron: spec.cron,
        everyMs: spec.everyMs,
        timezone: spec.timezone,
        nextTick: spec.active && nextRaw !== undefined ? Number(nextRaw) : undefined,
        id: spec.id,
        externalId: spec.externalId,
        tags: spec.tags,
        concurrencyKey: spec.concurrencyKey,
        payloadJson: spec.id !== undefined ? spec.payloadJson : undefined,
        createdAt: spec.createdAt,
        updatedAt: spec.updatedAt,
        lastTick: lastRaw === undefined ? undefined : Number(lastRaw),
        removedAt: spec.removedAt,
        ...(pending ? { directoryPending: true } : {}),
      };
    }

    /**
     * Delete a schedule and its stored specification. This differs from
     * deactivation, which retains the specification.
     *
     * A dynamic schedule stops at once, and still owes its directories the
     * removal: it keeps just enough to send it (the task, the id, the owner and
     * the version) until both land, and only then holds nothing.
     */
    async deleteSchedule(): Promise<boolean> {
      if (this.#neverStored()) return false;
      this.#assertRole("schedule", "deleteSchedule");
      this.#ensure();
      const spec = this.#loadScheduleSpec();
      const existed = spec !== undefined;
      const now = this.#now();
      await this.#commitSchedule(
        () => {
          const version = this.#nextScheduleVersion(now);
          if (spec?.id !== undefined) this.#oweDirectoryRemoval(spec, version);
          this.#owePayloadDrop(spec?.payloadJson);
          this.#sql.exec(
            `DELETE FROM _rm_meta WHERE key IN ('schedule_spec', 'sched_ticks', 'hub_owed', 'sched_tick_fail', 'sched_payload_missing')`
          );
          // What is left is the version a later create must stay above, for as
          // long as a directory may hold this removal's tombstone. After that
          // any version will do, and the object clears its storage.
          this.#setMeta("sched_clear_at", String(Math.max(now, version) + SCHEDULE_DIR_GONE_MS));
          return "drop";
        },
      );
      return existed;
    }

    /**
     * Stop a schedule for the environment destroyer, which wipes the
     * directories itself and so sends them nothing. Reports every owner
     * directory this schedule has a row on or still owes a write, including
     * one it moved away from whose removal never landed, so the destroyer
     * wipes those too.
     */
    async forgetSchedule(): Promise<{ owners: string[] }> {
      this.#ensure();
      if (!this.#named()) return { owners: [] };
      this.#assertRole("schedule", "forgetSchedule");
      const spec = this.#loadScheduleSpec();
      const owners = new Set<string>();
      if (spec?.externalId !== undefined) owners.add(spec.externalId);
      const copies = new Set<string>();
      const current = spec?.payloadJson === undefined ? undefined : spillRef(spec.payloadJson);
      if (current !== undefined) copies.add(current.key);
      for (const target of Object.keys(this.#loadDirOwed()?.ops ?? {})) {
        if (target.startsWith("owner:")) owners.add(target.slice("owner:".length));
        if (target.startsWith("spill:")) copies.add(target.slice("spill:".length));
      }
      this.#sql.exec(
        `DELETE FROM _rm_meta WHERE key IN ('schedule_spec', 'sched_ticks', 'sched_dir_owed', 'hub_lease', 'hub_owed', 'sched_tick_fail', 'sched_payload_missing')`
      );
      // Nothing is left to retry these, so they are sent once, as the
      // destroyer's own sweep of the environment's copies would be.
      if (spill && copies.size > 0) {
        for (const key of copies) this.#spilled.delete(key);
        this.ctx.waitUntil(
          spillBucket(this.env, spill.binding)
            .delete([...copies])
            .catch((err) => console.error(`[runmill] deleting schedule payloads failed`, err))
        );
      }
      await this.#deleteAlarm();
      return { owners: [...owners] };
    }

    /**
     * Run the tick and re-arm the alarm on demand. The alert hub's watchdog
     * calls this, with `fromHub`, to revive a schedule whose lease on it ran
     * out, because one Durable Object cannot invoke another object's
     * `alarm()`. The hub is awaiting the answer, so the schedule does not call
     * it back: it answers with its new lease and with the ticks it found late,
     * which only it can work out, and the hub records and reports them.
     *
     * A kick by hand is an ordinary wake: it reports missed ticks and renews
     * its lease itself.
     */
    async kickSchedule(args: { fromHub?: boolean; sweep?: number } = {}): Promise<ScheduleKick> {
      if (this.#neverStored()) return { active: false };
      this.#ensure();
      // The watchdog may hold a registry row for a schedule this deployment no
      // longer configures. Report it as inactive instead of throwing.
      if (!this.#named()) return { active: false };
      this.#assertRole("schedule", "kickSchedule");
      const fromHub = args.fromHub === true;
      const { late, error } = await this.#scheduleWake({ viaHub: fromHub });
      // The wake may have found a long-deleted schedule and cleared it.
      if (this.#neverStored()) return { active: false };
      if (!fromHub) {
        // A kick by hand says why the tick failed; its retry is armed.
        if (error !== undefined) throw error;
        return this.#scheduleStateRead();
      }
      // Late ticks are kept until the next hub kick, which hands them back
      // in case this answer is lost: only the hub may report them, and it
      // learns of them only from an answer. A schedule found late costs one
      // row, and the next hub kick removes it.
      const owedRaw = this.#meta("hub_owed");
      const owed = owedRaw === undefined ? undefined : (JSON.parse(owedRaw) as ScheduleKick["owed"]);
      if (late !== undefined && args.sweep !== undefined) {
        this.#setMeta("hub_owed", JSON.stringify({ sweep: args.sweep, ...late }));
      } else if (owedRaw !== undefined) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'hub_owed'`);
      }
      // The hub has no use for the payload, so it is not sent.
      const { payloadJson: _payload, ...state } = this.#scheduleStateNow();
      if (!state.active || state.nextTick === undefined) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'hub_lease'`);
        return { ...state, ...(owed !== undefined ? { owed } : {}) };
      }
      const leaseUntil = this.#leaseUntil(state.nextTick);
      this.#setMeta("hub_lease", String(leaseUntil));
      return { ...state, leaseUntil, ...(late !== undefined ? { late } : {}), ...(owed !== undefined ? { owed } : {}) };
    }

    /**
     * Everything a schedule's alarm does: send whatever this schedule still
     * owes its directories, fire the tick
     * if one is due, and set the alarm for whichever comes next.
     */
    async #scheduleWake(tickOpts: { viaHub?: boolean } = {}): Promise<ScheduleWake> {
      let late: ScheduleKick["late"];
      try {
        await this.#driveScheduleDirectory();
        if (await this.#clearIfLongGone()) return {};
        late = await this.#scheduleTick(tickOpts);
        this.#tickRecovered();
      } catch (err) {
        // Never out of the alarm: the platform retries a throwing alarm a
        // handful of times and then drops it until something sets another,
        // which for a schedule is nothing. The schedule keeps its own retry
        // instead, and the tick's idempotency key makes a retry of a tick
        // whose enqueue landed a no-op.
        const report = this.#tickFailed(err, tickOpts);
        // Armed before the hub is called, so a hub call that hangs cannot
        // leave the schedule without its retry.
        await this.#armScheduleAlarm();
        if (report !== undefined) await report();
        return { error: err };
      }
      await this.#armScheduleAlarm();
      return { late };
    }

    /**
     * Record a tick that threw and set when it is tried again, on the run
     * retry ladder (at most five minutes apart). Ticks that come due while it
     * retries are treated as any late wake treats them: the retry that lands
     * fires one run, for the latest due tick, and reports the rest missed. A
     * schedule failing for longer than the hub's grace is reported once, as
     * missed ticks with how overdue the first is, and not again until a tick
     * has gone through.
     *
     * The report counts as made once the hub has taken it; until then each
     * retry of the tick sends it again. It carries an occurrence key naming
     * this run of failures, so a report the hub took whose answer was lost
     * is dropped there as a repeat when it is sent again. The failure is
     * recorded here; the report, when one is due, is returned for the caller
     * to send once it has armed the retry.
     */
    #tickFailed(err: unknown, tickOpts: { viaHub?: boolean }): (() => Promise<void>) | undefined {
      const key = this.#who().key;
      const prev = this.#loadTickFail();
      const now = this.#now();
      const fail: ScheduleTickFail = {
        a: (prev?.a ?? 0) + 1,
        since: prev?.since ?? now,
        at: Date.now() + runRetryBackoff((prev?.a ?? 0) + 1),
        ...(prev?.alerted ? { alerted: true } : {}),
      };
      console.error(
        `[runmill] schedule ${key}: tick failed (attempt ${fail.a}); retrying in ${fail.at - Date.now()} ms`,
        err
      );
      const spec = this.#loadScheduleSpec();
      const nextRaw = this.#tickMeta("next");
      const alert =
        !fail.alerted && !tickOpts.viaHub && spec?.active === true && nextRaw !== undefined &&
        now - fail.since >= SCHEDULE_GRACE_MS;
      this.#setMeta("sched_tick_fail", JSON.stringify(fail));
      if (!alert) return undefined;
      const first = Number(nextRaw);
      let due: DueTicks | undefined;
      try {
        due = dueScheduleTicks(spec, first, now, (from) => this.#nextTick(spec, from));
      } catch {
        // Reported on what is stored.
      }
      return async () => {
        const sent = await this.#alertScheduleMissed(
          spec,
          { missedTicks: due?.count ?? 1, lastMissedAt: due?.last ?? first, overdueMs: now - first },
          `schedule.failing:${key}:${fail.since}`
        );
        // The same run of failures, unless a tick went through meanwhile.
        const stored = this.#loadTickFail();
        if (sent && stored?.since === fail.since) {
          this.#setMeta("sched_tick_fail", JSON.stringify({ ...stored, alerted: true }));
        }
      };
    }

    /**
     * The schedule's next or last tick as stored, a number in text. Both are
     * kept in one row, `sched_ticks`, so a tick that moves both writes one
     * row.
     */
    #tickMeta(which: "next" | "last"): string | undefined {
      const raw = this.#meta("sched_ticks");
      if (raw === undefined) return undefined;
      const at = (JSON.parse(raw) as { n?: number; l?: number })[which === "next" ? "n" : "l"];
      return at === undefined ? undefined : String(at);
    }

    /** Set (a number) or clear (null) the next and last tick; one left out stays. */
    #setTicks(change: { next?: number | null; last?: number | null }): void {
      const pick = (which: "next" | "last") => {
        const at = change[which];
        if (at === null) return undefined;
        if (at !== undefined) return at;
        const held = this.#tickMeta(which);
        return held === undefined ? undefined : Number(held);
      };
      const n = pick("next");
      const l = pick("last");
      if (n === undefined && l === undefined) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_ticks'`);
        return;
      }
      this.#setMeta("sched_ticks", JSON.stringify({ ...(n !== undefined ? { n } : {}), ...(l !== undefined ? { l } : {}) }));
    }

    /** A tick went through: forget the failures before it. */
    #tickRecovered(): void {
      const fail = this.#loadTickFail();
      if (fail === undefined) return;
      console.warn(`[runmill] schedule ${this.#who().key}: tick went through after ${fail.a} failed attempt(s)`);
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_tick_fail'`);
    }

    #loadTickFail(): ScheduleTickFail | undefined {
      const raw = this.#meta("sched_tick_fail");
      return raw === undefined ? undefined : (JSON.parse(raw) as ScheduleTickFail);
    }

    /**
     * A deleted schedule whose removals have landed, once no directory can
     * still hold their tombstones, clears its storage and its alarm. A create
     * after that starts from nothing, and its version, taken from the clock,
     * is above the removal's.
     */
    async #clearIfLongGone(): Promise<boolean> {
      if (this.#loadScheduleSpec() !== undefined || this.#loadDirOwed() !== undefined) return false;
      const clearRaw = this.#meta("sched_clear_at");
      if (clearRaw === undefined || Number(clearRaw) > this.#now()) return false;
      await this.#clearStorage();
      return true;
    }

    /**
     * Whether this object has never stored anything, found without creating
     * its tables: a read or an action on a schedule that does not exist
     * leaves no storage behind.
     */
    #neverStored(): boolean {
      return !this.#hasStorage();
    }

    /**
     * Set the one alarm for the earliest of the next tick and the directory
     * retry. Ticks are kept in this object's virtual time; the retry is real
     * time, because it only paces calls.
     */
    async #armScheduleAlarm(): Promise<void> {
      let at: number | undefined;
      const spec = this.#loadScheduleSpec();
      const nextRaw = this.#tickMeta("next");
      if (spec?.active && nextRaw !== undefined) {
        // A tick that failed is due already; its retry is what comes next.
        at = this.#loadTickFail()?.at ?? Number(nextRaw) - this.#clockOffset;
      }
      const owed = this.#loadDirOwed();
      if (owed !== undefined) {
        const retry = owed.at ?? Date.now();
        at = at === undefined ? retry : Math.min(at, retry);
      }
      const clearRaw = spec === undefined ? this.#meta("sched_clear_at") : undefined;
      if (at === undefined && clearRaw !== undefined) at = Number(clearRaw) - this.#clockOffset;
      if (at === undefined) {
        await this.#deleteAlarm();
        return;
      }
      const target = Math.max(Date.now() + 1, at);
      // A tick commits and arms, then its wake arms again for the same time:
      // an alarm already set for then is left as it is, not written again.
      // `target` is always ahead of the clock, so a reported time at or before
      // now, which may never fire (see `#storedAlarm`), is never kept.
      const pending = await this.#storedAlarm();
      if (pending === target && this.#alarmArmedHere) return;
      await this.#setAlarm(target);
    }

    /**
     * Commit a change to this schedule's state, then settle what it owes
     * (`#settleSchedule`). Every change goes through here, so every change
     * does those steps in the same order. `write` runs inside the transaction
     * and says what the hub is to be told; `committed` runs once it has
     * committed, before anything is awaited. A tick owes the directories
     * nothing, and leaves a write they are owed to the wake's backoff.
     */
    async #commitSchedule(
      write: () => ScheduleHubPlan,
      opts: { committed?: () => void; tick?: boolean } = {}
    ): Promise<void> {
      let plan: ScheduleHubPlan = undefined;
      this.#tx(() => {
        plan = write();
      });
      opts.committed?.();
      await this.#settleSchedule(plan, { directories: !opts.tick });
    }

    /**
     * What every change of a schedule's state does once it has committed:
     * arm the alarm for the state it serves, tell the hub (`"drop"` the
     * lease, keep it for a next tick, or nothing), send what the directories
     * are owed, and arm again for whatever is left. The first arm comes before
     * anything is awaited, so a reset while the hub or a directory call is out
     * leaves a schedule that still fires and still sends what it owes.
     */
    async #settleSchedule(plan: ScheduleHubPlan, opts: { directories?: boolean } = {}): Promise<void> {
      await this.#armScheduleAlarm();
      if (plan === "drop") await this.#dropHubLease();
      else if (plan !== undefined && "retired" in plan) await this.#dropHubLease(plan.retired);
      else if (plan !== undefined) await this.#keepHubLease(plan.taskId, plan.next, { force: plan.force });
      if (opts.directories === false || this.#loadDirOwed() === undefined) return;
      await this.#driveScheduleDirectory();
      await this.#armScheduleAlarm();
    }

    /** The next version of this schedule's directory rows. Never goes back. */
    #nextScheduleVersion(now: number): number {
      const prev = Number(this.#meta("sched_version") ?? "0");
      const version = Math.max(now, prev + 1);
      this.#setMeta("sched_version", String(version));
      return version;
    }

    /**
     * Give `spec` its next version and owe the directories its state: its row
     * on its shard and on its owner, and a removal from the owner it had
     * before, when that changed. Only ever called inside the transaction that
     * stores `spec`.
     */
    #oweDirectoryState(spec: ScheduleSpec, prev: ScheduleSpec | undefined, now: number): void {
      const owed = this.#loadDirOwed() ?? { ops: {}, a: 0 };
      const v = this.#nextScheduleVersion(now);
      spec.version = v;
      owed.ops.shard = { op: "put", v };
      if (spec.externalId !== undefined) owed.ops[`owner:${spec.externalId}`] = { op: "put", v };
      const before = prev?.externalId;
      if (before !== undefined && before !== spec.externalId) {
        owed.ops[`owner:${before}`] = { op: "del", taskId: spec.taskId, id: spec.id!, v };
      }
      this.#saveDirOwed({ ...owed, a: 0, at: Date.now() + scaledMs(SCHEDULE_DIR_FIRST_RETRY_MS) });
    }

    /** Owe the directories this schedule's removal. Inside the delete's transaction. */
    #oweDirectoryRemoval(spec: ScheduleSpec, v: number): void {
      const owed = this.#loadDirOwed() ?? { ops: {}, a: 0 };
      const del = { op: "del" as const, taskId: spec.taskId, id: spec.id!, v };
      owed.ops.shard = del;
      if (spec.externalId !== undefined) owed.ops[`owner:${spec.externalId}`] = del;
      this.#saveDirOwed({ ...owed, a: 0, at: Date.now() + scaledMs(SCHEDULE_DIR_FIRST_RETRY_MS) });
    }

    #loadDirOwed(): ScheduleDirOwed | undefined {
      const raw = this.#meta("sched_dir_owed");
      return raw === undefined ? undefined : (JSON.parse(raw) as ScheduleDirOwed);
    }

    #saveDirOwed(owed: ScheduleDirOwed): void {
      if (Object.keys(owed.ops).length === 0) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'sched_dir_owed'`);
      } else {
        this.#setMeta("sched_dir_owed", JSON.stringify(owed));
      }
    }

    /**
     * Send every directory write this schedule owes, clearing each as it
     * lands, and back off while any remain. A write that a newer change
     * replaced while it was out is not cleared: the newer one is still owed.
     */
    async #driveScheduleDirectory(): Promise<void> {
      const owed = this.#loadDirOwed();
      if (owed === undefined) return;
      const env = this.#who().env;
      let failed = false;
      for (const [target, op] of Object.entries(owed.ops)) {
        // A copy still being written is left until its change settles.
        if (target.startsWith("spill:") && this.#spillInFlight.has(target.slice("spill:".length))) {
          failed = true;
          continue;
        }
        try {
          await this.#sendDirectoryWrite(env, target, op);
        } catch (err) {
          failed = true;
          console.error(
            `[runmill] schedule ${this.#who().key}: directory write to ${target} failed`,
            err
          );
          continue;
        }
        const now = this.#loadDirOwed();
        const current = now?.ops[target];
        if (now && current && current.op === op.op && current.v === op.v) {
          delete now.ops[target];
          this.#saveDirOwed(now);
        }
      }
      const left = this.#loadDirOwed();
      if (left === undefined || !failed) return;
      const attempts = left.a + 1;
      this.#saveDirOwed({ ...left, a: attempts, at: Date.now() + runRetryBackoff(attempts) });
    }

    /** One owed directory write. Throws when it did not land. */
    async #sendDirectoryWrite(env: string, target: string, op: ScheduleDirOp): Promise<void> {
      if (op.op === "drop") {
        const key = target.slice("spill:".length);
        const current = this.#loadScheduleSpec()?.payloadJson;
        // In use after all (a change stored it again): nothing to delete.
        if (current !== undefined && spillRef(current)?.key === key) return;
        if (spill) await spillBucket(this.env, spill.binding).delete(key);
        return;
      }
      const role = target === "shard" ? "schedshard" : "schedowner";
      const owner = role === "schedowner" ? target.slice("owner:".length) : undefined;
      if (op.op === "del") {
        const key = owner ?? String(shardIndexFor(`${op.taskId}::${op.id}`, SCHEDULE_DIR_SHARDS));
        const name =
          owner !== undefined ? scheduleOwnerDOName(env, owner) : scheduleShardDOName(env, Number(key));
        await retryDOCall(() =>
          (this.#stubFor(name) as ScheduleDirStubApi).scheduleDirRemove({
            env,
            role,
            key,
            taskId: op.taskId,
            id: op.id,
            version: op.v,
          })
        );
        return;
      }
      // A row is always sent as the schedule is now, whatever version the
      // write was owed at: the directory keeps the newest, so a newer row
      // discharges an older debt too.
      const spec = this.#loadScheduleSpec();
      // A put outlives its schedule only if the delete forgot to replace it,
      // which it does not; nothing to send either way. A dynamic schedule
      // stores its id, its two times and its version together.
      if (
        spec?.id === undefined ||
        spec.createdAt === undefined ||
        spec.updatedAt === undefined ||
        spec.version === undefined
      ) {
        return;
      }
      if (owner !== undefined && owner !== spec.externalId) return;
      const entry: ScheduleDirEntry = {
        taskId: spec.taskId,
        id: spec.id,
        externalId: spec.externalId,
        active: spec.active,
        cron: spec.cron,
        everyMs: spec.everyMs,
        timezone: spec.timezone,
        anchor: spec.anchor,
        createdAt: spec.createdAt,
        updatedAt: spec.updatedAt,
        version: spec.version,
      };
      const key = owner ?? String(shardIndexFor(`${spec.taskId}::${spec.id}`, SCHEDULE_DIR_SHARDS));
      const name =
        owner !== undefined ? scheduleOwnerDOName(env, owner) : scheduleShardDOName(env, Number(key));
      await retryDOCall(() =>
        (this.#stubFor(name) as ScheduleDirStubApi).scheduleDirPut({ env, role, key, entry })
      );
    }

    /**
     * The time this schedule promises the hub to call again by, when it calls
     * with `next` as its next tick: an hour from now, or its next tick when
     * that is further. It calls on the last tick at or before that time (see
     * `#keepHubLease`), so it keeps the promise while its alarm works.
     */
    #leaseUntil(next: number): number {
      return Math.max(next, this.#now() + SCHEDULE_LEASE_MS + this.#leaseJitter());
    }

    /**
     * Up to a quarter of the lease added to it, the same for this schedule
     * every time, from its key. Schedules created or renewed in the same
     * minute (a deploy, a hub that answers again after an outage) would
     * otherwise all end their leases in the same minute, and renew together
     * every hour after.
     */
    #leaseJitter(): number {
      const steps = SCHEDULE_LEASE_JITTER_MS / 1_000;
      return shardIndexFor(`lease:${this.#who().key}`, steps) * 1_000;
    }

    /**
     * Keep this schedule's lease on the hub's watchdog registry. The lease
     * held is the time this schedule promised to call again by; a tick whose
     * next tick still falls inside it has nothing to say, and the tick whose
     * next tick falls past it renews it. `force` renews it whatever it holds,
     * for a schedule that was not active a moment ago.
     *
     * A failed renewal only costs detection: the lease runs out, the hub kicks
     * a schedule that turns out to be fine, and the kick renews it. So it
     * never blocks the schedule, and it is tried again on the next tick.
     */
    async #keepHubLease(taskId: string, next: number, opts: { force?: boolean } = {}): Promise<void> {
      const held = this.#meta("hub_lease");
      if (!opts.force && held !== undefined && next <= Number(held)) return;
      const who = this.#who();
      const until = this.#leaseUntil(next);
      // Registrations and removals carry this schedule's version, so one that
      // reaches the hub late cannot undo a newer one.
      const version = this.#nextScheduleVersion(this.#now());
      try {
        await retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(who.env)) as AlertStubApi;
          return hub.registerSchedule({ env: who.env, key: who.key, taskId, nextTick: next, until, version });
        });
      } catch (err) {
        console.error(`[runmill] schedule registry update for "${who.key}" failed`, err);
        return;
      }
      // A pause or delete that landed while the call was out dropped the
      // lease; it must not come back.
      if (this.#loadScheduleSpec()?.active) this.#setMeta("hub_lease", String(until));
    }

    /**
     * Stop the hub watching this schedule, which is paused or gone, or was
     * retired by a reconcile (`removed`), which the hub then remembers.
     */
    async #dropHubLease(removed?: Omit<RetiredSchedule, "key">): Promise<void> {
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'hub_lease'`);
      const who = this.#who();
      const version = this.#nextScheduleVersion(this.#now());
      try {
        await retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(who.env)) as AlertStubApi;
          return hub.unregisterSchedule({ env: who.env, key: who.key, version, removed });
        });
      } catch (err) {
        console.error(`[runmill] schedule registry removal for "${who.key}" failed`, err);
      }
    }

    #loadScheduleSpec(): ScheduleSpec | undefined {
      const raw = this.#meta("schedule_spec");
      return raw === undefined ? undefined : (JSON.parse(raw) as ScheduleSpec);
    }

    #nextTick(spec: ScheduleSpec, from: number): number {
      return nextScheduleTick(spec, from);
    }

    /**
     * Fire the latest due tick and expire older ticks when the object wakes
     * late. A deterministic idempotency key prevents duplicate runs if an
     * alarm fires twice. The caller arms the alarm afterwards.
     *
     * `viaHub` marks a tick the alert hub started. The hub is awaiting this
     * call, so calling back into it would deadlock: the tick reports the ticks
     * it found late to the caller instead, which records the lease and reports
     * them.
     */
    async #scheduleTick(tickOpts: { viaHub?: boolean } = {}): Promise<ScheduleKick["late"]> {
      const specRaw = this.#meta("schedule_spec");
      const spec = this.#loadScheduleSpec();
      if (!spec?.active) return undefined;
      const now = this.#now();
      const nextOf = (from: number) => this.#nextTick(spec, from);
      const storedRaw = this.#tickMeta("next");
      const stored = storedRaw !== undefined ? Number(storedRaw) : nextOf(now);
      // However far behind, one run fires, for the latest due tick, and the
      // rest expire: a schedule woken days late does not fire once per
      // thousand ticks until it catches up.
      const due = dueScheduleTicks(spec, stored, now, nextOf);
      const next = due?.next ?? stored;
      // The due ticks a run was enqueued for: none when the payload's copy
      // is gone, which skips them.
      let fired = due;
      if (due !== undefined) {
        const who = this.#who();
        const tick = due.last;
        const idempotencyKey = `${SCHEDULE_KEY_PREFIX}${who.key}:${tick}`;
        // The tick's key routes it, so a repeated alarm reaches the shard that
        // already holds the key and deduplicates. A schedule with a fairness
        // lane routes by the lane instead, exactly as a trigger with one does,
        // so the lane never spans shards; the lane is part of the schedule, so
        // a repeat of the tick still reaches the same shard.
        const shardKey = queueShardKey(
          spec.queue,
          shardIndexFor(spec.concurrencyKey ?? idempotencyKey, shardsOf(spec.queue))
        );
        const lastRaw = this.#tickMeta("last");
        const scheduleTick: ScheduleTick = {
          id: spec.id ?? who.key,
          key: who.key,
          scheduledAt: tick,
          ...(spec.externalId !== undefined ? { externalId: spec.externalId } : {}),
          ...(lastRaw !== undefined ? { lastScheduledAt: Number(lastRaw) } : {}),
          ...(spec.timezone !== undefined ? { timezone: spec.timezone } : {}),
        };
        const queue = this.#stubFor(queueDOName(who.env, shardKey)) as {
          enqueue(item: {
            env: string;
            queue: string;
            taskId: string;
            payload: string;
            idempotencyKey: string;
            tags?: string[];
            concurrencyKey?: string;
            scheduleTick?: ScheduleTick;
          }): Promise<{ runId: RunId }>;
        };
        // A payload kept in R2 is sent whole, and the queue stores the run's
        // own copy, so a later change or delete of the schedule never takes
        // a run's payload with it. A change that lands while it is read may
        // delete the copy this tick started from; the tick then stands down
        // and the alarm the change armed fires it with the new spec.
        let payload: string | undefined;
        try {
          payload =
            spec.payloadJson === undefined
              ? superjson.stringify({ scheduledAt: new Date(tick) })
              : await this.#schedulePayload(spec.payloadJson);
        } catch (err) {
          if (this.#meta("schedule_spec") !== specRaw) return undefined;
          throw err;
        }
        if (payload === undefined) {
          if (this.#meta("schedule_spec") !== specRaw) return undefined;
          fired = undefined;
          await this.#payloadGone(spec, due, tickOpts);
        } else {
          await queue.enqueue({
            env: who.env,
            queue: shardKey,
            taskId: spec.taskId,
            payload,
            idempotencyKey,
            tags: spec.tags,
            concurrencyKey: spec.concurrencyKey,
            scheduleTick,
          });
        }
      }
      // Reported once the run for the latest is in, so a tick that fails and
      // is retried reports its expired ticks once, when it goes through.
      if (fired !== undefined && fired.count > 1) {
        console.warn(
          `[runmill] schedule ${this.#who().key}: ${fired.count - 1}${fired.exact ? "" : " (about)"} stale tick(s) expired`
        );
        // Report expired ticks because no run will exist for them.
        if (!tickOpts.viaHub) {
          await this.#alertScheduleMissed(spec, { missedTicks: fired.count - 1, lastMissedAt: fired.beforeLast! });
        }
      }
      // A pause, delete or update can land while the tick awaits the queue
      // or the hub. The run it enqueued stands, but the tick times worked out
      // from the spec it started with must not overwrite what that change
      // wrote, nor renew a lease the change ended. The tick still counts as
      // the last one of the schedule it fired for, unless that schedule was
      // deleted, so a schedule created again under the same id starts with
      // no last tick.
      if (this.#meta("schedule_spec") !== specRaw) {
        const current = this.#loadScheduleSpec();
        if (fired !== undefined && current !== undefined && current.createdAt === spec.createdAt) {
          this.#setTicks({ last: fired.last });
        }
        return undefined;
      }
      // The hub is awaiting a tick it kicked, so it is told nothing: it reads
      // the lease from the kick's answer.
      await this.#commitSchedule(() => {
        this.#setTicks({ next, ...(fired !== undefined ? { last: fired.last } : {}) });
        return tickOpts.viaHub ? undefined : { taskId: spec.taskId, next };
      }, { tick: true });
      if (!tickOpts.viaHub) return undefined;
      // The hub kicked this schedule because its lease ran out. Ticks a grace
      // period or more overdue are ones its lost alarm never fired; anything
      // less is a schedule that is alive and only failed to renew.
      if (fired === undefined || now - fired.first < SCHEDULE_GRACE_MS) return undefined;
      return { ticks: fired.count, first: fired.first, last: fired.last };
    }

    /**
     * The tick found its payload's copy in R2 gone. It fires nothing (a run
     * without its payload is not the run the schedule was asked for), and
     * the ticks are skipped rather than retried, since nothing short of a new
     * payload brings the copy back. That is reported once per lost copy, with
     * the reason, once the hub has taken the report; a change that gives the
     * schedule a payload ends it.
     */
    async #payloadGone(spec: ScheduleSpec, due: DueTicks, tickOpts: { viaHub?: boolean }): Promise<void> {
      const key = spillRef(spec.payloadJson!)?.key ?? "";
      console.error(
        `[runmill] schedule ${this.#who().key}: its payload copy "${key}" is gone from R2, so ${due.count} ` +
          `tick(s) fired nothing. Update the schedule with a payload to repair it.`
      );
      if (tickOpts.viaHub || this.#meta("sched_payload_missing") === key) return;
      // Recorded once the hub has it, so a hub that cannot be reached hears
      // of it on a later tick; the key drops a copy whose answer was lost.
      // The next attempt is the next tick, so the hub remembers the key past
      // it, however far off it is.
      const sent = await this.#alertScheduleMissed(
        spec,
        { missedTicks: due.count, lastMissedAt: due.last, reason: "payload-missing" },
        `schedule.payload-missing:${this.#who().key}:${key}`,
        due.next - this.#now() + SCHEDULE_GRACE_MS
      );
      if (sent) this.#setMeta("sched_payload_missing", key);
    }

    // Schedule directory methods (the `schedowner` and `schedshard` roles)

    /** Write one dynamic schedule's row, unless this directory holds a newer one. */
    async scheduleDirPut(args: {
      env: string;
      role: "schedowner" | "schedshard";
      key: string;
      entry: ScheduleDirEntry;
    }): Promise<ScheduleDirAnswer> {
      this.#adoptScheduleDir(args, "scheduleDirPut");
      return this.#tx(() => scheduleDirPut(this.#sql, args.entry, Date.now()));
    }

    /** Remove one dynamic schedule's row, unless this directory holds a newer one. */
    async scheduleDirRemove(args: {
      env: string;
      role: "schedowner" | "schedshard";
      key: string;
      taskId: string;
      id: string;
      version: number;
    }): Promise<ScheduleDirAnswer> {
      this.#adoptScheduleDir(args, "scheduleDirRemove");
      return this.#tx(() =>
        scheduleDirRemove(this.#sql, { taskId: args.taskId, id: args.id, version: args.version }, Date.now())
      );
    }

    /**
     * One page of this directory in (task id, schedule id) order, after
     * `after`, optionally within one task. A directory nothing ever wrote to
     * answers with nothing, and asking does not create it.
     */
    async scheduleDirList(args: {
      env: string;
      role: "schedowner" | "schedshard";
      key: string;
      taskId?: string;
      after?: ScheduleDirCursor;
      limit?: number;
    }): Promise<ScheduleDirRow[]> {
      // A directory that was never written has no storage at all, and
      // answers without creating any.
      if (!this.#named()) return [];
      this.#adoptScheduleDir(args, "scheduleDirList");
      return scheduleDirPage(this.#sql, {
        taskId: args.taskId,
        after: args.after,
        limit: clampLimit(args.limit),
      });
    }

    #adoptScheduleDir(args: { env: string; role: string; key: string }, method: string): void {
      if (args.role !== "schedowner" && args.role !== "schedshard") {
        throw new EngineError(`${method}() needs a schedule directory role, got "${args.role}"`);
      }
      this.#ensure();
      this.#adopt({ env: args.env, role: args.role, key: args.key });
    }

    /**
     * Emit `schedule.missed` without allowing alert errors to block the tick,
     * and report whether the hub took it (or no rule wants it). `occurrence`
     * names the report for the hub, which drops a second copy of it.
     */
    async #alertScheduleMissed(
      spec: ScheduleSpec,
      missed: { missedTicks: number; lastMissedAt: number; overdueMs?: number; reason?: "payload-missing" },
      occurrence?: string,
      keepMs?: number
    ): Promise<boolean> {
      if (!alertRules.some((r) => r.on === "schedule.missed")) return true;
      const who = this.#who();
      const event: AlertEvent = {
        type: "schedule.missed",
        scheduleId: who.key,
        taskId: spec.taskId,
        ...missed,
        at: this.#now(),
      };
      try {
        await retryDOCall(() => {
          const hub = this.#stubFor(alertDOName(who.env)) as AlertStubApi;
          return hub.notifyAlert({
            env: who.env,
            event,
            ...(occurrence !== undefined ? { occurrence } : {}),
            ...(keepMs !== undefined ? { keepMs } : {}),
          });
        });
        return true;
      } catch (err) {
        console.error(`[runmill] schedule.missed alert for "${who.key}" failed`, err);
        return false;
      }
    }

    // Alert methods

    /**
     * Route an engine event through the configured rules. Unthrottled rules
     * deliver every occurrence. Throttled rules deliver the first occurrence
     * immediately, then group the rest in a digest when the alarm closes the
     * window.
     *
     * `occurrence` names an event its sender may send twice and that carries
     * no key of its own (see `alertOccurrenceKey`); a repeat of it is dropped.
     * The key is remembered for `ALERT_SEEN_MS`, or for `keepMs` when the
     * sender's next attempt may come later than that (up to
     * `ALERT_SEEN_MAX_MS`).
     */
    async notifyAlert(args: { env: string; event: AlertEvent; occurrence?: string; keepMs?: number }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      const occurrence = alertOccurrenceKey(args.event) ?? args.occurrence;
      if (occurrence === undefined) return this.#routeAlert(args.env, args.event);
      // A copy that arrives while this instance is still delivering the same
      // occurrence waits for that delivery instead of starting another.
      const inFlight = this.#alertsInFlight.get(occurrence);
      if (inFlight) return inFlight;
      const seen = this.#occurrenceRecord(occurrence);
      if (seen?.done === true) return;
      const keepMs =
        typeof args.keepMs === "number" && Number.isFinite(args.keepMs)
          ? Math.min(Math.max(args.keepMs, ALERT_SEEN_MS), ALERT_SEEN_MAX_MS)
          : ALERT_SEEN_MS;
      const delivery = this.#deliverOccurrence(args.env, args.event, occurrence, seen, keepMs);
      this.#alertsInFlight.set(occurrence, delivery);
      this.#gauge("alertsInFlight", this.#alertsInFlight.size);
      try {
        await delivery;
      } finally {
        if (this.#alertsInFlight.get(occurrence) === delivery) {
          this.#alertsInFlight.delete(occurrence);
        }
      }
    }

    /**
     * Deliver an event that carries an occurrence key, and record the key as
     * delivered only once every channel has taken it (sent, or queued in the
     * outbox, which retries on its own). Recording it any earlier turned a hub
     * reset during the send into a lost alert: the sender's retry found the key
     * and was dropped as a repeat. So the worst case is now a second alert,
     * never none.
     *
     * Each channel that takes it is noted on the key as it goes, so a retry
     * after a reset sends only to the channels that had not. What can repeat
     * is the one send that was out when the hub reset, and, for a throttled
     * rule whose window the first attempt opened, the retry is counted into
     * that window's digest rather than sent on its own.
     */
    async #deliverOccurrence(
      envName: string,
      event: AlertEvent,
      occurrence: string,
      seen: OccurrenceRecord | undefined,
      keepMs: number
    ): Promise<void> {
      const at = seen?.at ?? this.#now();
      // Keys expire `ALERT_SEEN_MS` after the time in their order key, so one
      // kept longer is ordered as if first seen that much later.
      const orderAt = at + keepMs - ALERT_SEEN_MS;
      const done = new Set(seen && seen.done !== true ? seen.done : []);
      let stored = seen !== undefined;
      const record = (value: OccurrenceRecord) => {
        this.#setMeta(`${ALERT_SEEN_PREFIX}${occurrence}`, JSON.stringify(value));
        if (stored) return;
        stored = true;
        // The expiry order: the hub's alarm walks this range oldest first.
        this.#setMeta(`${ALERT_SEEN_AT_PREFIX}${String(orderAt).padStart(15, "0")}:${occurrence}`, "");
      };
      await this.#routeAlert(envName, event, {
        done,
        took: (slot) => {
          done.add(slot);
          record({ at, done: [...done] });
        },
      });
      record({ at, done: true });
      // An alarm already set is kept only while it is ahead of the clock: one
      // storage reports at or before now may never fire (see `#storedAlarm`),
      // and the hub's alarm is the only thing that expires occurrences,
      // flushes digests and retries deliveries. `#armAlertAlarm` arms for the
      // soonest of those, so nothing a dead alarm was armed for is dropped.
      const pending = await this.#storedAlarm();
      if (pending === null || pending <= Date.now() || !this.#alarmArmedHere) await this.#armAlertAlarm();
    }

    /** The stored record of an occurrence key, or undefined for a new one. */
    #occurrenceRecord(occurrence: string): OccurrenceRecord | undefined {
      const raw = this.#meta(`${ALERT_SEEN_PREFIX}${occurrence}`);
      if (raw === undefined) return undefined;
      return JSON.parse(raw) as OccurrenceRecord;
    }

    /**
     * Forget occurrence keys older than `ALERT_SEEN_MS`, oldest first and a
     * bounded batch per call, from the hub's alarm. Returns true when the batch
     * was full, so the alarm comes straight back for the rest.
     */
    #expireOccurrences(): boolean {
      const cutoff = `${ALERT_SEEN_AT_PREFIX}${String(this.#now() - ALERT_SEEN_MS + 1).padStart(15, "0")}`;
      const rows = this.#sql
        .exec(
          `SELECT key FROM _rm_meta WHERE key >= ? AND key < ? ORDER BY key LIMIT ?`,
          ALERT_SEEN_AT_PREFIX,
          cutoff,
          ALERT_SEEN_EXPIRE_BATCH
        )
        .toArray();
      if (rows.length === 0) return false;
      for (const row of rows) {
        // `alert_seen_at:<15-digit time>:<occurrence>`
        const occurrence = String(row.key).slice(ALERT_SEEN_AT_PREFIX.length + 16);
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, `${ALERT_SEEN_PREFIX}${occurrence}`);
      }
      this.#sql.exec(
        `DELETE FROM _rm_meta WHERE key >= ? AND key <= ?`,
        ALERT_SEEN_AT_PREFIX,
        String(rows[rows.length - 1]!.key)
      );
      return rows.length === ALERT_SEEN_EXPIRE_BATCH;
    }

    /**
     * When the oldest stored occurrence key expires, if any is stored, rounded
     * up to the minute. Each key expires on its own millisecond, so an exact
     * alarm under sustained failures woke the hub once per failure; on the
     * minute, one alarm expires every key that fell due in it.
     */
    #nextOccurrenceExpiry(): number | undefined {
      const row = this.#sql
        .exec(
          `SELECT key FROM _rm_meta WHERE key >= ? AND key < ? ORDER BY key LIMIT 1`,
          ALERT_SEEN_AT_PREFIX,
          ALERT_SEEN_AT_END
        )
        .toArray()[0];
      if (!row) return undefined;
      const at = Number(String(row.key).slice(ALERT_SEEN_AT_PREFIX.length, ALERT_SEEN_AT_PREFIX.length + 15));
      return Math.ceil((at + ALERT_SEEN_MS) / 60_000) * 60_000;
    }

    /**
     * Match an event against the rules and deliver or group it. Group state is
     * stored before delivery is awaited so concurrent notifications cannot
     * both send the first alert of a window.
     */
    async #routeAlert(
      envName: string,
      event: AlertEvent,
      progress?: { done: ReadonlySet<string>; took: (slot: string) => void }
    ): Promise<void> {
      const now = this.#now();
      for (let i = 0; i < alertRules.length; i++) {
        const rule = alertRules[i]!;
        if (rule.on !== event.type) continue;
        // Channels an earlier attempt at this occurrence already reached.
        const channels = progress
          ? rule.channels.filter((name) => !progress.done.has(`${i}:${name}`))
          : rule.channels;
        if (channels.length === 0 && rule.channels.length > 0) continue;
        if (event.type === "queue.depth") {
          if (rule.queue !== undefined && rule.queue !== event.queue) continue;
          // The event names the shard threshold it crossed. Matching it exactly
          // keeps two rules on one queue from each delivering both crossings.
          if (shardThreshold(rule, event.queue) !== event.threshold) continue;
        }
        const key = this.#groupKey(i, event);
        const row = this.#groupRow(key);
        // An open throttle window, an acknowledged group, and a snoozed group
        // all count the occurrence instead of delivering it.
        if (row && (rule.throttleMs > 0 || this.#groupSuppressed(row, now))) {
          this.#sql.exec(
            `UPDATE alert_group SET suppressed = suppressed + 1, last_event = ? WHERE key = ?`,
            JSON.stringify(event),
            key
          );
          continue;
        }
        if (rule.throttleMs > 0) {
          this.#sql.exec(
            `INSERT INTO alert_group (key, rule_idx, window_start, suppressed, last_event, digest_at, acked, snoozed_until)
             VALUES (?, ?, ?, 0, ?, ?, 0, NULL)`,
            key,
            i,
            now,
            JSON.stringify(event),
            now + rule.throttleMs
          );
          await this.#armAlertAlarm();
        }
        await this.#deliver(
          channels,
          { kind: "alert", env: envName, event },
          progress ? (name) => progress.took(`${i}:${name}`) : undefined
        );
      }
    }

    /** Group row key. The rule index keeps two rules on one event apart. */
    #groupKey(ruleIdx: number, event: AlertEvent): string {
      return `${ruleIdx}:${alertGroupKey(event)}`;
    }

    #groupRow(key: string): Record<string, unknown> | undefined {
      const rows = this.#sql.exec(`SELECT * FROM alert_group WHERE key = ?`, key).toArray();
      return rows.length ? (rows[0] as Record<string, unknown>) : undefined;
    }

    /** An acknowledged or snoozed group delivers nothing. */
    #groupSuppressed(row: Record<string, unknown>, now: number): boolean {
      if (Number(row.acked ?? 0) === 1) return true;
      const until = row.snoozed_until;
      return until !== null && until !== undefined && Number(until) > now;
    }

    /**
     * Close elapsed throttle windows. Groups with suppressed occurrences send
     * one digest. Windows without suppressed events expire, so the next event
     * sends an alert immediately. A snoozed group's window extends to the end
     * of the snooze, so its digest reports everything the snooze held back.
     */
    async #flushDigests(): Promise<void> {
      const envName = this.#who().env;
      const now = this.#now();
      // Oldest due first (the key breaks ties).
      const due = this.#sql
        .exec(`SELECT * FROM alert_group WHERE digest_at <= ? ORDER BY digest_at, key`, now)
        .toArray();
      for (const raw of due) {
        const row = raw as Record<string, unknown>;
        const key = String(row.key);
        const snoozedUntil =
          row.snoozed_until === null || row.snoozed_until === undefined
            ? undefined
            : Number(row.snoozed_until);
        if (snoozedUntil !== undefined && snoozedUntil > now) {
          this.#sql.exec(`UPDATE alert_group SET digest_at = ? WHERE key = ?`, snoozedUntil, key);
          continue;
        }
        this.#sql.exec(`DELETE FROM alert_group WHERE key = ?`, key);
        if (Number(row.acked ?? 0) === 1) continue; // An acknowledged window sends no digest.
        const suppressed = Number(row.suppressed);
        const rule = alertRules[Number(row.rule_idx)];
        const event = JSON.parse(String(row.last_event)) as AlertEvent | null;
        if (suppressed > 0 && rule && event) {
          await this.#deliver(rule.channels, {
            kind: "digest",
            env: envName,
            event,
            count: suppressed,
            windowMs: now - Number(row.window_start),
          });
        }
      }
    }

    /**
     * Deliver to each named channel with one inline attempt. A failed alert or
     * digest moves to the outbox, which the hub alarm retries with backoff. A
     * test delivery reports its outcome to the caller instead, so it is never
     * queued.
     */
    async #deliver(
      channels: string[],
      delivery: AlertDelivery,
      took?: (channel: string) => void
    ): Promise<Array<{ channel: string; ok: boolean; error?: string }>> {
      const results: Array<{ channel: string; ok: boolean; error?: string }> = [];
      for (const name of channels) {
        const error = await this.#attempt(name, delivery);
        const queued = error !== undefined && delivery.kind !== "test" && !!alertChannels[name];
        this.#logAttempt(name, delivery, error === undefined ? "sent" : "failed", error);
        if (queued) {
          this.#sql.exec(
            `INSERT INTO alert_outbox (due_at, attempts, channel, delivery) VALUES (?, ?, ?, ?)`,
            this.#now() + this.#retryDelay(1),
            1,
            name,
            JSON.stringify(delivery)
          );
          await this.#armAlertAlarm();
        }
        took?.(name);
        results.push({ channel: name, ok: error === undefined, error });
      }
      return results;
    }

    /** Send once. Returns the failure message, or undefined on success. */
    async #attempt(name: string, delivery: AlertDelivery): Promise<string | undefined> {
      const channel = alertChannels[name];
      // An unknown channel name is a configuration error, not a flaky send, so
      // it fails permanently instead of entering the outbox.
      if (!channel) return `unknown alert channel "${name}"`;
      try {
        await channel.send(delivery, { vars: this.env as Record<string, unknown> });
        return undefined;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error(`[runmill] alert delivery via "${name}" failed: ${error}`);
        return error;
      }
    }

    /** Record one attempt. `"gave-up"` marks the last attempt of a delivery. */
    #logAttempt(
      name: string,
      delivery: AlertDelivery,
      status: AlertActivityRow["status"],
      detail?: string
    ): void {
      this.#sql.exec(
        `INSERT INTO alert_activity (at, kind, event_type, channel, status, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
        this.#now(),
        delivery.kind,
        delivery.event.type,
        name,
        status,
        detail ?? null
      );
      this.#sql.exec(
        `DELETE FROM alert_activity
         WHERE seq <= (SELECT MAX(seq) FROM alert_activity) - ?`,
        ALERT_ACTIVITY_CAP
      );
    }

    /** Backoff after `attempts` failed sends, doubling up to the cap. */
    #retryDelay(attempts: number): number {
      return Math.min(ALERT_RETRY_BASE_MS * 2 ** (attempts - 1), ALERT_RETRY_MAX_MS);
    }

    /**
     * Retry the deliveries whose backoff elapsed. A delivery that never
     * succeeds is dropped after the attempt cap, and its last attempt is
     * logged with a status of its own so the activity log shows it gave up.
     */
    async #drainOutbox(): Promise<void> {
      const now = this.#now();
      const due = this.#sql
        .exec(`SELECT * FROM alert_outbox WHERE due_at <= ? ORDER BY seq`, now)
        .toArray();
      for (const raw of due) {
        const row = raw as Record<string, unknown>;
        const seq = Number(row.seq);
        const channel = String(row.channel);
        const attempts = Number(row.attempts) + 1;
        const delivery = JSON.parse(String(row.delivery)) as AlertDelivery;
        const error = await this.#attempt(channel, delivery);
        if (error === undefined || attempts >= ALERT_DELIVERY_ATTEMPTS) {
          // Retiring the outbox row and writing the terminal activity line are
          // one transaction: the delete is what makes this row unreachable, so
          // a throw in between would drop the `sent` or `gave-up` line from the
          // activity feed with no later tick able to notice it is missing.
          this.#tx(() => {
            this.#sql.exec(`DELETE FROM alert_outbox WHERE seq = ?`, seq);
            this.#logAttempt(channel, delivery, error === undefined ? "sent" : "gave-up", error);
          });
          if (error !== undefined) {
            console.error(
              `[runmill] alert delivery via "${channel}" gave up after ${attempts} attempts`
            );
          }
          continue;
        }
        this.#sql.exec(
          `UPDATE alert_outbox SET attempts = ?, due_at = ? WHERE seq = ?`,
          attempts,
          now + this.#retryDelay(attempts),
          seq
        );
        this.#logAttempt(channel, delivery, "failed", error);
      }
    }

    /**
     * One alarm serves the hub: it closes digest windows, retries queued
     * deliveries, sweeps the schedule registry, and re-arms once for whichever
     * of those comes first.
     */
    async #alertAlarm(): Promise<void> {
      if (this.#expireOccurrences()) {
        // A full batch: come straight back for the rest, after the other work.
        await this.#flushDigests();
        await this.#drainOutbox();
        await this.#sweepSchedules();
        await this.#setAlarm(Date.now() + 1);
        return;
      }
      await this.#flushDigests();
      await this.#drainOutbox();
      await this.#sweepSchedules();
      await this.#armAlertAlarm();
    }

    /** Arm the hub alarm for the earliest digest, retry, or sweep. */
    async #armAlertAlarm(): Promise<void> {
      const first = (sql: string): number | undefined => {
        const value = this.#sql.exec(sql).toArray()[0]?.n;
        return value === null || value === undefined ? undefined : Number(value);
      };
      const at = [
        first(`SELECT MIN(digest_at) AS n FROM alert_group`),
        first(`SELECT MIN(due_at) AS n FROM alert_outbox`),
        this.#nextSweepAt(),
        this.#nextOccurrenceExpiry(),
      ].filter((value): value is number => value !== undefined);
      if (at.length === 0) return;
      await this.#setAlarm(Math.max(Date.now() + 1, Math.min(...at) - this.#clockOffset));
    }

    /** Next watchdog sweep, or undefined while no schedule is registered. */
    #nextSweepAt(): number | undefined {
      // Whether any row exists, which is one row read however many there are.
      const registered = this.#sql.exec(`SELECT 1 FROM schedule_registry LIMIT 1`).toArray().length > 0;
      if (!registered) return undefined;
      const stored = this.#meta("sweep_at");
      if (stored !== undefined) return Number(stored);
      const at = this.#now() + SCHEDULE_SWEEP_MS;
      this.#setMeta("sweep_at", String(at));
      return at;
    }

    /**
     * Revive schedules whose next tick passed without their own alarm firing.
     * Recovery matters even when no rule watches `schedule.missed`, so the
     * sweep runs whenever schedules are registered and only the notification
     * depends on a rule.
     */
    async #sweepSchedules(): Promise<void> {
      const now = this.#now();
      const stored = this.#meta("sweep_at");
      if (stored !== undefined && now < Number(stored)) return;
      const envName = this.#who().env;
      // The overdue rows, oldest deadline first, through the deadline index,
      // a batch at a time: a sweep reads what it kicks and nothing else.
      const overdue = this.#sql
        .exec(
          `SELECT key, task_id, next_tick, version, updated_at FROM schedule_registry WHERE due_at <= ? ORDER BY due_at LIMIT ?`,
          now,
          SCHEDULE_SWEEP_BATCH
        )
        .toArray()
        .map((raw) => {
          const row = raw as Record<string, unknown>;
          return {
            key: String(row.key),
            taskId: String(row.task_id),
            nextTick: Number(row.next_tick),
            version: Number(row.version),
            heard: Number(row.updated_at),
          };
        });
      // Each row's deadline moves a sweep out before its kick is sent, so a
      // kick that hangs, or a hub reset mid-sweep, leaves it behind the rows
      // that have not been tried rather than first in line again. A kick
      // that answers sets the real one. `updated_at` is left alone: it says
      // when the schedule was last heard from, or marks a kick unanswered.
      this.#tx(() => {
        for (const row of overdue) {
          this.#sql.exec(
            `UPDATE schedule_registry SET due_at = ? WHERE key = ?`,
            now + SCHEDULE_SWEEP_MS,
            row.key
          );
        }
        // A full batch leaves more behind: the next sweep is the next alarm,
        // which starts with a subrequest budget of its own.
        this.#setMeta(
          "sweep_at",
          String(overdue.length === SCHEDULE_SWEEP_BATCH ? now : now + SCHEDULE_SWEEP_MS)
        );
      });
      // A few kicks at a time, each given up on after a while: at most a
      // batch of kicks (each tried up to three times) per alarm, well inside
      // an invocation's subrequest limit.
      let i = 0;
      const lane = async () => {
        while (i < overdue.length) await this.#sweepOne(envName, overdue[i++]!, now);
      };
      await Promise.all(Array.from({ length: SCHEDULE_SWEEP_PARALLEL }, lane));
    }

    /**
     * Kick one overdue schedule for the sweep and record what it answers.
     *
     * A kick that is not answered is not reported at once: a schedule that is
     * only slow to answer, and whose renewal was lost, missed nothing. The
     * first unanswered kick marks the row instead, with `updated_at` set to
     * minus that sweep's time (otherwise it is when the schedule was last
     * heard from). A second unanswered kick in a row, with nothing from the
     * schedule between, is reported on what this hub knows, and moves the mark
     * to its own sweep. A renewal or an answer writes `updated_at` as a time,
     * which clears the mark. The deadline already moved a sweep out, so the
     * schedule is asked again then, and one that stays unreachable is
     * reported at most once per sweep.
     */
    async #sweepOne(
      envName: string,
      row: { key: string; taskId: string; nextTick: number; version: number; heard: number },
      now: number
    ): Promise<void> {
      const { key, taskId } = row;
      let kick: ScheduleKick | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const kicking = retryDOCall(() =>
        (this.#stubFor(scheduleDOName(envName, key)) as ScheduleStubApi).kickSchedule({ fromHub: true, sweep: now })
      );
      let timedOut = false;
      try {
        kick = await Promise.race([
          kicking,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => {
              console.error(`[runmill] re-arming schedule "${key}" timed out`);
              timedOut = true;
              resolve(undefined);
            }, scaledMs(SCHEDULE_KICK_TIMEOUT_MS));
          }),
        ]);
      } catch (err) {
        console.error(`[runmill] re-arming schedule "${key}" failed`, err);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (kick !== undefined) return this.#recordKick(envName, row, kick, now, true);
      // Unanswered: mark the row, unless it is gone or was heard from while
      // the kick was out.
      const marked = this.#sql.exec(
        `UPDATE schedule_registry SET updated_at = ? WHERE key = ? AND updated_at = ?`,
        -now,
        key,
        row.heard
      ).rowsWritten > 0;
      const report = marked && row.heard < 0 && alertRules.some((rule) => rule.on === "schedule.missed");
      // The schedule takes the lease a kick answers with as renewed, so an
      // answer that comes after the hub stopped waiting is recorded when it
      // comes. Only while this object is still in memory: if the hub is reset
      // first the answer is lost, its late ticks are handed back on the next
      // kick, and a schedule slow on that kick too is reported once though
      // it is alive. After this sweep's own report the answer only records.
      if (timedOut) {
        kicking
          .then((late) => this.#recordKick(envName, row, late, this.#now(), !report))
          .catch((err) => console.error(`[runmill] late answer from schedule "${key}" failed`, err));
      }
      if (!report) return;
      await this.#routeAlert(envName, {
        type: "schedule.missed",
        scheduleId: key,
        taskId,
        missedTicks: 1,
        lastMissedAt: row.nextTick,
        overdueMs: now - row.nextTick,
        at: now,
      });
    }

    /**
     * Record a kick's answer on the registry row, and report the ticks it
     * found late, with those of the previous kick when the hub holds that
     * kick as unanswered: its answer was lost, and they were never reported.
     */
    async #recordKick(
      envName: string,
      row: { key: string; taskId: string; version: number; heard: number },
      kick: ScheduleKick,
      now: number,
      alert: boolean
    ): Promise<void> {
      const { key, taskId } = row;
      // A registration that landed while the kick was out is newer than its
      // answer, and stays.
      if (kick.leaseUntil === undefined) {
        // Paused, deleted, or never configured here: nothing to watch. A
        // pause or delete whose own removal of this row did not land ends
        // here, rather than being kicked and reported on every sweep.
        const dropped =
          this.#sql.exec(`DELETE FROM schedule_registry WHERE key = ? AND version = ?`, key, row.version)
            .rowsWritten > 0;
        // So does a retire's: the hub remembers the retirement from the answer.
        if (dropped && kick.id === undefined && kick.removedAt !== undefined && kick.taskId !== undefined) {
          this.#rememberRetired(key, {
            taskId: kick.taskId,
            cron: kick.cron,
            everyMs: kick.everyMs,
            timezone: kick.timezone,
            removedAt: kick.removedAt,
          });
        }
      } else {
        this.#sql.exec(
          `UPDATE schedule_registry SET next_tick = ?, due_at = ?, updated_at = ? WHERE key = ? AND version = ?`,
          kick.nextTick ?? kick.leaseUntil,
          kick.leaseUntil + SCHEDULE_GRACE_MS,
          now,
          key,
          row.version
        );
      }
      const owed = row.heard < 0 && kick.owed?.sweep === -row.heard ? kick.owed : undefined;
      const late = kick.late;
      // Alive, with nothing late: the schedule's renewal never reached
      // this hub, and the kick renewed it. Nothing was missed.
      if ((owed === undefined && late === undefined) || !alert) return;
      const ticks = (owed?.ticks ?? 0) + (late?.ticks ?? 0);
      const first = (owed ?? late)!.first;
      console.warn(`[runmill] schedule "${key}" lost its alarm: ${ticks} tick(s) late; re-armed it`);
      if (!alertRules.some((rule) => rule.on === "schedule.missed")) return;
      await this.#routeAlert(envName, {
        type: "schedule.missed",
        scheduleId: key,
        taskId,
        missedTicks: ticks,
        lastMissedAt: (late ?? owed)!.last,
        overdueMs: (owed?.sweep ?? now) - first,
        at: now,
      });
    }

    /**
     * Record a schedule's lease for the watchdog: it will call again by
     * `until`, and the sweep kicks it once `until` and a grace period have
     * passed without that. Schedules renew it about once an hour, or on every
     * tick when their ticks are further apart, and whenever they are created
     * or resumed. `nextTick` is the schedule's next tick when it called, kept
     * for reports about a schedule that cannot be reached.
     */
    async registerSchedule(args: {
      env: string;
      key: string;
      taskId: string;
      nextTick: number;
      until: number;
      /** The schedule's version when it sent this; see `unregisterSchedule`. */
      version: number;
    }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      // An older registration than the row holds is a retry or a straggler.
      // A key's task id never changes (it is the key, or the key's part
      // before `::`), so a renewal leaves task_id alone and does not rewrite
      // the code-defined index row.
      this.#sql.exec(
        `INSERT INTO schedule_registry (key, task_id, next_tick, due_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           next_tick = excluded.next_tick,
           due_at = excluded.due_at,
           updated_at = excluded.updated_at,
           version = excluded.version
         WHERE excluded.version >= schedule_registry.version`,
        args.key,
        args.taskId,
        args.nextTick,
        args.until + SCHEDULE_GRACE_MS,
        this.#now(),
        args.version
      );
      await this.#armAlertAlarm();
    }

    /**
     * The schedule keys the watchdog knows about, a page at a time in key
     * order after `after`. Dynamic schedule keys are not derivable from a
     * deployment's code, so this registry is one enumeration of the schedules
     * an environment created. `next` is the `after` of the following page,
     * absent on the last.
     */
    async listSchedules(args: {
      env: string;
      after?: string;
      limit?: number;
      /**
       * Only code-defined schedules, the ones whose key is their task id (an
       * app's schedule is one too). A dynamic schedule's key is
       * `<task id>::<id>`, never its task id. Read through a partial index
       * of those keys, so a page reads its own rows however many dynamic
       * schedules there are.
       */
      codeDefined?: boolean;
    }): Promise<HubSchedulePage> {
      // A hub that never saw an alert or a schedule holds no registry.
      if (this.#neverStored()) return { keys: [] };
      this.#ensure();
      if (!this.#named()) return { keys: [] };
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      const limit = Math.min(Math.max(1, Math.floor(args.limit ?? HUB_SCHEDULE_PAGE)), HUB_SCHEDULE_PAGE);
      // A hub created before the index has it made here, once.
      if (args.codeDefined) this.#sql.exec(SCHEDULE_REGISTRY_CODE_INDEX);
      const keys = this.#sql
        .exec(
          `SELECT key FROM schedule_registry WHERE key > ?${args.codeDefined ? ` AND key = task_id` : ""}
           ORDER BY key LIMIT ?`,
          args.after ?? "",
          limit + 1
        )
        .toArray()
        .map((row) => String((row as Record<string, unknown>).key));
      const page = keys.slice(0, limit);
      return keys.length > limit ? { keys: page, next: page[page.length - 1] } : { keys: page };
    }

    /**
     * Stop watching a schedule that was deleted or deactivated, unless the
     * row is a registration newer than this removal: a removal held up on
     * its way here, behind a create that registered the schedule again, must
     * not take the new registration with it.
     */
    async unregisterSchedule(args: {
      env: string;
      key: string;
      version: number;
      /**
       * Set when a reconcile retired the schedule because the code no longer
       * defines it: remembered for `listRetiredSchedules`, unless a newer
       * registration stays.
       */
      removed?: Omit<RetiredSchedule, "key">;
    }): Promise<void> {
      // A registry never written holds nothing to remove.
      if (!this.#hasStorage()) return;
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      this.#sql.exec(
        `DELETE FROM schedule_registry WHERE key = ? AND version <= ?`,
        args.key,
        args.version
      );
      // A newer registration stayed: the schedule holds a lease again, and
      // this removal, retire or not, is older than what the hub knows.
      if (this.#hasScheduleLease(args.key)) return;
      if (args.removed !== undefined) {
        this.#rememberRetired(args.key, args.removed);
        return;
      }
      // Paused, disabled or deleted after being added back: whatever an
      // earlier retirement left is stale. Only these removals read the
      // record; lease renewals never do.
      const all = this.#retiredSchedules();
      const kept = all.filter((r) => r.key !== args.key);
      if (kept.length !== all.length) this.#setMeta("schedules_retired", JSON.stringify(kept));
    }

    /**
     * Remember that a reconcile retired `key` (`listRetiredSchedules`): the
     * most recent retirements, newest first, at most `RETIRED_SCHEDULES_MAX`
     * of them in at most `RETIRED_SCHEDULES_MAX_BYTES`. One retirement larger
     * than that alone is not remembered.
     */
    #rememberRetired(key: string, removed: Omit<RetiredSchedule, "key">): void {
      const all = this.#retiredSchedules().filter((r) => r.key !== key);
      all.push({ ...removed, key });
      all.sort((a, b) => b.removedAt - a.removedAt);
      const kept: RetiredSchedule[] = [];
      // The brackets, then each entry and the comma before it.
      let bytes = 2;
      for (const r of all) {
        if (kept.length === RETIRED_SCHEDULES_MAX) break;
        const size = byteLength(JSON.stringify(r)) + 1;
        // One that could never fit is left out rather than ending the list.
        if (size + 2 > RETIRED_SCHEDULES_MAX_BYTES) continue;
        if (bytes + size > RETIRED_SCHEDULES_MAX_BYTES) break;
        bytes += size;
        kept.push(r);
      }
      this.#setMeta("schedules_retired", JSON.stringify(kept));
    }

    /**
     * The code-defined schedules reconciles retired because the code no
     * longer defined them, most recent first: at most
     * `RETIRED_SCHEDULES_MAX`, and none that holds a lease again (one the
     * code defines again and that is active). Read by the dashboard, which
     * also leaves out what the deployed code defines.
     */
    async listRetiredSchedules(args: { env: string }): Promise<RetiredSchedule[]> {
      if (this.#neverStored()) return [];
      this.#ensure();
      if (!this.#named()) return [];
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      // One query, rather than a registry read per remembered schedule. The
      // array is kept newest first, and `json_each` keeps its order.
      return this.#sql
        .exec(
          `SELECT r.value AS v FROM _rm_meta m, json_each(m.value) r
           WHERE m.key = 'schedules_retired'
             AND json_extract(r.value, '$.key') NOT IN (SELECT key FROM schedule_registry)
           ORDER BY r.key`
        )
        .toArray()
        .map((row) => JSON.parse(String((row as Record<string, unknown>).v)) as RetiredSchedule);
    }

    #retiredSchedules(): RetiredSchedule[] {
      const raw = this.#meta("schedules_retired");
      return raw === undefined ? [] : (JSON.parse(raw) as RetiredSchedule[]);
    }

    #hasScheduleLease(key: string): boolean {
      return this.#sql.exec(`SELECT 1 FROM schedule_registry WHERE key = ?`, key).toArray().length > 0;
    }

    /**
     * Stop deliveries for a group's current window. The window still closes on
     * schedule and sends no digest, so the next event opens a new window and
     * alerts again. A rule without a throttle keeps no group of its own, so an
     * acknowledgement creates one that holds only this state.
     */
    async ackAlert(args: { env: string; key: string }): Promise<{ ok: boolean; group?: AlertGroupRow }> {
      if (!this.#hasStorage() && !this.#namesAlertRule(args.key)) return { ok: false };
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      if (!this.#ensureGroup(args.key)) return { ok: false };
      this.#sql.exec(`UPDATE alert_group SET acked = 1 WHERE key = ?`, args.key);
      await this.#armAlertAlarm();
      return { ok: true, group: this.#groupOf(args.key) };
    }

    /**
     * Hold a group quiet until `until`. Occurrences still count, and the
     * digest that fires when the snooze ends reports them.
     */
    async snoozeAlert(args: {
      env: string;
      key: string;
      until: number;
    }): Promise<{ ok: boolean; group?: AlertGroupRow }> {
      if (!this.#hasStorage() && !this.#namesAlertRule(args.key)) return { ok: false };
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      if (!this.#ensureGroup(args.key, args.until)) return { ok: false };
      // The window has to outlast the snooze, or the digest would fire while
      // the group is still quiet.
      this.#sql.exec(
        `UPDATE alert_group SET snoozed_until = ?, digest_at = MAX(digest_at, ?) WHERE key = ?`,
        args.until,
        args.until,
        args.key
      );
      await this.#armAlertAlarm();
      return { ok: true, group: this.#groupOf(args.key) };
    }

    /** Every open group with its window, counters, and control state. */
    async listAlertGroups(args: { env: string }): Promise<AlertGroupRow[]> {
      // An environment that never used this answers from no storage, and is
      // not created by being asked.
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      return this.#sql
        .exec(`SELECT * FROM alert_group ORDER BY window_start DESC, key`)
        .toArray()
        .map((row) => this.#toGroup(row as Record<string, unknown>));
    }

    /**
     * Row an ack or snooze acts on, created when the rule keeps no group of
     * its own. The key carries the rule index, so a key naming no configured
     * rule is rejected instead of leaving an orphan row behind.
     */
    #ensureGroup(key: string, digestAt?: number): boolean {
      if (this.#groupRow(key)) return true;
      const idx = this.#alertRuleOf(key);
      const rule = alertRules[idx];
      if (!rule) return false;
      const now = this.#now();
      this.#sql.exec(
        `INSERT INTO alert_group (key, rule_idx, window_start, suppressed, last_event, digest_at, acked, snoozed_until)
         VALUES (?, ?, ?, 0, 'null', ?, 0, NULL)`,
        key,
        idx,
        now,
        digestAt ?? now + (rule.throttleMs > 0 ? rule.throttleMs : ALERT_CONTROL_WINDOW_MS)
      );
      return true;
    }

    /** The index of the configured rule a group key names, or -1. */
    #alertRuleOf(key: string): number {
      const m = /^(\d+):/.exec(key);
      return m ? Number(m[1]) : -1;
    }

    /**
     * Whether an ack or a snooze of `key` can act: the key names a group,
     * which needs storage, or a configured rule, which creates one. Anything
     * else is refused without creating the hub.
     */
    #namesAlertRule(key: string): boolean {
      return alertRules[this.#alertRuleOf(key)] !== undefined;
    }

    #groupOf(key: string): AlertGroupRow | undefined {
      const row = this.#groupRow(key);
      return row === undefined ? undefined : this.#toGroup(row);
    }

    #toGroup(row: Record<string, unknown>): AlertGroupRow {
      const rule = alertRules[Number(row.rule_idx)];
      const lastEvent = String(row.last_event);
      return {
        key: String(row.key),
        rule: rule ? { on: rule.on, channels: rule.channels } : undefined,
        windowStart: Number(row.window_start),
        digestAt: Number(row.digest_at),
        suppressed: Number(row.suppressed),
        acked: Number(row.acked ?? 0) === 1,
        snoozedUntil:
          row.snoozed_until === null || row.snoozed_until === undefined
            ? undefined
            : Number(row.snoozed_until),
        lastEvent: lastEvent === "null" ? undefined : (JSON.parse(lastEvent) as AlertEvent),
      };
    }

    /** Send a test event to selected channels. */
    async sendTestAlert(args: {
      env: string;
      channel: string;
    }): Promise<{ ok: boolean; error?: string }> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      const [result] = await this.#deliver([args.channel], {
        kind: "test",
        env: args.env,
        event: { type: "test", at: Date.now() },
      });
      return { ok: result!.ok, error: result!.error };
    }

    /** Return recent delivery outcomes in newest-first order. */
    async alertActivity(args: { env: string; limit?: number }): Promise<AlertActivityRow[]> {
      // An environment that never used this answers from no storage, and is
      // not created by being asked.
      if (!this.#hasStorage()) return [];
      this.#adopt({ env: args.env, role: "alert", key: "hub" });
      return this.#sql
        .exec(
          `SELECT * FROM alert_activity ORDER BY seq DESC LIMIT ?`,
          Math.min(args.limit ?? 100, ALERT_ACTIVITY_CAP)
        )
        .toArray()
        .map((row) => ({
          seq: Number(row.seq),
          at: Number(row.at),
          kind: row.kind as AlertDelivery["kind"],
          eventType: row.event_type as AlertEvent["type"],
          channel: String(row.channel),
          status: row.status as "sent" | "failed",
          detail: row.detail === null ? undefined : String(row.detail),
        }));
    }

    // Waitpoint token methods
    //
    // A token id is stable, so more than one run can wait on it: a replay of a
    // run parked on a token parks on the same id, and so does every run of a
    // task that names its tokens after an entity. The token object therefore
    // remembers every run that registered and has not been reached by a
    // completion since (`_rm_meta` rows `token_waiter:<runId>`), and it keeps
    // the completions no waiting run took, up to `TOKEN_KEPT_CAP`
    // (`token_kept:<at>` rows), for runs that register later.
    //
    // A waiter row is `{ w, done, owe }`: `w` the memo key of the wait the run
    // registered, `done` a delivery this row is not owed (the run was offered
    // it for an earlier wait), and `owe` a delivery whose offer failed for no
    // reason but transport, still owed to that wait (its result is kept in
    // `token_owed:<delivery>` while any row owes it).

    /**
     * Record that a run waits on a user-keyed waitpoint and hand back a
     * completion that arrived before this run parked. The registering run
     * applies the result to its own waitpoint: it is awaiting this call, so
     * completing the waitpoint from here would re-enter a run that is still
     * suspending.
     *
     * The hand-off has to survive a lost reply. A run that names its wait
     * (`waitKey`, the memo key of the entry it parks) takes a kept
     * completion without removing it, and the token remembers who took it:
     * the same run registering the same wait again, from a retried call or a
     * later pass, is handed the same result again, while no other run can
     * take it (see `#takeKept`).
     *
     * Which kept completion a run takes: the oldest no run has taken that
     * arrived after the run was created (`createdAt`). A completion that
     * arrived earlier was sent before this run existed, so it answers some
     * other wait, such as a duplicate of one a run already consumed. On an id
     * no run has registered on before, the first run to register takes the
     * oldest whatever its age, since a completion may rightly come before the
     * run exists.
     *
     * A run handed a result is not recorded as a waiter: it has what it
     * waited for. Any other run is, alongside the runs already recorded, so a
     * later registration never takes the place of an earlier run that is
     * still waiting.
     */
    async registerToken(args: {
      env: string;
      key: string;
      runId: RunId;
      waitKey: string;
      createdAt: number;
    }): Promise<{ buffered?: string; bufferedBy?: string }> {
      this.#ensure("token");
      const fresh = !this.#hasStorage("token");
      if (fresh) {
        this.#adopt({ env: args.env, role: "token", key: args.key });
        this.#setMeta(`${TOKEN_WAITER_PREFIX}${args.runId}`, JSON.stringify({ w: args.waitKey }));
        this.#tokenWaiterSeq += 1;
        this.#tokenKeptKnownEmpty = true;
        this.#tokenOwedKnownEmpty = true;
        return {};
      }
      this.#adopt({ env: args.env, role: "token", key: args.key });
      this.#assertRole("token", "registerToken");
      const used = this.#tokenUsed();
      const taken = this.#tokenKeptKnownEmpty
        ? undefined
        : this.#takeKept(args.runId, args.waitKey, used ? args.createdAt : undefined);
      if (taken !== undefined) {
        // A run handed a result leaves no waiter row to say it registered.
        if (!used) this.#setMeta(TOKEN_USED, TOKEN_IDLE);
        return taken.completedBy === undefined
          ? { buffered: taken.result }
          : { buffered: taken.result, bufferedBy: taken.completedBy };
      }
      // Its waiter row says the id is used from here on (`#tokenUsed`).
      const metaKey = `${TOKEN_WAITER_PREFIX}${args.runId}`;
      // The same wait registering again (a retried call, a later pass) keeps
      // what its row already says; a new wait of the run starts clean.
      const prior = this.#waiterRow(metaKey);
      if (prior === undefined || prior.w !== args.waitKey) {
        this.#setMeta(metaKey, JSON.stringify({ w: args.waitKey }));
        this.#tokenWaiterSeq += 1;
      }
      return {};
    }

    /**
     * Complete a waitpoint by its stable id.
     *
     * The completion goes to every registered run that is still waiting on
     * the id, and each of them resumes with it, whatever is kept. A
     * completion none of them takes is kept for a run that registers later
     * (see `registerToken` for which). A kept completion a run took, whose
     * reply may have been lost, is handed to that run first.
     *
     * The answer says whether the completion was accepted: true when a
     * waiting run took it or it is kept, false when it was refused, which is
     * when `TOKEN_KEPT_CAP` completions are kept already, or when a different
     * completion of the id is being delivered to the runs waiting right now.
     *
     * With runs to offer it to, the completion is recorded as being delivered
     * before the first offer, and the offers go out in waves of
     * `TOKEN_DELIVERY_BATCH`. The first wave is made here; when that reaches
     * every waiter, the call answers as described. Otherwise the call answers
     * true and the object's alarm makes the rest, in bounded steps, so a token
     * thousands of runs wait on is neither one invocation of thousands of
     * calls nor lost to a reset in the middle of them. A run answers an offer
     * once the completion is committed, before its pass runs, so a wave takes
     * as long as its slowest write.
     *
     * An offer is idempotent by delivery id: made again after a reset or a
     * lost reply, it is answered as taken by a run that took it and applied
     * to nothing. A run that no longer exists is not waiting, and its row
     * goes. An offer that fails otherwise leaves its row owing the
     * completion, retried from the alarm on the run retry ladder until the
     * run answers; the delivery finishes for every other run meanwhile.
     */
    async completeTokenById(args: {
      env: string;
      key: string;
      resultJson: string;
      /**
       * Who completed it through a request, as `AuditActor` JSON: each wait
       * it settles records it as `completedBy`, on the writes the delivery
       * makes anyway. Absent for a completion from code.
       */
      completedBy?: string;
    }): Promise<boolean> {
      this.#ensure("token");
      const fresh = !this.#hasStorage("token");
      this.#adopt({ env: args.env, role: "token", key: args.key });
      if (fresh) {
        this.#tokenKeptKnownEmpty = true;
        this.#tokenOwedKnownEmpty = true;
      }
      this.#assertRole("token", "completeTokenById");
      const current = fresh ? undefined : this.#tokenDelivery();
      if (current !== undefined) {
        // A completion is being delivered. The same result is this call's own
        // caller retrying after a reset or a lost reply: the delivery is its
        // completion, and the alarm carries it on. Any other result is a
        // later completion, which the first one beats.
        if (current.result !== args.resultJson) return false;
        this.#setMeta(TOKEN_DELIVERY_ANSWERED, "1");
        await this.#setAlarm(Date.now());
        return true;
      }
      // A kept completion a run took may never have reached it: the reply
      // carrying it can be lost. It is still that wait's result, so it goes
      // there first. A run already past that wait, or gone, has no use for
      // it, and it is no longer kept.
      if (!this.#tokenKeptKnownEmpty && (await this.#handBackTaken())) {
        // The await let another completion in.
        if (this.#tokenDelivery() !== undefined) return this.completeTokenById(args);
      }
      const at = this.#now();
      const firstRows = fresh
        ? []
        : this.#sql
            .exec(
              `SELECT key, value FROM _rm_meta WHERE key > ? AND key < ? ORDER BY key LIMIT ?`,
              TOKEN_WAITER_PREFIX,
              TOKEN_WAITER_END,
              TOKEN_DELIVERY_BATCH
            )
            .toArray();
      if (firstRows.length === 0) return this.#keep(args.key, args.resultJson, at, false, undefined, args.completedBy);
      const delivery: TokenDelivery = {
        id: crypto.randomUUID(),
        at,
        cursor: TOKEN_WAITER_PREFIX,
        accepted: false,
        ...(args.completedBy === undefined ? {} : { cb: args.completedBy }),
      };
      this.#writeTokenDelivery(delivery, args.resultJson);
      // Nothing resumes a delivery its caller abandoned but this alarm. One
      // due sooner (an owed offer's retry) does that as well, and stays.
      await this.#armAlarmAt(Date.now() + scaledMs(TOKEN_DELIVERY_BACKSTOP_MS));
      const step = await this.#stepDelivery(TOKEN_DELIVERY_BATCH, {
        delivery,
        result: args.resultJson,
        firstRows,
      });
      if (step.finished) return step.answer;
      if (this.#tokenDelivery() !== undefined) this.#setMeta(TOKEN_DELIVERY_ANSWERED, "1");
      await this.#setAlarm(Date.now());
      return true;
    }

    /** Undo the waiter row a run left for a wait that ended without this token. */
    async unregisterToken(args: { env: string; key: string; runId: RunId; waitKey: string }): Promise<void> {
      this.#ensure("token");
      // An object no call reached holds no row, and adopting it would create one.
      if (!this.#named()) return;
      this.#adopt({ env: args.env, role: "token", key: args.key });
      this.#assertRole("token", "unregisterToken");
      const metaKey = `${TOKEN_WAITER_PREFIX}${args.runId}`;
      // A row for another wait of the same run is a registration this one
      // does not speak for.
      if (this.#waiterRow(metaKey)?.w !== args.waitKey) return;
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, metaKey);
      // The id stays used once its last waiter row goes (see `#tokenUsed`).
      if (!this.#tokenUsed()) this.#setMeta(TOKEN_USED, TOKEN_IDLE);
    }

    /**
     * The token role's alarm: carry a delivery on, retry the offers still
     * owed, and let an expired hold go.
     */
    async #tokenAlarm(): Promise<void> {
      if (this.#tokenDelivery() !== undefined) {
        const step = await this.#stepDelivery(TOKEN_DELIVERY_ALARM_OFFERS);
        if (!step.finished) await this.#setAlarm(Date.now());
        return;
      }
      await this.#retryOwed();
      this.#keptEntries();
      await this.#armTokenAlarm();
    }

    /**
     * Set the alarm for what the object still has to do when no delivery is
     * out: the next retry of an owed offer, else the expiry of the oldest
     * kept completion. An alarm already due sooner is kept, so completions that
     * keep arriving on a busy id do not put off the retry.
     */
    async #armTokenAlarm(): Promise<void> {
      const owed = this.#tokenOwedKnownEmpty
        ? false
        : this.#sql
            .exec(`SELECT 1 FROM _rm_meta WHERE key > ? AND key < ? LIMIT 1`, TOKEN_OWED_PREFIX, TOKEN_OWED_END)
            .toArray().length > 0;
      if (owed) {
        // The first owing row to come due.
        const due = Number(
          this.#sql
            .exec(
              `SELECT MIN(json_extract(value, '$.due')) AS due FROM _rm_meta
                WHERE key > ? AND key < ? AND value LIKE '%"owe"%'`,
              TOKEN_WAITER_PREFIX,
              TOKEN_WAITER_END
            )
            .toArray()[0]?.due ?? 0
        );
        await this.#armAlarmAt(Math.max(Date.now() + 1, due - this.#clockOffset));
        return;
      }
      this.#tokenOwedKnownEmpty = true;
      const oldest = this.#tokenKeptKnownEmpty ? undefined : this.#keptEntries()[0];
      if (oldest === undefined) {
        this.#tokenKeptKnownEmpty = true;
        if (!(this.#alarmArmedHere && this.#alarmAt === null)) {
          await this.#deleteAlarm();
        }
        return;
      }
      // Kept in virtual time, as reads compare it; alarms are real time.
      await this.#setAlarm(
        Math.max(Date.now() + 1, oldest.at + TOKEN_BUFFER_TTL_MS - this.#clockOffset)
      );
    }

    /**
     * The delivery in progress and the result it carries, in the state row
     * (`TOKEN_USED`, as `<delivery JSON>\n<result>`).
     */
    #tokenDelivery(): (TokenDelivery & { result: string }) | undefined {
      const state = this.#meta(TOKEN_USED);
      if (state === undefined || state === TOKEN_IDLE) return undefined;
      const cut = state.indexOf("\n");
      return { ...(JSON.parse(state.slice(0, cut)) as TokenDelivery), result: state.slice(cut + 1) };
    }

    /** Write the delivery in progress, with its result, to the state row: one row. */
    #writeTokenDelivery(delivery: TokenDelivery, result: string): void {
      const { id, at, cursor, accepted, cb } = delivery;
      this.#setMeta(
        TOKEN_USED,
        `${JSON.stringify({ id, at, cursor, accepted, ...(cb === undefined ? {} : { cb }) } satisfies TokenDelivery)}\n${result}`
      );
    }

    /**
     * Whether a run has registered on this id: the state row, written once
     * a delivery begins, a waiter row goes with no delivery to follow, or a
     * run is handed a kept result, or else a waiter row, which a registering
     * run writes. Every waiter row's removal is one of those cases or happens
     * while a delivery holds the state row, so the answer never turns false.
     */
    #tokenUsed(): boolean {
      if (this.#meta(TOKEN_USED) !== undefined) return true;
      return (
        this.#sql
          .exec(`SELECT 1 FROM _rm_meta WHERE key > ? AND key < ? LIMIT 1`, TOKEN_WAITER_PREFIX, TOKEN_WAITER_END)
          .toArray().length > 0
      );
    }

    #waiterRow(metaKey: string): TokenWaiterRow | undefined {
      const raw = this.#meta(metaKey);
      return raw === undefined ? undefined : (JSON.parse(raw) as TokenWaiterRow);
    }

    /** Offer a completion to one run, as a token object does. */
    #offer(runId: RunId, result: string, opts: CompleteWaitpointOptions): Promise<boolean | string> {
      const { env, key } = this.#who();
      const run = this.#stubFor(runDOName(env, runId)) as TokenOfferStubApi;
      return run.completeWaitpoint(key, result, opts);
    }

    /**
     * Make up to `budget` offers of the delivery in progress. Steps never
     * overlap: the completing call's wave, a retry of that call, and the alarm
     * can all ask for one, and a step started while another is out begins
     * once it ends.
     */
    #stepDelivery(
      budget: number,
      preloaded?: { delivery: TokenDelivery; result: string; firstRows: Record<string, SqlStorageValue>[] }
    ): Promise<DeliveryStep> {
      const prior = this.#deliveryStep;
      const step = (async () => {
        if (prior) await prior.catch(() => undefined);
        return this.#deliveryStepOnce(budget, prior ? undefined : preloaded);
      })();
      this.#deliveryStep = step;
      const clear = () => {
        if (this.#deliveryStep === step) this.#deliveryStep = undefined;
      };
      step.then(clear, clear);
      return step;
    }

    /**
     * Offer the completion to the next waiters in key order, a wave at a time.
     * Each row the delivery owes is offered once and then settled by the
     * answer: removed when the run took it, is not waiting, or no longer
     * exists; marked `done` when the run has registered a later wait since;
     * marked `owe` when the offer failed. A run that registers while the
     * delivery is out gets an ordinary row, which this sweep reaches if it is
     * ahead of the cursor and the next sweep if it is behind, so the delivery
     * is over when no row it owes is left.
     *
     * Progress is written before each wave goes out, never after the last:
     * an offer made again after a reset is answered as before, so nothing is
     * lost by repeating a wave.
     */
    async #deliveryStepOnce(
      budget: number,
      preloaded?: { delivery: TokenDelivery; result: string; firstRows: Record<string, SqlStorageValue>[] }
    ): Promise<DeliveryStep> {
      let delivery: TokenDelivery;
      let stored: TokenDelivery;
      let result: string;
      let pendingFirstRows = preloaded?.firstRows;
      if (preloaded !== undefined) {
        stored = preloaded.delivery;
        delivery = { ...stored };
        result = preloaded.result;
      } else {
        const found = this.#tokenDelivery();
        if (found === undefined) return { finished: true, answer: true };
        ({ result, ...stored } = found);
        delivery = { ...stored };
      }
      const { key } = this.#who();
      const owes = (row: TokenWaiterRow) => row.done !== delivery.id && row.owe === undefined;
      let offered = 0;
      // The last page was short, so the sweep is through without reading on.
      let through = false;
      const seqStart = this.#tokenWaiterSeq;
      while (offered < budget) {
        const limit = Math.min(TOKEN_DELIVERY_BATCH, budget - offered);
        let rows: Record<string, SqlStorageValue>[];
        if (through) {
          rows = [];
        } else if (pendingFirstRows !== undefined && limit >= TOKEN_DELIVERY_BATCH) {
          rows = pendingFirstRows;
          pendingFirstRows = undefined;
        } else {
          pendingFirstRows = undefined;
          rows = this.#sql
            .exec(
              `SELECT key, value FROM _rm_meta WHERE key > ? AND key < ? ORDER BY key LIMIT ?`,
              delivery.cursor,
              TOKEN_WAITER_END,
              limit
            )
            .toArray();
        }
        through = rows.length < limit;
        if (rows.length === 0) {
          // The sweep is through. A row it still owes is a run that
          // registered behind the cursor while it was out.
          const left = this.#sql
            .exec(`SELECT value FROM _rm_meta WHERE key > ? AND key < ?`, TOKEN_WAITER_PREFIX, TOKEN_WAITER_END)
            .toArray()
            .some((row) => owes(JSON.parse(String(row.value)) as TokenWaiterRow));
          if (!left) return this.#finishDelivery(key, delivery, result);
          delivery.cursor = TOKEN_WAITER_PREFIX;
          through = false;
          continue;
        }
        const waiters = rows
          .map((row) => ({
            metaKey: String(row.key),
            runId: String(row.key).slice(TOKEN_WAITER_PREFIX.length) as RunId,
            raw: String(row.value),
            row: JSON.parse(String(row.value)) as TokenWaiterRow,
          }))
          .filter((w) => owes(w.row));
        if (
          waiters.length > 0 &&
          (delivery.cursor !== stored.cursor || delivery.accepted !== stored.accepted)
        ) {
          this.#writeTokenDelivery(delivery, result);
        }
        delivery.cursor = String(rows[rows.length - 1]!.key);
        if (waiters.length === 0) continue;
        const outcomes = await Promise.allSettled(
          waiters.map((w) =>
            this.#offer(w.runId, result, {
              delivery: delivery.id,
              ...(delivery.cb === undefined ? {} : { completedBy: delivery.cb }),
            })
          )
        );
        const unchanged = this.#tokenWaiterSeq === seqStart;
        let allDropped = waiters.length === rows.length;
        // Fast path: when this was the only page, no waiter registered during
        // the offer, and every waiter is dropped, settle the delivery in the
        // same transaction so the whole completion is one SQLite commit.
        let fastFinished = false;
        let answered = false;
        this.#tx(() => {
          outcomes.forEach((outcome, i) => {
            const waiter = waiters[i]!;
            const raw = unchanged ? waiter.raw : this.#meta(waiter.metaKey);
            if (raw === undefined) return;
            const row = unchanged ? waiter.row : (JSON.parse(raw) as TokenWaiterRow);
            const drop = () => this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, waiter.metaKey);
            const mark = (patch: Partial<TokenWaiterRow>) => {
              allDropped = false;
              this.#setMeta(waiter.metaKey, JSON.stringify({ ...row, ...patch }));
            };
            if (outcome.status === "rejected") {
              if (isMissingRunError(outcome.reason)) return drop();
              // A run that has registered another wait since is past the one
              // this offer was for.
              if (row.w !== waiter.row.w) return mark({ done: delivery.id });
              console.warn(`[runmill] token "${key}": offer to run ${waiter.runId} failed; retrying`, outcome.reason);
              this.#tokenOwedKnownEmpty = false;
              this.#setMeta(`${TOKEN_OWED_PREFIX}${delivery.id}`, result);
              const now = this.#now();
              return mark({
                owe: delivery.id,
                since: now,
                tries: 0,
                due: now + runRetryBackoff(0),
                ...(delivery.cb === undefined ? {} : { cb: delivery.cb }),
              });
            }
            const answer = outcome.value;
            if (answer === true || typeof answer === "string") {
              delivery.accepted = true;
              // The row of the wait that took it goes. One registered since is
              // a later wait, which waits for the next completion.
              const same = typeof answer === "string" ? row.w === answer : raw === waiter.raw;
              return same ? drop() : mark({ done: delivery.id });
            }
            // Not waiting. A wait it registered since the offer is a later one.
            return row.w === waiter.row.w ? drop() : mark({ done: delivery.id });
          });
          if (through && unchanged && allDropped && delivery.cursor === String(rows[rows.length - 1]!.key) && stored.cursor === TOKEN_WAITER_PREFIX) {
            answered = this.#meta(TOKEN_DELIVERY_ANSWERED) !== undefined;
            this.#setMeta(TOKEN_USED, TOKEN_IDLE);
            if (answered) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, TOKEN_DELIVERY_ANSWERED);
            fastFinished = true;
          }
        });
        if (fastFinished) {
          if (!delivery.accepted) {
            const answer = await this.#keep(key, result, delivery.at, answered, delivery.id, delivery.cb);
            return { finished: true, answer };
          }
          await Promise.all([this.#armTokenAlarm(), this.#unregisterWaitpoint(key)]);
          return { finished: true, answer: true };
        }
        offered += waiters.length;
      }
      this.#writeTokenDelivery(delivery, result);
      return { finished: false };
    }

    /**
     * Every waiter has been offered the completion. Taken, it is done;
     * otherwise it is kept, or refused at the cap (`#keep`).
     */
    async #finishDelivery(key: string, delivery: TokenDelivery, result: string): Promise<DeliveryStep> {
      const answered = this.#meta(TOKEN_DELIVERY_ANSWERED) !== undefined;
      // The state row stays, as the mark that the id is used. The answered
      // mark is there only when the call was answered meanwhile.
      this.#setMeta(TOKEN_USED, TOKEN_IDLE);
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, TOKEN_DELIVERY_ANSWERED);
      if (!delivery.accepted) {
        const answer = await this.#keep(key, result, delivery.at, answered, delivery.id);
        return { finished: true, answer };
      }
      // Runs that parked again while it was out wait for the next
      // completion, and the token stays listed for them.
      const waiting = this.#sql
        .exec(`SELECT key FROM _rm_meta WHERE key > ? AND key < ? LIMIT 1`, TOKEN_WAITER_PREFIX, TOKEN_WAITER_END)
        .toArray().length;
      if (waiting === 0) {
        await Promise.all([this.#armTokenAlarm(), this.#unregisterWaitpoint(key)]);
      } else {
        await this.#armTokenAlarm();
      }
      return { finished: true, answer: true };
    }

    /**
     * Keep a completion no waiting run took, from `at`, the time it arrived,
     * for a run that registers later. With `TOKEN_KEPT_CAP` kept already it is
     * not kept: it is refused, unless a waiting run whose offer failed in
     * transport is still owed it, and so will get it, which makes it
     * accepted. A delivery that outlived its call was already answered true
     * and cannot be refused now: at the cap it is let go, and said so.
     *
     * The cap cannot make room by dropping a kept completion no run will
     * take: any run created before one arrived may still register, and the
     * token object has no record of runs that have not.
     */
    async #keep(
      key: string,
      result: string,
      at: number,
      answered: boolean,
      delivery?: string,
      completedBy?: string
    ): Promise<boolean> {
      const kept = this.#keptEntries();
      if (kept.filter((e) => e.handed === undefined).length >= TOKEN_KEPT_CAP) {
        const owed = delivery !== undefined && this.#meta(`${TOKEN_OWED_PREFIX}${delivery}`) !== undefined;
        if (owed) {
          await this.#armTokenAlarm();
          return true;
        }
        if (answered) {
          console.warn(
            `[runmill] token "${key}": ${TOKEN_KEPT_CAP} completions are kept already; ` +
              `a completion answered true while its delivery was out is dropped`
          );
        }
        await this.#armTokenAlarm();
        return answered;
      }
      // Key order is arrival order. Two completions in one millisecond keep
      // that time, which a run's creation is compared with, and the second
      // takes the next sequence number after it.
      const stamp = `${TOKEN_KEPT_PREFIX}${String(at).padStart(16, "0")}`;
      const seq = kept.filter((e) => e.metaKey.startsWith(stamp)).length;
      this.#tokenKeptKnownEmpty = false;
      this.#writeKept(
        `${stamp}:${String(seq).padStart(4, "0")}`,
        { at, d: delivery, ...(completedBy === undefined ? {} : { cb: completedBy }) },
        result
      );
      await this.#armTokenAlarm();
      // A completion with nobody waiting stays listed, as `buffered`: the
      // result is now owed to a run rather than by one, and someone reading
      // the list should see a token in that state instead of nothing at all.
      await this.#registerWaitpoint({ tokenId: key, createdAt: at, state: "buffered" });
      return true;
    }

    /**
     * Offer again what rows still owe: the delivery a failed offer left them
     * (`owe`), aimed at the wait they registered. A run that takes it, is not
     * waiting on that wait, or no longer exists settles the row; any other
     * failure leaves it for its next retry, on its own run retry ladder
     * capped at five minutes (`tries`, `due`), for as long as the row is
     * there. Only rows whose retry has come are offered, however early the
     * alarm fired, the rows owed longest first, up to
     * `TOKEN_DELIVERY_ALARM_OFFERS` a retry. A completion
     * kept because its delivery was not taken, which an owing run now took,
     * is no longer anyone else's.
     */
    async #retryOwed(): Promise<void> {
      const results = new Map(
        this.#sql
          .exec(`SELECT key, value FROM _rm_meta WHERE key > ? AND key < ?`, TOKEN_OWED_PREFIX, TOKEN_OWED_END)
          .toArray()
          .map((row) => [String(row.key).slice(TOKEN_OWED_PREFIX.length), String(row.value)] as const)
      );
      if (results.size === 0) return;
      // Only rows whose own retry has come: the alarm also fires for other
      // work (another completion's backstop), which is early for them.
      const now = this.#now();
      const owing = this.#sql
        .exec(
          `SELECT key, value FROM _rm_meta WHERE key > ? AND key < ? AND value LIKE '%"owe"%'
             AND json_extract(value, '$.due') <= ?
           ORDER BY json_extract(value, '$.since'), key LIMIT ?`,
          TOKEN_WAITER_PREFIX,
          TOKEN_WAITER_END,
          now,
          TOKEN_DELIVERY_ALARM_OFFERS
        )
        .toArray()
        .map((row) => ({
          metaKey: String(row.key),
          runId: String(row.key).slice(TOKEN_WAITER_PREFIX.length) as RunId,
          row: JSON.parse(String(row.value)) as TokenWaiterRow,
        }))
        .filter((w) => w.row.owe !== undefined && results.has(w.row.owe));
      const outcomes = await Promise.allSettled(
        owing.map((w) =>
          this.#offer(w.runId, results.get(w.row.owe!)!, {
            delivery: w.row.owe,
            waitKey: w.row.w,
            ...(w.row.cb === undefined ? {} : { completedBy: w.row.cb }),
          })
        )
      );
      outcomes.forEach((outcome, i) => {
        const waiter = owing[i]!;
        // A row that changed since names another wait, which owes nothing.
        const row = this.#waiterRow(waiter.metaKey);
        if (row?.owe !== waiter.row.owe) return;
        if (outcome.status === "rejected" && !isMissingRunError(outcome.reason)) {
          const tries = (row!.tries ?? 0) + 1;
          this.#setMeta(
            waiter.metaKey,
            JSON.stringify({ ...row, tries, due: this.#now() + runRetryBackoff(tries) })
          );
          return;
        }
        if (outcome.status === "fulfilled" && outcome.value !== false && outcome.value !== undefined) {
          for (const entry of this.#keptEntries()) {
            if (entry.d === waiter.row.owe && entry.by === undefined) this.#dropKept(entry.metaKey);
          }
        }
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, waiter.metaKey);
      });
      // A result no row owes any more (paid, or its row unregistered) goes.
      const still = new Set(
        this.#sql
          .exec(
            `SELECT value FROM _rm_meta WHERE key > ? AND key < ? AND value LIKE '%"owe"%'`,
            TOKEN_WAITER_PREFIX,
            TOKEN_WAITER_END
          )
          .toArray()
          .map((row) => (JSON.parse(String(row.value)) as TokenWaiterRow).owe)
      );
      for (const id of results.keys()) {
        if (!still.has(id)) this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, `${TOKEN_OWED_PREFIX}${id}`);
      }
    }

    /**
     * The completions kept now, oldest first, without their results. Expired
     * ones, and ones handed back more than `TOKEN_HANDED_BACK_MS` ago, are
     * removed.
     */
    #keptEntries(): KeptEntry[] {
      const now = this.#now();
      const live: KeptEntry[] = [];
      for (const row of this.#sql
        .exec(
          `SELECT key, substr(value, 1, instr(value, char(10)) - 1) AS head FROM _rm_meta
            WHERE key > ? AND key < ? ORDER BY key`,
          TOKEN_KEPT_PREFIX,
          TOKEN_KEPT_END
        )
        .toArray()) {
        const entry = { ...(JSON.parse(String(row.head)) as KeptHead), metaKey: String(row.key) };
        const over =
          entry.at + TOKEN_BUFFER_TTL_MS <= now || (entry.handed !== undefined && now - entry.handed >= scaledMs(TOKEN_HANDED_BACK_MS));
        if (over) this.#dropKept(entry.metaKey);
        else live.push(entry);
      }
      return live;
    }

    #keptResult(metaKey: string): string {
      const value = this.#meta(metaKey)!;
      return value.slice(value.indexOf("\n") + 1);
    }

    #writeKept(metaKey: string, head: KeptHead, result: string): void {
      this.#setMeta(metaKey, `${JSON.stringify(head)}\n${result}`);
    }

    #dropKept(metaKey: string): void {
      this.#sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, metaKey);
    }

    /**
     * Hand a registering run a kept completion, or report there is none for
     * it.
     *
     * A run that took one is handed it again for the same wait. Registering
     * another wait, it is past the one it took it for, which then goes, and
     * it looks again like any other run. Otherwise the run takes the oldest
     * kept completion no run has taken that arrived no earlier than
     * `TOKEN_CLOCK_SKEW_MS` before `createdAfter` (the run's creation on an
     * id that has been used, none on a new id).
     *
     * The completion stays, marked with who took it, so the same run and
     * wait can register again and be handed it again.
     */
    #takeKept(
      runId: RunId,
      waitKey: string,
      createdAfter: number | undefined
    ): { result: string; completedBy?: string } | undefined {
      let kept = this.#keptEntries();
      const mine = kept.find((e) => e.by?.runId === runId);
      const withBy = (e: KeptEntry, result: string) => (e.cb === undefined ? { result } : { result, completedBy: e.cb });
      if (mine !== undefined) {
        const result = this.#keptResult(mine.metaKey);
        if (mine.by!.waitKey === waitKey) return withBy(mine, result);
        this.#dropKept(mine.metaKey);
        kept = kept.filter((e) => e !== mine);
      }
      const pick = kept.find(
        (e) => e.by === undefined && (createdAfter === undefined || e.at >= createdAfter - TOKEN_CLOCK_SKEW_MS)
      );
      if (pick === undefined) return undefined;
      const result = this.#keptResult(pick.metaKey);
      this.#writeKept(
        pick.metaKey,
        { at: pick.at, d: pick.d, by: { runId, waitKey }, ...(pick.cb === undefined ? {} : { cb: pick.cb }) },
        result
      );
      return withBy(pick, result);
    }

    /**
     * Offer each kept completion a run took to that run's wait again: the run
     * takes it if the reply that carried it was lost, and is past that wait
     * otherwise. Offered, it stays the run's for `TOKEN_HANDED_BACK_MS`, so a
     * registration of the same wait still being retried is handed it again,
     * and then goes. One whose offer failed for a reason other than a missing
     * run stays with its taker, which finds it again when it registers. True
     * when any was offered.
     */
    async #handBackTaken(): Promise<boolean> {
      const offer = this.#keptEntries().filter((e) => e.by !== undefined && e.handed === undefined);
      if (offer.length === 0) return false;
      const outcomes = await Promise.allSettled(
        offer.map((e) =>
          this.#offer(e.by!.runId, this.#keptResult(e.metaKey), {
            waitKey: e.by!.waitKey,
            ...(e.cb === undefined ? {} : { completedBy: e.cb }),
          })
        )
      );
      outcomes.forEach((outcome, i) => {
        const entry = offer[i]!;
        if (outcome.status === "rejected") {
          if (isMissingRunError(outcome.reason)) this.#dropKept(entry.metaKey);
          else console.error(`[runmill] token "${this.#who().key}": handing a kept completion back failed`, outcome.reason);
          return;
        }
        // Still there, and still that run's: a registration in between may
        // have moved it on.
        const value = this.#meta(entry.metaKey);
        if (value === undefined) return;
        const head = JSON.parse(value.slice(0, value.indexOf("\n"))) as KeptHead;
        if (head.by?.runId !== entry.by!.runId || head.by.waitKey !== entry.by!.waitKey) return;
        this.#writeKept(entry.metaKey, { ...head, handed: this.#now() }, value.slice(value.indexOf("\n") + 1));
      });
      return true;
    }

    // Waitpoint directory methods
    //
    // One object per environment lists the tokens that are still open. Every
    // write into it is best effort, made after the call it follows has already
    // decided its own result: a directory that is down, slow, or running older
    // code costs a stale listing and never a lost completion.

    /**
     * Record a waitpoint token as open. Registration repeats: a run parked on
     * a token registers on every replay pass, and `wait.createToken` registers
     * on every pass that mints its JWT, so the row is an upsert. `createdAt`
     * is kept from the first registration, and a later one only fills in what
     * it knows, so a token minted outside a run gains its run and task when a
     * run finally parks on it.
     */
    async registerWaitpoint(args: {
      env: string;
      tokenId: string;
      runId?: RunId;
      taskId?: string;
      createdAt: number;
      timeoutAt?: number;
      state?: WaitpointState;
    }): Promise<void> {
      this.#ensure("tokendir");
      this.#adopt({ env: args.env, role: "tokendir", key: "hub" });
      this.#assertRole("tokendir", "registerWaitpoint");
      this.#sql.exec(
        `INSERT INTO token_directory
           (token_id, run_id, task_id, state, created_at, timeout_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token_id) DO UPDATE SET
           run_id = COALESCE(excluded.run_id, run_id),
           task_id = COALESCE(excluded.task_id, task_id),
           state = excluded.state,
           timeout_at = COALESCE(excluded.timeout_at, timeout_at),
           updated_at = excluded.updated_at`,
        args.tokenId,
        args.runId ?? null,
        args.taskId ?? null,
        args.state ?? "outstanding",
        args.createdAt,
        args.timeoutAt ?? null,
        this.#now()
      );
      if (this.#waitpointCount !== undefined) this.#waitpointCount += 1;
      this.#trimWaitpoints();
    }

    /**
     * Drop a token that is no longer open: its completion was delivered, or a
     * buffered completion it was holding has been consumed by a run.
     */
    async unregisterWaitpoint(args: { env: string; tokenId: string }): Promise<void> {
      this.#ensure("tokendir");
      // A directory no call has ever reached holds nothing to remove, and
      // adopting it here would create an object to delete a row from.
      if (!this.#named()) return;
      this.#adopt({ env: args.env, role: "tokendir", key: "hub" });
      this.#assertRole("tokendir", "unregisterWaitpoint");
      const cur = this.#sql.exec(`DELETE FROM token_directory WHERE token_id = ?`, args.tokenId);
      if (this.#waitpointCount !== undefined && cur.rowsWritten > 0) {
        this.#waitpointCount = Math.max(0, this.#waitpointCount - cur.rowsWritten);
      }
    }

    /** Open waitpoint tokens, newest first. */
    async listWaitpoints(args: { env: string; limit?: number }): Promise<WaitpointRow[]> {
      this.#ensure("tokendir");
      if (!this.#named()) return [];
      this.#adopt({ env: args.env, role: "tokendir", key: "hub" });
      this.#assertRole("tokendir", "listWaitpoints");
      this.#sweepWaitpoints();
      return this.#sql
        .exec(
          `SELECT * FROM token_directory ORDER BY created_at DESC, token_id DESC LIMIT ?`,
          Math.min(args.limit ?? 100, WAITPOINT_DIRECTORY_CAP)
        )
        .toArray()
        .map((raw) => this.#waitpointRow(raw as Record<string, unknown>));
    }

    /** One token's row, or undefined when the directory does not list it. */
    async getWaitpoint(args: { env: string; tokenId: string }): Promise<WaitpointRow | undefined> {
      this.#ensure("tokendir");
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "tokendir", key: "hub" });
      this.#assertRole("tokendir", "getWaitpoint");
      this.#sweepWaitpoints();
      const rows = this.#sql
        .exec(`SELECT * FROM token_directory WHERE token_id = ?`, args.tokenId)
        .toArray();
      const row = rows[0] as Record<string, unknown> | undefined;
      return row === undefined ? undefined : this.#waitpointRow(row);
    }

    /**
     * Drop rows for tokens that can no longer be waiting. A timed out wait is
     * discovered by the run itself, and an expired buffered completion by the
     * token object, so neither of them calls the directory; the sweep is how
     * both leave it. Reads pay for it, which keeps an idle environment's
     * directory asleep instead of holding an alarm.
     */
    #sweepWaitpoints(): void {
      const now = this.#now();
      const cur = this.#sql.exec(
        `DELETE FROM token_directory
          WHERE (state = 'outstanding' AND timeout_at IS NOT NULL AND timeout_at <= ?)
             OR (state = 'buffered' AND updated_at + ? <= ?)`,
        now,
        TOKEN_BUFFER_TTL_MS,
        now
      );
      if (cur.rowsWritten > 0) this.#waitpointCount = undefined;
    }

    /**
     * Keep the newest `WAITPOINT_DIRECTORY_CAP` rows and drop the rest. The
     * count runs first so the common case, a directory under the cap, costs
     * one aggregate rather than an ordered delete on every registration.
     */
    #trimWaitpoints(): void {
      if (this.#waitpointCount !== undefined && this.#waitpointCount <= WAITPOINT_DIRECTORY_CAP) {
        return;
      }
      const rows = Number(
        this.#sql.exec(`SELECT COUNT(*) AS n FROM token_directory`).toArray()[0]!.n
      );
      if (rows <= WAITPOINT_DIRECTORY_CAP) {
        this.#waitpointCount = rows;
        return;
      }
      this.#sql.exec(
        `DELETE FROM token_directory WHERE token_id IN (
           SELECT token_id FROM token_directory ORDER BY created_at ASC, token_id ASC LIMIT ?
         )`,
        rows - WAITPOINT_DIRECTORY_CAP
      );
      this.#waitpointCount = WAITPOINT_DIRECTORY_CAP;
    }

    #waitpointRow(row: Record<string, unknown>): WaitpointRow {
      return {
        tokenId: String(row.token_id),
        runId: row.run_id === null ? undefined : (String(row.run_id) as RunId),
        taskId: row.task_id === null ? undefined : String(row.task_id),
        state: String(row.state) as WaitpointState,
        createdAt: Number(row.created_at),
        timeoutAt: row.timeout_at === null ? undefined : Number(row.timeout_at),
        updatedAt: Number(row.updated_at),
      };
    }

    /**
     * Register a token in this environment's directory. Called from the run
     * object when a run parks and from the token object when a completion is
     * buffered, and swallowing its failures is the point: the caller has
     * already done the thing that matters.
     */
    async #registerWaitpoint(args: {
      tokenId: string;
      runId?: RunId;
      taskId?: string;
      createdAt: number;
      timeoutAt?: number;
      state?: WaitpointState;
    }): Promise<void> {
      const env = this.#who().env;
      try {
        await retryDOCall(() => {
          const dir = this.#stubFor(tokenDirDOName(env)) as TokenDirectoryStubApi;
          return dir.registerWaitpoint({ env, ...args });
        });
      } catch (err) {
        console.error(`[runmill] waitpoint directory write "${args.tokenId}" failed`, err);
      }
    }

    /** Remove a token from the directory, with the same best-effort framing. */
    async #unregisterWaitpoint(tokenId: string): Promise<void> {
      const env = this.#who().env;
      try {
        await retryDOCall(() => {
          const dir = this.#stubFor(tokenDirDOName(env)) as TokenDirectoryStubApi;
          return dir.unregisterWaitpoint({ env, tokenId });
        });
      } catch (err) {
        console.error(`[runmill] waitpoint directory removal "${tokenId}" failed`, err);
      }
    }

    // Batch methods
    //
    // One object per batch, named `${env}:batch:<batchId>`. The caller streams
    // member specs in, seals the batch, and from there the object owns it: it
    // enqueues the children from its own alarm loop, collects their outcomes as
    // they settle, and completes one waitpoint on the waiting parent when the
    // last one lands. That is what makes the parent wake once regardless of
    // member count, and what keeps the parent's memo at a fixed size however
    // many members the batch holds.

    /**
     * Add a slice of members. Appends are keyed by ordinal, so a slice that is
     * retried after a Durable Object reset rewrites the same rows rather than
     * adding the members twice, and a caller may stream a batch of any size in
     * as many calls as it likes.
     */
    async appendBatchMembers(args: {
      env: string;
      batchId: BatchId;
      /** Ordinal of the first member in this slice. */
      start: number;
      members: BatchMemberSpec[];
    }): Promise<{ appended: number }> {
      this.#ensure();
      // No members for a batch that holds nothing: no storage is made for it.
      if (args.members.length === 0 && !this.#hasStorage()) return { appended: 0 };
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "appendBatchMembers");
      const now = this.#now();
      this.#ensureBatchRow(args.batchId, now);
      if (this.#batchRow()!.sealed) {
        // A sealed batch takes no new members, but a retried spawn re-streams
        // the members it already streamed: every attempt of one logical spawn
        // derives the same batch id, so an attempt whose seal landed and whose
        // response was lost comes back through here before it re-seals. Members
        // this batch already holds at these ordinals are that repeat, and the
        // right answer is the count, not a throw that would fail the step it is
        // retrying.
        //
        // An ordinal the batch does not hold is a different matter: the members
        // this batch would run are the ones already in it, and quietly adding
        // to a sealed set past its total is the one thing that cannot be
        // allowed to happen.
        const held = this.#sql
          .exec(
            `SELECT COUNT(*) AS n FROM batch_member WHERE ordinal >= ? AND ordinal <= ?`,
            args.start,
            args.start + args.members.length - 1
          )
          .toArray()[0]!;
        if (Number(held.n) !== args.members.length) {
          throw new EngineError(
            `batch ${args.batchId} is sealed and takes no more members ` +
              `(members ${args.start} to ${args.start + args.members.length - 1} are not the ` +
              `ones it already holds)`
          );
        }
        return { appended: this.#batchMemberCount() };
      }
      const appended = this.#tx(() => {
        for (let i = 0; i < args.members.length; i++) {
          const member = args.members[i]!;
          const bytes = byteLength(member.payload);
          // A member payload becomes a run payload, so it carries the same bound
          // a trigger payload does. Oversized values are rejected here rather
          // than at dispatch, where half the batch would already be running.
          if (bytes > MAX_INLINE_BYTES) {
            throw new EngineError(
              `batch member ${args.start + i} payload of ${bytes} bytes exceeds the ` +
                `${MAX_INLINE_BYTES} byte limit for a run payload`
            );
          }
          this.#sql.exec(
            `INSERT OR IGNORE INTO batch_member
               (ordinal, task_id, payload, options, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending-create', ?, ?)`,
            args.start + i,
            member.taskId,
            member.payload,
            member.options ? JSON.stringify(member.options) : null,
            now,
            now
          );
        }
        const count = this.#batchMemberCount();
        this.#sql.exec(`UPDATE batch_meta SET appended = ?, updated_at = ?`, count, now);
        return count;
      });
      return { appended };
    }

    /**
     * Close a batch to new members and start creating its children. A batch
     * with a parent records the waitpoint it completes when it settles; a
     * fire-and-forget batch records only the run that started it, so its
     * members still carry parentage and a root.
     */
    async sealBatch(args: {
      env: string;
      batchId: BatchId;
      total: number;
      parent?: ParentRef;
      parentRunId?: RunId;
      rootRunId?: RunId;
      clockOffset?: number;
    }): Promise<BatchProgress> {
      // A batch never written holds no members, so only an empty one can be
      // sealed; any other seal is refused (below) without creating the batch.
      if (args.total > 0 && !this.#hasStorage()) {
        throw new EngineError(`batch ${args.batchId} seal expected ${args.total} members but holds 0`);
      }
      this.#ensure();
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "sealBatch");
      if (args.clockOffset !== undefined && args.clockOffset > this.#clockOffset) {
        this.#clockOffset = args.clockOffset;
        this.#setMeta("clock_offset", String(this.#clockOffset));
      }
      const now = this.#now();
      this.#ensureBatchRow(args.batchId, now);
      const meta = this.#batchRow()!;
      if (meta.sealed) {
        // Every attempt of one spawn derives the same batch id, so a repeat
        // seal is the ordinary shape of a retry: the first attempt sealed and
        // its response was lost. Repeating the same total is therefore a read,
        // and the progress below is the answer the lost response carried.
        //
        // A different total is not a retry. The same logical spawn produced a
        // different number of members on a second pass, which means the task
        // body is not deterministic, and there is no reading of that where
        // continuing is safe: the members already streamed in are the ones the
        // batch would create. Refusing says so, rather than silently running
        // whichever count arrived first.
        if (meta.total !== undefined && meta.total !== args.total) {
          throw new EngineError(
            `batch ${args.batchId} is already sealed with ${meta.total} members and cannot be ` +
              `resealed with ${args.total}. A retried batch trigger must produce the same ` +
              `members it produced the first time.`
          );
        }
      } else {
        const appended = this.#batchMemberCount();
        // A seal whose total disagrees with what arrived means a slice was
        // lost. Refusing it fails the memoized step, and the retry streams the
        // members into this same object again: the appends are idempotent per
        // ordinal, so the retry fills the gap rather than starting over. This
        // object stays unsealed until the counts agree, and an unsealed batch
        // creates no runs.
        if (appended !== args.total) {
          throw new EngineError(
            `batch ${args.batchId} seal expected ${args.total} members but holds ${appended}`
          );
        }
        this.#sql.exec(
          `UPDATE batch_meta SET sealed = 1, total = ?, appended = ?,
             parent_run_id = COALESCE(?, parent_run_id),
             parent_env = COALESCE(?, parent_env),
             parent_token = COALESCE(?, parent_token),
             root_run_id = COALESCE(?, root_run_id),
             updated_at = ?`,
          args.total,
          appended,
          args.parentRunId ?? args.parent?.runId ?? null,
          args.parent?.env ?? args.env,
          args.parent?.token ?? null,
          args.rootRunId ?? null,
          now
        );
      }
      if (!meta.canceling && args.total > 0) {
        await this.#publishBatch();
        // Arm a 2s crash-safety backstop and kick the first create slice right
        // away in `waitUntil` so `sealBatch` returns immediately while children
        // start with zero alarm latency.
        await this.#armAlarmAt(Date.now() + scaledMs(BATCH_SEAL_BACKSTOP_MS));
        this.ctx.waitUntil(
          this.#kickBatchCreate().catch((err) =>
            console.error(`[runmill] batch ${args.batchId}: immediate create failed`, err)
          )
        );
        return this.#batchProgress();
      }
      await this.#settleBatchIfDone();
      await this.#publishBatch();
      await this.#armBatchAlarm();
      return this.#batchProgress();
    }

    async #kickBatchCreate(): Promise<void> {
      if (this.#batchCreating) return;
      this.#batchCreating = true;
      try {
        await this.#drainBatchCreate();
        await this.#settleBatchIfDone();
        await this.#armBatchAlarm();
      } finally {
        this.#batchCreating = false;
      }
    }

    /** Live state of this batch, or undefined when nothing ever created it. */
    async batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined> {
      this.#ensure();
      // A name nothing has appended to holds no batch. Adopting it here would
      // create an object just to report that it is empty.
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "batchProgress");
      if (this.#batchRow() === undefined) return undefined;
      return this.#batchProgress();
    }

    /**
     * Record that the parent collected this batch's completion itself.
     *
     * `completeWaitpoint` answers false for a token that has no entry yet and
     * for one whose entry is already consumed, and the batch reads both as
     * "nothing was waiting". That ambiguity is harmless while the batch is the
     * only thing delivering, and it stops being harmless once the parent can
     * collect the completion on its own: the batch would go on pushing into a
     * token that is already spent, waiting to catch the parent terminal before
     * it believed the wake had landed. That used to cost a notify budget and a
     * few seconds. It costs more now that the ladder has no end, because
     * "waiting to catch the parent terminal" is the whole stopping condition:
     * this is the third and quickest of the three answers that end it. The batch
     * was not wrong so much as uninformed, and this is the parent informing it.
     * Called only when the parent's own completion won, so a push that got there
     * first still owns the record.
     */
    async batchWakeTaken(args: { env: string; batchId: BatchId }): Promise<void> {
      this.#ensure();
      if (!this.#named()) return;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "batchWakeTaken");
      const meta = this.#batchRow();
      // Never claim a wake was taken for a batch that has not settled: the only
      // completion a parent can collect is one this batch already published.
      if (meta === undefined || meta.notified || meta.settledAt === undefined) return;
      this.#sql.exec(`UPDATE batch_meta SET notified = 1, updated_at = ?`, this.#now());
      // Nothing is owed now, so the re-arm lands on the retention sweep.
      await this.#armBatchAlarm();
    }

    /**
     * Run this batch's tick now and re-arm its alarm, reporting live progress.
     *
     * The hand-operated twin of what the alarm does on its own: create the next
     * slice of members, reconcile the outstanding ones against their runs,
     * settle if that finished the batch, and wake the parent. The reconcile
     * cadence is deliberately slow, and a batch whose alarm was lost outright
     * has no cadence at all, so this is the surface for someone who is looking
     * at a stalled batch now and does not want to wait for the ladder.
     *
     * Returns undefined for a name that never held a batch, which is what a
     * mistyped id looks like. Doing the tick before that check would create an
     * empty object just to report it is empty.
     */
    async kickBatch(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "kickBatch");
      if (this.#batchRow() === undefined) return undefined;
      await this.#batchAlarm();
      // The tick can be the one that prunes a batch past its retention period,
      // which takes the row with it.
      if (this.#batchRow() === undefined) return undefined;
      return this.#batchProgress();
    }

    /**
     * One page of member outcomes in ordinal order. Only members that reached
     * an outcome appear, so a batch still running returns what has settled so
     * far and a settled batch returns every member.
     */
    async batchOutcomes(args: {
      env: string;
      batchId: BatchId;
      cursor?: number;
      limit?: number;
    }): Promise<BatchOutcomePageRaw> {
      this.#ensure();
      if (!this.#named()) return { outcomes: [] };
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "batchOutcomes");
      const limit = batchOutcomeLimit(args.limit);
      const from = Math.max(0, Math.floor(args.cursor ?? 0));
      // One row past the page tells the caller whether another page exists
      // without a second query and without guessing from the row count.
      const rows = this.#sql
        .exec(
          `SELECT * FROM batch_member
             WHERE ordinal >= ? AND state IN ('settled', 'failed-create')
             ORDER BY ordinal ASC LIMIT ?`,
          from,
          limit + 1
        )
        .toArray()
        .map((raw) => this.#batchOutcomeRow(raw as Record<string, unknown>));
      const page = rows.slice(0, limit);
      return { outcomes: page, cursor: rows.length > limit ? rows[limit]!.ordinal : undefined };
    }

    /**
     * Record one member's terminal state. This replaces the parent replay a
     * settling child used to cause: one row, one counter, and a check of
     * whether the batch is now complete.
     */
    async settleBatchMember(args: {
      env: string;
      batchId: BatchId;
      runId: RunId;
      ok: boolean;
      outputJson?: string;
      error?: { name: string; message: string };
      /** The member's `dataRole` stamp, which its outcome row keeps. */
      dataRole?: Role;
      /**
       * Engine calls between this one and the head of its call chain. The
       * parent's wake, when this member is the last, continues it (see
       * `DISPATCH_CHAIN_MAX`).
       */
      chain?: number;
    }): Promise<void> {
      // A batch never written has no member to settle.
      if (!this.#hasStorage()) return;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "settleBatchMember");
      const row = this.#sql
        .exec(`SELECT ordinal, state FROM batch_member WHERE run_id = ?`, args.runId)
        .toArray()[0] as Record<string, unknown> | undefined;
      if (row === undefined) return;
      const state = String(row.state) as BatchMemberState;
      // A member settles once. A retried notification, or a cancel racing a
      // completion, finds the outcome already recorded and writes nothing.
      //
      // What it must NOT do is return here. A batch waiting on children arms no
      // alarm, so this call is the only thing that ever checks whether the
      // batch is complete. If the outcome landed and the settle check then
      // threw, an early return on the retry would leave the last member
      // recorded, the batch never settled, and the parent parked with nothing
      // able to wake it. Recording is what is idempotent; the check below runs
      // either way, and is itself guarded on `settled_at` and `notified`.
      if (state !== "settled" && state !== "failed-create") {
        const canceled = args.ok === false && args.error?.name === CANCEL_ERROR.name;
        this.#recordBatchOutcome(Number(row.ordinal), "settled", {
          ok: args.ok,
          outputJson: args.outputJson,
          error: args.error,
          canceled,
          dataRole: args.dataRole,
        });
      }
      await this.#settleBatchIfDone(args.chain);
      await this.#armBatchAlarm();
    }

    /** Record a batch of member terminal outcomes in one transaction, one settle check, and one alarm check. */
    async settleBatchMembers(args: {
      env: string;
      batchId: BatchId;
      members: Array<{
        runId: RunId;
        ok: boolean;
        outputJson?: string;
        error?: { name: string; message: string };
        dataRole?: Role;
      }>;
      chain?: number;
    }): Promise<void> {
      if (!this.#hasStorage("batch")) return;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "settleBatchMembers");
      this.#tx(() => {
        for (const m of args.members) {
          const row = this.#sql
            .exec(`SELECT ordinal, state FROM batch_member WHERE run_id = ?`, m.runId)
            .toArray()[0] as Record<string, unknown> | undefined;
          if (row === undefined) continue;
          const state = String(row.state) as BatchMemberState;
          if (state !== "settled" && state !== "failed-create") {
            const canceled = m.ok === false && m.error?.name === CANCEL_ERROR.name;
            this.#recordBatchOutcomeInTx(Number(row.ordinal), "settled", {
              ok: m.ok,
              outputJson: m.outputJson,
              error: m.error,
              canceled,
              dataRole: m.dataRole,
            });
          }
        }
      });
      await this.#settleBatchIfDone(args.chain);
      await this.#armBatchAlarm();
    }

    /**
     * Unwind a batch whose parent was canceled. See `#cancelOpenBatches` on the
     * run side for the semantics this implements: seal, cancel what has not
     * started, cancel what is running, keep what already finished, and settle
     * the batch either way so nothing is left dangling.
     */
    async cancelBatch(args: { env: string; batchId: BatchId }): Promise<void> {
      this.#ensure();
      if (!this.#named()) return;
      this.#adopt({ env: args.env, role: "batch", key: args.batchId });
      this.#assertRole("batch", "cancelBatch");
      const meta = this.#batchRow();
      if (meta === undefined) return;
      // A batch already unwinding needs no second flag write, but it does need
      // an alarm: the flag is the guard on this method, so if the unwind below
      // threw after the flag landed, a bare return on the retry would leave a
      // canceling batch with nothing armed to sweep it. Re-arming is idempotent
      // and, unlike re-running the sweep, does not spend the sweep budget.
      if (meta.canceling) {
        await this.#armBatchAlarm();
        return;
      }
      const now = this.#now();
      // Sealing an unsealed batch fixes its total at what was streamed in, so
      // a cancellation that lands mid-stream still has a denominator.
      this.#sql.exec(
        `UPDATE batch_meta SET canceling = 1, sealed = 1,
           total = COALESCE(total, appended), updated_at = ?`,
        now
      );
      // A cancellation is a status change, so the directory hears about it now
      // rather than only when the unwind finishes.
      await this.#publishBatch();
      await this.#batchAlarm();
    }

    /** One drain tick: create, or unwind, then settle and re-arm. */
    async #batchAlarm(): Promise<void> {
      this.#assertRole("batch", "batchAlarm");
      // Retention runs ahead of everything else: past the period there is
      // nothing left to drain and the storage goes.
      if (await this.#maybePruneBatch()) return;
      const meta = this.#batchRow();
      // An unsealed batch creates nothing. A caller that streamed members and
      // then failed before sealing leaves an object holding rows and no runs,
      // which is exactly what a partly written batch should cost.
      if (meta === undefined || !meta.sealed) return;
      if (meta.canceling) await this.#drainBatchCancel();
      else {
        if (!this.#batchCreating) await this.#drainBatchCreate();
        // Only once the create march is done, which the pass checks for itself.
        await this.#reconcileBatchMembers();
      }
      await this.#settleBatchIfDone(0, true);
      await this.#armBatchAlarm();
    }

    /**
     * Ask a bounded slice of outstanding members whether their runs have
     * already finished, and settle the ones that have.
     *
     * A member reports its own outcome, once, on its run's terminal duty list.
     * That is the fast path and it is the only path, which makes it a single
     * point of failure for the whole batch: the report dies with a killed
     * process, the run is terminal on disk with nothing left that will ever
     * touch it again (a completed child is read by nobody), and the batch waits
     * on a message that no longer exists. The parent parked on the batch waits
     * with it. Everything about that state is recoverable, because the answer
     * is sitting in the member run's own storage: this pass goes and reads it.
     *
     * Bounded on purpose. One slice per pass from a persisted cursor, so a batch
     * of any size costs the same tick, and the cursor wraps at the end of a
     * sweep so nothing outside the first slice is stranded. A pass that settles
     * nothing backs the cadence off toward five minutes; a pass that settles
     * something resets it, because a batch that just found one lost member is
     * likely to have more.
     */
    async #reconcileBatchMembers(): Promise<void> {
      const meta = this.#batchRow();
      if (meta === undefined || !meta.sealed || meta.canceling) return;
      if (meta.total === undefined || meta.settled >= meta.total) return;
      // While members are still being placed, the create loop owns the alarm and
      // is already marching. Reconciling underneath it would read members that
      // have not been given a run yet.
      const pendingCreate = Number(
        this.#sql
          .exec(`SELECT COUNT(*) AS n FROM batch_member WHERE state = 'pending-create'`)
          .toArray()[0]!.n
      );
      if (pendingCreate > 0) return;

      // Self-throttle, the way the schedule watchdog does. `#batchAlarm` runs
      // this after every drain tick, and the create march ticks as fast as it
      // can place members, so without a deadline of its own a large batch would
      // open every outstanding member run once per create tick: a ten thousand
      // member batch would spend a hundred create ticks making ten thousand
      // extra calls to ask children that only just started how they are doing.
      // On a tick that is not due this costs one key read.
      const armNext = (attempts: number): void =>
        this.#setMeta(
          "batch_reconcile_at",
          String(Date.now() + batchReconcileBackoff(batchReconcileMs, attempts))
        );
      const deadline = this.#meta("batch_reconcile_at");
      if (deadline === undefined) {
        // First tick with every member placed. Nothing can be late yet, so this
        // one only starts the clock.
        armNext(0);
        return;
      }
      if (Date.now() < Number(deadline)) return;

      const who = this.#who();
      const slice = this.#sql
        .exec(
          `SELECT ordinal, run_id FROM batch_member
             WHERE state = 'created' AND run_id IS NOT NULL AND ordinal >= ?
             ORDER BY ordinal ASC LIMIT ?`,
          meta.reconcileCursor,
          BATCH_RECONCILE_CHUNK
        )
        .toArray()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          return { ordinal: Number(r.ordinal), runId: String(r.run_id) as RunId };
        });

      let reclaimed = 0;
      for (const member of slice) {
        let snapshot: RunSnapshot;
        try {
          snapshot = await retryDOCall(() => {
            const stub = this.#stubFor(runDOName(who.env, member.runId)) as RunCancelStubApi;
            return stub.getState();
          });
        } catch (err) {
          // A member that cannot be read this pass is read the next one. It is
          // still `created`, so the cursor leaves it in the sweep.
          console.error(
            `[runmill] batch ${meta.batchId}: reconcile of ${member.runId} could not read the run`,
            err
          );
          continue;
        }
        if (!isTerminalStatus(snapshot.status)) continue;
        // Re-read the member across the await above. The child's own report can
        // land while this pass is reading its run, and `#recordBatchOutcome`
        // bumps the counter whether or not its guarded member write matches, so
        // recording a member that settled in the meantime would count it twice.
        const state = this.#sql
          .exec(`SELECT state FROM batch_member WHERE ordinal = ?`, member.ordinal)
          .toArray()[0] as { state: string } | undefined;
        if (state === undefined || state.state !== "created") continue;
        console.warn(
          `[runmill] batch ${meta.batchId}: member ${member.runId} was already ` +
            `${snapshot.status} and had not reported; settling it from its own run`
        );
        this.#recordBatchOutcome(member.ordinal, "settled", {
          ok: snapshot.status === "completed",
          outputJson: snapshot.status === "completed" ? snapshot.output : undefined,
          error: snapshot.error
            ? { name: snapshot.error.name, message: snapshot.error.message }
            : undefined,
          canceled: snapshot.status === "canceled",
          // The member's stamp, as its own report would have carried it.
          ...(isRole(snapshot.dataRole) ? { dataRole: snapshot.dataRole } : {}),
        });
        reclaimed += 1;
      }

      // A short slice means the sweep reached the end of the outstanding
      // members, so the next pass starts over rather than running off the end.
      const nextCursor =
        slice.length < BATCH_RECONCILE_CHUNK ? 0 : slice[slice.length - 1]!.ordinal + 1;
      const nextAttempts = reclaimed > 0 ? 0 : meta.reconcileAttempts + 1;
      this.#sql.exec(
        `UPDATE batch_meta SET reconcile_cursor = ?, reconcile_attempts = ?, updated_at = ?`,
        nextCursor,
        nextAttempts,
        this.#now()
      );
      armNext(nextAttempts);
      // Reclaiming a member can be what completes the batch, and the notify that
      // follows must not inherit the state of an earlier round. That used to
      // mean a spent budget: a parent that answered "no" eight times latched
      // `notified` and was never asked again. The ladder has no budget now, so
      // what is inherited is its position, and a batch resuming at the ten
      // minute ceiling would make a parent that is finally ready wait out a
      // delay earned by a round that is over. If this pass is what finishes the
      // batch, the wake it owes starts from the first rung. Guarded on the batch
      // not having settled yet, so a batch that already delivered its wake is
      // never asked to deliver a second one.
      if (reclaimed > 0 && meta.settledAt === undefined && meta.parentToken !== undefined) {
        this.#sql.exec(
          `UPDATE batch_meta SET notified = 0, notify_attempts = 0, updated_at = ?`,
          this.#now()
        );
      }
    }

    /**
     * Enqueue the next slice of pending members. Members are grouped by target
     * queue shard the way a spawn is, and a member whose enqueue fails
     * permanently records a failed outcome instead of stalling its siblings.
     */
    async #drainBatchCreate(): Promise<void> {
      const meta = this.#batchRow()!;
      const rows = this.#sql
        .exec(
          `SELECT ordinal, task_id, payload, options, run_id FROM batch_member
             WHERE state = 'pending-create' ORDER BY ordinal ASC LIMIT ?`,
          batchCreateChunk
        )
        .toArray()
        .map((raw) => raw as Record<string, unknown>);
      if (rows.length === 0) return;
      const who = this.#who();
      const now = this.#now();

      interface Pending {
        ordinal: number;
        taskId: string;
        payload: string;
        options?: BatchMemberOptions;
        runId: RunId;
      }
      const byShard = new Map<string, Pending[]>();
      this.#tx(() => {
        for (const raw of rows) {
          const ordinal = Number(raw.ordinal);
          const taskId = String(raw.task_id);
          const task = registry[taskId];
          if (!task) {
            // A task the deploy does not register can never run. Recording the
            // member as failed keeps the batch moving and tells the caller which
            // position could not start.
            this.#recordBatchOutcomeInTx(ordinal, "failed-create", {
              ok: false,
              error: {
                name: "EngineError",
                message: `batch member ${ordinal}: unknown task "${taskId}"`,
              },
            });
            continue;
          }
          // The run id is written before the enqueue, so a tick that is retried
          // after a reset re-enqueues the same run rather than creating a second
          // one. The queue's own dedup key makes the repeat a no-op.
          const runId = (nullableText(raw.run_id) as RunId | undefined) ?? newRunId();
          this.#sql.exec(`UPDATE batch_member SET run_id = ? WHERE ordinal = ?`, runId, ordinal);
          const queue = task.queue ?? taskId;
          const shardKey = queueShardKey(queue, shardIndexFor(childIdemKey(runId), shardsOf(queue)));
          let group = byShard.get(shardKey);
          if (!group) byShard.set(shardKey, (group = []));
          group.push({
            ordinal,
            taskId,
            payload: String(raw.payload),
            options: raw.options === null ? undefined : (JSON.parse(String(raw.options)) as BatchMemberOptions),
            runId,
          });
        }
      });

      await Promise.all(
        [...byShard].map(async ([shardKey, group]) => {
          try {
            await retryDOCall(() => {
              const stub = this.#stubFor(queueDOName(who.env, shardKey)) as {
                enqueueMany(args: Record<string, unknown>): Promise<unknown>;
              };
              return stub.enqueueMany({
                env: who.env,
                queue: shardKey,
                items: group.map((member) => ({
                  taskId: member.taskId,
                  payload: member.payload,
                  runId: member.runId,
                  idempotencyKey: childIdemKey(member.runId),
                  tags: member.options?.tags,
                  delay: member.options?.delay,
                  priority: member.options?.priority,
                  concurrencyKey: member.options?.concurrencyKey,
                  ...(member.options?.initiator === undefined ? {} : { initiator: member.options.initiator }),
                  parentRunId: meta.parentRunId,
                  rootRunId: meta.rootRunId,
                  // Repoints the child's terminal notification at this object
                  // instead of the run that made the batch call.
                  batchId: meta.batchId,
                  waited: meta.parentToken !== undefined,
                  recordOnParent: member.ordinal < BATCH_CHILD_RECORD_CAP,
                })),
              });
            });
            this.#markBatchGroupCreated(
              group.map((member) => member.ordinal),
              now
            );
          } catch (err) {
            console.error(`[runmill] batch ${meta.batchId}: enqueue to ${shardKey} failed`, err);
            await this.#retryOrFailBatchGroup(who.env, shardKey, group, err, now);
          }
        })
      );
    }

    /**
     * Move a group of members out of `pending-create` and count what moved.
     *
     * One transaction, same coupling as a member settle: the state moves are
     * guarded on `pending-create`, and the counter add is the number of them
     * that actually matched. If the add threw after the moves landed, the
     * retried tick would no longer see those members as pending, so `created`
     * would stay short of the group forever. It is a progress number rather
     * than a completion test, but a batch that reports fewer children created
     * than it created is the same class of permanent lie, and it costs nothing
     * to close.
     *
     * The counter is recounted from the members rather than incremented, which
     * is what makes the enqueue retry safe. A retry re-enqueues idempotently,
     * so the same member can reach this line twice, and a child fast enough to
     * settle before the line runs never passes through `created` at all. An
     * increment gets both of those wrong in opposite directions. A recount is
     * right whatever order things happened in, and it costs one indexed
     * aggregate.
     */
    #markBatchGroupCreated(ordinals: readonly number[], now: number): void {
      this.#tx(() => {
        for (const ordinal of ordinals) {
          // A child fast enough to settle before this line keeps its outcome:
          // only a member still waiting to be created moves on.
          this.#sql.exec(
            `UPDATE batch_member SET state = 'created', updated_at = ?
               WHERE ordinal = ? AND state = 'pending-create'`,
            now,
            ordinal
          );
        }
        if (this.#coupledWriteFault("batch-create", ordinals.length)) {
          this.#sql.exec(
            `UPDATE batch_meta SET created = ?, updated_at = ?`,
            this.#createdBatchMembers(),
            now
          );
        }
      });
    }

    /**
     * Decide what a failed enqueue costs the members it carried.
     *
     * The old answer was to record `failed-create` on the spot, and it was
     * wrong in the one case that matters. `enqueueMany` can land and lose its
     * response, and then the batch is recording "this member never started"
     * about a member that is at that moment a live run. Nothing reconciles the
     * two afterwards: the child's own settle is refused because the member is
     * already terminal, so the batch reports a failure that never happened and
     * the run count and the batch count disagree for good.
     *
     * So a throw buys a retry, not a verdict. The member stays
     * `pending-create`, its attempt count goes up, and the next drain tick
     * re-enqueues it. The re-enqueue is idempotent per run id, so it is free
     * when the first one landed, and if the first one landed the child settles
     * the member itself and this loop never sees it again.
     *
     * A verdict is only reached once the budget is spent, and even then it is
     * checked rather than assumed: the queue shard is asked whether it ever
     * admitted the run, and the run object is asked whether it exists. Only a
     * member both of them disown is recorded as one that could not start.
     */
    async #retryOrFailBatchGroup(
      env: string,
      shardKey: string,
      group: readonly { ordinal: number; runId: RunId }[],
      err: unknown,
      now: number
    ): Promise<void> {
      const message = err instanceof Error ? err.message : String(err);
      const spent = new Map<number, number>();
      this.#tx(() => {
        for (const member of group) {
          this.#sql.exec(
            `UPDATE batch_member SET create_attempts = create_attempts + 1, updated_at = ?
               WHERE ordinal = ? AND state = 'pending-create'`,
            now,
            member.ordinal
          );
          const row = this.#sql
            .exec(
              `SELECT create_attempts AS a FROM batch_member
                 WHERE ordinal = ? AND state = 'pending-create'`,
              member.ordinal
            )
            .toArray()[0] as { a: number } | undefined;
          // A member the child already settled is gone from the pending set and
          // owes nothing here.
          if (row !== undefined) spent.set(member.ordinal, Number(row.a));
        }
      });

      const exhausted = group.filter(
        (member) => (spent.get(member.ordinal) ?? 0) >= BATCH_CREATE_ATTEMPTS
      );
      if (exhausted.length === 0) return;

      // Ask the queue shard which of these it ever admitted. A live item and the
      // `child:<runId>` idempotency record both count, so a run that reached the
      // queue at all answers yes.
      let admitted: Set<RunId>;
      try {
        const found = await retryDOCall(() => {
          const stub = this.#stubFor(queueDOName(env, shardKey)) as {
            queueAdmitted(args: { env: string; queue: string; runIds: RunId[] }): Promise<RunId[]>;
          };
          return stub.queueAdmitted({
            env,
            queue: shardKey,
            runIds: exhausted.map((member) => member.runId),
          });
        });
        admitted = new Set(found);
      } catch (probeErr) {
        // The shard cannot answer either. Fall through to the run objects,
        // which is the other half of the same question.
        console.error(`[runmill] batch create probe of ${shardKey} failed`, probeErr);
        admitted = new Set();
      }

      const created: number[] = [];
      for (const member of exhausted) {
        if (admitted.has(member.runId)) {
          created.push(member.ordinal);
          continue;
        }
        // A run that was admitted and has since finished leaves neither a queue
        // item nor an idempotency record, but it does leave an object. Asking it
        // covers the window between a child finishing and its settle landing.
        let exists = false;
        try {
          await retryDOCall(() => {
            const stub = this.#stubFor(runDOName(env, member.runId)) as RunCancelStubApi;
            return stub.getState();
          });
          exists = true;
        } catch {
          // A run object with no state was never created, which is the answer.
        }
        if (exists) created.push(member.ordinal);
        else {
          this.#recordBatchOutcome(member.ordinal, "failed-create", {
            ok: false,
            error: {
              name: "EngineError",
              message: `batch member could not start after ${BATCH_CREATE_ATTEMPTS} attempts: ${message}`,
            },
          });
        }
      }
      if (created.length > 0) this.#markBatchGroupCreated(created, now);
    }

    /**
     * One sweep of a canceled batch. Members that never started are canceled
     * here; members already running are canceled through the ordinary run path
     * and report back the way any other member does.
     */
    async #drainBatchCancel(): Promise<void> {
      const meta = this.#batchRow()!;
      const who = this.#who();
      const pending = this.#sql
        .exec(
          `SELECT ordinal FROM batch_member WHERE state = 'pending-create' ORDER BY ordinal ASC LIMIT ?`,
          batchCreateChunk
        )
        .toArray()
        .map((raw) => Number((raw as Record<string, unknown>).ordinal));
      for (const ordinal of pending) {
        this.#recordBatchOutcome(ordinal, "settled", {
          ok: false,
          error: CANCEL_ERROR,
          canceled: true,
        });
      }
      const created = this.#sql
        .exec(
          `SELECT run_id FROM batch_member WHERE state = 'created' AND run_id IS NOT NULL
             ORDER BY ordinal ASC LIMIT ?`,
          batchCreateChunk
        )
        .toArray()
        .map((raw) => String((raw as Record<string, unknown>).run_id) as RunId);
      for (const runId of created) {
        try {
          await retryDOCall(() => {
            const stub = this.#stubFor(runDOName(who.env, runId)) as RunCancelStubApi;
            return stub.cancel();
          });
        } catch (err) {
          console.error(`[runmill] batch ${meta.batchId}: cancel of ${runId} failed`, err);
        }
      }
      const sweeps = meta.cancelSweeps + 1;
      this.#sql.exec(`UPDATE batch_meta SET cancel_sweeps = ?, updated_at = ?`, sweeps, this.#now());
      if (sweeps < BATCH_CANCEL_SWEEPS) return;
      // A member whose child never reported back must not hold the batch open
      // forever. After the sweep budget, whatever is left is recorded as
      // canceled so the batch settles and the parent is released.
      for (const raw of this.#sql
        .exec(`SELECT ordinal FROM batch_member WHERE state NOT IN ('settled', 'failed-create')`)
        .toArray()) {
        this.#recordBatchOutcome(Number((raw as Record<string, unknown>).ordinal), "settled", {
          ok: false,
          error: CANCEL_ERROR,
          canceled: true,
        });
      }
    }

    /**
     * Complete the parent's single waitpoint once every member has settled.
     * The payload is the summary, never the outcomes: those are paged off this
     * object, because a batch has no size limit and a settled batch never
     * changes.
     */
    async #settleBatchIfDone(chain = 0, forceRepair = false): Promise<void> {
      // Verify counters against `batch_member` once per instance wake, on
      // alarm ticks (`forceRepair`), or when the batch appears done — avoiding
      // O(N^2) full-table `COUNT(*)` scans on every member settlement.
      let meta = this.#batchRow();
      if (meta === undefined || !meta.sealed || meta.total === undefined) return;
      if (!this.#batchCountsChecked || forceRepair || meta.settled >= meta.total) {
        this.#repairBatchCounters();
        this.#batchCountsChecked = true;
        meta = this.#batchRow();
        if (meta === undefined || !meta.sealed || meta.total === undefined) return;
      }
      if (meta.settled < meta.total) return;
      const now = this.#now();
      let needPublish = false;
      if (meta.settledAt === undefined) {
        this.#tx(() => {
          this.#sql.exec(`UPDATE batch_meta SET settled_at = ?, updated_at = ?`, now, now);
          if (meta!.parentToken === undefined || meta!.parentRunId === undefined) {
            this.#sql.exec(`UPDATE batch_meta SET notified = 1, updated_at = ?`, now);
          }
          this.#armBatchPrune();
        });
        needPublish = true;
      }
      if (meta.notified) {
        if (needPublish) await this.#publishBatch();
        return;
      }
      if (meta.parentToken === undefined || meta.parentRunId === undefined) {
        this.#sql.exec(`UPDATE batch_meta SET notified = 1, updated_at = ?`, now);
        if (needPublish) await this.#publishBatch();
        return;
      }
      const parentEnv = meta.parentEnv ?? this.#who().env;
      const totals = {
        batchId: meta.batchId,
        total: meta.total,
        succeeded: meta.succeeded,
        failed: meta.failed,
        canceled: meta.canceled,
      };
      let delivered = false;
      const notifyParent = async () => {
        try {
          delivered = await retryDOCall(() => {
            const stub = this.#stubFor(runDOName(parentEnv, meta!.parentRunId!)) as RunStubApi;
            return stub.completeWaitpoint(meta!.parentToken!, superjson.stringify(totals), {
              keepIfEarly: true,
              chain: chain + 1,
            });
          });
        } catch (err) {
          console.error(`[runmill] batch ${meta!.batchId}: parent wake failed`, err);
        }
      };
      if (needPublish) {
        await Promise.all([this.#publishBatch(), notifyParent()]);
      } else {
        await notifyParent();
      }
      if (delivered) {
        this.#sql.exec(`UPDATE batch_meta SET notified = 1, updated_at = ?`, now);
        return;
      }
      // The wake did not land. That covers three different situations and the
      // attempt count tells them apart in none of them: the parent has not
      // created its waitpoint entry yet, the parent is terminal and there is
      // nothing to wake, or the push itself never reached the parent. Only the
      // parent can say which, so the batch asks it rather than counting.
      const attempts = meta.notifyAttempts + 1;
      this.#sql.exec(
        `UPDATE batch_meta SET notify_attempts = ?, updated_at = ?`,
        attempts,
        now
      );
      let parentFinished = false;
      try {
        const snapshot = await retryDOCall(() => {
          const stub = this.#stubFor(runDOName(parentEnv, meta.parentRunId!)) as RunCancelStubApi;
          return stub.getState();
        });
        parentFinished = isTerminalStatus(snapshot.status);
      } catch (err) {
        // A parent whose object holds no state at all is gone rather than late.
        // Retention vacuumed it, or the id was never started: either way
        // nothing will ever park on this token again, so the wake is owed to
        // nobody and the batch is as finished as it would be against a terminal
        // parent. Every other throw is a transport failure, which says nothing
        // about the parent, so the ladder keeps climbing instead of latching on
        // the strength of a call that never arrived.
        parentFinished = isMissingRunError(err);
      }
      if (parentFinished) {
        this.#sql.exec(`UPDATE batch_meta SET notified = 1, updated_at = ?`, now);
      }
    }

    /**
     * Wake this batch again if it still has members to create, a cancellation
     * to finish, or a parent that has not accepted its completion yet. With
     * none of those left the only wake still owed is the retention sweep, so
     * the alarm lands on that instead of being dropped.
     */
    async #armBatchAlarm(): Promise<void> {
      const meta = this.#batchRow();
      if (meta === undefined || !meta.sealed) return;
      const hasPending =
        this.#sql
          .exec(`SELECT 1 FROM batch_member WHERE state = 'pending-create' LIMIT 1`)
          .toArray().length > 0;
      const outstanding = (meta.total ?? 0) - meta.settled;
      let at: number | undefined;
      let keepEarlier = false;
      if (meta.canceling && (hasPending || outstanding > 0)) {
        at = Date.now() + scaledMs(BATCH_CANCEL_SWEEP_MS);
      } else if (hasPending) {
        // A member that has never failed an enqueue is created on the next
        // tick, so the batch keeps its fast march through the pending set. One
        // that is being retried waits: the retry exists because a queue shard
        // just refused a call, and hammering it every millisecond turns a
        // transient refusal into a hot loop for as long as it lasts.
        const attempts = Number(
          this.#sql
            .exec(
              `SELECT COALESCE(MAX(create_attempts), 0) AS a FROM batch_member
                 WHERE state = 'pending-create'`
            )
            .toArray()[0]!.a
        );
        at = Date.now() + (attempts > 0 ? batchCreateBackoff(attempts) : 1);
      } else if (outstanding <= 0 && !meta.notified) {
        at = Math.max(
          Date.now() + 1,
          Math.min(
            Date.now() + batchNotifyBackoff(meta.notifyAttempts, batchNotifyCeilMs),
            this.#batchPruneAt() ?? Number.POSITIVE_INFINITY
          )
        );
      } else if (outstanding > 0) {
        const deadline = this.#meta("batch_reconcile_at");
        at =
          deadline === undefined
            ? Date.now() + batchReconcileBackoff(batchReconcileMs, meta.reconcileAttempts)
            : Math.max(Number(deadline), Date.now() + 1);
        keepEarlier = true;
      } else {
        at = this.#batchPruneAt();
      }
      if (at !== undefined) {
        if (keepEarlier) await this.#armAlarmAt(at);
        else await this.#setAlarm(at);
      }
    }

    /**
     * Start the retention clock on a settled batch. Retention uses wall time,
     * like a run's, so advancing a test clock cannot delete a batch in the
     * middle of an assertion. A canceled batch expires on the same period: like
     * a canceled run it takes the completed-run TTL.
     */
    #armBatchPrune(): void {
      if (this.#meta("batch_prune_at") !== undefined) return;
      this.#setMeta("batch_prune_at", String(Date.now() + retention.completedMs));
    }

    /** When this batch's storage is due to go, if the batch has settled. */
    #batchPruneAt(): number | undefined {
      const raw = this.#meta("batch_prune_at");
      if (raw === undefined) return undefined;
      const at = Number(raw);
      return Number.isFinite(at) ? at : undefined;
    }

    /**
     * Delete a settled batch's storage once its retention period is up, the way
     * a terminal run vacuums itself.
     *
     * Nothing is archived and nothing is unwound: every member run owns its own
     * retention, the parent was woken long ago, and the batch's headline already
     * sits in the environment's directory. That row is what survives, so a
     * pruned batch still lists and still opens; what is gone is the member
     * outcomes, which is exactly what the period was about.
     */
    async #maybePruneBatch(): Promise<boolean> {
      const at = this.#batchPruneAt();
      if (at === undefined) return false;
      if (Date.now() < at) return false;
      await this.#clearStorage();
      return true;
    }

    /**
     * Send this batch's headline to the environment's directory. Written at the
     * seal, at a cancellation, and once every member has settled, rather than on
     * every drain tick, so a batch creating ten thousand children does not keep
     * the hub awake; live counters come from this object, which is what a detail
     * view reads anyway. Failures are swallowed, like every other directory
     * write: a directory that is down costs a listing row and never a run.
     */
    async #publishBatch(): Promise<void> {
      const meta = this.#batchRow();
      if (meta === undefined) return;
      const env = this.#who().env;
      const row = batchDirectoryRow(this.#batchProgress());
      try {
        await retryDOCall(() => {
          const dir = this.#stubFor(batchDirDOName(env)) as BatchDirectoryStubApi;
          return dir.registerBatch({ env, row });
        });
      } catch (err) {
        console.error(`[runmill] batch directory write "${meta.batchId}" failed`, err);
      }
    }

    /** Create the batch row on the first call that touches this object. */
    #ensureBatchRow(batchId: BatchId, now: number): void {
      this.#sql.exec(
        `INSERT OR IGNORE INTO batch_meta (batch_id, created_at, updated_at) VALUES (?, ?, ?)`,
        batchId,
        now,
        now
      );
    }

    #batchMemberCount(): number {
      return Number(this.#sql.exec(`SELECT COUNT(*) AS n FROM batch_member`).toArray()[0]!.n);
    }

    /**
     * Members whose child run was actually created, which is what `created`
     * counts.
     *
     * A run id is written to the member row before the enqueue, so it is the
     * mark of a member the batch tried to start. Pairing it with the state
     * excludes the two kinds of member that carry no run: one still waiting to
     * be created, and one a cancellation settled before the create loop ever
     * reached it.
     */
    #createdBatchMembers(): number {
      return Number(
        this.#sql
          .exec(
            `SELECT COUNT(*) AS n FROM batch_member
               WHERE state IN ('created', 'settled') AND run_id IS NOT NULL`
          )
          .toArray()[0]!.n
      );
    }

    /** Members that have reached a terminal state, which is what `settled` counts. */
    #settledBatchMembers(): number {
      return Number(
        this.#sql
          .exec(
            `SELECT COUNT(*) AS n FROM batch_member WHERE state IN ('settled', 'failed-create')`
          )
          .toArray()[0]!.n
      );
    }

    /**
     * Recount a batch from its members and repair the meta row when the two
     * disagree. The members are the record of what happened; `settled` and the
     * three outcome columns are a cache of them, and completion is decided from
     * that cache, so it must never be the only copy.
     *
     * `settled` counts a member in either terminal state, `settled` (a child
     * that reported back) or `failed-create` (a member that could never start,
     * which counts toward the total the same way, because the batch would
     * otherwise never reach it). The check is that one indexed count, covered
     * by `batch_member_state`, so the common case where nothing drifted costs a
     * single aggregate however large the batch is.
     *
     * The outcome split is only recomputed when that count already disagreed.
     * `succeeded` is `ok = 1`; the rest split on whether the recorded error is
     * the cancellation error, which is the same predicate the write path uses
     * and cannot be read out of an index, so it is paid only on the repair.
     *
     * Returns true when it changed anything, so callers can republish.
     */
    #repairBatchCounters(): boolean {
      const meta = this.#batchRow();
      if (meta === undefined) return false;
      const settled = this.#settledBatchMembers();
      // `created` rides the same repair. Its own write can be lost the way the
      // settle bump can, and once the last member is created nothing revisits
      // the create loop, so a lost write there would otherwise stand for good.
      const created = this.#createdBatchMembers();
      if (settled === meta.settled && created === meta.created) return false;
      if (created !== meta.created) {
        this.#sql.exec(
          `UPDATE batch_meta SET created = ?, updated_at = ?`,
          created,
          this.#now()
        );
      }
      if (settled === meta.settled) return true;
      let succeeded = 0;
      let canceled = 0;
      let failed = 0;
      for (const raw of this.#sql
        .exec(
          `SELECT ok, error FROM batch_member WHERE state IN ('settled', 'failed-create')`
        )
        .toArray()) {
        const row = raw as Record<string, unknown>;
        if (row.ok) {
          succeeded++;
          continue;
        }
        const text = nullableText(row.error);
        const name =
          text === undefined
            ? undefined
            : (JSON.parse(text) as { name?: string }).name;
        if (name === CANCEL_ERROR.name) canceled++;
        else failed++;
      }
      console.warn(
        `[runmill] batch ${meta.batchId}: counter drift repaired; ` +
          `settled ${meta.settled}->${settled}, succeeded ${meta.succeeded}->${succeeded}, ` +
          `failed ${meta.failed}->${failed}, canceled ${meta.canceled}->${canceled}`
      );
      this.#sql.exec(
        `UPDATE batch_meta SET settled = ?, succeeded = ?, failed = ?, canceled = ?, updated_at = ?`,
        settled,
        succeeded,
        failed,
        canceled,
        this.#now()
      );
      return true;
    }

    /**
     * Write one member's outcome and move the batch counters with it. The
     * counter updates are relative, so a settle that interleaves with a drain
     * tick composes instead of overwriting.
     *
     * The two statements are one transaction, and this is the site where that
     * matters most in the whole engine. Completion is decided by `settled`
     * reaching `total`, and a batch that is waiting on children arms no alarm,
     * so nothing ever revisits it on its own. The member write is guarded on
     * `state NOT IN ('settled', 'failed-create')`, so if it landed and the
     * counter bump then threw, the guard would refuse the bump forever: the
     * final child would be recorded settled, `settled` would stay one short of
     * `total`, and the parent run would park with nobody left to wake it. Wake
     * once becomes wake never. A throw inside `transactionSync` rolls the
     * member write back with the bump, which leaves the member unsettled and
     * therefore still reachable by the caller's retry.
     */
    #recordBatchOutcomeInTx(
      ordinal: number,
      state: "settled" | "failed-create",
      outcome: {
        ok: boolean;
        outputJson?: string;
        error?: { name: string; message: string };
        canceled?: boolean;
        dataRole?: Role;
      }
    ): void {
      const now = this.#now();
      const column = outcome.ok ? "succeeded" : outcome.canceled ? "canceled" : "failed";
      // The member's stamp rides on the same write, in the member's options:
      // they are read only to create its run, which is done by now.
      const stamp = isRole(outcome.dataRole) ? outcome.dataRole : null;
      this.#sql.exec(
        `UPDATE batch_member SET state = ?, ok = ?, output = ?, error = ?, updated_at = ?,
             options = CASE WHEN ? IS NULL THEN options ELSE json_set(COALESCE(options, '{}'), '$.dataRole', ?) END
           WHERE ordinal = ? AND state NOT IN ('settled', 'failed-create')`,
        state,
        outcome.ok ? 1 : 0,
        outcome.outputJson ?? null,
        outcome.error ? JSON.stringify(outcome.error) : null,
        now,
        stamp,
        stamp,
        ordinal
      );
      if (this.#coupledWriteFault("batch-outcome", ordinal)) {
        this.#sql.exec(
          `UPDATE batch_meta SET settled = settled + 1, ${column} = ${column} + 1, updated_at = ?`,
          now
        );
      }
    }

    #recordBatchOutcome(
      ordinal: number,
      state: "settled" | "failed-create",
      outcome: {
        ok: boolean;
        outputJson?: string;
        error?: { name: string; message: string };
        canceled?: boolean;
        dataRole?: Role;
      }
    ): void {
      this.#tx(() => this.#recordBatchOutcomeInTx(ordinal, state, outcome));
    }

    #batchRow(): BatchMetaRow | undefined {
      const raw = this.#sql.exec(`SELECT * FROM batch_meta LIMIT 1`).toArray()[0] as
        | Record<string, unknown>
        | undefined;
      if (raw === undefined) return undefined;
      return {
        batchId: String(raw.batch_id) as BatchId,
        parentRunId: nullableText(raw.parent_run_id) as RunId | undefined,
        parentEnv: nullableText(raw.parent_env),
        parentToken: nullableText(raw.parent_token),
        rootRunId: nullableText(raw.root_run_id) as RunId | undefined,
        sealed: !!raw.sealed,
        total: raw.total === null ? undefined : Number(raw.total),
        appended: Number(raw.appended),
        created: Number(raw.created),
        settled: Number(raw.settled),
        succeeded: Number(raw.succeeded),
        failed: Number(raw.failed),
        canceled: Number(raw.canceled),
        canceling: !!raw.canceling,
        notified: !!raw.notified,
        notifyAttempts: Number(raw.notify_attempts),
        cancelSweeps: Number(raw.cancel_sweeps),
        reconcileAttempts: Number(raw.reconcile_attempts),
        reconcileCursor: Number(raw.reconcile_cursor),
        createdAt: Number(raw.created_at),
        updatedAt: Number(raw.updated_at),
        settledAt: raw.settled_at === null ? undefined : Number(raw.settled_at),
      };
    }

    #batchProgress(): BatchProgress {
      const meta = this.#batchRow()!;
      const tasks = this.#sql
        .exec(
          `SELECT DISTINCT task_id FROM batch_member ORDER BY task_id ASC LIMIT ?`,
          BATCH_TASK_SAMPLE + 1
        )
        .toArray()
        .map((raw) => String((raw as Record<string, unknown>).task_id));
      return {
        batchId: meta.batchId,
        parentRunId: meta.parentRunId,
        sealed: meta.sealed,
        appended: meta.appended,
        total: meta.total,
        created: meta.created,
        settled: meta.settled,
        succeeded: meta.succeeded,
        failed: meta.failed,
        canceled: meta.canceled,
        done: meta.sealed && meta.total !== undefined && meta.settled >= meta.total,
        notified: meta.notified,
        notifyAttempts: meta.notifyAttempts,
        canceling: meta.canceling,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        settledAt: meta.settledAt,
        tasks: tasks.slice(0, BATCH_TASK_SAMPLE),
        moreTasks: tasks.length > BATCH_TASK_SAMPLE,
      };
    }

    #batchOutcomeRow(raw: Record<string, unknown>): BatchOutcomeRow {
      const error = nullableText(raw.error);
      const options = nullableText(raw.options);
      let dataRole: unknown;
      if (options !== undefined) {
        try {
          dataRole = (JSON.parse(options) as { dataRole?: unknown }).dataRole;
        } catch {
          dataRole = undefined;
        }
      }
      return {
        ordinal: Number(raw.ordinal),
        taskId: String(raw.task_id),
        runId: nullableText(raw.run_id) as RunId | undefined,
        ok: !!raw.ok,
        outputJson: nullableText(raw.output),
        error: error === undefined ? undefined : (JSON.parse(error) as { name: string; message: string }),
        ...(isRole(dataRole) ? { dataRole } : {}),
      };
    }

    // Batch directory methods
    //
    // One object per environment, `${env}:batchdir:hub`, holding one row per
    // batch. It is the tokendir pattern: entities register themselves best
    // effort, the newest rows are kept, and a listing never touches member
    // data, so listing a thousand batches costs one read of one table.
    //
    // Unlike the other two directories this one outlives what it lists. A
    // settled batch object is pruned on the retention period; its row here is
    // not, so the listing keeps the newest `BATCH_DIRECTORY_CAP` batches as an
    // audit trail whether or not their objects still hold members.

    /** Record or update one batch's headline. */
    async registerBatch(args: { env: string; row: BatchDirectoryRow }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "batchdir", key: "hub" });
      this.#assertRole("batchdir", "registerBatch");
      const row = args.row;
      this.#sql.exec(
        `INSERT INTO batch_directory
           (batch_id, parent_run_id, status, total, created, settled,
            succeeded, failed, canceled, tasks, more_tasks,
            created_at, updated_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET
           parent_run_id = excluded.parent_run_id,
           status = excluded.status,
           total = excluded.total,
           created = excluded.created,
           settled = excluded.settled,
           succeeded = excluded.succeeded,
           failed = excluded.failed,
           canceled = excluded.canceled,
           tasks = excluded.tasks,
           more_tasks = excluded.more_tasks,
           updated_at = excluded.updated_at,
           settled_at = excluded.settled_at`,
        row.batchId,
        row.parentRunId ?? null,
        row.status,
        row.total,
        row.created,
        row.settled,
        row.succeeded,
        row.failed,
        row.canceled,
        JSON.stringify(row.tasks),
        row.moreTasks ? 1 : 0,
        row.createdAt,
        row.updatedAt,
        row.settledAt ?? null
      );
      this.#trimBatchDirectory();
    }

    /** Batches in this environment, newest first. */
    async listBatches(args: { env: string; limit?: number }): Promise<BatchDirectoryRow[]> {
      this.#ensure();
      if (!this.#named()) return [];
      this.#adopt({ env: args.env, role: "batchdir", key: "hub" });
      this.#assertRole("batchdir", "listBatches");
      return this.#sql
        .exec(
          `SELECT * FROM batch_directory ORDER BY created_at DESC, batch_id DESC LIMIT ?`,
          batchListLimit(args.limit)
        )
        .toArray()
        .map((raw) => this.#batchDirectoryRow(raw as Record<string, unknown>));
    }

    /**
     * One batch's directory row, or undefined when the directory never heard of
     * it. This is what a detail view falls back to once retention has taken the
     * batch object itself.
     */
    async getBatchRow(args: {
      env: string;
      batchId: BatchId;
    }): Promise<BatchDirectoryRow | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "batchdir", key: "hub" });
      this.#assertRole("batchdir", "getBatchRow");
      const raw = this.#sql
        .exec(`SELECT * FROM batch_directory WHERE batch_id = ?`, args.batchId)
        .toArray()[0] as Record<string, unknown> | undefined;
      return raw === undefined ? undefined : this.#batchDirectoryRow(raw);
    }

    #batchDirectoryRow(raw: Record<string, unknown>): BatchDirectoryRow {
      const tasks = nullableText(raw.tasks);
      return {
        batchId: String(raw.batch_id) as BatchId,
        parentRunId: nullableText(raw.parent_run_id) as RunId | undefined,
        status: String(raw.status) as BatchDirectoryStatus,
        total: Number(raw.total),
        created: Number(raw.created),
        settled: Number(raw.settled),
        succeeded: Number(raw.succeeded),
        failed: Number(raw.failed),
        canceled: Number(raw.canceled),
        tasks: tasks === undefined ? [] : (JSON.parse(tasks) as string[]),
        moreTasks: !!raw.more_tasks,
        createdAt: Number(raw.created_at),
        updatedAt: Number(raw.updated_at),
        settledAt: raw.settled_at === null ? undefined : Number(raw.settled_at),
      };
    }

    /**
     * Keep the newest `BATCH_DIRECTORY_CAP` rows and drop the rest. The count
     * runs first so the common case, a directory under the cap, costs one
     * aggregate rather than an ordered delete on every registration.
     */
    #trimBatchDirectory(): void {
      const rows = Number(
        this.#sql.exec(`SELECT COUNT(*) AS n FROM batch_directory`).toArray()[0]!.n
      );
      if (rows <= BATCH_DIRECTORY_CAP) return;
      this.#sql.exec(
        `DELETE FROM batch_directory WHERE batch_id IN (
           SELECT batch_id FROM batch_directory ORDER BY created_at ASC, batch_id ASC LIMIT ?
         )`,
        rows - BATCH_DIRECTORY_CAP
      );
    }

    // Bulk action methods
    //
    // One object per action, named `${env}:bulk:<bulkId>`. A bulk action is an
    // operator operation over runs that already exist, so unlike a batch it
    // creates no grouping, wakes no parent, and mints no batch id: a bulk
    // replay produces ordinary runs that record what they were replayed from.
    //
    // The object owns the whole action. A selection arrives with its run ids
    // and opens in `acting`. A filter opens in `resolving` and walks the
    // environment's index objects a bounded slice per alarm tick, writing the
    // runs it matched into `bulk_member` as a stable snapshot; when the walk
    // reaches the end of the window it stops at `awaiting-confirmation`
    // holding the true matched count and arms no alarm, because what happens
    // next is a human decision. From `acting` the drain works through the
    // members a chunk per tick, and the result of every target is a row.

    /**
     * Record a new action and start it. A selection begins acting at once; a
     * filter begins resolving. Either way this returns as soon as the record
     * exists, so the caller's request never waits on the work.
     */
    async createBulk(args: {
      env: string;
      bulkId: BulkId;
      kind: BulkKind;
      name?: string;
      /** Targets named up front. Present for a selection action. */
      runIds?: RunId[];
      /** Runs to resolve from the index. Present for a filter action. */
      filter?: BulkFilter;
    }): Promise<BulkRecord> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "createBulk");
      // Creation is idempotent: a call retried after a Durable Object reset
      // finds the action already recorded rather than resolving it twice.
      if (this.#bulkRow() !== undefined) return this.#bulkView();
      const now = this.#now();
      const selection = args.runIds !== undefined;
      const filter = selection ? undefined : (args.filter ?? {});
      // A filter with no bounds sweeps the last day, and the bounds it settled
      // on are stored, so the record always says what it actually swept. An
      // open upper bound reaches a little past now for the same reason the runs
      // list does: a run whose object is on a virtual clock ahead of ours has
      // an index row stamped in the near future.
      const until = filter === undefined ? undefined : (filter.until ?? now + BULK_CLOCK_SLACK_MS);
      const since = filter === undefined ? undefined : (filter.since ?? now - BULK_DEFAULT_WINDOW_MS);
      const bucketMs = opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
      // The record and its members are one transaction. The record is the guard
      // on this whole method: once it exists, a retried creation returns it and
      // adds nothing. A selection whose member inserts threw after the record
      // committed would therefore sit in `acting` with no members forever,
      // matching nothing, arming no alarm, and never touching a single run the
      // operator selected. Rolling both back leaves the creation retryable.
      this.#tx(() => {
        this.#sql.exec(
          `INSERT INTO bulk_meta
             (bulk_id, kind, name, source, filter, status,
              resolve_since, resolve_until, resolve_bucket, resolve_shard,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args.bulkId,
          args.kind,
          args.name ?? null,
          selection ? "selection" : "filter",
          filter === undefined ? null : JSON.stringify(filter),
          selection ? "acting" : "resolving",
          since ?? null,
          until ?? null,
          since === undefined ? null : Math.floor(since / bucketMs),
          since === undefined ? null : 0,
          now,
          now
        );
        // A selection's members exist from the start, deduplicated and in the
        // order the caller sent them, which is what makes its matched total
        // final the moment the action is created.
        if (args.runIds !== undefined) {
          this.#addBulkMembers(
            args.runIds.map((runId) => ({ runId })),
            now
          );
        }
      });
      await this.#publishBulk();
      await this.#armBulkAlarm();
      return this.#bulkView();
    }

    /** Live state of this action, or undefined when nothing ever created it. */
    async bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined> {
      this.#ensure();
      // A name nothing created holds no action. Adopting it here would build an
      // object just to report that it is empty.
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "bulkRecord");
      if (this.#bulkRow() === undefined) return undefined;
      return this.#bulkView();
    }

    /**
     * Run this action's tick now and re-arm its alarm, reporting its record.
     *
     * The same surface `kickBatch` gives a batch. An action stuck in `resolving`
     * is the case that needs it: resolving walks index shards across many ticks
     * and holds its place in a cursor, so an action that lost its alarm mid
     * resolve keeps a perfectly good cursor and nothing to advance it.
     *
     * Returns undefined for a name that never held an action.
     */
    async kickBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "kickBulk");
      if (this.#bulkRow() === undefined) return undefined;
      await this.#bulkAlarm();
      if (this.#bulkRow() === undefined) return undefined;
      return this.#bulkView();
    }

    /**
     * One page of targets in ordinal order, whatever their state. Unlike batch
     * outcomes this includes members that have not been acted on yet, because a
     * progress view wants to show what is queued as well as what is done.
     */
    async bulkMembers(args: {
      env: string;
      bulkId: BulkId;
      cursor?: number;
      limit?: number;
    }): Promise<BulkMemberPage> {
      this.#ensure();
      if (!this.#named()) return { members: [] };
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "bulkMembers");
      const limit = bulkMemberLimit(args.limit);
      const from = Math.max(0, Math.floor(args.cursor ?? 0));
      // One row past the page tells the caller whether another page exists
      // without a second query and without guessing from the row count.
      const rows = this.#sql
        .exec(
          `SELECT * FROM bulk_member WHERE ordinal >= ? ORDER BY ordinal ASC LIMIT ?`,
          from,
          limit + 1
        )
        .toArray()
        .map((raw) => this.#bulkMemberRow(raw as Record<string, unknown>));
      const page = rows.slice(0, limit);
      return { members: page, cursor: rows.length > limit ? rows[limit]!.ordinal : undefined };
    }

    /**
     * Let a filter action act on what it resolved. Confirming anything else is
     * a no-op that returns the current record, so a double click costs nothing.
     */
    async confirmBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "confirmBulk");
      const meta = this.#bulkRow();
      if (meta === undefined) return undefined;
      // Nothing outside these two states has a confirmation to give: a
      // resolving action has not finished asking, and a finished one is
      // finished.
      if (meta.status !== "awaiting-confirmation" && meta.status !== "acting") {
        return this.#bulkView();
      }
      // An action already acting needs only its alarm, which a confirm whose
      // status flip landed and whose settle or arm below then threw may have
      // left unset: the tick it wakes settles and re-arms. Nothing else is
      // done here, so a confirm cannot settle an action under a tick that has
      // calls out, nor bring forward a tick a backoff is waiting for.
      if (meta.status === "acting") {
        if ((await this.ctx.storage.getAlarm()) === null) await this.#setAlarm(Date.now() + 1);
        return this.#bulkView();
      }
      this.#sql.exec(
        `UPDATE bulk_meta SET status = 'acting', updated_at = ?`,
        this.#now()
      );
      await this.#publishBulk();
      await this.#settleBulkIfDone(); // An action that matched nothing is done.
      await this.#armBulkAlarm();
      return this.#bulkView();
    }

    /**
     * Stop an action.
     *
     * While resolving or awaiting confirmation this discards it outright:
     * nothing has been acted on, so every member it had resolved is recorded as
     * skipped for the reason `aborted` and the action finishes as `aborted`.
     *
     * While acting, abort stops the action from issuing NEW cancels or replays
     * as soon as the tick in flight sees it: no target is started after that,
     * and the targets already out, at most `bulk.actConcurrency`, finish and
     * keep the outcome they reach. Operations already issued are not undone:
     * a run that was canceled stays canceled and a replay that was enqueued
     * keeps running, because a bulk action drives ordinary runs and there is
     * nothing to roll back. Whatever was never reached is recorded as skipped
     * for the reason `aborted`, so the counters still add up to the matched
     * total.
     *
     * Nothing settles an action under a tick that is running: while acting,
     * abort only raises the flag, and the sweep is the settle of a tick, which
     * runs once that tick's calls have answered, so a target whose call is
     * out keeps the outcome it reaches. A reset of the object is the
     * exception. It loses the tick, and
     * with it whatever the calls it had out came to, so a member the sweep
     * then records as aborted may have been canceled or replayed.
     */
    async abortBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "bulk", key: args.bulkId });
      this.#assertRole("bulk", "abortBulk");
      const meta = this.#bulkRow();
      if (meta === undefined) return undefined;
      // A finished action cannot be aborted, and aborting twice changes nothing.
      if (meta.status === "completed" || meta.status === "aborted") return this.#bulkView();
      this.#sql.exec(`UPDATE bulk_meta SET aborting = 1, updated_at = ?`, this.#now());
      if (meta.status === "acting") {
        // A tick may be in flight. It sees the flag before its next member and
        // stops; the alarm then finishes the action. Arming one here covers the
        // case where no tick is running at all.
        await this.#setAlarm(Date.now() + 1);
        return this.#bulkView();
      }
      await this.#settleBulkIfDone();
      return this.#bulkView();
    }

    /** The bulk tick this instance is running, which a second caller joins. */
    #bulkTick: Promise<void> | undefined;

    /**
     * Whether this instance has recounted the action's counters, or moved them
     * only by adds that landed since it did. A reset clears it with the rest
     * of the instance, and a failed add clears it (see `#settleBulkIfDone`).
     */
    #bulkCountsChecked = false;

    /**
     * One drain tick: resolve or act, then settle and re-arm.
     *
     * A kick (`kickBulk`, `advanceClock`) can arrive while the alarm's tick is
     * awaiting its calls. It joins that tick rather than starting a second one
     * beside it, which would read the same pending members and act on each of
     * them twice at once, and would have twice the calls the bound allows out.
     * The tick it joins settles and re-arms, which is all a kick asks for.
     */
    async #bulkAlarm(): Promise<void> {
      if (this.#bulkTick !== undefined) return this.#bulkTick;
      const tick = this.#runBulkTick();
      this.#bulkTick = tick;
      try {
        await tick;
      } finally {
        if (this.#bulkTick === tick) this.#bulkTick = undefined;
      }
    }

    async #runBulkTick(): Promise<void> {
      this.#assertRole("bulk", "bulkAlarm");
      const meta = this.#bulkRow();
      if (meta === undefined) return;
      let wait: number | undefined;
      if (!meta.aborting) {
        if (meta.status === "resolving") await this.#drainBulkResolve();
        else if (meta.status === "acting") wait = await this.#drainBulkAct();
      }
      await this.#settleBulkIfDone();
      await this.#armBulkAlarm(wait);
    }

    /**
     * Scan the next slice of index objects into the member snapshot.
     *
     * The walk goes oldest bucket to newest, shard by shard inside each bucket,
     * and in listing order, `(listed_at, run_id)`, inside each shard
     * (`indexScan`). A row's place in that order never changes, which is what
     * gives the walk a cursor that survives a reset: the last row read. Like a run listing
     * (`queryRunsPage`), it takes an arbitrary time range by reading a bounded
     * number of targets per step, here per tick, as many ticks as the range
     * needs.
     *
     * A shard that cannot be read throws out of the tick rather than being
     * skipped. The runtime retries the alarm, and the snapshot stays honest:
     * an action must never call a partial sweep final.
     */
    async #drainBulkResolve(): Promise<void> {
      const meta = this.#bulkRow()!;
      const who = this.#who();
      const shards = opts.index?.shards ?? DEFAULT_INDEX_SHARDS;
      const bucketMs = opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
      const since = meta.resolveSince ?? 0;
      const until = meta.resolveUntil ?? 0;
      const lastBucket = Math.floor(until / bucketMs);
      const filter = meta.filter ?? {};
      let bucket = meta.resolveBucket ?? Math.floor(since / bucketMs);
      let shard = meta.resolveShard ?? 0;
      let cursor = meta.resolveCursor;
      const now = this.#now();
      for (let slice = 0; slice < bulkResolveSlice && bucket <= lastBucket; slice++) {
        const target = { bucket, shard, after: cursor };
        const rows = await retryDOCall(() => {
          const stub = this.#stubFor(
            indexDOName(who.env, target.bucket, target.shard)
          ) as IndexScanStubApi;
          return stub.indexScan({
            env: who.env,
            key: `${target.bucket}:${target.shard}`,
            since,
            until,
            status: filter.status,
            taskId: filter.taskId,
            rootOnly: filter.rootOnly,
            concurrencyKey: filter.concurrencyKey,
            scheduleKey: filter.scheduleKey,
            batchKey: filter.batchKey,
            drifted: filter.drifted,
            codeVersion: filter.codeVersion,
            after: target.after,
            limit: BULK_SCAN_PAGE,
          });
        });
        // An abort that landed while this scan was in flight ends the walk
        // here. A snapshot the action will never act on must not keep growing,
        // and must not move the status of an action that is already finishing.
        if (this.#bulkRow()!.aborting) return;
        if (rows.length > 0) {
          this.#addBulkMembers(
            rows.map((row) => ({ runId: row.runId, taskId: row.taskId })),
            now
          );
        }
        if (rows.length === BULK_SCAN_PAGE) {
          // A full page means the shard may hold more, so the next slice
          // resumes on the same target from the last id read.
          const last = rows[rows.length - 1]!;
          cursor = { listedAt: last.listedAt, runId: last.runId };
        } else {
          cursor = undefined;
          shard += 1;
          if (shard >= shards) {
            shard = 0;
            bucket += 1;
          }
        }
      }
      this.#sql.exec(
        `UPDATE bulk_meta SET resolve_bucket = ?, resolve_shard = ?, resolve_cursor = ?, updated_at = ?`,
        bucket,
        shard,
        scanCursorText(cursor),
        now
      );
      if (bucket > lastBucket) {
        // The window is swept. A filter action stops here holding the true
        // matched count and arms no alarm: what happens next is a decision.
        this.#sql.exec(
          `UPDATE bulk_meta SET status = 'awaiting-confirmation', updated_at = ?`,
          now
        );
        await this.#publishBulk();
      }
    }

    /**
     * Cancel or replay the next chunk of members, up to `actConcurrency` of
     * them at once (see `BULK_ACT_CONCURRENCY`). Every target reaches an
     * outcome: a run that cannot be found or is already terminal is skipped
     * with a reason rather than failing the action, and a target whose call
     * fails after its retries is recorded as failed with the error. Neither
     * stalls the members behind it: the worker that had it takes the next one.
     *
     * Each worker takes the next member from the chunk in ordinal order, so
     * every member of the chunk is taken once, and records each outcome as it
     * arrives, in whatever order the calls answer. An outcome is its own write,
     * guarded on the member still being pending, so a reset loses at most the
     * outcomes of the targets in flight: those members are still pending, and
     * the next tick acts on them again. Acting again is safe for both kinds: a
     * cancel is idempotent on the run, and a replay derives its run id from
     * the target (`deriveBulkReplayRunId`), so it names the run it already made.
     *
     * An abort is checked before each target is taken, so once it lands no
     * worker starts another one. The targets already out, at most
     * `actConcurrency`, finish and keep the outcome they reached, and the
     * settle that follows records the rest as aborted.
     *
     * A call that fails with a transient error, after its own retries, is a
     * fault on the far side and not the target's outcome: the target stays
     * pending, no worker takes another target, and the action waits before
     * its next tick. The lowest member whose call failed that way is stored as
     * what is blocking the action (`BULK_BLOCKED_KEY`), with when it first
     * failed if it was already the one blocking it, or now if not. The wait is
     * the time it has been blocking, held from a second to a minute, and once
     * it has been failing for `BULK_GIVE_UP_MS` its next transient failure is
     * recorded as failed with the error, so an object that stays broken cannot
     * hold the action for ever. A tick with no transient fault removes the
     * value. Any other error is the target's outcome at once. Returns the wait
     * before the next tick when one is owed.
     *
     * A tick takes no new target once it has run for `BULK_TICK_MS`; the
     * targets already out finish, and the next tick follows at once.
     *
     * Acting on a target never throws (`#bulkTargetOutcome`); what can throw
     * is this object's own storage, reading the abort flag or writing an
     * outcome. A throw stops every worker from taking another target, and
     * once the calls still out have answered it is thrown out of the tick, so
     * the platform retries the tick and nothing acts on in the background.
     * The member whose write threw is still pending, and the retried tick acts
     * on it again: a fault in this object's storage is not the target's
     * outcome.
     */
    async #drainBulkAct(): Promise<number | undefined> {
      const meta = this.#bulkRow()!;
      const blocked = this.#bulkBlocked();
      const targets = this.#sql
        .exec(
          `SELECT ordinal, run_id FROM bulk_member WHERE state = 'pending'
             ORDER BY ordinal ASC LIMIT ?`,
          bulkActChunk
        )
        .toArray()
        .map((raw) => ({ ordinal: Number(raw.ordinal), runId: String(raw.run_id) as RunId }));
      // Outcomes this tick wrote, added to the record's counters once when the
      // tick ends rather than once per target (see `#recordBulkOutcome`).
      const counted: Record<BulkOutcome, number> = { done: 0, skipped: 0, failed: 0 };
      const until = Date.now() + scaledMs(BULK_TICK_MS);
      let next = 0;
      let stopped = false;
      // The lowest member whose call failed transiently this tick.
      let fault: { ordinal: number; runId: RunId; error: BulkRetrying["error"] } | undefined;
      const worker = async (): Promise<void> => {
        try {
          while (!stopped && next < targets.length && Date.now() < until && !this.#bulkAborting()) {
            const { ordinal, runId } = targets[next++]!;
            // Given up on only when this member is the one that has been
            // blocking the action, for long enough.
            const giveUp =
              blocked !== undefined && blocked.ordinal === ordinal && this.#now() - blocked.since >= scaledMs(BULK_GIVE_UP_MS);
            const acted = await this.#bulkTargetOutcome(meta, runId, giveUp);
            if (acted.fault !== undefined) {
              stopped = true;
              if (fault === undefined || ordinal < fault.ordinal) fault = { ordinal, runId, error: acted.fault };
            }
            if (acted.result !== undefined && this.#recordBulkOutcome(ordinal, acted.result)) {
              counted[acted.result.outcome]++;
            }
          }
        } catch (err) {
          stopped = true;
          throw err;
        }
      };
      const workers = Array.from({ length: Math.min(bulkActConcurrency, targets.length) }, worker);
      let ended: PromiseSettledResult<void>[];
      try {
        ended = await Promise.allSettled(workers);
      } finally {
        try {
          this.#addBulkCounts(counted);
        } catch (err) {
          // The outcomes are written and the counters are behind them: the
          // next settle recounts.
          this.#bulkCountsChecked = false;
          throw err;
        }
      }
      const thrown = ended.find((end): end is PromiseRejectedResult => end.status === "rejected");
      if (thrown !== undefined) throw thrown.reason;
      if (fault === undefined) {
        if (blocked !== undefined) this.#dropMeta(BULK_BLOCKED_KEY);
        return undefined;
      }
      // The clock keeps running only while the same member is the one
      // failing; a different one starts it again.
      const now = this.#now();
      const since = blocked?.ordinal === fault.ordinal ? blocked.since : now;
      this.#setMeta(BULK_BLOCKED_KEY, JSON.stringify({ ...fault, since } satisfies BulkBlocked));
      return Math.min(scaledMs(BULK_RETRY_WAIT_MAX_MS), Math.max(scaledMs(BULK_RETRY_WAIT_MIN_MS), now - since));
    }

    /** The target this action is waiting on, if any (see `BULK_BLOCKED_KEY`). */
    #bulkBlocked(): BulkBlocked | undefined {
      const raw = this.#meta(BULK_BLOCKED_KEY);
      return raw === undefined ? undefined : (JSON.parse(raw) as BulkBlocked);
    }

    /**
     * Act on one target and say what it came to, without throwing. A call that
     * fails after its retries with a transient error has no outcome and
     * reports the error as its `fault`, unless the tick gives up on this
     * target, when it is `failed` with the error as any other failed call is.
     */
    async #bulkTargetOutcome(
      meta: BulkMetaRow,
      runId: RunId,
      giveUp: boolean
    ): Promise<{ result?: BulkTargetResult; fault?: BulkRetrying["error"] }> {
      try {
        return { result: await this.#actOnBulkTarget(meta.kind, runId) };
      } catch (err) {
        const error = {
          name: err instanceof Error ? err.name : "Error",
          message: err instanceof Error ? err.message : String(err),
        };
        if (isBulkTransient(err) && !giveUp) {
          console.warn(`[runmill] bulk ${meta.bulkId}: ${meta.kind} of ${runId} met a transient fault; waiting`, err);
          return { fault: error };
        }
        console.error(`[runmill] bulk ${meta.bulkId}: ${meta.kind} of ${runId} failed`, err);
        return { result: { outcome: "failed", error } };
      }
    }

    /**
     * Add one tick's outcomes to the record's counters, in one write. The add
     * is relative, so it composes with whatever else moved them. A tick cut
     * off before this write leaves its members recorded and the counters
     * behind them, which the recount at the next settle repairs.
     */
    #addBulkCounts(counted: Record<BulkOutcome, number>): void {
      if (counted.done + counted.skipped + counted.failed === 0) return;
      this.#sql.exec(
        `UPDATE bulk_meta SET done = done + ?, skipped = skipped + ?, failed = failed + ?, updated_at = ?`,
        counted.done,
        counted.skipped,
        counted.failed,
        this.#now()
      );
    }

    /** Whether an abort has landed on this action, read on its own. */
    #bulkAborting(): boolean {
      const row = this.#sql.exec(`SELECT aborting FROM bulk_meta LIMIT 1`).toArray()[0];
      return row !== undefined && !!row.aborting;
    }

    /**
     * Do one target's work through the ordinary engine paths: `cancel()` on the
     * run object for a cancel, and `replaySource()` plus an enqueue carrying
     * `replayOf` for a replay, which is the same pair the replay route uses. A
     * bulk action reaches them from an alarm instead of from a request, and
     * adds no semantics of its own.
     */
    async #actOnBulkTarget(kind: BulkKind, runId: RunId): Promise<BulkTargetResult> {
      const env = this.#who().env;
      const runStub = () => this.#stubFor(runDOName(env, runId)) as RunBulkStubApi;
      if (kind === "cancel") {
        // The cancel is planted unconditionally, without reading the run
        // first. Reading first is what used to make this path wrong: a run
        // that has been enqueued and not yet dispatched has no object at all,
        // so the read threw, the target was recorded as `run-not-found`, and
        // the queue started that run normally a minute later. The single-run
        // route never had that hole because it calls `cancel()` straight away,
        // and `cancel()` on an object holding nothing writes a cancellation
        // record the first dispatch honours. Both paths now share that one
        // mechanism rather than each deciding what a missing object means.
        //
        // Dropping the read also halves the calls a cancel target costs, which
        // is why a cancel action no longer drains slower than a replay one.
        // The cancel names this action, so a repeat of it, after a reset cut
        // off the outcome of the first, is told from a cancel by someone else.
        const bulkId = this.#who().key;
        const result = await retryDOCall(() => runStub().cancel({ by: bulkId }), 3, bulkRetriesAtOnce);
        if (result.pending) {
          // No object held this run, so the record is what was planted. The
          // target is done: the cancel is committed and the dispatch cannot
          // miss it. The detail says the run does not read as canceled yet.
          return { outcome: "done", detail: "canceled-before-start" };
        }
        // The run object marks itself terminal before it answers, so a run
        // that settled on its own reports that it was not canceled.
        // A run this action canceled already, on a call whose reply was
        // lost, reports the action as its canceler: the target is done.
        return result.canceled || (result.status === "canceled" && result.by === bulkId)
          ? { outcome: "done", taskId: result.taskId }
          : { outcome: "skipped", reason: "already-terminal", taskId: result.taskId };
      }
      let source: ReplaySource;
      try {
        source = await retryDOCall(() => runStub().replaySource(), 3, bulkRetriesAtOnce);
      } catch (err) {
        if (!isMissingRunError(err)) throw err;
        return { outcome: "skipped", reason: "run-not-found" };
      }
      // Prefer the task's current queue so a replay follows today's routing,
      // exactly as a single-run replay does.
      const task = registry[source.taskId];
      const queue = task?.queue ?? source.queue ?? source.taskId;
      // Derived rather than minted, so acting on this target again after a
      // reset cut off its outcome names the replay it already made instead of
      // making a second one (see `deriveBulkReplayRunId`). The shard follows
      // from the id, so the repeat reaches the shard holding the first item,
      // provided the task's queue and shard count did not change in between;
      // and it finds the replay only while the replay run or its item is
      // still there, not once retention has pruned it.
      const replayRunId = await deriveBulkReplayRunId(this.#who().key, runId);
      const shardKey = queueShardKey(queue, shardIndexFor(replayRunId, shardsOf(queue)));
      const enqueued = await retryDOCall(() => {
        const stub = this.#stubFor(queueDOName(env, shardKey)) as QueueEnqueueStubApi;
        return stub.enqueue({
          env,
          queue: shardKey,
          taskId: source.taskId,
          payload: source.payload,
          runId: replayRunId,
          tags: source.tags,
          replayOf: runId,
          scheduleTick: source.scheduleTick,
          // The replay records the action that made it, which the log
          // names who started (`bulk.create`).
          initiator: storedInitiatorText({ bulk: this.#who().key as BulkId }),
        });
      }, 3, bulkRetriesAtOnce);
      return { outcome: "done", taskId: source.taskId, createdRunId: enqueued.runId };
    }

    /**
     * Finish the action when there is nothing left to do. An aborting action
     * records whatever it never reached as skipped, so `done + skipped +
     * failed` equals `matched` however the action ended.
     */
    async #settleBulkIfDone(): Promise<void> {
      const meta = this.#bulkRow();
      if (meta === undefined) return;
      if (meta.status === "completed" || meta.status === "aborted") return;
      // Counters are never load-bearing for correctness, and they are
      // recounted from the members only when they may be wrong, since a
      // recount reads every member: before the action is finalized, so a
      // count a tick lost cannot finish it with totals that do not add up; on
      // the first settle an instance runs, which covers a tick a reset cut
      // off before it added up what it wrote; and after a tick whose add
      // failed (`#drainBulkAct`). Between them a tick reads its chunk and a
      // handful of rows besides. Until a recount the counters can only lag
      // the members, since an add counts only writes that decided a pending
      // member, so the progress they show never moves backwards.
      const finalizing = meta.aborting || (meta.status === "acting" && !this.#bulkHasPending());
      if (finalizing || !this.#bulkCountsChecked) this.#repairBulkCounters();
      this.#bulkCountsChecked = true;
      const now = this.#now();
      if (meta.aborting) {
        // One transaction, because the three statements are coupled: the sweep
        // is guarded on `state = 'pending'`, the counter add is relative to the
        // number of rows that guard just matched, and the status flip closes
        // the action to any further sweep. A throw partway through would leave
        // members swept with no counter to show for them, or an action recorded
        // aborted with pending members still inside it, and nothing retries far
        // enough back to notice.
        this.#tx(() => {
          const pending = this.#pendingBulkMembers();
          if (pending > 0) {
            this.#sql.exec(
              `UPDATE bulk_member SET state = 'skipped', outcome = 'skipped', reason = 'aborted',
                 updated_at = ? WHERE state = 'pending'`,
              now
            );
            if (this.#coupledWriteFault("bulk-abort", pending)) {
              this.#sql.exec(
                `UPDATE bulk_meta SET skipped = skipped + ?, updated_at = ?`,
                pending,
                now
              );
            }
          }
          this.#sql.exec(
            `UPDATE bulk_meta SET status = 'aborted', finished_at = ?, updated_at = ?`,
            now,
            now
          );
          // An aborted action waits on nothing. One that completes has had a
          // tick with no transient fault, which removed the value already.
          this.#dropMeta(BULK_BLOCKED_KEY);
        });
        await this.#publishBulk();
        return;
      }
      if (!finalizing) return;
      this.#sql.exec(
        `UPDATE bulk_meta SET status = 'completed', finished_at = ?, updated_at = ?`,
        now,
        now
      );
      await this.#publishBulk();
    }

    /**
     * Wake this action again while it has a window left to sweep or members
     * left to act on, `waitMs` from now: at once, or after the wait a tick
     * that met a transient fault earned. An action waiting for confirmation
     * arms nothing, which is the point: it costs storage and no wakes until a
     * human decides.
     */
    async #armBulkAlarm(waitMs = 1): Promise<void> {
      const meta = this.#bulkRow();
      if (meta === undefined) return;
      const more =
        meta.status === "resolving" ||
        (meta.status === "acting" && this.#bulkHasPending());
      if (more) await this.#setAlarm(Date.now() + waitMs);
    }

    /**
     * Add targets, in the order given, skipping any run already a member. The
     * unique index on `run_id` is what deduplicates, so a selection naming the
     * same run twice and a resolve meeting the same run in two buckets both
     * cost one member. An ignored insert leaves a gap in the ordinals, which
     * nothing minds: an ordinal orders and pages members, it does not count
     * them.
     */
    #addBulkMembers(targets: Array<{ runId: RunId; taskId?: string }>, now: number): void {
      let ordinal = Number(
        this.#sql
          .exec(`SELECT COALESCE(MAX(ordinal), -1) + 1 AS n FROM bulk_member`)
          .toArray()[0]!.n
      );
      let added = 0;
      for (const target of targets) {
        const insert = this.#sql.exec(
          `INSERT OR IGNORE INTO bulk_member (ordinal, run_id, task_id, state, updated_at)
           VALUES (?, ?, ?, 'pending', ?)`,
          ordinal,
          target.runId,
          target.taskId ?? null,
          now
        );
        insert.toArray();
        if (insert.rowsWritten > 0) added++;
        ordinal++;
      }
      // Added to rather than counted, which would read every member on every
      // slice a filter resolves.
      this.#sql.exec(`UPDATE bulk_meta SET matched = matched + ?, updated_at = ?`, added, now);
    }

    /**
     * Write one target's outcome. Returns whether it is to be counted: the
     * member was still pending, so this write is the one that gave it an
     * outcome. A write that found the member already decided changes nothing
     * and counts nothing.
     *
     * The counters are not moved here. The tick adds up what its writes
     * returned and moves them once when it ends (`#addBulkCounts`), which
     * costs one row a tick instead of one a target.
     *
     * The coupled-write seam sits in front of the write: a fault there writes
     * nothing, as a storage fault on the write itself would, and leaves the
     * member pending for the retried tick. A count the seam drops (`"skip"`)
     * is a count the tick loses, which the recount repairs.
     */
    #recordBulkOutcome(ordinal: number, result: BulkTargetResult): boolean {
      const counts = this.#coupledWriteFault("bulk-outcome", ordinal);
      const write = this.#sql.exec(
        `UPDATE bulk_member SET state = ?, outcome = ?, task_id = COALESCE(?, task_id),
           reason = ?, detail = ?, error = ?, created_run_id = ?, updated_at = ?
         WHERE ordinal = ? AND state = 'pending'`,
        result.outcome,
        result.outcome,
        result.taskId ?? null,
        result.reason ?? null,
        result.detail ?? null,
        result.error ? JSON.stringify(result.error) : null,
        result.createdRunId ?? null,
        this.#now(),
        ordinal
      );
      write.toArray();
      return write.rowsWritten > 0 && counts;
    }

    /** Whether any member is still pending: one row read, not a count. */
    #bulkHasPending(): boolean {
      return this.#sql.exec(`SELECT 1 FROM bulk_member WHERE state = 'pending' LIMIT 1`).toArray().length > 0;
    }

    #pendingBulkMembers(): number {
      return Number(
        this.#sql
          .exec(`SELECT COUNT(*) AS n FROM bulk_member WHERE state = 'pending'`)
          .toArray()[0]!.n
      );
    }

    /**
     * Recount an action from its members and repair the meta row when the two
     * disagree. The members are the record of what happened; the counters are a
     * cache of them.
     *
     * A member's `state` is its outcome, so the whole recount is one
     * `GROUP BY state` covered by `bulk_member_state`, plus the row count for
     * `matched`. It reads an index, never a member payload, but it reads one
     * index row per member, so it runs only when the counters may be wrong
     * (`#settleBulkIfDone`).
     *
     * Returns true when it changed anything, so callers can republish.
     */
    #repairBulkCounters(): boolean {
      const meta = this.#bulkRow();
      if (meta === undefined) return false;
      let matched = 0;
      let done = 0;
      let skipped = 0;
      let failed = 0;
      for (const raw of this.#sql
        .exec(`SELECT state, COUNT(*) AS n FROM bulk_member GROUP BY state`)
        .toArray()) {
        const row = raw as Record<string, unknown>;
        const n = Number(row.n);
        matched += n;
        if (row.state === "done") done = n;
        else if (row.state === "skipped") skipped = n;
        else if (row.state === "failed") failed = n;
      }
      if (
        meta.matched === matched &&
        meta.done === done &&
        meta.skipped === skipped &&
        meta.failed === failed
      ) {
        return false;
      }
      console.warn(
        `[runmill] bulk ${meta.bulkId}: counter drift repaired; ` +
          `matched ${meta.matched}->${matched}, done ${meta.done}->${done}, ` +
          `skipped ${meta.skipped}->${skipped}, failed ${meta.failed}->${failed}`
      );
      this.#sql.exec(
        `UPDATE bulk_meta SET matched = ?, done = ?, skipped = ?, failed = ?, updated_at = ?`,
        matched,
        done,
        skipped,
        failed,
        this.#now()
      );
      return true;
    }

    #bulkRow(): BulkMetaRow | undefined {
      const raw = this.#sql.exec(`SELECT * FROM bulk_meta LIMIT 1`).toArray()[0] as
        | Record<string, unknown>
        | undefined;
      if (raw === undefined) return undefined;
      const filter = nullableText(raw.filter);
      return {
        bulkId: String(raw.bulk_id) as BulkId,
        kind: String(raw.kind) as BulkKind,
        name: nullableText(raw.name),
        source: String(raw.source) as BulkSource,
        filter: filter === undefined ? undefined : (JSON.parse(filter) as BulkFilter),
        status: String(raw.status) as BulkStatus,
        matched: Number(raw.matched),
        done: Number(raw.done),
        skipped: Number(raw.skipped),
        failed: Number(raw.failed),
        resolveSince: raw.resolve_since === null ? undefined : Number(raw.resolve_since),
        resolveUntil: raw.resolve_until === null ? undefined : Number(raw.resolve_until),
        resolveBucket: raw.resolve_bucket === null ? undefined : Number(raw.resolve_bucket),
        resolveShard: raw.resolve_shard === null ? undefined : Number(raw.resolve_shard),
        resolveCursor: scanCursorOf(raw.resolve_cursor),
        aborting: !!raw.aborting,
        createdAt: Number(raw.created_at),
        updatedAt: Number(raw.updated_at),
        finishedAt: raw.finished_at === null ? undefined : Number(raw.finished_at),
      };
    }

    #bulkView(): BulkRecord {
      const meta = this.#bulkRow()!;
      const retrying = this.#bulkBlocked();
      return {
        bulkId: meta.bulkId,
        kind: meta.kind,
        name: meta.name,
        displayName: bulkLabel(meta),
        source: meta.source,
        filter: meta.filter,
        status: meta.status,
        matched: meta.matched,
        done: meta.done,
        skipped: meta.skipped,
        failed: meta.failed,
        pending: Math.max(0, meta.matched - meta.done - meta.skipped - meta.failed),
        resolvedSince: meta.resolveSince,
        resolvedUntil: meta.resolveUntil,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        finishedAt: meta.finishedAt,
        retrying: retrying === undefined ? undefined : { runId: retrying.runId, since: retrying.since, error: retrying.error },
      };
    }

    #bulkMemberRow(raw: Record<string, unknown>): BulkMemberRow {
      const error = nullableText(raw.error);
      return {
        ordinal: Number(raw.ordinal),
        runId: String(raw.run_id) as RunId,
        taskId: nullableText(raw.task_id),
        state: String(raw.state) as BulkMemberRow["state"],
        outcome: nullableText(raw.outcome) as BulkOutcome | undefined,
        reason: nullableText(raw.reason) as BulkSkipReason | undefined,
        detail: nullableText(raw.detail) as BulkDoneDetail | undefined,
        error:
          error === undefined
            ? undefined
            : (JSON.parse(error) as { name: string; message: string }),
        createdRunId: nullableText(raw.created_run_id) as RunId | undefined,
        updatedAt: Number(raw.updated_at),
      };
    }

    /**
     * Send this action's headline to the environment's directory. Written when
     * the action is created and whenever its status changes rather than on
     * every tick, so a busy drain does not keep the hub awake; live counters
     * come from this object, which is what a detail view reads anyway.
     * Failures are swallowed, like every other directory write: a directory
     * that is down costs a listing row and never an outcome.
     */
    async #publishBulk(): Promise<void> {
      const meta = this.#bulkRow();
      if (meta === undefined) return;
      const env = this.#who().env;
      const row: BulkDirectoryRow = {
        bulkId: meta.bulkId,
        kind: meta.kind,
        name: meta.name,
        displayName: bulkLabel(meta),
        status: meta.status,
        matched: meta.matched,
        done: meta.done,
        skipped: meta.skipped,
        failed: meta.failed,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
      };
      try {
        await retryDOCall(() => {
          const dir = this.#stubFor(bulkDirDOName(env)) as BulkDirectoryStubApi;
          return dir.registerBulk({ env, row });
        });
      } catch (err) {
        console.error(`[runmill] bulk directory write "${meta.bulkId}" failed`, err);
      }
    }

    // Bulk directory methods
    //
    // One object per environment, `${env}:bulkdir:hub`, holding one row per
    // action. It is the tokendir pattern: entities register themselves best
    // effort, the newest rows are kept, and a listing never touches member
    // data, so listing a thousand actions costs one read of one table.

    /** Record or update one action's headline. */
    async registerBulk(args: { env: string; row: BulkDirectoryRow }): Promise<void> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "bulkdir", key: "hub" });
      this.#assertRole("bulkdir", "registerBulk");
      const row = args.row;
      this.#sql.exec(
        `INSERT INTO bulk_directory
           (bulk_id, kind, name, status, matched, done, skipped, failed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bulk_id) DO UPDATE SET
           name = excluded.name,
           status = excluded.status,
           matched = excluded.matched,
           done = excluded.done,
           skipped = excluded.skipped,
           failed = excluded.failed,
           updated_at = excluded.updated_at`,
        row.bulkId,
        row.kind,
        row.name ?? null,
        row.status,
        row.matched,
        row.done,
        row.skipped,
        row.failed,
        row.createdAt,
        row.updatedAt
      );
      this.#trimBulkDirectory();
    }

    /** Actions in this environment, newest first. */
    async listBulk(args: { env: string; limit?: number }): Promise<BulkDirectoryRow[]> {
      this.#ensure();
      if (!this.#named()) return [];
      this.#adopt({ env: args.env, role: "bulkdir", key: "hub" });
      this.#assertRole("bulkdir", "listBulk");
      return this.#sql
        .exec(
          `SELECT * FROM bulk_directory ORDER BY created_at DESC, bulk_id DESC LIMIT ?`,
          bulkListLimit(args.limit)
        )
        .toArray()
        .map((raw) => {
          const r = raw as Record<string, unknown>;
          const row = {
            bulkId: String(r.bulk_id) as BulkId,
            kind: String(r.kind) as BulkKind,
            name: nullableText(r.name),
            status: String(r.status) as BulkStatus,
            matched: Number(r.matched),
            done: Number(r.done),
            skipped: Number(r.skipped),
            failed: Number(r.failed),
            createdAt: Number(r.created_at),
            updatedAt: Number(r.updated_at),
          };
          return { ...row, displayName: bulkLabel(row) };
        });
    }

    /**
     * Keep the newest `BULK_DIRECTORY_CAP` rows and drop the rest. The count
     * runs first so the common case, a directory under the cap, costs one
     * aggregate rather than an ordered delete on every registration.
     */
    #trimBulkDirectory(): void {
      const rows = Number(
        this.#sql.exec(`SELECT COUNT(*) AS n FROM bulk_directory`).toArray()[0]!.n
      );
      if (rows <= BULK_DIRECTORY_CAP) return;
      this.#sql.exec(
        `DELETE FROM bulk_directory WHERE bulk_id IN (
           SELECT bulk_id FROM bulk_directory ORDER BY created_at ASC, bulk_id ASC LIMIT ?
         )`,
        rows - BULK_DIRECTORY_CAP
      );
    }

    // Tag methods

    /**
     * Store a status row for a run with this tag and send the update to
     * WebSocket subscribers.
     */
    async upsertTagRun(args: { env: string; key: string; row: IndexRow }): Promise<void> {
      this.#adopt({ env: args.env, role: "tag", key: args.key });
      this.#assertRole("tag", "upsertTagRun");
      const kept = this.#writeIndexRow(args.row);
      // Live views see only what the listing would: a dropped write is stale.
      if (kept) this.#broadcast({ type: "run", run: args.row });
    }

    /** Batch-insert or update tag rows in one transaction. */
    async upsertTagRuns(args: { env: string; key: string; rows: IndexRow[] }): Promise<void> {
      this.#adopt({ env: args.env, role: "tag", key: args.key });
      this.#assertRole("tag", "upsertTagRuns");
      const hasSockets = this.ctx.getWebSockets().length > 0;
      const keptRows: IndexRow[] = [];
      this.#tx(() => {
        for (const row of args.rows) {
          if (this.#writeIndexRow(row) && hasSockets) keptRows.push(row);
        }
      });
      for (const row of keptRows) this.#broadcast({ type: "run", run: row });
    }

    /**
     * Remove a deleted run from stored tag results and live views. `listedAt`
     * as `deleteIndexRun` takes it.
     */
    async deleteTagRun(runId: RunId, listedAt: number): Promise<void> {
      // A tag no run ever carried holds nothing to remove, and is not created
      // by being asked to.
      if (!this.#hasStorage()) return;
      this.#deleteRow(runId, listedAt);
      this.#broadcast({ type: "remove", runId });
    }

    /** List this tag's runs, newest listed first. */
    async tagQuery(args: {
      env: string;
      key: string;
      status?: RunStatus;
      taskId?: string;
      rootOnly?: boolean;
      concurrencyKey?: string;
      scheduleKey?: string;
      batchKey?: BatchId;
      drifted?: boolean;
      codeVersion?: string;
      /** Only rows below this point, as `indexQuery` takes it. */
      before?: { at: number; runId: string };
      limit?: number;
    }): Promise<IndexRow[]> {
      // A tag no run ever carried is not created by being asked about.
      if (!this.#hasStorage()) return [];
      this.#ensure();
      this.#adopt({ env: args.env, role: "tag", key: args.key });
      this.#assertRole("tag", "tagQuery");
      return this.#tagRows(args);
    }

    #tagRows(args: {
      status?: RunStatus;
      taskId?: string;
      rootOnly?: boolean;
      concurrencyKey?: string;
      scheduleKey?: string;
      batchKey?: BatchId;
      drifted?: boolean;
      codeVersion?: string;
      before?: { at: number; runId: string };
      limit?: number;
    }): IndexRow[] {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (args.status !== undefined) {
        where.push("status = ?");
        params.push(args.status);
      }
      if (args.taskId !== undefined) {
        where.push("task_id = ?");
        params.push(args.taskId);
      }
      // A tag object stores the same row shape as an index shard, so the same
      // filters apply to it.
      this.#rowFilters(args, where, params);
      return this.#newestRows(where, params, args.before, Math.min(args.limit ?? 100, MAX_LIST_LIMIT));
    }

    // Environment destroyer methods
    //
    // Retiring an environment is a walk over every object it owns. It used to
    // run inside the request that asked for it, which meant the subrequest
    // ceiling decided how much of an environment could be destroyed: about 450
    // runs, then an error carrying no summary and no cursor. This object does
    // the same walk in the same order, a bounded slice per alarm tick, and
    // answers questions about its progress while it works.

    /**
     * Begin retiring this environment, or report the walk already retiring it.
     *
     * The caller supplies the queues and the schedules its deployment knows
     * about, because only the deployment's own registry knows them; everything
     * else the walk discovers for itself. The call returns as soon as the work
     * is written down, which is the whole point of the restructure.
     *
     * A second call while a walk is running returns that walk's handle and
     * changes nothing. That is not a lock: two callers reaching one object are
     * serialized by the object, so the check is an ordinary read.
     */
    async startDestroy(args: {
      env: string;
      since: number;
      until: number;
      /** Shard keys of every queue this deployment can dispatch through. */
      queueKeys: string[];
      /** Schedule ids registered in this deployment's code. */
      scheduleKeys: string[];
      /**
       * Visit every index object of the window, not only those the index
       * directory lists (see `legacyIndexBounds`).
       */
      full?: boolean;
      /**
       * Leave the sign-in hub and the audit log in place: the deployment
       * destroying this environment serves it, and goes on running. Wiping
       * the hub would sign everyone out of a deployment that keeps serving
       * them, and wiping the log would take the entry that records this
       * destroy with it.
       */
      keepAuth?: boolean;
    }): Promise<DestroyHandle> {
      this.#ensure();
      this.#adopt({ env: args.env, role: "destroyer", key: "hub" });
      this.#assertRole("destroyer", "startDestroy");
      const existing = this.#destroyRow();
      if (existing && existing.status === "running") {
        return {
          environment: args.env,
          destroyId: existing.destroyId,
          status: "running",
          started: false,
        };
      }
      const bucketMs = opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
      const firstBucket = Math.floor(args.since / bucketMs);
      const lastBucket = Math.floor(args.until / bucketMs);
      const destroyId = `destroy_${newRunId().slice("run_".length)}`;
      const now = Date.now();
      this.#tx(() => {
        // A finished walk's record is replaced rather than appended to. The
        // object is the walk, so it holds one, and the receipt of the previous
        // one has served its purpose once a new one starts.
        //
        // The two phase markers go with it. They say "this walk has already
        // listed the schedules" and "this walk has reached object N", and a new
        // walk has done neither: leaving them would make a second destroy of the
        // same environment skip its schedules and every directory, silently.
        this.#sql.exec(`DELETE FROM destroy_meta`);
        this.#sql.exec(`DELETE FROM destroy_target`);
        this.#sql.exec(
          `DELETE FROM _rm_meta WHERE key IN
             ('destroy_schedules_listed', 'destroy_schedshard_at', 'destroy_objects_at',
              'destroy_fail_attempts', 'destroy_index_plan', 'destroy_full', 'destroy_keep_auth')`
        );
        if (args.full === true) this.#setMeta("destroy_full", "1");
        if (args.keepAuth === true) this.#setMeta("destroy_keep_auth", "1");
        this.#destroyAhead = undefined;
        this.#sql.exec(
          `INSERT INTO destroy_meta
             (id, destroy_id, status, phase, since_ms, until_ms, first_bucket, last_bucket,
              cursor_bucket, cursor_shard, cursor_run, started_at, updated_at)
           VALUES (1, ?, 'running', 'pausing', ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
          destroyId,
          args.since,
          args.until,
          firstBucket,
          lastBucket,
          firstBucket,
          now,
          now
        );
        for (const key of args.queueKeys) this.#addDestroyTarget("queue", key);
        for (const key of args.scheduleKeys) this.#addDestroyTarget("schedule", key);
      });
      await this.#armDestroyAlarm();
      return { environment: args.env, destroyId, status: "running", started: true };
    }

    /** How far the walk has got. Undefined when this environment never had one. */
    async destroyProgress(args: { env: string }): Promise<DestroyProgress | undefined> {
      this.#ensure();
      // An environment nobody ever asked to destroy has no object at all, and
      // asking about it must not create one.
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "destroyer", key: "hub" });
      this.#assertRole("destroyer", "destroyProgress");
      return this.#destroyView();
    }

    /**
     * Run a tick now. A walk drives itself from its alarm; this is the recovery
     * path for an alarm lost to a platform hiccup, and it is what a status read
     * on a stalled walk can use to nudge it.
     */
    async kickDestroy(args: { env: string }): Promise<DestroyProgress | undefined> {
      this.#ensure();
      if (!this.#named()) return undefined;
      this.#adopt({ env: args.env, role: "destroyer", key: "hub" });
      this.#assertRole("destroyer", "kickDestroy");
      await this.#destroyAlarm();
      return this.#destroyView();
    }

    /**
     * One tick. Work through phases in order until the call budget runs out,
     * then re-arm if anything is left.
     *
     * An error that reaches here stops the walk and is recorded with the cursor
     * intact, rather than being retried forever. The walk is resumable by
     * construction, so starting a new destroy picks up from an environment that
     * is already mostly empty and costs only what is left.
     */
    async #destroyAlarm(): Promise<void> {
      this.#assertRole("destroyer", "destroyAlarm");
      const meta = this.#destroyRow();
      if (meta === undefined || meta.status !== "running") return;
      // A tick already in flight owns the cursor. Joining it would double-count
      // the page it is partway through.
      if (this.#destroyTicking) return;
      this.#destroyTicking = true;
      const budget: DestroyBudget = {
        calls: destroyTickCalls,
        until: Date.now() + scaledMs(DESTROY_TICK_MS),
      };
      try {
        while (destroyBudgetLeft(budget)) {
          const phase = this.#destroyRow()!.phase;
          if (phase === "done") break;
          const finished = await this.#destroyStep(phase, budget);
          if (!finished) break;
          this.#setDestroyPhase(DESTROY_PHASES[DESTROY_PHASES.indexOf(phase) + 1]!);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const now = Date.now();
        const attempts = Number(this.#meta("destroy_fail_attempts") ?? "0") + 1;
        // A reset, or anything else the engine already treats as transient, is
        // not a reason to stop. The walk resumes from its cursor by
        // construction, so the only thing a failed tick costs is the work it
        // had not committed. Giving up on the first one would end a walk that
        // was going to finish, which is what a deployed run of this hit.
        if (isRetryableDOError(err) && attempts < DESTROY_FAIL_ATTEMPTS) {
          this.#setMeta("destroy_fail_attempts", String(attempts));
          this.#sql.exec(
            `UPDATE destroy_meta SET error = ?, updated_at = ?`,
            `retrying after ${attempts}: ${message.slice(0, 400)}`,
            now
          );
          console.warn(
            `[runmill] destroy of ${this.#who().env}: tick ${attempts} failed, retrying`,
            err
          );
          const backoff = scaledMs(
            DESTROY_FAIL_BACKOFF_MS[
              Math.min(attempts - 1, DESTROY_FAIL_BACKOFF_MS.length - 1)
            ]!
          );
          await this.#setAlarm(now + backoff);
          return;
        }
        console.error(`[runmill] destroy of ${this.#who().env} failed`, err);
        this.#sql.exec(
          `UPDATE destroy_meta SET status = 'failed', error = ?, finished_at = ?, updated_at = ?`,
          message.slice(0, 500),
          now,
          now
        );
        return;
      } finally {
        this.#destroyTicking = false;
      }
      const now = Date.now();
      // The tick got through, so whatever went wrong before it is behind us.
      if (this.#meta("destroy_fail_attempts") !== undefined) {
        this.#sql.exec(`DELETE FROM _rm_meta WHERE key = 'destroy_fail_attempts'`);
        this.#sql.exec(`UPDATE destroy_meta SET error = NULL`);
      }
      this.#sql.exec(`UPDATE destroy_meta SET ticks = ticks + 1, updated_at = ?`, now);
      if (this.#destroyRow()!.phase === "done") {
        this.#sql.exec(
          `UPDATE destroy_meta SET status = 'completed', finished_at = ?, updated_at = ?`,
          now,
          now
        );
        // The work list is what the walk needed, not what it produced. The
        // counters keep the answer.
        this.#sql.exec(`DELETE FROM destroy_target`);
        return;
      }
      await this.#armDestroyAlarm();
    }

    /**
     * Do as much of one phase as the budget allows. Returns true when the phase
     * has nothing left, false when it ran out of calls partway through.
     */
    async #destroyStep(phase: DestroyPhase, budget: DestroyBudget): Promise<boolean> {
      const env = this.#who().env;
      switch (phase) {
        // 1. Stop dispatch everywhere before anything is deleted.
        case "pausing":
          return this.#drainDestroyTargets("queue", budget, async (key) => {
            await retryDOCall(() =>
              (this.#stubFor(queueDOName(env, key)) as QueuePauseStubApi).pauseQueue()
            );
            return false;
          });
        // 2. Walk the index window and destroy every run it names, collecting
        //    the tag objects its index row names and the waitpoint tokens only
        //    the run itself knows about.
        case "runs":
          return await this.#destroyRunsSlice(budget);
        // 3. Waitpoint token objects, which the runs above named.
        case "tokens":
          return this.#drainDestroyTargets("token", budget, (key) =>
            this.#wipeObject(tokenDOName(env, key), "tokens")
          );
        // 4. Tag objects, which hold their own copy of the run rows: those
        //    of the runs destroyed above, by the window they were listed in.
        //    A tag can be carried by runs listed at any time.
        case "tags":
          return this.#drainDestroyTargets("tag", budget, async (key) => {
            const meta = this.#destroyRow()!;
            for (;;) {
              const { destroyed, more } = await retryDOCall(() =>
                (this.#stubFor(tagDOName(env, key)) as DestroyRowsStubApi).deleteListedRows({
                  since: meta.since,
                  until: meta.until,
                })
              );
              if (destroyed) this.#sql.exec(`UPDATE destroy_meta SET tags = tags + 1 WHERE id = 1`);
              if (!more) return true;
              if (budget.calls < 1 || !destroyBudgetLeft(budget)) return "more";
              budget.calls -= 1;
            }
          });
        // 5. Deactivate schedules before wiping them, so a tick that is already
        //    due cannot enqueue work into the queues wiped next.
        case "schedules":
          return await this.#destroySchedules(budget);
        // 6. Queues go after the runs, so nothing re-dispatched a run
        //    mid-deletion. They were paused in phase one, not wiped.
        case "queues":
          return this.#drainDestroyTargets("queue", budget, (key) =>
            this.#wipeObject(queueDOName(env, key), "queues")
          );
        // 7. The index rows of the window the run walk read.
        case "index":
          return this.#destroyIndexSlice(budget);
        // 8. The hub and the directories last: every one of them was read above.
        case "objects":
          return await this.#destroyObjects(budget);
        case "done":
          return true;
      }
    }

    /**
     * Read run ids from index bucket-shard targets and destroy the runs they
     * name, resuming exactly where the last tick stopped.
     *
     * The cursor is a bucket, a shard, and the last row read, as
     * `(listed_at, run_id)`, which is what lets a reset land mid-bucket
     * without re-reading the bucket from the top. Paging after that row
     * rather than re-querying the same window is also what makes the walk
     * independent of its own deletions: a page does not shift under it when
     * the rows it just read disappear.
     *
     * The targets are the index objects that can hold a row (see
     * `#indexWalkFrom`). Between two of them the bucket and shard are the
     * place after the last one finished, and the walk resumes at the first
     * target at or after it.
     */
    async #destroyRunsSlice(budget: DestroyBudget): Promise<boolean> {
      const meta = this.#destroyRow()!;
      const env = this.#who().env;
      const shards = opts.index?.shards ?? DEFAULT_INDEX_SHARDS;
      let at: IndexPlace = { bucket: meta.cursorBucket, shard: meta.cursorShard };
      let cursor = meta.cursorRun;
      let done = false;
      while (destroyBudgetLeft(budget)) {
        const next = await this.#indexWalkFrom(at, budget);
        if (next === "spent") break;
        const target = next[0];
        if (target === undefined) {
          done = true;
          break;
        }
        if (target.bucket !== at.bucket || target.shard !== at.shard) {
          at = target;
          cursor = undefined;
        }
        if (!destroyBudgetLeft(budget)) break;
        const { bucket, shard } = target;
        budget.calls -= 1;
        const rows = await retryDOCall(() =>
          (this.#stubFor(indexDOName(env, bucket, shard)) as IndexScanStubApi).indexScan({
            env,
            key: `${bucket}:${shard}`,
            since: meta.since,
            until: meta.until,
            after: cursor,
            limit: DESTROY_SCAN_PAGE,
          })
        );
        // Destroyed a wave at a time rather than one after another. Each run
        // is an independent object and the calls do not order against each
        // other, so the only thing sequencing them buys is latency.
        let consumed = 0;
        for (let i = 0; i < rows.length && destroyBudgetLeft(budget); i += DESTROY_FANOUT) {
          const wave = rows.slice(i, i + Math.min(DESTROY_FANOUT, budget.calls));
          budget.calls -= wave.length;
          consumed += wave.length;
          const last = wave[wave.length - 1]!;
          cursor = { listedAt: last.listedAt, runId: last.runId };
          const results = await Promise.all(
            wave.map((row) =>
              retryDOCall(() =>
                (this.#stubFor(runDOName(env, row.runId)) as RunDestroyStubApi).destroy()
              )
            )
          );
          // Storage is written after the wave, in one pass. These are local
          // synchronous writes, so nothing is gained by interleaving them, and
          // a tick that dies mid-wave leaves the cursor where the last
          // committed wave ended: the runs it destroyed are destroyed again on
          // the retry, which is a no-op that reports nothing destroyed.
          results.forEach((result, j) => {
            this.#sql.exec(
              `UPDATE destroy_meta SET matched = matched + 1, runs = runs + ? WHERE id = 1`,
              result.destroyed ? 1 : 0
            );
            // The tag objects holding the run's rows, from the index row the
            // run was found by.
            for (const tag of wave[j]!.tags ?? []) this.#addDestroyTarget("tag", tag);
            // Only the run knew about these, and it does not know any more.
            for (const tokenId of result.tokenIds) this.#addDestroyTarget("token", tokenId);
          });
          // The cursor moves with the counters. A rows phase leaves the rows
          // the walk read in place, so a tick that fails after this wave
          // would otherwise read them again and count their runs twice.
          this.#saveRunCursor(bucket, shard, cursor);
        }
        // The budget ran out inside this page. Stop on this target with the
        // cursor at the last run actually destroyed, so the next tick reads
        // the rest of it. Advancing here would step over runs this tick named
        // and never destroyed, which is the one way this walk could quietly
        // leave work behind.
        if (consumed < rows.length) break;
        if (rows.length < DESTROY_SCAN_PAGE) {
          // A short page means the target has nothing after the cursor, and
          // nothing is being added: the queues were paused in the first phase.
          cursor = undefined;
          at = nextIndexPlace(target, shards);
        }
      }
      this.#saveRunCursor(at.bucket, at.shard, cursor);
      if (done) {
        // The next phase to use the cursor is the index wipe, which starts at
        // the front of the same window.
        this.#sql.exec(
          `UPDATE destroy_meta SET cursor_bucket = ?, cursor_shard = 0, cursor_run = NULL WHERE id = 1`,
          meta.firstBucket
        );
        return true;
      }
      return false;
    }

    /**
     * Which index objects of the window the walk visits, worked out once per
     * walk and kept in `destroy_index_plan`: the legacy range, where objects
     * an older engine created without joining the index directory can be
     * (every bucket of the window for a `full` destroy), and the directory's
     * clock when it was worked out, which bounds the directory's prune (see
     * `indexDirPlan`). Two calls, the first time, one after the other because
     * the directory needs the queue directory's answer; undefined when the
     * budget has no room for them, which a fresh tick always has (see
     * `destroy.tickCalls`).
     *
     * The directory keeps the bounds the first destroy got for good, so a
     * `full` destroy asks for them too, before it wipes the queue directory
     * they come from.
     */
    async #destroyIndexPlan(
      budget: DestroyBudget
    ): Promise<{ at: number; legacy: Array<[number, number]> } | undefined> {
      const raw = this.#meta("destroy_index_plan");
      if (raw !== undefined) return JSON.parse(raw) as { at: number; legacy: Array<[number, number]> };
      if (budget.calls < 2 || !destroyBudgetLeft(budget)) return undefined;
      budget.calls -= 2;
      const env = this.#who().env;
      const meta = this.#destroyRow()!;
      const firstAdmittedAt = await retryDOCall(() =>
        (this.#stubFor(queueDirDOName(env)) as QueueDirStubApi).queueDirSince({ env })
      );
      const { at, bounds } = await retryDOCall(() =>
        (this.#stubFor(indexDirDOName(env)) as IndexDirStubApi).indexDirPlan({ env, firstAdmittedAt })
      );
      const legacy = legacyIndexRange({
        firstBucket: meta.firstBucket,
        lastBucket: meta.lastBucket,
        bucketMs: opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS,
        bounds,
        full: this.#meta("destroy_full") !== undefined,
      });
      const plan = { at, legacy };
      this.#setMeta("destroy_index_plan", JSON.stringify(plan));
      return plan;
    }

    /**
     * The index objects the walk visits next, from `at` on, in order: every
     * object the index directory lists, and every object of the legacy range.
     * The first is where the walk now is, and the caller visits them now.
     * Empty once the window has no more, and `"spent"` when the budget has no
     * call left to read the directory.
     *
     * The walk over every bucket visited any object written before the walk
     * reached its bucket, and this keeps that. A page read ahead says nothing
     * about objects that joined after it was read, so the walk takes from it
     * only places that follow on from `at` without a gap, as the legacy range
     * does, and reads the directory again from `at` before it jumps one. That
     * read is what passes the places in the gap, and the walk moves to the
     * first object it returns at once, so a tick paced down to one call still
     * gets somewhere: the next tick visits that object. A phase ends only on a
     * fresh read that returns nothing.
     */
    async #indexWalkFrom(at: IndexPlace, budget: DestroyBudget): Promise<IndexPlace[] | "spent"> {
      const plan = await this.#destroyIndexPlan(budget);
      if (plan === undefined) return "spent";
      const meta = this.#destroyRow()!;
      const shards = opts.index?.shards ?? DEFAULT_INDEX_SHARDS;
      const key = `${meta.destroyId}:${meta.phase}`;
      const held = this.#destroyAhead?.key === key ? this.#destroyAhead.places : [];
      const ahead = held.filter((p) => compareIndexPlace(p, at) >= 0);
      let run = 0;
      for (let expect = at; run < ahead.length && compareIndexPlace(ahead[run]!, expect) === 0; run++) {
        expect = nextIndexPlace(expect, shards);
      }
      if (run > 0) {
        this.#destroyAhead = { key, places: ahead };
        return ahead.slice(0, run);
      }
      if (!destroyBudgetLeft(budget)) return "spent";
      budget.calls -= 1;
      const env = this.#who().env;
      const { places: listed } = await retryDOCall(() =>
        (this.#stubFor(indexDirDOName(env)) as IndexDirStubApi).indexDirList({
          env,
          from: at,
          lastBucket: meta.lastBucket,
          limit: DESTROY_SCAN_PAGE,
        })
      );
      const page = indexWalkPage({
        from: at,
        listed,
        limit: DESTROY_SCAN_PAGE,
        shards,
        lastBucket: meta.lastBucket,
        legacy: plan.legacy,
      });
      this.#destroyAhead = { key, places: page.places };
      this.#gauge("destroyAhead", page.places.length);
      return page.places;
    }

    /** Where the run walk has got to, written as it goes (see `#destroyRunsSlice`). */
    #saveRunCursor(bucket: number, shard: number, cursor: IndexScanCursor | undefined): void {
      this.#sql.exec(
        `UPDATE destroy_meta SET cursor_bucket = ?, cursor_shard = ?, cursor_run = ? WHERE id = 1`,
        bucket,
        shard,
        scanCursorText(cursor)
      );
    }

    /**
     * Remove the index rows of the window the run walk read, from every index
     * object of it the walk visits (see `#indexWalkFrom` and
     * `deleteListedRows`). An object a window edge falls in also holds runs
     * the walk did not reach, and loses only the window's rows, a bounded
     * number per call: the walk stops on the first object of a wave that has
     * more, and the next tick starts there.
     */
    async #destroyIndexSlice(budget: DestroyBudget): Promise<boolean> {
      const meta = this.#destroyRow()!;
      const env = this.#who().env;
      const shards = opts.index?.shards ?? DEFAULT_INDEX_SHARDS;
      let at: IndexPlace = { bucket: meta.cursorBucket, shard: meta.cursorShard };
      let done = false;
      while (destroyBudgetLeft(budget)) {
        const next = await this.#indexWalkFrom(at, budget);
        if (next === "spent") break;
        if (next.length === 0) {
          done = true;
          break;
        }
        // The read passed every place before the first object it returned.
        at = next[0]!;
        // A wave of index objects, for the same reason the run walk uses one:
        // a wide window can be thousands of these and they do not order
        // against each other.
        const wave = next.slice(0, Math.min(DESTROY_FANOUT, budget.calls));
        if (wave.length === 0) break;
        budget.calls -= wave.length;
        const wiped = await Promise.all(
          wave.map(({ bucket, shard }) =>
            retryDOCall(() =>
              (this.#stubFor(indexDOName(env, bucket, shard)) as DestroyRowsStubApi).deleteListedRows({
                since: meta.since,
                until: meta.until,
              })
            )
          )
        );
        const unfinished = wiped.findIndex((r) => r.more);
        // Objects after an unfinished one in the wave are asked again next
        // time, which finds them done.
        at = unfinished >= 0 ? wave[unfinished]! : nextIndexPlace(wave[wave.length - 1]!, shards);
        const held = wiped.filter((r) => r.destroyed).length;
        if (held > 0) {
          this.#sql.exec(
            `UPDATE destroy_meta SET index_buckets = index_buckets + ? WHERE id = 1`,
            held
          );
        }
        if (unfinished >= 0) break;
      }
      // A finished walk leaves its cursor past the window, as the walk over
      // every bucket did.
      if (done) at = { bucket: meta.lastBucket + 1, shard: 0 };
      this.#sql.exec(
        `UPDATE destroy_meta SET cursor_bucket = ?, cursor_shard = ? WHERE id = 1`,
        at.bucket,
        at.shard
      );
      return done;
    }

    /**
     * Deactivate and wipe every schedule, including the dynamic ones no
     * deployment can name from its code. Two enumerations find those: the
     * hub's registry, which holds every active schedule that ever reached it,
     * and the directory shards, which hold every dynamic schedule, paused or
     * not, and name the owner directories the last phase wipes. The hub
     * itself is wiped later.
     */
    async #destroySchedules(budget: DestroyBudget): Promise<boolean> {
      const env = this.#who().env;
      // The hub's registry, a page per call. The position is written down
      // after every page, as "1" once the last is in.
      for (;;) {
        const listed = this.#meta("destroy_schedules_listed");
        if (listed === "1") break;
        if (!destroyBudgetLeft(budget)) return false;
        budget.calls -= 1;
        const after = listed === undefined ? undefined : listed.slice("after:".length);
        let page: HubSchedulePage = { keys: [] };
        try {
          page = await retryDOCall(() =>
            (this.#stubFor(alertDOName(env)) as AlertScheduleListStubApi).listSchedules({ env, after })
          );
        } catch (err) {
          // An environment whose alert hub never woke has no registry.
          if (!isUninitializedError(err)) throw err;
        }
        for (const key of page.keys) this.#addDestroyTarget("schedule", key);
        this.#setMeta("destroy_schedules_listed", page.next === undefined ? "1" : `after:${page.next}`);
      }
      if (!(await this.#listScheduleShards(budget))) return false;
      return this.#drainDestroyTargets("schedule", budget, async (key) => {
        const name = scheduleDOName(env, key);
        const { owners } = await retryDOCall(() =>
          (this.#stubFor(name) as ScheduleDeleteStubApi).forgetSchedule()
        );
        for (const owner of owners) this.#addDestroyTarget("schedowner", owner);
        return this.#wipeObject(name, "schedules");
      }, 2);
    }

    /**
     * Walk every directory shard a page at a time, adding each schedule and
     * each owner directory it names to the work list. The position is written
     * down after every page, so a tick that ends partway resumes it.
     */
    async #listScheduleShards(budget: DestroyBudget): Promise<boolean> {
      const env = this.#who().env;
      for (;;) {
        const raw = this.#meta("destroy_schedshard_at");
        if (raw === "done") return true;
        if (raw === undefined) {
          for (let i = 0; i < SCHEDULE_DIR_SHARDS; i++) this.#addDestroyTarget("schedshard", String(i));
        }
        const at = (raw === undefined ? { s: 0 } : JSON.parse(raw)) as {
          s: number;
          after?: ScheduleDirCursor;
        };
        if (at.s >= SCHEDULE_DIR_SHARDS) {
          this.#setMeta("destroy_schedshard_at", "done");
          return true;
        }
        if (!destroyBudgetLeft(budget)) return false;
        budget.calls -= 1;
        const rows = await retryDOCall(() =>
          (this.#stubFor(scheduleShardDOName(env, at.s)) as ScheduleDirStubApi).scheduleDirList({
            env,
            role: "schedshard",
            key: String(at.s),
            after: at.after,
            limit: SCHEDULE_LIST_LIMIT_MAX,
          })
        );
        const last = rows[rows.length - 1];
        const next =
          rows.length < SCHEDULE_LIST_LIMIT_MAX || last === undefined
            ? { s: at.s + 1 }
            : { s: at.s, after: { taskId: last.taskId, id: last.id } };
        this.#tx(() => {
          for (const row of rows) {
            this.#addDestroyTarget("schedule", `${row.taskId}::${row.id}`);
            if (row.externalId !== undefined) this.#addDestroyTarget("schedowner", row.externalId);
          }
          this.#setMeta("destroy_schedshard_at", JSON.stringify(next));
        });
      }
    }

    /**
     * The alert hub, the waitpoint directory, and the batch and bulk objects
     * with their directories. Each directory is the only enumeration of what it
     * lists, so it is read before it is wiped.
     *
     * The sub-step is written down because listing a directory costs a call and
     * must not be repeated when a tick ends between the listing and the drain.
     */
    async #destroyObjects(budget: DestroyBudget): Promise<boolean> {
      const env = this.#who().env;
      for (;;) {
        if (!destroyBudgetLeft(budget)) return false;
        const at = Number(this.#meta("destroy_objects_at") ?? "0");
        switch (at) {
          case 0:
            budget.calls -= 1;
            await this.#wipeObject(alertDOName(env));
            break;
          case 1:
            budget.calls -= 1;
            // A listing over the token objects already wiped, so it empties
            // with them. Not counted: one directory per environment is not a
            // quantity worth reporting.
            await this.#wipeObject(tokenDirDOName(env));
            break;
          case 2: {
            budget.calls -= 1;
            let actions: Array<{ bulkId: BulkId }> = [];
            try {
              actions = await retryDOCall(() =>
                (this.#stubFor(bulkDirDOName(env)) as BulkDirectoryListStubApi).listBulk({
                  env,
                  limit: BULK_LIST_LIMIT_MAX,
                })
              );
            } catch (err) {
              // An environment that never ran a bulk action has no directory.
              if (!isUninitializedError(err)) throw err;
            }
            for (const action of actions) this.#addDestroyTarget("bulk", action.bulkId);
            break;
          }
          case 3:
            if (
              !(await this.#drainDestroyTargets("bulk", budget, (key) =>
                this.#wipeObject(bulkDOName(env, key as BulkId), "bulks")
              ))
            ) {
              return false;
            }
            break;
          case 4:
            budget.calls -= 1;
            await this.#wipeObject(bulkDirDOName(env));
            break;
          case 5: {
            budget.calls -= 1;
            let batches: Array<{ batchId: BatchId }> = [];
            try {
              batches = await retryDOCall(() =>
                (this.#stubFor(batchDirDOName(env)) as BatchDirectoryListStubApi).listBatches({
                  env,
                  limit: MAX_BATCH_LIST_LIMIT,
                })
              );
            } catch (err) {
              // An environment that never ran a batch has no directory.
              if (!isUninitializedError(err)) throw err;
            }
            for (const row of batches) this.#addDestroyTarget("batch", row.batchId);
            break;
          }
          case 6:
            if (
              !(await this.#drainDestroyTargets("batch", budget, (key) =>
                this.#wipeObject(batchDOName(env, key as BatchId), "batches")
              ))
            ) {
              return false;
            }
            break;
          case 7:
            budget.calls -= 1;
            await this.#wipeObject(batchDirDOName(env));
            break;
          case 8:
            // The queue directory names shards the walk has already wiped,
            // so it goes with them.
            budget.calls -= 1;
            await this.#wipeObject(queueDirDOName(env));
            break;
          case 9:
            // The dynamic schedule directories, which list schedules wiped in
            // the schedules phase: each owner's, then the shards.
            if (
              !(await this.#drainDestroyTargets("schedowner", budget, (key) =>
                this.#wipeObject(scheduleOwnerDOName(env, key))
              ))
            ) {
              return false;
            }
            break;
          case 10:
            if (
              !(await this.#drainDestroyTargets("schedshard", budget, (key) =>
                this.#wipeObject(scheduleShardDOName(env, Number(key)))
              ))
            ) {
              return false;
            }
            break;
          case 11: {
            // The index directory. It lists the index objects the index
            // phase wiped, and keeps those that phase may not have emptied:
            // ones that can hold rows outside the window, and ones that joined
            // again after the walk planned (see `indexDirPrune`).
            const plan = await this.#destroyIndexPlan(budget);
            if (plan === undefined || !destroyBudgetLeft(budget)) return false;
            budget.calls -= 1;
            const meta = this.#destroyRow()!;
            const { more } = await retryDOCall(() =>
              (this.#stubFor(indexDirDOName(env)) as IndexDirStubApi).indexDirPrune({
                env,
                firstBucket: meta.firstBucket,
                lastBucket: meta.lastBucket,
                before: plan.at,
                // Up to a bucket before the walk planned, on the directory's
                // clock: past that, an older engine still running may have
                // listed a run after the walk passed its hour.
                walked: {
                  from: meta.since,
                  to: Math.min(meta.until, plan.at - (opts.index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS)),
                },
              })
            );
            if (more) continue;
            break;
          }
          case 12:
            // The sign-in hub, unless the deployment walking this environment
            // serves it and keeps running (`keepAuth`).
            if (this.#meta("destroy_keep_auth") !== "1") {
              budget.calls -= 1;
              await this.#wipeObject(authDOName(env));
            }
            break;
          case 13:
            // The audit log, kept with the sign-in hub (`keepAuth`): the
            // entry recording this destroy, and every entry before it,
            // outlive a deployment destroying its own environment.
            if (this.#meta("destroy_keep_auth") !== "1") {
              budget.calls -= 1;
              await this.#wipeObject(auditDOName(env));
            }
            break;
          default:
            return true;
        }
        this.#setMeta("destroy_objects_at", String(at + 1));
      }
    }

    /**
     * Work through the outstanding targets of one kind, marking each done as it
     * lands so a tick that ends partway is resumed rather than restarted.
     *
     * `perTarget` is how many calls one target costs, which lets a target that
     * needs two calls reserve both before it starts one.
     */
    async #drainDestroyTargets(
      kind: string,
      budget: DestroyBudget,
      act: (key: string) => Promise<boolean | "more">,
      perTarget = 1
    ): Promise<boolean> {
      for (;;) {
        if (budget.calls < perTarget || !destroyBudgetLeft(budget)) return false;
        const row = this.#sql
          .exec(`SELECT key FROM destroy_target WHERE kind = ? AND done = 0 LIMIT 1`, kind)
          .toArray()[0] as { key: string } | undefined;
        if (row === undefined) return true;
        budget.calls -= perTarget;
        // An act that ran out of calls with work left keeps its target.
        if ((await act(String(row.key))) === "more") return false;
        this.#sql.exec(
          `UPDATE destroy_target SET done = 1 WHERE kind = ? AND key = ?`,
          kind,
          String(row.key)
        );
      }
    }

    /**
     * Empty one object's storage, counting it when it held something. `column`
     * names the counter, and is omitted for the objects the summary does not
     * report: the directories, which record what an environment did rather than
     * work it was doing, and of which there is one each.
     */
    async #wipeObject(name: string, column?: string): Promise<boolean> {
      const { destroyed } = await retryDOCall(() =>
        (this.#stubFor(name) as DestroySelfStubApi).destroySelf()
      );
      if (destroyed && column !== undefined) {
        this.#sql.exec(`UPDATE destroy_meta SET ${column} = ${column} + 1 WHERE id = 1`);
      }
      return destroyed;
    }

    /** Add one object to the work list, ignoring one already on it. */
    #addDestroyTarget(kind: string, key: string): void {
      this.#sql.exec(
        `INSERT OR IGNORE INTO destroy_target (kind, key) VALUES (?, ?)`,
        kind,
        key
      );
    }

    #setDestroyPhase(phase: DestroyPhase): void {
      this.#sql.exec(
        `UPDATE destroy_meta SET phase = ?, updated_at = ? WHERE id = 1`,
        phase,
        Date.now()
      );
      // The queue shards were paused in the first phase and are wiped in the
      // sixth, so their rows serve twice and are made outstanding again here.
      if (phase === "queues") {
        this.#sql.exec(`UPDATE destroy_target SET done = 0 WHERE kind = 'queue'`);
      }
    }

    /** Wake this walk again while it has anything left to do. */
    async #armDestroyAlarm(): Promise<void> {
      const meta = this.#destroyRow();
      if (meta === undefined || meta.status !== "running") return;
      await this.#setAlarm(Date.now() + 1);
    }

    #destroyRow(): DestroyMetaRow | undefined {
      const raw = this.#sql.exec(`SELECT * FROM destroy_meta WHERE id = 1`).toArray()[0] as
        | Record<string, unknown>
        | undefined;
      if (raw === undefined) return undefined;
      return {
        destroyId: String(raw.destroy_id),
        status: String(raw.status) as DestroyStatus,
        phase: String(raw.phase) as DestroyPhase,
        since: Number(raw.since_ms),
        until: Number(raw.until_ms),
        firstBucket: Number(raw.first_bucket),
        lastBucket: Number(raw.last_bucket),
        cursorBucket: Number(raw.cursor_bucket),
        cursorShard: Number(raw.cursor_shard),
        cursorRun: scanCursorOf(raw.cursor_run),
        matched: Number(raw.matched),
        runs: Number(raw.runs),
        queues: Number(raw.queues),
        schedules: Number(raw.schedules),
        tags: Number(raw.tags),
        tokens: Number(raw.tokens),
        indexBuckets: Number(raw.index_buckets),
        batches: Number(raw.batches),
        bulks: Number(raw.bulks),
        ticks: Number(raw.ticks),
        error: nullableText(raw.error),
        startedAt: Number(raw.started_at),
        updatedAt: Number(raw.updated_at),
        finishedAt: raw.finished_at === null ? undefined : Number(raw.finished_at),
      };
    }

    #destroyView(): DestroyProgress | undefined {
      const meta = this.#destroyRow();
      if (meta === undefined) return undefined;
      return {
        environment: this.#who().env,
        destroyId: meta.destroyId,
        status: meta.status,
        phase: meta.phase,
        matched: meta.matched,
        destroyed: {
          runs: meta.runs,
          queues: meta.queues,
          schedules: meta.schedules,
          tags: meta.tags,
          tokens: meta.tokens,
          indexBuckets: meta.indexBuckets,
          batches: meta.batches,
          bulks: meta.bulks,
        },
        since: meta.since,
        until: meta.until,
        cursor:
          meta.phase === "done"
            ? undefined
            : `${meta.phase}:${meta.cursorBucket}:${meta.cursorShard}`,
        ticks: meta.ticks,
        error: meta.error,
        startedAt: meta.startedAt,
        updatedAt: meta.updatedAt,
        finishedAt: meta.finishedAt,
      };
    }
  };
}
