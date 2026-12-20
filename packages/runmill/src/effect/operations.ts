/**
 * The core operations an app's own code calls, as Effects: reading and
 * canceling runs, dynamic schedules, waitpoints, queues, batches, bulk
 * actions, metrics and public tokens. Each reads the environment from
 * `Bindings`, as `EffectTask.trigger` does.
 *
 * These reach the engine through its Durable Object binding, as the core
 * namespaces do, so they need `layerBindings` (or a task body, where the
 * adapter provides `Bindings`). Under `layerApp` they fail with a
 * `RunmillError` that says so; an app reads runs over HTTP with
 * `runmill/client`. `publicToken` and `verifyPublicToken` work under both.
 *
 * None of these calls is recorded in a run: inside a task body, put one in
 * a `step` when what it answers decides what the body does next.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  isPayloadTooLarge,
  isReplayPayloadUnavailable,
  type BatchDirectoryRow,
  type BatchId,
  type BatchOutcomePage,
  type BulkDetail,
  type BulkDirectoryRow,
  type BulkFilter,
  type BulkId,
  type BulkRecord,
  type BulkStartResult,
  type QueuesMetrics,
  type RunId,
  type RunsMetrics,
  type RunSnapshot,
  type RunTrace,
  type WaitpointRow,
} from "@runmill/engine";
import { engineError, engineFetch, resolveAppConfig } from "../app";
import { withTaskContext } from "../context";
import { batches as coreBatches, type BatchDetail, type BatchesListOptions, type BatchGetOptions, type BatchOutcomesOptions } from "../batches";
import { bulk as coreBulk, type BulkGetOptions, type BulkListOptions, type BulkStartOptions, type BulkTarget } from "../bulk";
import {
  schedules as coreSchedules,
  ScheduleNotFoundError,
  type DynamicSchedule,
  type DynamicScheduleChanges,
  type DynamicScheduleDetail,
  type DynamicScheduleOptions,
  type SchedulesListOptions,
  type SchedulesPage,
} from "../dynamic-schedules";
import { runmillNamespace } from "../env";
import { metrics as coreMetrics, type MetricsOptions } from "../metrics";
import {
  publicToken as corePublicToken,
  scopeString,
  signingSecret,
  verifyPublicToken as coreVerifyPublicToken,
  type PublicClaims,
  type PublicScope,
} from "../public-tokens";
import { queues as coreQueues, type QueueInfo } from "../queues";
import { runs as coreRuns, type RunsListOptions } from "../runs";
import { PayloadValidationError, type TaskHandle } from "../task";
import { waitpoints as coreWaitpoints, type WaitpointsListOptions } from "../waitpoints";
import { toMillis, type DurationLike } from "./codec";
import {
  PayloadInvalid,
  PayloadTooLarge,
  ReplayPayloadUnavailable,
  RunmillError,
  ScheduleNotFound,
} from "./errors";
import { decodeStored, settle } from "./pass";
import { Bindings, type BindingsShape, CurrentRun, PassStateKey, readyBindings } from "./services";
import { encodePayload, EffectTask } from "./task";

/** A core option bag without its `env`, which comes from `Bindings`. */
type NoEnv<T> = Omit<T, "env">;

/** What a core operation can fail with, mapped to a tagged error. */
type OperationError = PayloadInvalid | PayloadTooLarge | ScheduleNotFound | ReplayPayloadUnavailable | RunmillError;

function operationErrorOf(err: unknown): OperationError {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof PayloadValidationError) return new PayloadInvalid({ message, issues: err.issues });
  if (isPayloadTooLarge(err)) return new PayloadTooLarge({ message });
  if (err instanceof ScheduleNotFoundError) return new ScheduleNotFound({ message });
  if (isReplayPayloadUnavailable(err)) return new ReplayPayloadUnavailable({ message });
  return err instanceof RunmillError ? err : new RunmillError({ message, cause: err });
}

/**
 * Run a core operation with the env from `Bindings`, in the run's context
 * inside a task body. Fails with `E`, the tagged errors the operation can
 * reach; anything unexpected is a `RunmillError`.
 */
