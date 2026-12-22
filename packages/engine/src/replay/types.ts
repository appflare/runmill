import type { AuditActor } from "../audit";
import type { BatchId, RunId } from "../id";
import type { SerializedError } from "../serialize";
import type { DurationInput } from "../duration";
import type {
  BatchMemberOptions,
  BatchMemberSpec,
  BatchOutcomePageRaw,
  BatchOutcomeQuery,
  BatchRunResult,
  BatchTriggerResult,
} from "../batch";

export type StepKind = "step" | "sleep" | "token";

/**
 * One memoized operation inside a run. Its key combines the hashed step id
 * with that id's occurrence count. Reordering steps does not change the key,
 * so completed results remain available after a deploy.
 */
export interface MemoEntry {
  key: string;
  /** Plain step id, for diagnostics and drift messages. */
  id: string;
  kind: StepKind;
  /**
   * Position at which the pass that created the entry reached it, used to
   * judge order drift. -1 marks a child or batch token created ahead of its
   * await. `UNORDERED_SEQ` plus the position marks an entry created while the
   * body was running operations concurrently, whose position depends on which
   * of them settled first and so says nothing about the code.
   */
  seq: number;
  /**
   * `completed` stores a cached result. `failed` is terminal after a step
   * error, abort, or timeout. `pending` means a retry, sleep, or token wait is
   * parked.
   */
  status: "completed" | "failed" | "pending";
  attempts: number;
  /** SuperJSON-encoded step result when status is `completed`. */
  result?: string;
  /** Last (or final) error. */
  error?: SerializedError;
  /** Retry, wake, or token timeout timestamp in epoch milliseconds. */
  resumeAt?: number;
  /** External waitpoint id for a token entry. */
  tokenId?: string;
  /** Whether `AbortRunError` stopped retries for this entry. */
  aborted?: boolean;
  /**
   * Set only on a `once` step: when attempt `attempts` started. Stored before
   * the callback runs and cleared when the attempt's outcome is stored, so a
   * pending entry that still has it is an attempt that was cut off. A failed
   * entry that has it ended that way (`StepOutcomeUnknown`).
   */
  startedAt?: number;
  /**
   * Set with `startedAt` by an app pass: the id of the pass that made the
   * start (`ReplayOptions.startId`). The engine takes a start it already
   * holds as a resend only when the id matches, since two runners handed the
   * same pass can compute the same `startedAt`. Cleared with `startedAt`.
   */
  startId?: string;
  createdAt: number;
  /**
   * The run's body attempt count when the entry was created: how many times
   * the body had thrown outside a step by then. A body retry may take a
   * different path than the attempt before it, so drift is judged only
   * between entries of the attempt that is running. Absent reads as 0.
   */
  bodyAttempt?: number;
  /**
   * Who completed this token wait through a request: a principal, or a
   * public token's grant (design §8.2). Absent when code completed it, and
   * on every other kind of entry. Read-only: the executor never sets it.
   */
  completedBy?: AuditActor;
}

/**
 * Memo persistence is synchronous to match Durable Object SQLite.
 * Implementations must return copies because the executor mutates its working
 * set.
 */
export interface MemoStore {
  all(): MemoEntry[];
  put(entry: MemoEntry): void;
}

/**
 * Boundary of one execution inside a run, reported by the executor as it
 * happens. A step emits one span per execution, so a step retried three times
 * emits three; a wait emits one span that opens where the run parks and closes
 * where it resumes, across two replay passes.
 */
export interface SpanEvent {
  /** Memo key of the operation this span measures. */
  key: string;
  /** `child` marks the wait a `triggerAndWait` parks on. */
  kind: "step" | "wait" | "child";
  /** Step id, `$sleep` (`$sleep:<id>` for a named sleep), or the token step id. */
  name: string;
  /** Execution number inside the memo entry. A wait always reports 1. */
  execution: number;
  startedAt: number;
  /** Unset while the span is open. A host must never move a closed span. */
  endedAt?: number;
  status: "running" | "waiting" | "completed" | "failed";
  error?: SerializedError;
  /** Run a `child` span waits for. */
  childRunId?: RunId;
  /** Wake time a wait was parked for. The close time is the real resume. */
  resumeAt?: number;
  /** External waitpoint id of a token wait. */
  tokenId?: string;
}

