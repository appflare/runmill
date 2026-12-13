/**
 * What a chaos episode believes it did.
 *
 * The generator writes this while it works and the invariant checker reads it
 * afterwards. Nothing here is read from the engine: that is the point. The
 * model is the independent account of the workload, so a disagreement between
 * it and the engine's own state is the signal, and neither side can quietly
 * agree with the other by sharing a source.
 *
 * Rounds after this one reuse this shape. Adding a field is safe; changing
 * what an existing field means is not, because the checker's invariants are
 * written against these meanings.
 */
import type { BatchId, BulkId, ChaosFault, RunId } from "@runmill/engine";

/**
 * What the campaign decided to do about a run's waitpoint.
 *
 * `completed` means the campaign completed the token, so the run must have
 * resumed and reached a terminal state. `times-out` means the task carries its
 * own timeout and the campaign advanced the clock past it, so the run must
 * again be terminal. `left-open` means the campaign deliberately never
 * completed it and the task has no timeout, which is the one case where a run
 * sitting in `waiting` at the end is correct rather than stranded.
 */
export type WaitDisposition = "completed" | "left-open" | "times-out";

export interface ModelRun {
  runId: RunId;
  taskId: string;
  /** Queue name (unsharded) the run was routed to. */
  queue: string;
  tags: string[];
  idempotencyKey?: string;
  /** Token the run parks on, when its task waits on one. */
  tokenId?: string;
  /** Concurrency key the run was triggered with, when it had one. */
  concurrencyKey?: string;
  /** Delay the run was triggered with, in milliseconds. */
  delayMs?: number;
  wait?: WaitDisposition;
  /** The campaign asked for this run to be canceled, directly or in bulk. */
  canceled: boolean;
  /** Run id of the replay the campaign started from this one. */
  replayedBy?: RunId;
  /** Source run, when this run is itself a replay. */
  replayOf?: RunId;
  /**
   * The run is meant to fail, and its `run.failed` alert must reach the
   * capture channel.
   */
  expectAlert?: boolean;
  /**
   * The workload's own call for this run threw. The run may or may not exist;
   * the checker reports it rather than demanding a terminal state, because a
   * trigger that failed outright never promised a run.
   */
  error?: string;
}

export interface ModelBatch {
  batchId: BatchId;
  expectedMembers: number;
  /** Parent run waiting on it, for a `batch.triggerAndWait`. */
  parentRunId?: RunId;
  /** True for `triggerAndWait`, false for a fire-and-forget `batch.trigger`. */
  waited: boolean;
  /** Set when the call that started the batch threw. */
  error?: string;
}

export interface ModelBulk {
  bulkId: BulkId;
  kind: "cancel" | "replay";
  source: "selection" | "filter";
  /** Run ids handed to a selection action. Empty for a filter action. */
  selected: RunId[];
  /** Task id a filter action targets, for the checker's own recount. */
  filterTaskId?: string;
  /**
   * True once the campaign confirmed a filter action. An unconfirmed filter
   * action rests in `awaiting-confirmation` by design, so the checker only
   * demands a terminal status of the ones that were confirmed.
   */
  confirmed: boolean;
  error?: string;
}

/**
 * What the campaign believes one dynamic schedule is. `certain` is false once
 * a call on it threw, because a call that fails under chaos may or may not
 * have landed. A later call that fixes the whole state (a delete, or a create
 * that names `active`) makes it certain again.
 */
export interface ModelDynSchedule {
  id: string;
  present: boolean;
  active: boolean;
  externalId?: string;
  certain: boolean;
}