function operation<A, E extends OperationError = RunmillError>(
  what: string,
  call: (env: unknown) => Promise<A>
): Effect.Effect<A, E, Bindings> {
  return Effect.flatMap(Effect.serviceOption(CurrentRun), (current) =>
    // Every E holds RunmillError, as the refusal below assumes too.
    Effect.flatMap(readyBindings as Effect.Effect<BindingsShape, E, Bindings>, (bindings): Effect.Effect<A, E> => {
      const env = bindings.env;
      if (!hasBinding(env) && appOf(env) !== undefined) {
        return Effect.fail(
          new RunmillError({
            message:
              `Runmill.${what} reaches the engine through its Durable Object binding, which an app on ` +
              `layerApp (or a task body on an app host) does not have. Call it where layerBindings gives ` +
              `the binding, or use runmill/client over HTTP.`,
          }) as E
        );
      }
      const ctx = Option.isSome(current) ? current.value[PassStateKey].ctx : undefined;
      const run = () => call(env);
      return settle(ctx ? withTaskContext(ctx, run) : run()).pipe(
        Effect.mapError((err) => operationErrorOf(err) as E)
      );
    })
  );
}

const hasBinding = (env: unknown): boolean =>
  runmillNamespace(env as Record<string, unknown> | undefined) !== undefined;

const appOf = (env: unknown) =>
  env !== null && typeof env === "object" ? resolveAppConfig(env as Record<string, unknown>) : undefined;

/** Read, cancel and replay runs. */
export const runs = {
  /** One page of runs, newest listed first, with `next` to pass as `after` for the rest. */
  list: (opts: NoEnv<RunsListOptions> = {}) => operation("runs.list", (env) => coreRuns.list({ ...opts, env })),

  /** The run's snapshot, or `undefined` for an unknown run. */
  get: (runId: string): Effect.Effect<RunSnapshot | undefined, RunmillError, Bindings> =>
    operation("runs.get", (env) => coreRuns.get(runId as RunId, { env })),

  /** Spans, logs and child runs of one run, or `undefined` for an unknown run. */
  trace: (runId: string, opts: { readonly logs?: number | undefined } = {}): Effect.Effect<RunTrace | undefined, RunmillError, Bindings> =>
    operation("runs.trace", (env) => coreRuns.trace(runId as RunId, { env, logs: opts.logs })),

  /**
   * Stop a run before it finishes. `canceled` is `false` when it had already
   * settled, so repeated calls are safe; `pending` when it had not started.
   */
  cancel: (runId: string): Effect.Effect<{ canceled: boolean; pending: boolean }, RunmillError, Bindings> =>
    operation("runs.cancel", (env) => coreRuns.cancel(runId as RunId, { env })),

  /**
   * Start a new run of the same task with the same tags, or `undefined` when
   * the source run is unknown. `payload` replaces the stored one, in the form
   * the run stores (a schema's JSON form), and is validated as a trigger's is.
   */
  replay: (
    runId: string,
    opts: { readonly payload?: unknown } = {}
  ): Effect.Effect<{ runId: RunId } | undefined, PayloadInvalid | PayloadTooLarge | ReplayPayloadUnavailable | RunmillError, Bindings> =>
    operation("runs.replay", (env) => coreRuns.replay(runId as RunId, { ...opts, env })),
};

/** A task a dynamic schedule fires: an Effect task or a core task handle. */
export type ScheduleTask<P = any> = EffectTask<string, P, any, any, any, any> | TaskHandle<P, any>;

/** Options of `schedules.create`. `every` takes Effect durations too. */
export interface ScheduleCreateOptions<P> extends Omit<DynamicScheduleOptions<P>, "env" | "every"> {
  readonly every?: DurationLike | undefined;
}

/** What `schedules.update` changes. `every` takes Effect durations too. */
export interface ScheduleChanges<P> extends Omit<DynamicScheduleChanges<P>, "env" | "every"> {
  readonly every?: DurationLike | undefined;
}

type ScheduleError = PayloadInvalid | PayloadTooLarge | RunmillError;

/** The core handle and payload codec of a schedule's task. */
const scheduleTarget = (task: ScheduleTask | string) =>
  task instanceof EffectTask ? { handle: task.handle, body: task.body } : { handle: task, body: undefined };

/** A payload in the form the schedule stores. */
const schedulePayload = (task: ScheduleTask, payload: unknown): Effect.Effect<unknown, PayloadInvalid> =>
  task instanceof EffectTask ? encodePayload(task.body, payload) : Effect.succeed(payload);