export interface RetryOptions {
  /** Total attempts including the first. A value of 3 permits two retries. */
  maxAttempts?: number;
  backoff?: "exponential" | "fixed";
  minDelay?: DurationInput;
  maxDelay?: DurationInput;
  /**
   * Called with what a failed attempt of the step or the task body threw,
   * and that attempt's number (1 for the first). Return nothing for the
   * normal backoff, `{ retry: false }` for a failure no retry can fix, or
   * `{ delay }` to retry after that delay instead of the backoff.
   *
   * Not retrying fails a step at once, as an exhausted step does: the body
   * gets its `StepError` and can catch it, and the run goes on. For a body
   * failure, it fails the run at once. The budget still caps the attempts.
   *
   * It is asked once per failed attempt, on the pass that saw the failure.
   * What it decided, including when the next attempt runs, is stored with
   * the step (or the run), so a replay never asks again. Given on a task, it
   * applies to the body and to every step that has no `onError` of its own.
   * It is not asked about a thrown `NonRetryableError` or `RetryAfterError`,
   * which decide by themselves, about failures that never retry
   * (`AbortRunError`, an uncaught `StepError`, `StepOutcomeUnknown` or
   * `WaitpointTimeoutError`, `EngineError`), or once the budget is spent. One that throws, or
   * returns a delay that is not a valid duration, gets the normal backoff,
   * and the run log says so.
   */
  onError?: (error: unknown, info: { attempt: number }) => RetryDecision | void;
}

/** What `RetryOptions.onError` decides about a failed attempt. */
export type RetryDecision = { retry: false } | { delay: DurationInput };

/** The budget of `RetryOptions` with its defaults filled in. `onError` stays with the options. */
export interface ResolvedRetry {
  maxAttempts: number;
  backoff: "exponential" | "fixed";
  minDelayMs: number;
  maxDelayMs: number;
}

export interface StepOptions {
  retry?: RetryOptions;
  /**
   * Run each attempt at most once. Before the callback runs, the engine
   * stores that the attempt started, and the callback begins only once that
   * write is durable. A pass that finds an attempt started with no outcome
   * stored (the pass running it was cut off) fails the step with
   * `StepOutcomeUnknown` instead of running the callback again, and no retry
   * runs another attempt. An attempt whose callback threw is stored as
   * usual, so `retry` may still run the next attempt: set
   * `retry: { maxAttempts: 1 }` for a call that must not run again even
   * after a failure it reported. Costs one more storage write per attempt.
   */
  once?: boolean;
}

/** Attempt information passed to a step callback. */
export interface StepContext {
  /** Attempt number for this step, starting at 1. */
  attempt: number;
}

export interface TokenOptions {
  /** Stable id that an API or dashboard can use to complete the waitpoint. */
  id?: string;
  timeout?: DurationInput;
  /** `"fail"` makes a timeout throw `WaitpointTimeoutError`. */
  onTimeout?: "fail";
}

export interface StepApi {
  do<T>(id: string, fn: (step: StepContext) => T | Promise<T>): Promise<T>;
  do<T>(id: string, opts: StepOptions, fn: (step: StepContext) => T | Promise<T>): Promise<T>;
}

/** Options of `wait.for` and `wait.until`. */
export interface SleepOptions {
  /**
   * Names the sleep in place of its position among the body's sleeps. A
   * sleep without one is the n-th sleep the pass reaches, which is right
   * for a body that does one thing at a time. Branches that run side by
   * side can reach their sleeps in another order on the next pass, and
   * would then take each other's wake times: give each such sleep an id,
   * unique in the run body (a repeated id is told apart by order again).
   */
  id?: string;
}

export interface WaitApi {
  for(duration: DurationInput, opts?: SleepOptions): Promise<void>;
  until(date: Date, opts?: SleepOptions): Promise<void>;
  forToken<T = unknown>(opts?: TokenOptions): Promise<T>;
}

/** Outcome of an awaited child run. A failed child does not fail its parent. */
export type ChildResult =
  | { ok: true; output: unknown }
  | { ok: false; error: { name: string; message: string } };

/** Options of a `triggerAndWait` made in a task body. */
export interface TriggerAndWaitOptions {
  /**
   * Names the call within the run body in place of its payload, so a replay
   * finds the same child whatever the payload is on that pass. The child is
   * always this run's own: the key does not reach the queue, and another run
   * that uses the same key gets a child of its own.
   */
  idempotencyKey?: string;
}