export interface ChaosModel {
  /** Seed that produced this workload. Replays the episode on its own. */
  seed: number;
  /** Fault rate the episode armed chaos at. */
  rate: number;
  /** Public environment name. */
  envName: string;
  /** Durable Object name prefix. Everything the checker reads lives under it. */
  internalEnv: string;
  runs: Map<RunId, ModelRun>;
  batches: ModelBatch[];
  bulks: ModelBulk[];
  /** Unsharded queue names the campaign put work on. */
  queues: Set<string>;
  /** Idempotency key to every run id a trigger with that key returned. */
  idempotency: Map<string, RunId[]>;
  /** Tokens the campaign completed, in order. */
  completedTokens: string[];
  /** Tags the campaign attached to at least one run. */
  tags: Set<string>;
  /** Queues the campaign paused, so the checker can prove they were resumed. */
  pausedQueues: Set<string>;
  /** Actions whose own call threw, with the step that failed. */
  workloadErrors: string[];
  /** Schedule ticks the campaign fired. */
  scheduleTicks: number;
  /** Dynamic schedules of `cx-dyn` the campaign touched, by id. */
  dynSchedules: Map<string, ModelDynSchedule>;
  /**
   * Names of the actions drawn, in order. This is the seed's determinism
   * claim made checkable: the same seed must draw the same sequence, and when
   * two episodes of one seed disagree about anything else, this says whether
   * the workload diverged or only its outcomes did.
   */
  actionTrace: string[];
  /**
   * Faults the episode injected, copied out of the injector before it was
   * disarmed. Disarming discards the live log, and the checker runs after the
   * disarm, so the report reads this rather than the injector.
   */
  faultLog: ChaosFault[];
  /** Cross-DO calls the episode made, faulted or not. */
  callCount: number;
  /** Calls seen per `role.method`, so a filter matching nothing is visible. */
  methodCounts: Record<string, number>;
  /**
   * What the queue checks after each action saw (see `checkQueuesMidFlight`):
   * the violations they found, failed hard by the sweep, and how often a
   * lane was found at its limit with a due item waiting in it, the state the
   * keyed-lane actions are there to produce.
   */
  midFlight: {
    violations: Array<{ invariant: string; message: string; detail?: Record<string, unknown> }>;
    snapshots: number;
    fullWithDue: { keyed: number; default: number };
  };
  /**
   * The engine's own account of the episode's queues (see `setQueueWatch`):
   * every default-lane count a recount found wrong, and how often a shard
   * rescued a lost dispatch or re-kicked a stale lease, by lane kind, and
   * how often a pass's admission read the default lane full with work due.
   */
  queueWatch?: { drifts: string[]; events: Record<string, number> };
}

export function newModel(args: {
  seed: number;
  rate: number;
  envName: string;
  internalEnv: string;
}): ChaosModel {
  return {
    seed: args.seed,
    rate: args.rate,
    envName: args.envName,
    internalEnv: args.internalEnv,
    runs: new Map(),
    batches: [],
    bulks: [],
    queues: new Set(),
    idempotency: new Map(),
    completedTokens: [],
    tags: new Set(),
    pausedQueues: new Set(),
    workloadErrors: [],
    scheduleTicks: 0,
    dynSchedules: new Map(),
    actionTrace: [],
    faultLog: [],
    callCount: 0,
    methodCounts: {},
    midFlight: { violations: [], snapshots: 0, fullWithDue: { keyed: 0, default: 0 } },
  };
}

/** Record a run the campaign started, or merge into one already recorded. */
export function recordRun(model: ChaosModel, run: ModelRun): void {
  const existing = model.runs.get(run.runId);
  model.runs.set(run.runId, existing ? { ...existing, ...run } : run);
  model.queues.add(run.queue);
  for (const tag of run.tags) model.tags.add(tag);
  if (run.idempotencyKey !== undefined) {
    const seen = model.idempotency.get(run.idempotencyKey) ?? [];
    seen.push(run.runId);
    model.idempotency.set(run.idempotencyKey, seen);
  }
}

/** Runs the campaign expects to have reached a terminal state. */
export function terminalExpected(model: ChaosModel): ModelRun[] {
  return [...model.runs.values()].filter(
    (r) => r.error === undefined && r.wait !== "left-open"
  );
}

/** A compact, JSON-safe form of the model, for a failure dump. */
export function summarizeModel(model: ChaosModel): Record<string, unknown> {
  return {
    seed: model.seed,
    rate: model.rate,
    internalEnv: model.internalEnv,
    runs: model.runs.size,
    batches: model.batches.length,
    bulks: model.bulks.length,
    queues: [...model.queues],
    idempotencyKeys: model.idempotency.size,
    completedTokens: model.completedTokens.length,
    pausedQueues: [...model.pausedQueues],
    scheduleTicks: model.scheduleTicks,
    dynSchedules: [...model.dynSchedules.values()],
    faults: model.faultLog.length,
    crossDOCalls: model.callCount,
    workloadErrors: model.workloadErrors,
  };
}