/** A schedule read back, its payload decoded with the task's schema. */
const decodedDetail = <P>(
  task: ScheduleTask | string,
  detail: DynamicScheduleDetail<unknown> | undefined
): Effect.Effect<DynamicScheduleDetail<P> | undefined> => {
  const { body } = scheduleTarget(task);
  if (detail === undefined || body?.payload === undefined || detail.payloadMissing) {
    return Effect.succeed(detail as DynamicScheduleDetail<P> | undefined);
  }
  return Effect.map(
    decodeStored(`the payload of schedule "${detail.key}"`, body.payload, detail.payload),
    (payload) => ({ ...detail, payload: payload as P })
  );
};

/** The payload type of a schedule's task. */
type PayloadOfTask<T> = T extends EffectTask<any, infer P, any, any, any, any> ? P : T extends TaskHandle<infer P, any> ? P : unknown;

/**
 * Schedules created at runtime, one per id within a task. An Effect task's
 * payload is stored in its schema's JSON form and read back decoded.
 */
export const schedules = {
  /** Create a schedule, or replace the one with this `id`. */
  create: <T extends ScheduleTask>(
    task: T,
    opts: ScheduleCreateOptions<PayloadOfTask<T>>
  ): Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>>, ScheduleError, Bindings> =>
    Effect.flatMap(schedulePayload(task, opts.payload), (payload) =>
      operation<DynamicScheduleDetail<unknown>, ScheduleError>("schedules.create", (env) =>
        coreSchedules.create(scheduleTarget(task).handle as TaskHandle<unknown, unknown>, {
          ...opts,
          payload,
          every: opts.every === undefined ? undefined : toMillis(opts.every),
          env,
        })
      )
    ).pipe(Effect.flatMap((detail) => decodedDetail<PayloadOfTask<T>>(task, detail) as Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>>>)),

  /** Change the fields given and keep the rest. Fails with `ScheduleNotFound` when there is none. */
  update: <T extends ScheduleTask>(
    task: T,
    changes: ScheduleChanges<PayloadOfTask<T>>
  ): Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>>, ScheduleError | ScheduleNotFound, Bindings> =>
    Effect.flatMap(
      "payload" in changes && changes.payload !== undefined ? schedulePayload(task, changes.payload) : Effect.succeed(undefined),
      (payload) =>
        operation<DynamicScheduleDetail<unknown>, ScheduleError | ScheduleNotFound>("schedules.update", (env) =>
          coreSchedules.update(scheduleTarget(task).handle as TaskHandle<unknown, unknown>, {
            ...changes,
            ...(payload === undefined ? {} : { payload }),
            every: changes.every === undefined ? undefined : toMillis(changes.every),
            env,
          })
        )
    ).pipe(Effect.flatMap((detail) => decodedDetail<PayloadOfTask<T>>(task, detail) as Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>>>)),

  /** One schedule with its payload, or `undefined` when there is none with this `id`. */
  get: <T extends ScheduleTask | string>(
    task: T,
    ref: { readonly id: string }
  ): Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>> | undefined, RunmillError, Bindings> =>
    operation("schedules.get", (env) => coreSchedules.get(scheduleTarget(task).handle, { id: ref.id, env })).pipe(
      Effect.flatMap((detail) => decodedDetail<PayloadOfTask<T>>(task, detail))
    ),

  /** Stop a schedule firing until `resume`. `undefined` when there is none. */
  pause: <T extends ScheduleTask | string>(
    task: T,
    ref: { readonly id: string }
  ): Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>> | undefined, RunmillError, Bindings> =>
    operation("schedules.pause", (env) => coreSchedules.pause(scheduleTarget(task).handle, { id: ref.id, env })).pipe(
      Effect.flatMap((detail) => decodedDetail<PayloadOfTask<T>>(task, detail))
    ),

  /** Start a paused schedule again from now. `undefined` when there is none. */
  resume: <T extends ScheduleTask | string>(
    task: T,
    ref: { readonly id: string }
  ): Effect.Effect<DynamicScheduleDetail<PayloadOfTask<T>> | undefined, RunmillError, Bindings> =>
    operation("schedules.resume", (env) => coreSchedules.resume(scheduleTarget(task).handle, { id: ref.id, env })).pipe(
      Effect.flatMap((detail) => decodedDetail<PayloadOfTask<T>>(task, detail))
    ),

  /** Delete a schedule. `true` when one existed. */
  delete: (task: ScheduleTask | string, ref: { readonly id: string }): Effect.Effect<boolean, RunmillError, Bindings> =>
    operation("schedules.delete", (env) => coreSchedules.delete(scheduleTarget(task).handle, { id: ref.id, env })),

  /** Dynamic schedules a page at a time, by task or by owner (`externalId`). */
  list: (
    opts: Omit<NoEnv<SchedulesListOptions>, "task"> & { readonly task?: ScheduleTask | string | undefined } = {}
  ): Effect.Effect<SchedulesPage, RunmillError, Bindings> =>
    operation("schedules.list", (env) =>
      coreSchedules.list({ ...opts, task: opts.task === undefined ? undefined : scheduleTarget(opts.task).handle, env })
    ),
};