/**
 * What the run object hosting a pass tells the SDK's calls from its body.
 *
 * `chain` is the count to send on a call that can start a run inside it
 * (`enqueue`), one more than the run's own (see `DISPATCH_CHAIN_MAX`), read
 * when the call is made. It reaches the SDK whatever env the body triggers
 * with, which is why it rides on the context and not on a binding.
 *
 * `recordChild` writes a child a body trigger started on the run, from the
 * queue's reply. A queue told so (`recordOnParent: false`) does not call the
 * parent back to record it, which would charge the parent's next call two
 * levels more depth for every trigger a body makes in a loop.
 */
export interface EngineLink {
  chain(): number;
  recordChild(child: { runId: RunId; taskId: string; createdAt: number }): void;
}

/** The run a `trigger` inside a task body started, as its memo entry records it. */
export interface TriggeredChild {
  runId: RunId;
  /** True when the queue answered the call with a run that already existed. */
  deduplicated: boolean;
}

/**
 * What names a `trigger` inside its scope: the caller's idempotency key when
 * it gave one, and otherwise the payload, serialized.
 */
export type TriggerIdentity = { idempotencyKey: string } | { payload: string };

/**
 * Record a `trigger` made inside a task body, so every pass, and every
 * attempt of a step, that makes the same call gets the same child.
 *
 * A call is identified within its scope, which is the run body or the step
 * the call is inside, by its task id and either the caller's idempotency key
 * or the payload's digest and the call's occurrence among identical calls in
 * that scope during this execution, so concurrent branches that reach their
 * triggers in a different order than an earlier attempt still each find
 * their own child. In the run body, a call whose payload matches nothing
 * recorded takes the first recorded call of its task in order while the body
 * has been sequential so far in the pass (its payload changed), and is
 * otherwise a new child; see "Which recorded entry a call in the run body
 * takes" in the executor. `start` creates the child and is told the key its
 * run id derives from (see `deriveTriggeredRunId`).
 *
 * In the run body the call is recorded in the memo once `start` answers, and
 * a pass that finds it recorded skips `start`. Inside a step nothing is
 * recorded, because the step's own result is, and every attempt of the step
 * derives the same key, so a retried step asks for the same children. A throw
 * from `start` records nothing and reaches the caller as it is.
 */
