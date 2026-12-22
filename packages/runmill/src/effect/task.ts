/**
 * Effect tasks and schedules: their definitions, how they are triggered,
 * and `provide`, which turns them into the task handles the engine runs.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import superjson from "superjson";
import {
  EngineError,
  type BatchMemberOptions,
  type BatchOutcomeQuery,
  type BatchTriggerResult,
  type RunSnapshot,
  type TaskContext,
  type TaskRetention,
} from "@runmill/engine";
import { batch as coreBatch } from "../ambient";
import { withRunmill, withTaskContext } from "../context";
import type { EnvInfo } from "../env";
import type { Role } from "@runmill/engine";
import type { QueueInput } from "../queue";
import type { PublicRun } from "../client/subscriptions";
import { ScheduleHandle, type SchedulePayload } from "../schedule";
import {
  TaskHandle,
  type BoundInvocation,
  type ChildOutcome,
  type PayloadArgs,
  type RunHandle,
  type TriggerOptions as CoreTriggerOptions,
} from "../task";
import { payloadStandardSchema, toMillis, unserializablePart, encodeJson, type AnySchema, type DurationLike } from "./codec";
import {
  ChildRunFailed,
  PayloadInvalid,
  ResultTimeout,
  RunFailed,
  RunmillError,
  triggerErrorOf,
  type TriggerError,
} from "./errors";
import { runmillError, waitSpan, wrapWaitUntil, type Schema } from "./ops";
import { changes as runChanges, namedStream } from "./realtime";
import {
  bodyState,
  decodeStored,
  engineCall,
  outsideStep,
  runBody,
  settle,
  type BodyDef,
  type ServiceSource,
} from "./pass";
import { registerHostable, type HostServices } from "./host";
import { Bindings, CurrentRun, PassStateKey, readyBindings } from "./services";
import { bodyRetry, type RetryOptions } from "./retry";
import { span } from "./tracing";
import type { ClientForm } from "./wire";

/** What Runmill provides a task body itself: it needs no layer for these. */
export type Provided = CurrentRun | Bindings | Scope.Scope;

/** Options of `task.trigger`. */
export interface TriggerOptions
  extends Omit<CoreTriggerOptions, "env" | "delay" | "publicTokenExpiresIn" | "parentRunId" | "rootRunId"> {
  readonly delay?: DurationLike | undefined;
  readonly publicTokenExpiresIn?: DurationLike | undefined;
}

/** Options of `task.triggerAndWait`. */
export interface TriggerAndWaitOptions {
  /** Names the call in the run body in place of its payload (see the core `triggerAndWait`). */
  readonly idempotencyKey?: string | undefined;
}

/** A task's definition. */
export interface TaskDef<Id extends string, P, A, E, R, PI = P, AI = A> {
  readonly id: Id;
  /**
   * Effect schema of the payload. Triggers take its `Type`; the run stores
   * its JSON form (`Schema.toCodecJson`), and the body gets the decoded
   * value on every pass. Omitted, the payload type is the `run` parameter's,
   * and the payload is stored through SuperJSON as it is.
   */
  readonly payload?: (Schema<P> & { readonly Encoded: PI }) | undefined;
  /**
   * Effect schema of the output. The run stores its JSON form;
   * `triggerAndWait` and `Run.result` decode it.
   */
  readonly success?: (Schema<A> & { readonly Encoded: AI }) | undefined;
  readonly queue?: QueueInput | undefined;
  /**
   * The body's retry budget, which steps inherit. `while`, `until` and
   * `delay` judge the body's typed failures (see `RetryOptions`); an uncaught
   * `ChildRunFailed` is never retried.
   */
  readonly retry?: RetryOptions<E> | undefined;
  /**
   * How long this task's finished runs are kept, overriding
   * `createRunmill({ retention })` for each period given (see the core
   * `task`). Each period is at least 10 minutes.
   */
  readonly retention?: Retention | undefined;
  /**
   * The lowest role that sees this task's run data (see the core `task`).
   * Defaults to `createRunmill({ auth: { dataRole } })`, else `"operator"`.
   */
  readonly dataRole?: Role | undefined;
  readonly enabled?: ((env: EnvInfo) => boolean) | undefined;
  /**
   * The body. It runs from the top on every pass; `Runmill.step` results
   * are stored, waits park the run. Its typed failures fail the attempt and
   * are retried under the task's `retry`.
   */
  readonly run: (payload: P) => Effect.Effect<A, E, R>;
}