/** Open waitpoint tokens. */
export const waitpoints = {
  /** Open tokens, newest first. */
  list: (opts: NoEnv<WaitpointsListOptions> = {}): Effect.Effect<WaitpointRow[], RunmillError, Bindings> =>
    operation("waitpoints.list", (env) => coreWaitpoints.list({ ...opts, env })),
  /** One token's directory row, or `undefined` when the directory does not list it. */
  get: (tokenId: string): Effect.Effect<WaitpointRow | undefined, RunmillError, Bindings> =>
    operation("waitpoints.get", (env) => coreWaitpoints.get(tokenId, { env })),
};

/** Queue depth and admission. */
export const queues = {
  /** Every configured queue and every task's default queue. */
  list: (): Effect.Effect<QueueInfo[], RunmillError, Bindings> =>
    operation("queues.list", (env) => coreQueues.list({ env })),
  /** Stop admitting new runs; triggers still enqueue. `undefined` for an unknown queue. */
  pause: (name: string): Effect.Effect<QueueInfo | undefined, RunmillError, Bindings> =>
    operation("queues.pause", (env) => coreQueues.pause(name, { env })),
  /** Admit runs again. `undefined` for an unknown queue. */
  resume: (name: string): Effect.Effect<QueueInfo | undefined, RunmillError, Bindings> =>
    operation("queues.resume", (env) => coreQueues.resume(name, { env })),
};

/** Read batches. Start them with `Runmill.batch`. */
export const batches = {
  /** Batches, newest first. */
  list: (opts: NoEnv<BatchesListOptions> = {}): Effect.Effect<BatchDirectoryRow[], RunmillError, Bindings> =>
    operation("batches.list", (env) => coreBatches.list({ ...opts, env })),
  /** One batch's headline, member runs and progress, or `undefined`. */
  get: (batchId: BatchId, opts: NoEnv<BatchGetOptions> = {}): Effect.Effect<BatchDetail | undefined, RunmillError, Bindings> =>
    operation("batches.get", (env) => coreBatches.get(batchId, { ...opts, env })),
  /** One page of member outcomes in item order. Outputs are as stored, not decoded. */
  outcomes: (batchId: BatchId, opts: NoEnv<BatchOutcomesOptions> = {}): Effect.Effect<BatchOutcomePage, RunmillError, Bindings> =>
    operation("batches.outcomes", (env) => coreBatches.outcomes(batchId, { ...opts, env })),
};

/** What a bulk action acts on: run ids, or every run a filter matches. */
export type BulkRunTarget = ReadonlyArray<string> | { readonly filter: BulkFilter };

const bulkTarget = (target: BulkRunTarget): BulkTarget =>
  isRunList(target) ? ([...target] as RunId[]) : { filter: target.filter };

const isRunList = (target: BulkRunTarget): target is ReadonlyArray<string> => Array.isArray(target);