export type RecordTrigger = (
  taskId: string,
  identity: TriggerIdentity,
  start: (childKey: string) => Promise<TriggeredChild>
) => Promise<TriggeredChild>;

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LoggerApi {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface MetadataApi {
  set(key: string, value: unknown): void;
  append(key: string, value: unknown): void;
  /** Current value of a key, including writes from this replay pass. */
  get<T = unknown>(key: string): T | undefined;
  /** Snapshot of all current metadata. */
  current(): Record<string, unknown>;
}

/**
 * Facts about the run. Every field stays fixed across replay passes except
 * `attempt`, which increases when the task body retries.
 */
export interface RunInfo {
  /** Run id used by the dashboard and APIs. */
  id: string;
  taskId: string;
  /** Queue the run dispatched through. */
  queue: string;
  /** Task body attempt, starting at 1. Step retries do not change it. */
  attempt: number;
  /** Trigger time, fixed when the run is created. */
  createdAt: Date;
  tags: string[];
  idempotencyKey?: string;
  /** Fairness lane on the run's queue, when the trigger set one. */
  concurrencyKey?: string;
  /**
   * Top of this run's parent chain. A run with no parent is its own root.
   * Unset for a run whose parent recorded no root.
   */
  rootId?: string;
}

export interface EnvironmentInfo {
  name: string;
  isProduction: boolean;
}

/**
 * The schedule tick a run was created for. Set on every run a schedule
 * created, code-defined or dynamic, and kept by a replay of one.
 */
export interface ScheduleInfo {
  /** Schedule id: a dynamic schedule's `id`, or a code-defined schedule's task id. */
  id: string;
  /**
   * The schedule's key: a code-defined schedule's id, or `<task id>::<id>`
   * for a dynamic one. `runs.list({ scheduleKey: ctx.schedule.key })` lists
   * this schedule's runs.
   */
  key: string;
  /** Owner label of a dynamic schedule, when it has one. */
  externalId?: string;
  /** The tick this run is for. */
  scheduledAt: Date;
  /** The tick before this one that fired. Undefined on the schedule's first run. */
  lastScheduledAt?: Date;
  timezone?: string;
}

/** A source accepted by `stream()`. Chunks are delivered live and persisted. */
export type StreamSource =
  | ReadableStream<unknown>
  | AsyncIterable<unknown>
  | Iterable<unknown>;

/** A schedule tick as it travels to a pass: `ScheduleInfo` with epoch ms times. */
export interface ScheduleTickInfo {
  id: string;
  key: string;
  externalId?: string;
  scheduledAt: number;
  lastScheduledAt?: number;
  timezone?: string;
}

export interface TaskContext<Env = unknown> {
  step: StepApi;
  wait: WaitApi;
  env: Env;
  /** Identifies the current run and its execution settings. */
  run: RunInfo;
  /** Which environment this run executes in. */
  environment: EnvironmentInfo;
  /**
   * The schedule tick this run is for. Undefined on a run that no schedule
   * created.
   */
  schedule?: ScheduleInfo;
  /** Writes to the stored run log, Workers Logs, and `wrangler tail`. */
  logger: LoggerApi;
  /**
   * Fires when the run is canceled while the body is executing. A step that
   * drives an external process can stop it here; the engine never kills the
   * body itself.
   */
  signal?: AbortSignal;
  /** Small key-value records exposed in run snapshots and live updates. */
  metadata: MetadataApi;
  /**
   * Consume a stream or iterable. Each chunk is sent to current subscribers
   * and stored for later subscribers. The source is consumed again on replay,
   * and chunks overwrite prior values at the same index. The promise resolves
   * with the number of chunks written by the current pass.
   */
  stream(name: string, source: StreamSource): Promise<number>;
  /**
   * Spawn a child run and release the parent's queue slot until the child
   * settles. The spawn is memoized, so replay does not create another child.
   * The call is identified in the run body by its task and its
   * `idempotencyKey` when it has one, otherwise by its task, its payload and
   * its count among identical calls, never by its order (see
   * `TriggerAndWaitOptions`).
   */
  triggerAndWait(taskId: string, payload: unknown, options?: TriggerAndWaitOptions): Promise<ChildResult>;
  /**
   * Stream every member into one batch object, seal it, and park until the
   * whole batch settles. The parent wakes once, whatever the member count,
   * because the batch object completes a single waitpoint on it rather than
   * every child completing one of its own.
   *
   * The result is the batch's totals plus a paged `outcomes` accessor. A
   * failed member is an `{ ok: false }` row rather than a parent failure.
   */
  batchTriggerAndWait(
    items: Array<{ taskId: string; payload: unknown; options?: BatchMemberOptions }>
  ): Promise<BatchRunResult>;
  /**
   * Start a batch without waiting for it. The call returns as soon as the
   * batch is sealed, and its object creates the child runs in the background.
   */
  batchTrigger(
    items: Array<{ taskId: string; payload: unknown; options?: BatchMemberOptions }>
  ): Promise<BatchTriggerResult>;
  /**
   * Record a child started without waiting, so replay hands back the same
   * run (see `RecordTrigger`). This one records calls the run body makes;
   * a call inside a `step.do` body uses the step's own, which the SDK reads
   * with `stepRecordTrigger`. The SDK's `task.trigger` calls these; a task
   * body has no reason to.
   */
  recordTrigger?: RecordTrigger;
}

/**
 * `detach` is a zero-length suspension: the host asked the pass to stop before
 * a step, usually because its invocation is about to be killed, and the engine
 * starts another pass at once.
 */
export type SuspendReason = "sleep" | "retry" | "token" | "run-retry" | "detach";

/** What a host reports at the end of a resident wait. */
export type ResidentWaitResult =
  | { type: "completed"; result?: string }
  | { type: "failed"; error: SerializedError }
  | { type: "detach" };

/**
 * How a pass showed that the task's code changed shape under the run.
 *
 * - `reordered`: a recorded step or wait was reached at a different position
 *   than the pass that recorded it reached it at. A step inserted ahead of
 *   recorded work shows up this way too, because everything after it moves.
 * - `missing`: the pass moved on to new work, or finished, without reaching
 *   steps or waits that earlier passes recorded. The code no longer contains
 *   them, or no longer takes the path to them.
 */
export type ReplayDriftKind = "reordered" | "missing";

/** Most step ids one drift finding names. `count` keeps the true total. */
export const MAX_DRIFT_STEP_IDS = 20;

/**
 * Offset added to `MemoEntry.seq` for an entry created while the body ran
 * operations concurrently. The position is kept under the offset so entries
 * still sort in the order they were created. No run reaches this many
 * operations.
 */
export const UNORDERED_SEQ = 2 ** 30;

/**
 * Passes in a row on which a call in the run body of one call site may start
 * a new child, without reaching the one the pass before it started, before
 * the run fails rather than start another. Only concurrent code can do that,
 * because a sequential body matches a changed payload by its order: there, a
 * payload computed afresh on every pass does it on every pass, and would
 * otherwise wait on new children forever, or start them forever. A deploy
 * that changes the payload does it once, so two deploys during one wait
 * still pass. A waited spawn (`triggerAndWait`, `batchTriggerAndWait`) is
 * stopped before it starts the next child; a `trigger` or `batchTrigger`,
 * which nothing waits on, at the end of the pass that started it. See
 * `boundSpawnMiss` and `linkMisses` in the executor.
 */
export const MAX_SPAWN_MISSES = 3;

/**
 * One kind of drift a pass observed. Results are still matched by id and the
 * run still proceeds; this is a report, never a decision.
 */
export interface ReplayDrift {
  kind: ReplayDriftKind;
  /** Distinct step ids involved, in the order the pass met them, capped at `MAX_DRIFT_STEP_IDS`. */
  stepIds: string[];
  /** Memo entries involved, which can exceed `stepIds` when an id repeats or the list is capped. */
  count: number;
}

/** What every outcome may carry besides its own fields. */
interface OutcomeReport {
  /**
   * Drift this pass observed, at most one finding per kind. Absent on a pass
   * that replayed the memo the way it was recorded. An app pass carries it in
   * its outcome frame.
   */
  drift?: ReplayDrift[];
}

export type ReplayOutcome = OutcomeReport &
  (
    | { type: "completed"; output: string; runAttempts: number }
    | { type: "failed"; error: SerializedError; aborted: boolean; runAttempts: number }
    | {
        type: "suspended";
        reason: SuspendReason;
        /** Memo key for the parked operation. Run retries omit it. */
        key?: string;
        /** Replay time. Tokens without a timeout omit it and require an external wake. */
        resumeAt?: number;
        runAttempts: number;
        /** Task body error that ended this attempt. Only `run-retry` carries one. */
        error?: SerializedError;
      }
  );

export interface ReplayOptions<P = unknown, Env = unknown> {
  run: (payload: P, ctx: TaskContext<Env>) => unknown | Promise<unknown>;
  /** SuperJSON-encoded payload fixed when the run is created. */
  payload: string;
  store: MemoStore;
  /** Clock used by waits and retries. Tests can provide a virtual clock. */
  now: () => number;
  /**
   * Task-level retry config. Applies per step (each step gets its own budget,
   * overridable via StepOptions) and to the task body. A body with no steps
   * gets the same retry budget as one step.
   */
  retry?: RetryOptions;
  /** Task body failures recorded before this pass. */
  runAttempts?: number;
  /**
   * The id of the code this pass runs (the Worker version, or the app's
   * deployment), when the host knows it. A call the body records notes it,
   * so a later pass can tell a call recorded by other code from one this
   * code made (see "Which recorded entry a call in the run body takes" in
   * the executor). Opaque: compared for equality only.
   */
  codeVersion?: string;
  /**
   * The run object hosting this pass, for the SDK's calls from the body (see
   * `EngineLink`). Only a pass that runs inside the engine has one.
   */
  link?: EngineLink;
  /**
   * Values for `ctx.run` and `ctx.environment`. Unit tests may omit them, in
   * which case the executor creates local placeholder values.
   */
  runInfo?: {
    id: string;
    taskId: string;
    queue: string;
    /** Epoch ms trigger time. */
    createdAt: number;
    tags: string[];
    idempotencyKey?: string;
    concurrencyKey?: string;
    rootId?: string;
    env: string;
    /** The schedule tick the run is for, in epoch ms. */
    schedule?: ScheduleTickInfo;
  };
  /**
   * Persisted SuperJSON metadata at the start of the pass. Reads also include
   * writes made during the current pass.
   */
  initialMetadata?: Record<string, string>;
  env?: Env;
  warn?: (message: string) => void;
  /**
   * Host hook that enqueues awaited child runs. If it is absent,
   * `triggerAndWait` rejects with `EngineError`. Batch members do not come
   * through here: they are created by the batch object itself.
   */
  spawnChildren?: (
    items: Array<{ childRunId: RunId; taskId: string; payload: string }>
  ) => Promise<void>;
  /**
   * Host hook that streams the members of one batch into its object and seals
   * it. It is the side effect the `$spawn` memo guards, so it runs once per
   * batch however many times the run replays, and it must be idempotent per
   * `(batchId, ordinal)` so a partial append that is retried adds no member
   * twice. Without it, `batchTriggerAndWait` rejects with `EngineError`.
   *
   * `waitToken` is the waitpoint the batch completes when it settles. A
   * fire-and-forget batch passes none and nothing parks on it.
   */
  createBatch?: (args: {
    batchId: BatchId;
    members: BatchMemberSpec[];
    waitToken?: string;
  }) => Promise<void>;
  /**
   * Host hook that reads one page of a settled batch's outcomes. A settled
   * batch never changes, so this is not memoized: every replay pass reads the
   * same rows straight from the batch object.
   */
  readBatchOutcomes?: (batchId: BatchId, query: BatchOutcomeQuery) => Promise<BatchOutcomePageRaw>;
  /** Store a `ctx.logger` line and its optional SuperJSON data. */
  emitLog?: (level: LogLevel, message: string, dataJson?: string) => void;
  /**
   * Record a span boundary. The hook is synchronous, like the log and metadata
   * hooks, so timing capture never adds an await to the executor. A host
   * upserts on `key` plus `execution` and must keep a closed span closed,
   * because a later pass reports the same completed wait again.
   */
  emitSpan?: (span: SpanEvent) => void;
  /** Store a `ctx.metadata` operation with a SuperJSON value. */
  metadataOp?: (op: "set" | "append", key: string, valueJson: string) => void;
  /**
   * Store a `ctx.stream` chunk by stream name and index. Replay rewrites the
   * same indices, so storage must upsert each pair.
   */
  emitStreamChunk?: (stream: string, index: number, data: string) => void;
  /**
   * Notify the host to remove stored chunks at indices greater than or equal
   * to `count`.
   */
  emitStreamEnd?: (stream: string, count: number) => void;
  /**
   * Serialized byte size above which a step result is handed to `spillValue`
   * instead of being memoized inline. Without both fields, every result is
   * memoized inline.
   */
  spillThreshold?: number;
  /**
   * Host hook that stores an oversized step result outside the memo. It
   * returns the reference persisted in the result's place. The executor awaits
   * it only for results above `spillThreshold`, so a host that cannot store
   * them may throw here.
   */
  spillValue?: (kind: "step", value: string) => Promise<string>;
  /**
   * Test hook called before each step attempt. A returned error fails the
   * attempt as if the step callback threw it.
   */
  injectStepFailure?: (stepId: string, attempt: number) => Error | undefined;
  /**
   * Host hook awaited after a `once` step's start is put in the store and
   * before its callback runs. It settles once that write is durable: a
   * Durable Object waits for its storage to commit, and an app pass sends
   * the entry to the engine and waits for the answer. Without it, `put` is
   * taken to be durable when it returns. A rejection fails the attempt
   * before its callback ran, like a thrown error (an `EngineError` as it is).
   */
  commitStart?: (entry: MemoEntry) => Promise<void>;
  /**
   * Put on a `once` step's start as `MemoEntry.startId`. `runPass` sets a
   * random one per pass. The run object's own passes set none: one run
   * object runs one of its passes at a time, so no other start can share it.
   */
  startId?: string;
  /**
   * Host hook asked before a step that is about to execute. `detach` ends
   * the pass with a zero-length suspension instead of starting the step, for
   * a host whose invocation cannot hold the step to completion.
   */
  beforeStep?: (stepId: string) => "run" | "detach";
  /**
   * Host hook asked when the body reaches a sleep or a token wait. A host
   * that returns a promise keeps the pass alive: the promise settles when the
   * sleep elapses or the token completes, and the body continues in the same
   * process, which is what keeps a browser open through a wait. `detach`
   * parks the wait the ordinary way, ending the pass. A host that returns
   * undefined parks every wait.
   */
  residentWait?: (entry: MemoEntry) => Promise<ResidentWaitResult> | undefined;
  /** Surfaced to the task body as `ctx.signal`. */
  signal?: AbortSignal;
}