/** A task's own retention periods, in any duration `Runmill.sleep` takes. */
export interface Retention {
  readonly completedRuns?: DurationLike | undefined;
  readonly failedRuns?: DurationLike | undefined;
}

/**
 * The periods in milliseconds, for the core handle, which checks them. A
 * value that is not an object is passed on as it is, for the engine to refuse.
 */
function retentionMillis(id: string, retention: Retention | undefined): TaskRetention | undefined {
  if (typeof retention !== "object" || retention === null) return retention;
  const ms = (key: "completedRuns" | "failedRuns"): number | undefined => {
    const input = retention[key];
    if (input === undefined) return undefined;
    try {
      return toMillis(input);
    } catch (err) {
      throw new EngineError(`task "${id}": retention.${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return { completedRuns: ms("completedRuns"), failedRuns: ms("failedRuns") };
}

/** A schedule's definition: a task whose payload is the tick. */
export interface ScheduleDef<Id extends string, A, E, R> {
  readonly id: Id;
  readonly cron?: string | undefined;
  /** Fixed interval used when `cron` is omitted. */
  readonly every?: DurationLike | undefined;
  readonly timezone?: string | undefined;
  readonly queue?: string | undefined;
  readonly retry?: RetryOptions<E> | undefined;
  /** How long the schedule's runs are kept, as on `task`. */
  readonly retention?: Retention | undefined;
  /** Who sees the schedule's run data, as on `task`. */
  readonly dataRole?: Role | undefined;
  /** Schedules recur in every environment unless this says otherwise. */
  readonly enabled?: ((env: EnvInfo) => boolean) | undefined;
  readonly success?: Schema<A> | undefined;
  readonly run: (payload: SchedulePayload) => Effect.Effect<A, E, R>;
}

/** A task invocation bound by `task.with(payload)`, for `batch`. */
export interface Bound<A> {
  readonly task: EffectTask<string, any, A, any, any, any>;
  readonly payload: unknown;
  readonly options?: BatchMemberOptions | undefined;
}

const toHandle = Symbol.for("runmill/effect/toHandle");

/**
 * A task whose body is an Effect. It owns the core `TaskHandle` it triggers
 * through (`handle`), made where the task is defined, so triggering works
 * before any layer is given. The handle that runs the body comes from
 * `Runmill.provide`; this one fails a run it is asked to execute.
 *
 * `R` is the services the body needs beyond what Runmill provides.
 */
export class EffectTask<Id extends string, P, A, R, PI = never, AI = never> {
  /** Type only: the services the body requires. */
  declare readonly "~services": R;
  /** Type only: the payload and output types. */
  declare readonly "~types": { readonly payload: P; readonly success: A };
  /**
   * Type only: what the typed HTTP client (`createClient<typeof tasks>`)
   * sends and gets back, which is what the run stores: a schema's JSON
   * form, or the value itself without one (see `ClientForm`). A structural
   * marker, so the client's types need nothing from Effect.
   */
  declare readonly "~client": {
    readonly id: Id;
    readonly payload: ClientForm<P, PI>;
    readonly output: ClientForm<A, AI>;
  };

  readonly handle: TaskHandle<any, any, Id>;
  readonly body: BodyDef;

  constructor(
    readonly id: Id,
    body: BodyDef,
    handle: TaskHandle<any, any, Id>
  ) {
    this.body = body;
    this.handle = handle;
  }

  /**
   * Start a run of this task without waiting for it. Outside a task body
   * it needs `Bindings`; inside one the adapter provides them, and the call
   * is recorded, so a replay gets the run the first pass started (inside a
   * step, against the step).
   */
  trigger(...args: PayloadArgs<P, [opts?: TriggerOptions]>): Effect.Effect<Run<A>, TriggerError, Bindings> {
    const [payload, opts = {}] = args as [P, TriggerOptions?];
    return Effect.flatMap(encodePayload(this.body, payload), (encoded) =>
      Effect.flatMap(Effect.serviceOption(CurrentRun), (current) =>
        Effect.flatMap(readyBindings, (bindings) => {
          const ctx = Option.isSome(current) ? current.value[PassStateKey].ctx : undefined;
          const coreOpts: CoreTriggerOptions = {
            ...opts,
            delay: opts.delay === undefined ? undefined : toMillis(opts.delay),
            publicTokenExpiresIn: opts.publicTokenExpiresIn === undefined ? undefined : toMillis(opts.publicTokenExpiresIn),
            env: bindings.env,
          };
          const call = () =>
            withRunmill(bindings.env, wrapWaitUntil(bindings.waitUntil), () =>
              this.handle.trigger(...([encoded, coreOpts] as PayloadArgs<unknown, [opts?: CoreTriggerOptions]>))
            );
          return settle(ctx ? withTaskContext(ctx, call) : call()).pipe(
            Effect.catch(failTrigger),
            Effect.map((handle) => new Run<A>(handle, this.body.success, ctx)),
            (trigger) =>
              span(`Runmill.trigger ${this.id}`, { "runmill.trigger.task_id": this.id }, trigger, {
                kind: "producer",
                end: (exit) =>
                  exit._tag === "Success"
                    ? { "runmill.trigger.run_id": exit.value.runId, "runmill.trigger.deduplicated": exit.value.deduplicated }
                    : undefined,
              })
          );
        })
      )
    );
  }

  /**
   * Start this task as a child of the current run and wait for its output.
   * Only in a task body. A failed or canceled child fails with
   * `ChildRunFailed`. The call holds the run's step turn until the child
   * settles or the run parks on it, so a step beside it waits.
   */
  triggerAndWait(
    ...args: PayloadArgs<P, [opts?: TriggerAndWaitOptions]>
  ): Effect.Effect<A, ChildRunFailed | TriggerError, CurrentRun> {
    const [payload, opts = {}] = args as [P, TriggerAndWaitOptions?];
    return Effect.flatMap(bodyState(`${this.id}.triggerAndWait`), (state) =>
      Effect.flatMap(encodePayload(this.body, payload), (encoded) =>
        engineCall(
          state,
          `triggerAndWait of "${this.id}"`,
          () =>
            withTaskContext(state.ctx, () =>
              this.handle.triggerAndWait(
                ...([encoded, { idempotencyKey: opts.idempotencyKey }] as PayloadArgs<unknown, [opts?: TriggerAndWaitOptions]>)
              )
            ) as Promise<ChildOutcome<unknown>>,
        ).pipe(
          Effect.catch(failTrigger),
          Effect.flatMap((outcome): Effect.Effect<A, ChildRunFailed> =>
            outcome.ok
              ? (decodeStored(`the output of a "${this.id}" child`, this.body.success, outcome.output) as Effect.Effect<A>)
              : Effect.fail(new ChildRunFailed({ taskId: this.id, error: outcome.error }))
          ),
          (call) =>
            waitSpan(state, `Runmill.triggerAndWait ${this.id}`, { "runmill.wait.kind": "child", "runmill.trigger.task_id": this.id }, call)
        )
      )
    );
  }

  /** Bind a payload for `Runmill.batch.trigger` and `Runmill.batch.triggerAndWait`. */
  with(...args: PayloadArgs<P, [opts?: BatchMemberOptions]>): Bound<A> {
    const [payload, options] = args as [P, BatchMemberOptions?];
    return { task: this as EffectTask<string, any, A, any, any, any>, payload, options };
  }

  /** @internal The handle that runs the body, with its services from `source` (and `host`). */
  [toHandle](source: ServiceSource, host?: HostServices): TaskHandle<any, any, Id> {
    return new TaskHandle({ ...this.handle.def, run: runBody(this.body, source, host) });
  }
}

/** An Effect schedule: an `EffectTask` whose payload is the tick, with a `ScheduleHandle`. */
export class EffectSchedule<Id extends string, A, R> extends EffectTask<Id, SchedulePayload, A, R> {
  declare readonly handle: ScheduleHandle<any> & TaskHandle<any, any, Id>;

  /** @internal */
  override [toHandle](source: ServiceSource, host?: HostServices): TaskHandle<any, any, Id> {
    const def = (this.handle as ScheduleHandle<any>).scheduleDef;
    return new ScheduleHandle({ ...def, run: runBody(this.body, source, host) }) as unknown as TaskHandle<any, any, Id>;
  }
}

/** The run a task handle that was not passed through `provide` would execute. */
const unprovided = (id: string) => (): never => {
  throw new EngineError(
    `task "${id}" is an Effect task, and this handle cannot run its body: pass the task through ` +
      `Runmill.provide([...tasks], layer) and give createRunmill (or serve, or the test engine) ` +
      `the handles it returns.`
  );
};

/**
 * Define a task whose body is an Effect.
 *
 * ```ts
 * export const sendReceipt = Runmill.task({
 *   id: "send-receipt",
 *   payload: Schema.Struct({ orderId: Schema.String }),
 *   run: Effect.fn("send-receipt")(function* (payload) {
 *     const order = yield* Runmill.step("load-order", orders.get(payload.orderId), { success: Order });
 *     yield* Runmill.sleep("1 day");
 *     return yield* Runmill.step("send", mailer.send(order));
 *   }),
 * });
 * ```
 */
export function task<const Id extends string, P = void, A = unknown, E = unknown, R = never, PI = never, AI = never>(
  def: TaskDef<Id, P, A, E, R, PI, AI>
): EffectTask<Id, P, A, Exclude<R, Provided>, PI, AI> {
  const body: BodyDef = { id: def.id, payload: def.payload, success: def.success, run: def.run };
  const handle = new TaskHandle<any, any, Id>({
    id: def.id,
    queue: def.queue,
    retry: bodyRetry(def.retry),
    retention: retentionMillis(def.id, def.retention),
    dataRole: def.dataRole,
    enabled: def.enabled,
    schema: def.payload === undefined ? undefined : payloadStandardSchema(def.payload),
    run: unprovided(def.id),
  });
  return new EffectTask(def.id, body, handle);
}

/** Define a schedule whose body is an Effect. It gets `{ scheduledAt }`. */
export function schedule<const Id extends string, A = unknown, E = unknown, R = never>(
  def: ScheduleDef<Id, A, E, R>
): EffectSchedule<Id, A, Exclude<R, Provided>> {
  const body: BodyDef = { id: def.id, payload: undefined, success: def.success, run: def.run };
  const handle = new ScheduleHandle<any>({
    id: def.id,
    cron: def.cron,
    every: def.every === undefined ? undefined : toMillis(def.every),
    timezone: def.timezone,
    queue: def.queue,
    retry: bodyRetry(def.retry),
    retention: retentionMillis(def.id, def.retention),
    dataRole: def.dataRole,
    enabled: def.enabled,
    run: unprovided(def.id),
  });
  return new EffectSchedule(def.id, body, handle as unknown as TaskHandle<any, any, Id>);
}

/** A payload in the form the run stores, or why it cannot be. */
export function encodePayload(body: BodyDef, payload: unknown): Effect.Effect<unknown, PayloadInvalid> {
  if (body.payload !== undefined) {
    const encoded = encodeJson(body.payload, payload);
    return encoded.ok
      ? Effect.succeed(encoded.value)
      : Effect.fail(
          new PayloadInvalid({
            message: `invalid payload for task "${body.id}": ${encoded.message}`,
            issues: [{ message: encoded.message }],
          })
        );
  }
  const bad = unserializablePart(payload);
  if (bad === undefined) return Effect.succeed(payload);
  const message =
    `the payload of task "${body.id}" holds ${bad.what} at ${bad.path}, which a run cannot store as ` +
    `itself. Give the task a payload schema.`;
  return Effect.fail(new PayloadInvalid({ message, issues: [{ message }] }));
}

const failTrigger = (err: unknown): Effect.Effect<never, TriggerError> => {
  const mapped = triggerErrorOf(err);
  return mapped ? Effect.fail(mapped) : Effect.die(err);
};

/**
 * A run a trigger started: the core `RunHandle`, with Effect methods and
 * the output decoded with the task's `success` schema.
 */
export class Run<A> {
  readonly runId: string;
  readonly taskId: string;
  /** True when the trigger was answered with a run that already existed (see `RunHandle`). */
  readonly deduplicated: boolean;
  /** The run's snapshot. */
  readonly state: Effect.Effect<RunSnapshot, RunmillError>;
  readonly #handle: RunHandle<unknown>;
  readonly #success: AnySchema | undefined;
  readonly #ctx: TaskContext | undefined;

  constructor(handle: RunHandle<unknown>, success: AnySchema | undefined, ctx: TaskContext | undefined) {
    this.#handle = handle;
    this.#success = success;
    this.#ctx = ctx;
    this.runId = handle.runId;
    this.taskId = handle.taskId;
    this.deduplicated = handle.deduplicated;
    this.state = Effect.suspend(() => settle(this.#in(() => handle.state()))).pipe(Effect.mapError(runmillError));
  }

  /**
   * JWT that grants read access to the run, minted with a trigger made
   * outside a task body. A run triggered inside a body has none: reading it
   * throws, as on `RunHandle`; use `publicToken`.
   */
  get publicAccessToken(): string {
    return this.#handle.publicAccessToken;
  }

  /** The core handle. */
  get handle(): RunHandle<unknown> {
    return this.#handle;
  }

  /** Mint a JWT that grants read access to the run. */
  publicToken(opts: { readonly expiresIn?: DurationLike | undefined } = {}): Effect.Effect<string, RunmillError> {
    const expiresIn = opts.expiresIn === undefined ? undefined : toMillis(opts.expiresIn);
    return Effect.suspend(() => settle(this.#in(() => this.#handle.publicToken({ expiresIn })))).pipe(
      Effect.mapError(runmillError)
    );
  }

  /**
   * Stop the run before it finishes, as `runs.cancel` does: `false` when it
   * had already settled, so repeated calls are safe. Over HTTP it needs the
   * API key. Not recorded: in a task body, a replay cancels again.
   */
  cancel(): Effect.Effect<boolean, RunmillError> {
    return Effect.suspend(() => settle(this.#in(() => this.#handle.cancel()))).pipe(Effect.mapError(runmillError));
  }

  /**
   * Poll until the run settles (every 25 ms, for 30 seconds by default) and
   * decode its output. Polling is not a durable operation: in a task body,
   * wait on a child with `triggerAndWait`.
   */
  result(
    opts: { readonly timeout?: DurationLike | undefined } = {}
  ): Effect.Effect<A, RunFailed | ResultTimeout | RunmillError> {
    return Effect.suspend(() => {
      const deadline = Date.now() + (opts.timeout === undefined ? 30_000 : toMillis(opts.timeout));
      const poll: Effect.Effect<A, RunFailed | ResultTimeout | RunmillError> = Effect.flatMap(
        settle(this.#in(() => this.#handle.state())).pipe(Effect.option),
        (snap) => {
          const s = Option.getOrUndefined(snap);
          if (s?.status === "completed") {
            return decodeStored(
              `the output of run ${this.runId}`,
              this.#success,
              s.output === undefined ? undefined : superjson.parse(s.output)
            ) as Effect.Effect<A>;
          }
          if (s?.status === "failed" || s?.status === "canceled") {
            return Effect.fail(
              new RunFailed({
                runId: this.runId,
                status: s.status,
                error: { name: s.error?.name ?? "Error", message: s.error?.message ?? "unknown" },
              })
            );
          }
          if (Date.now() > deadline) {
            return Effect.fail(new ResultTimeout({ runId: this.runId, status: s?.status ?? "unknown" }));
          }
          return Effect.flatMap(Effect.sleep(25), () => poll);
        }
      );
      return poll;
    });
  }

  /**
   * The run's snapshots as it changes, over its WebSocket feed: the one it
   * has when the stream starts, then one per change of status or metadata,
   * ending with the first final one (`completed`, `failed`, `canceled`).
   * A completed run's output is decoded with the task's `success` schema.
   * Waits for a queued run to start. Interrupting the stream closes the
   * feed. Not a durable operation: in a task body, wait with
   * `triggerAndWait`.
   */
  get changes(): Stream.Stream<PublicRun<A>, RunmillError, Bindings> {
    return runChanges<A>({ handle: this.#handle, success: this.#success, ctx: this.#ctx });
  }

  /**
   * The chunks of the run's stream `name` (what `Runmill.stream(name, ...)`
   * writes, each chunk as the text the run stores), in order and each once:
   * those stored when the stream starts, then the rest as they arrive. It
   * ends when the run's stream ends or the run is final. Interrupting it
   * closes the feed.
   */
  stream(name: string): Stream.Stream<string, RunmillError, Bindings> {
    return namedStream({ handle: this.#handle, success: this.#success, ctx: this.#ctx }, name);
  }

  #in<T>(fn: () => T): T {
    return this.#ctx ? withTaskContext(this.#ctx, fn) : fn();
  }
}

/** The output type of a list of bound invocations. */
type OutputOfBound<Items extends ReadonlyArray<Bound<any>>> = Items[number] extends Bound<infer A> ? A : never;

/** One member outcome of a waited batch. */
export type BatchOutcome<A> = {
  readonly ordinal: number;
  readonly taskId: string;
  readonly runId?: string | undefined;
} & ({ readonly ok: true; readonly output: A } | { readonly ok: false; readonly error: { name: string; message: string } });

/** What `batch.triggerAndWait` gives: totals and a paged reader of member outcomes. */
export interface BatchResult<A> {
  readonly batchId: string;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly canceled: number;
  /** One page of member outcomes in item order, outputs decoded with each task's `success` schema. */
  outcomes(
    query?: BatchOutcomeQuery
  ): Effect.Effect<{ readonly outcomes: ReadonlyArray<BatchOutcome<A>>; readonly cursor?: number | undefined }, RunmillError>;
}

/** The members of a batch as the core takes them, payloads in the form a run stores. */
const coreMembers = (items: ReadonlyArray<Bound<any>>): Effect.Effect<Array<BoundInvocation<unknown, unknown>>, PayloadInvalid> =>
  Effect.forEach(items, (item) =>
    Effect.map(encodePayload(item.task.body, item.payload), (payload) => ({
      taskId: item.task.id,
      payload,
      options: item.options,
    }))
  );

/** Start many runs as one batch. */
export const batch = {
  /**
   * Start every bound invocation as one batch and return once it is
   * sealed. Inside a task body the call is recorded, so a replay reports
   * the same batch; outside one it needs `Bindings`.
   */
  trigger: (
    items: ReadonlyArray<Bound<any>>,
    opts: { readonly chunk?: number | undefined } = {}
  ): Effect.Effect<BatchTriggerResult, TriggerError, Bindings> =>
    Effect.flatMap(coreMembers(items), (members) =>
      Effect.flatMap(Effect.serviceOption(CurrentRun), (current) =>
        Effect.flatMap(readyBindings, (bindings) => {
          if (Option.isNone(current)) {
            return settle(
              withRunmill(bindings.env, wrapWaitUntil(bindings.waitUntil), () =>
                coreBatch.trigger(members, { env: bindings.env, chunk: opts.chunk })
              )
            ).pipe(Effect.catch(failTrigger));
          }
          return Effect.flatMap(outsideStep(current.value[PassStateKey], "Runmill.batch.trigger"), (state) =>
            engineCall(state, "batch.trigger", () => withTaskContext(state.ctx, () => coreBatch.trigger(members))).pipe(
              Effect.catch(failTrigger)
            )
          );
        })
      )
    ),

  /**
   * Start every bound invocation as one batch and park until all of it
   * settles. Only in a task body. A failed member is an `{ ok: false }`
   * outcome, not a failure of the parent.
   */
  triggerAndWait: <const Items extends ReadonlyArray<Bound<any>>>(
    items: Items
  ): Effect.Effect<BatchResult<OutputOfBound<Items>>, TriggerError, CurrentRun> =>
    Effect.flatMap(bodyState("Runmill.batch.triggerAndWait"), (state) =>
      Effect.flatMap(coreMembers(items), (members) =>
        engineCall(state, "batch.triggerAndWait", () => withTaskContext(state.ctx, () => coreBatch.triggerAndWait(members))).pipe(
          Effect.catch(failTrigger),
          Effect.map(
            (result): BatchResult<OutputOfBound<Items>> => ({
              batchId: result.batchId,
              total: result.total,
              succeeded: result.succeeded,
              failed: result.failed,
              canceled: result.canceled,
              outcomes: (query) =>
                settle(withTaskContext(state.ctx, () => result.outcomes(query))).pipe(
                  Effect.mapError(runmillError),
                  Effect.flatMap((page) =>
                    Effect.map(
                      Effect.forEach(page.outcomes, (row) => {
                        if (!row.ok) return Effect.succeed(row as BatchOutcome<OutputOfBound<Items>>);
                        const schema = items[row.ordinal]?.task.body.success;
                        return Effect.map(
                          decodeStored(`the output of batch member ${row.ordinal}`, schema, row.output),
                          (output) => ({ ...row, output }) as BatchOutcome<OutputOfBound<Items>>
                        );
                      }),
                      (outcomes) => ({ outcomes, cursor: page.cursor })
                    )
                  )
                ),
            })
          )
        )
      )
    ),
};

/** The services the bodies of `Tasks` need. */
export type ServicesOf<Tasks extends ReadonlyArray<unknown>> = Tasks[number] extends infer T
  ? T extends EffectTask<any, any, any, infer R>
    ? R
    : never
  : never;

/** A compile error naming the services a layer leaves missing. */
type Covers<Needed, Given> = [Exclude<Needed, Given>] extends [never]
  ? unknown
  : { readonly "Runmill.provide: services the tasks need and the layer does not give": Exclude<Needed, Given> };

/** What `provide` takes: Effect tasks and schedules, and core handles, which pass through. */
export type ProvidableTask = EffectTask<any, any, any, any, any, any> | TaskHandle<any, any, any>;

/**
 * Turn Effect tasks into the task handles `createRunmill({ tasks })`,
 * `serve`, the runner and the test engine take. The services the bodies
 * need come from:
 *
 * - a `Layer` that may need `Bindings`: built once per pass, in the pass
 *   scope, and closed when the pass ends;
 * - a `ManagedRuntime` you own: built once, shared by every pass in the
 *   isolate, disposed by you. On Workers, keep request-bound I/O out of it:
 *   a connection or stream opened while one request (or pass) runs cannot
 *   be used from another, so a database client or socket the runtime opens
 *   on its first pass fails on the next. Build those in a `Layer`, per pass;
 * - nothing, when no body needs a service.
 *
 * The layer's output must cover what every task needs. Core task handles in
 * the list are returned unchanged.
 */
export function provide<const Tasks extends ReadonlyArray<ProvidableTask>>(
  tasks: Tasks & Covers<ServicesOf<Tasks>, never>
): Array<TaskHandle<any, any>>;
export function provide<const Tasks extends ReadonlyArray<ProvidableTask>, ROut, E>(
  tasks: Tasks,
  layer: Layer.Layer<ROut, E, Bindings> & Covers<ServicesOf<Tasks>, ROut>
): Array<TaskHandle<any, any>>;
export function provide<const Tasks extends ReadonlyArray<ProvidableTask>, ROut, E>(
  tasks: Tasks,
  runtime: ManagedRuntime.ManagedRuntime<ROut, E> & Covers<ServicesOf<Tasks>, ROut>
): Array<TaskHandle<any, any>>;
export function provide(
  tasks: ReadonlyArray<ProvidableTask>,
  services?: Layer.Layer<any, any, any> | ManagedRuntime.ManagedRuntime<any, any>
): Array<TaskHandle<any, any>> {
  let source: ServiceSource;
  if (services === undefined) {
    source = () => Effect.succeed(Context.empty() as Context.Context<any>);
  } else if (ManagedRuntime.isManagedRuntime(services)) {
    const runtime = services;
    source = () => runtime.contextEffect as Effect.Effect<Context.Context<any>, unknown>;
  } else if (Layer.isLayer(services)) {
    const layer = services as Layer.Layer<any, unknown, Bindings>;
    source = (scope) => Layer.buildWithScope(layer, scope);
  } else {
    throw new TypeError("Runmill.provide: the second argument must be a Layer or a ManagedRuntime");
  }
  return tasks.map((t) => {
    if (!(t instanceof EffectTask)) return t;
    const handle = t[toHandle](source);
    registerHostable(handle, (host) => t[toHandle](source, host));
    return handle;
  });
}