/** Replay or cancel many runs as one action. */
export const bulk = {
  /** Replay runs by id, or every run a filter matches (which waits for `confirm`). */
  replay: (target: BulkRunTarget, opts: NoEnv<BulkStartOptions> = {}): Effect.Effect<BulkStartResult, RunmillError, Bindings> =>
    operation("bulk.replay", (env) => coreBulk.replay(bulkTarget(target), { ...opts, env })),
  /** Cancel runs by id, or every run a filter matches (which waits for `confirm`). */
  cancel: (target: BulkRunTarget, opts: NoEnv<BulkStartOptions> = {}): Effect.Effect<BulkStartResult, RunmillError, Bindings> =>
    operation("bulk.cancel", (env) => coreBulk.cancel(bulkTarget(target), { ...opts, env })),
  /** One action's record and a page of its targets, or `undefined`. */
  get: (bulkId: BulkId, opts: NoEnv<BulkGetOptions> = {}): Effect.Effect<BulkDetail | undefined, RunmillError, Bindings> =>
    operation("bulk.get", (env) => coreBulk.get(bulkId, { ...opts, env })),
  /** Actions, newest first. */
  list: (opts: NoEnv<BulkListOptions> = {}): Effect.Effect<BulkDirectoryRow[], RunmillError, Bindings> =>
    operation("bulk.list", (env) => coreBulk.list({ ...opts, env })),
  /** Let a filter action act on what it resolved. */
  confirm: (bulkId: BulkId): Effect.Effect<BulkRecord | undefined, RunmillError, Bindings> =>
    operation("bulk.confirm", (env) => coreBulk.confirm(bulkId, { env })),
  /** Stop an action; operations already issued are not undone. */
  abort: (bulkId: BulkId): Effect.Effect<BulkRecord | undefined, RunmillError, Bindings> =>
    operation("bulk.abort", (env) => coreBulk.abort(bulkId, { env })),
};

/** Run and queue metrics. */
export const metrics = {
  /** Runs by status over the range, and per-task durations. */
  runs: (opts: NoEnv<MetricsOptions> = {}): Effect.Effect<RunsMetrics, RunmillError, Bindings> =>
    operation("metrics.runs", (env) => coreMetrics.runs({ ...opts, env })),
  /** Depth series per queue. */
  queues: (opts: NoEnv<MetricsOptions> = {}): Effect.Effect<QueuesMetrics, RunmillError, Bindings> =>
    operation("metrics.queues", (env) => coreMetrics.queues({ ...opts, env })),
};

/**
 * Mint a JWT that grants one scope: a run, a tag, a trigger or a waitpoint.
 * With the binding it is signed here; under `layerApp` the engine mints it,
 * so it carries the engine's signing key.
 */
export const publicToken = (
  scope: PublicScope,
  opts: { readonly expiresIn?: DurationLike | undefined } = {}
): Effect.Effect<string, RunmillError, Bindings> =>
  Effect.flatMap(Bindings, (bindings) => {
    const expiresIn = opts.expiresIn === undefined ? undefined : toMillis(opts.expiresIn);
    const app = hasBinding(bindings.env) ? undefined : appOf(bindings.env);
    if (app === undefined) {
      return operation("publicToken", (env) => corePublicToken(scope, { env, expiresIn }));
    }
    return settle(
      (async () => {
        const res = await engineFetch(app, "/api/tokens", {
          method: "POST",
          body: JSON.stringify({ scope: scopeString(scope), expiresIn: expiresIn === undefined ? undefined : `${expiresIn}ms` }),
        });
        if (!res.ok) throw await engineError(res, "minting a public token");
        return ((await res.json()) as { token: string }).token;
      })()
    ).pipe(Effect.mapError((err) => operationErrorOf(err) as RunmillError));
  });

/**
 * Check a public token's signature and expiry with the signing key in
 * `Bindings` (`RUNMILL_SIGNING_KEY`, or else `RUNMILL_API_KEY`). `undefined`
 * for a token that does not verify.
 */
export const verifyPublicToken = (token: string): Effect.Effect<PublicClaims | undefined, RunmillError, Bindings> =>
  Effect.flatMap(Bindings, (bindings) => {
    const secret = signingSecret((bindings.env ?? {}) as Record<string, unknown>);
    if (secret === undefined) {
      return Effect.fail(
        new RunmillError({ message: "verifyPublicToken: set RUNMILL_SIGNING_KEY or RUNMILL_API_KEY in the bindings" })
      );
    }
    return Effect.promise(() => coreVerifyPublicToken(token, secret));
  });

export type {
  BatchDetail,
  DynamicSchedule,
  DynamicScheduleDetail,
  PublicClaims,
  PublicScope,
  QueueInfo,
  SchedulesPage,
};
