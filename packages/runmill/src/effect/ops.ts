/**
 * The operations of a task body: steps, waits, tokens, metadata and streams.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import superjson from "superjson";
import {
  AbortRunError,
  EngineError,
  errorDetailOf,
  MAX_ERROR_DETAIL,
  passHoldOf,
  StepError,
  StepOutcomeUnknown as StepOutcomeUnknownError,
  WaitpointTimeoutError,
  withErrorDetail,
  type StepContext,
} from "@runmill/engine";
import { wait as coreWait, type WaitToken } from "../ambient";
import { currentTaskContext, withRunmill, withTaskContext } from "../context";
import { AbortRun, errorInfoOf, RunmillError, StepFailed, StepOutcomeUnknown, WaitTimeout } from "./errors";
import { decodeJson, encodeJson, toDate, toMillis, unserializablePart, type AnySchema, type DurationLike } from "./codec";
import {
  bodyState,
  decodeStored,
  encodeOutput,
  endedOrCanceled,
  engineCall,
  engineErrors,
  errorOfCause,
  interruptOnPassOver,
  settle,
  typedFailureError,
} from "./pass";
import { Bindings, CurrentRun, currentRunOf, PassStateKey, readyBindings, type PassState } from "./services";
import { stepRetry, type RetryOptions } from "./retry";
import { defined, span } from "./tracing";

/** Options of `step`. */
export interface StepOptions<A = unknown, E = unknown> {
  /**
   * The step's retry budget, over the task's. Every failed attempt counts,
   * typed or defect. `while`, `until` and `delay` judge a typed failure: one
   * they do not retry ends the step at once, as an exhausted step does (see
   * `RetryOptions`).
   */
  readonly retry?: RetryOptions<E> | undefined;
  /**
   * Time each attempt may take. An attempt that runs longer is interrupted,
   * which counts as a failed attempt (a defect, so an exhausted step fails
   * with `StepFailed` named `TimeoutError`). On a `once` step it fails the
   * step with `StepOutcomeUnknown` instead, and is not retried: the effect
   * was cut off without saying whether it took effect.
   */
  readonly timeout?: DurationLike | undefined;
  /**
   * Run each attempt at most once. Before the effect runs, the engine
   * stores that the attempt started, and the effect begins only once that
   * write is durable. A pass that finds an attempt started with no outcome
   * stored (the pass running it was cut off) fails the step with
   * `StepOutcomeUnknown` instead of running the effect again, and no retry
   * runs another attempt. An attempt that failed is stored as usual, so
   * `retry` may still run the next one: set `retry: { maxAttempts: 1 }` for
   * an effect that must not run again even after a failure it reported.
   * Costs one more storage write per attempt.
   */
  readonly once?: boolean | undefined;
  /**
   * Schema of the step's result. The step stores the value encoded with
   * `Schema.toCodecJson(success)` and decodes it on every pass, so a
   * `Schema.Class` instance, an `Option` or a `DateTime` comes back as
   * itself. Without one the result is stored through SuperJSON as it is,
   * which keeps plain data, `Date`, `Map`, `Set` and `bigint`; a result
   * holding anything else (a class instance) fails the run with a message
   * that asks for a schema. It must describe every value the effect can
   * succeed with. An effect whose success type is `unknown` is not checked
   * against it when compiling; storing a value it does not encode fails the
   * run.
   */
  readonly success?: Schema<A> | undefined;
  /**
   * Schema of the step's typed failure, used to store it when the step
   * exhausts its retries and restore it on every later pass. Without one it
   * is restored structurally (see `step`). It must describe every failure
   * the effect can fail with.
   */
  readonly error?: Schema<E> | undefined;
}

/** An Effect schema Runmill can store values of (see `AnySchema`). */
export type Schema<A> = AnySchema & { readonly Type: A };

/** What a step's effect may be: the effect, or a function of the attempt. */
export type StepEffect<A, E, R> = Effect.Effect<A, E, R> | ((info: { readonly attempt: number }) => Effect.Effect<A, E, R>);

/**
 * A compile error unless a schema's type `S` covers every value `V` the
 * effect can produce: `{ success: Schema.Number }` on an effect that can
 * succeed with a string would store a value the schema cannot encode.
 */
type Covers<V, S, K extends string> = [V] extends [S]
  ? unknown
  : { readonly [P in K]: { readonly "Runmill.step: the schema does not cover every value of the effect": V } };

/**
 * The effect's success type, or `never` while TypeScript has not inferred it.
 * With an attempt function, TypeScript first checks the options before it
 * reads the function, while `A` is still `unknown`. A failed check there
 * would discard the call before `A` is inferred, so that check passes, and
 * `Covers` holds when the call is checked again with `A` inferred. `E`
 * needs no guard: it is `never` until inferred.
 *
 * The cost: this cannot tell "not inferred yet" from an effect whose success
 * type really is `unknown` (untyped JSON, say), which is therefore not
 * checked against `success` when compiling. The runtime encode still rejects
 * a value the schema does not describe.
 */
type UnknownAsNever<A> = unknown extends A ? never : A;

/**
 * How a step's attempt failed, carried on the error the engine stores for
 * it (`withErrorDetail`), so the failure comes back as itself when the step
 * is exhausted, on that pass and on every replay. SuperJSON text.
 */
type FailureRecord =
  /** Through the step's `error` schema. */
  | { kind: "schema"; encoded: unknown }
  /** A primitive or an array of plain data, as it is. */
  | { kind: "value"; value: unknown }
  /** An object restored by its `_tag`, name, message and fields. */
  | { kind: "structural"; tag?: string; name: string; message: string; fields: Record<string, unknown> };

/** Thrown into an attempt that ran past its `timeout`. */
class StepTimeoutError extends Error {
  override readonly name = "TimeoutError";
}

/**
 * A durable step: `effect` runs once, its result is stored, and every later
 * pass gets the stored result. Put every side effect of a task in one.
 *
 * Every failed attempt, typed failure or defect, is retried under the
 * step's retry policy, the run suspending between attempts. When the budget
 * is exhausted, a typed failure comes back in the error channel as itself,
 * on that pass and on every replay, so `Effect.catchTag` works the same on
 * both; a defect comes back as `StepFailed`. With an `error` schema the
 * failure is stored and restored through `Schema.toCodecJson`. Without one
 * a primitive or an array of plain data comes back as it is, and an error
 * object or plain object is restored structurally: an object with the same
 * `_tag`, `name`, `message` and own enumerable data fields, whose prototype
 * is not restored (no methods, `instanceof` is false). Any other object (an
 * `Option`, a class instance that is no error) needs an `error` schema: the
 * step fails the run at its first failed attempt saying so. The pass that
 * saw the failure hands back the same restored value a replay does, not the
 * original. A restored failure that is a primitive, left uncaught, fails
 * the body as a typed failure (retried under the task's budget); any other
 * fails the run as the exhausted step.
 *
 * Steps run one at a time: `Effect.all([step(a), step(b)], { concurrency:
 * "unbounded" })` runs them one after the other. Two steps with the same id
 * may not run side by side: the second dies (put the item's key in the
 * id). Inside a step's effect, `step`, the waits and `triggerAndWait` die
 * at once; `task.trigger`, logging and metadata work, and a trigger there is
 * recorded against the step. The effect runs in a scope of its own, closed
 * when the attempt ends.
 *
 * `AbortRun` (`Runmill.abort`) inside the effect fails the run with no
 * retries; the step fails with `AbortRun`, on replay too. A typed failure
 * the step's `retry.while` or `retry.until` refuses, or a
 * `NonRetryableError` defect, ends the step at once, as an exhausted one,
 * and the body can catch it.
 */
export const step = <A, E = never, R = never, SA = A, SE = E, Once extends boolean = false>(
  id: string,
  effect: StepEffect<A, E, R>,
  options: StepOptions<SA, SE> & { readonly once?: Once | undefined } & Covers<UnknownAsNever<A>, SA, "success"> &
    Covers<E, SE, "error"> = {} as never
): Effect.Effect<
  A,
  E | StepFailed | (Once extends true ? StepOutcomeUnknown : never),
  Exclude<R, Scope.Scope> | CurrentRun
> =>
  Effect.suspend(() => {
    // Whether an attempt ran on this pass: without one, the result came from storage.
    const attempted = { ran: false };
    // `StepOutcomeUnknown` only comes from a `once` step.
    const call = stepCall<A, E, R>(id, effect, options, attempted) as Effect.Effect<
      A,
      E | StepFailed | (Once extends true ? StepOutcomeUnknown : never),
      Exclude<R, Scope.Scope> | CurrentRun
    >;
    return span(`Runmill.step ${id}`, { "runmill.step.id": id }, call, {
      end: () => ({ "runmill.step.replayed": !attempted.ran }),
    });
  });

/** `step`, noting in `attempted` whether an attempt ran on this pass. */
const stepCall = <A, E, R>(
  id: string,
  effect: StepEffect<A, E, R>,
  options: StepOptions<any, any>,
  attempted: { ran: boolean }
): Effect.Effect<A, E | StepFailed | StepOutcomeUnknown, Exclude<R, Scope.Scope> | CurrentRun> =>
  Effect.flatMap(bodyState(`Runmill.step("${id}")`), (state) =>
    Effect.flatMap(Effect.context<Exclude<R, Scope.Scope>>(), (context) => {
      const opts = options as StepOptions;
      const attempt = attemptCallback(state, id, effect as StepEffect<unknown, unknown, never>, opts, context);
      const callback = (info: StepContext) => {
        attempted.ran = true;
        return attempt(info);
      };
      const run = async (): Promise<StepOutcome> => {
        try {
          const stepOpts = { retry: stepRetry(opts.retry), ...(opts.once === true ? { once: true } : {}) };
          const value = await state.body.step.do(id, stepOpts, callback);
          return { type: "ok", value };
        } catch (err) {
          if (err instanceof AbortRunError) return { type: "abort", message: err.message };
          if (err instanceof StepOutcomeUnknownError) return { type: "unknown", stepError: err };
          if (err instanceof StepError) return { type: "failed", stepError: err };
          throw err;
        }
      };
      return engineCall(state, `Runmill.step("${id}")`, run, { sameId: `step:${id}` }).pipe(
        Effect.catch((err) => Effect.die(err)),
        Effect.flatMap((outcome): Effect.Effect<A, E | StepFailed | StepOutcomeUnknown> => {
          switch (outcome.type) {
            case "ok":
              return decodeStored(`the stored result of step "${id}"`, opts.success, outcome.value) as Effect.Effect<A>;
            case "abort":
              return Effect.fail(new AbortRun({ message: outcome.message }) as unknown as E);
            case "unknown": {
              const unknown = new StepOutcomeUnknown({ stepId: id, attempt: outcome.stepError.attempt });
              engineErrors.set(unknown, outcome.stepError);
              return Effect.fail(unknown);
            }
            case "failed": {
              // Read from the stored error on every pass, the one that saw
              // the failure too, so each gets the same value.
              const restored = restoreFailure(id, recordOf(outcome.stepError), outcome.stepError, opts.error);
              if (restored !== null && typeof restored === "object") engineErrors.set(restored, outcome.stepError);
              return Effect.fail(restored as E | StepFailed);
            }
          }
        })
      );
    })
  );

type StepOutcome =
  | { type: "ok"; value: unknown }
  | { type: "abort"; message: string }
  | { type: "unknown"; stepError: StepOutcomeUnknownError }
  | { type: "failed"; stepError: StepError };

/**
 * The engine's step callback: one attempt, in a fiber of its own, with the
 * body's services, a fresh scope, and the step-scoped context the core
 * entered for it (read here, at entry, so a trigger is recorded against the
 * step).
 */
function attemptCallback(
  state: PassState,
  id: string,
  effect: StepEffect<unknown, unknown, never>,
  options: StepOptions,
  context: Context.Context<any>
) {
  return (info: StepContext): Promise<unknown> => {
    const stepCtx = currentTaskContext() ?? state.body;
    const scope = Scope.forkUnsafe(state.scope);
    const stepState: PassState = { ...state, ctx: stepCtx, inStep: id };
    let attempt: Effect.Effect<unknown, unknown>;
    try {
      attempt = Effect.isEffect(effect) ? effect : effect({ attempt: info.attempt });
    } catch (err) {
      attempt = Effect.die(err);
    }
    if (options.timeout !== undefined) {
      const ms = toMillis(options.timeout);
      attempt = Effect.timeoutOrElse(attempt, {
        duration: ms,
        orElse: () => Effect.die(new StepTimeoutError(`step "${id}" attempt ${info.attempt} timed out after ${ms} ms`)),
      });
    }
    attempt = span(`Runmill.step.attempt ${id}`, { "runmill.step.id": id, "runmill.step.attempt": info.attempt }, attempt);
    const program = attempt.pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.onExit((exit) => Scope.close(scope, exit)),
      Effect.provideService(CurrentRun, currentRunOf(stepState))
    );
    const fiber = Effect.runForkWith(context)(program);
    const unsubscribe = interruptOnPassOver(fiber, state.passEnd, state.cancel);
    passHoldOf(state.body)?.(new Promise<void>((done) => fiber.addObserver(() => done())));
    return new Promise<unknown>((resolve, reject) => {
      fiber.addObserver((exit) => {
        unsubscribe();
        if (Exit.isSuccess(exit)) {
          const out = encodeOutput(`the result of step "${id}"`, options.success, exit.value);
          // A result that cannot be stored is a bug no retry fixes.
          if (out.ok) resolve(out.value);
          else reject(new EngineError(out.message));
          return;
        }
        const cause = exit.cause;
        const failure = Cause.findErrorOption(cause);
        const error = errorOfCause(cause);
        if (error instanceof AbortRunError) return reject(error);
        // A `once` attempt cut off by its timeout may have taken effect.
        if (options.once === true && error instanceof StepTimeoutError) {
          return reject(new StepOutcomeUnknownError(id, info.attempt));
        }
        const mapped = Option.isSome(failure) && isObject(failure.value) && engineErrors.has(failure.value);
        if (Option.isSome(failure) && !mapped) {
          const made = failureRecord(state, id, failure.value, options.error);
          // A failure that could not come back as itself is a bug no retry fixes.
          if (!made.ok) return reject(new EngineError(made.message));
          return reject(carrying(state, id, typedFailureError(failure.value), made.record));
        }
        if (error !== undefined) return reject(error);
        // Interrupted: by the pass ending or a cancel, when the engine
        // discards the attempt, or by the step's own code, a defect.
        reject(new Error(`step "${id}" attempt ${info.attempt} was interrupted`));
      });
    });
  };
}

const isObject = (v: unknown): v is object => v !== null && (typeof v === "object" || typeof v === "function");

/**
 * `err` carrying `record` for the engine to store, or `err` alone when the
 * record is over the engine's limit: an exhausted step then fails with
 * `StepFailed`, as one with no record does.
 */
function carrying(state: PassState, id: string, err: Error, record: FailureRecord): Error {
  const detail = superjson.stringify(record);
  if (detail.length <= MAX_ERROR_DETAIL) return withErrorDetail(err, detail);
  state.body.logger.warn(
    `step "${id}" failed with a value of ${detail.length} characters stored, over the ${MAX_ERROR_DETAIL} ` +
      `a step's error keeps: if the step is exhausted it fails with StepFailed instead of the value`
  );
  return err;
}

/** The record an exhausted step's stored error carries, if any. */
function recordOf(stepError: StepError): FailureRecord | undefined {
  const detail = errorDetailOf(stepError.cause);
  if (detail === undefined) return undefined;
  try {
    const record = superjson.parse(detail) as FailureRecord | null;
    return record !== null && typeof record === "object" && typeof record.kind === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The record of a typed failure, or why it cannot come back as itself.
 * Made on each failed attempt, from the attempt's own failure.
 */
function failureRecord(
  state: PassState,
  id: string,
  e: unknown,
  schema: AnySchema | undefined
): { ok: true; record: FailureRecord } | { ok: false; message: string } {
  if (schema !== undefined) {
    const encoded = encodeJson(schema, e);
    if (encoded.ok) return { ok: true, record: { kind: "schema", encoded: encoded.value } };
    state.body.logger.warn(
      `step "${id}" failed with a value its error schema does not encode (${encoded.message}); ` +
        `it is restored without the schema instead`
    );
  }
  const refuse = (what: string) => ({
    ok: false as const,
    message:
      `step "${id}" failed with ${what}, which Runmill cannot store and restore as itself without a ` +
      `schema. Give the step an Effect schema of its failure (the \`error\` option) to store it through ` +
      `Schema.toCodecJson.`,
  });
  if (!isObject(e) || Array.isArray(e)) {
    const bad = unserializablePart(e);
    return bad === undefined ? { ok: true, record: { kind: "value", value: e } } : refuse(`${bad.what} at ${bad.path}`);
  }
  const proto = Object.getPrototypeOf(e);
  if (!(e instanceof Error) && proto !== Object.prototype && proto !== null) {
    return refuse(unserializablePart(e)?.what ?? "an object with a custom prototype");
  }
  const info = errorInfoOf(e);
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(e)) {
    if (key === "_tag" || key === "name" || key === "message") continue;
    const value = (e as Record<string, unknown>)[key];
    const bad = unserializablePart(value);
    if (bad === undefined) {
      fields[key] = value;
    } else {
      fields[key] = `[unserializable: ${bad.what}]`;
      state.body.logger.warn(
        `step "${id}" failed with a value whose field "${key}" holds ${bad.what} at ${bad.path.replace(/^value/, key)}, ` +
          `which cannot be stored as itself; it is restored as a description. Give the step an error ` +
          `schema to keep it.`
      );
    }
  }
  // The failure's own name and message, as it had them: `info` describes
  // one that has none, for the engine's record of the step.
  const own = e as { _tag?: unknown; name?: unknown; message?: unknown };
  return {
    ok: true,
    record: {
      kind: "structural",
      ...(typeof own._tag === "string" ? { tag: own._tag } : {}),
      name: typeof own.name === "string" ? own.name : info.name,
      message: typeof own.message === "string" ? own.message : info.message,
      fields,
    },
  };
}

/**
 * The failure a record restores: the typed failure, or `StepFailed` for a
 * defect, a record too large to keep, or a stored error with no record (a step that
 * failed before records were kept, or with a value its schema no longer
 * decodes).
 */
function restoreFailure(
  id: string,
  record: FailureRecord | undefined,
  stepError: StepError,
  schema: AnySchema | undefined
): unknown {
  switch (record?.kind) {
    case "schema":
      if (schema !== undefined) {
        const decoded = decodeJson(schema, record.encoded);
        if (decoded.ok) return decoded.value;
      }
      break;
    case "value":
      return record.value;
    case "structural":
      return {
        ...record.fields,
        ...(record.tag !== undefined ? { _tag: record.tag } : {}),
        name: record.name,
        message: record.message,
      };
  }
  return new StepFailed({ stepId: id, attempts: stepError.attempts, error: errorInfoOf(stepError.cause) });
}

/** Options of `sleep` and `sleepUntil`. */
export interface SleepOptions {
  /**
   * Names the sleep in place of its position among the body's sleeps. A
   * sleep in a branch that runs beside others needs one, unique in the run
   * body: branches can reach their sleeps in another order on the next pass
   * and would take each other's wake times. A sleep without an id entered
   * while another call of the pass is pending dies saying so.
   */
  readonly id?: string | undefined;
}

/**
 * Park the run for `duration`: an Effect `Duration.Input` or a Runmill
 * duration string (`"2 days"`). The run releases its queue slot and the
 * pass ends; the next pass replays to here and goes on.
 */
export const sleep = (duration: DurationLike, options: SleepOptions = {}): Effect.Effect<void, never, CurrentRun> =>
  Effect.flatMap(bodyState("Runmill.sleep"), (state) =>
    Effect.flatMap(
      Effect.try({ try: () => toMillis(duration), catch: (e) => e }).pipe(Effect.orDie),
      (ms) =>
        engineCall(
          state,
          `Runmill.sleep${options.id === undefined ? "" : ` "${options.id}"`}`,
          () => state.body.wait.for(ms, { id: options.id }),
          waitIdentity("sleep", "Runmill.sleep", options.id, `Runmill.sleep("7 days", { id: "remind-customer" })`)
        ).pipe(Effect.orDie, Effect.asVoid, (call) =>
          waitSpan(state, "Runmill.sleep", { "runmill.wait.kind": "sleep", "runmill.wait.id": options.id, "runmill.wait.duration_ms": ms }, call)
        )
    )
  );

/** Park the run until `at`. See `sleep` for `id`. */
export const sleepUntil = (at: Date | DateTime.DateTime, options: SleepOptions = {}): Effect.Effect<void, never, CurrentRun> =>
  Effect.flatMap(bodyState("Runmill.sleepUntil"), (state) =>
    engineCall(
      state,
      `Runmill.sleepUntil${options.id === undefined ? "" : ` "${options.id}"`}`,
      () => state.body.wait.until(toDate(at), { id: options.id }),
      waitIdentity("sleep", "Runmill.sleepUntil", options.id, `Runmill.sleepUntil(deadline, { id: "renewal-deadline" })`)
    ).pipe(Effect.orDie, Effect.asVoid, (call) =>
      waitSpan(state, "Runmill.sleepUntil", { "runmill.wait.kind": "sleep", "runmill.wait.id": options.id, "runmill.wait.until": toDate(at).toISOString() }, call)
    )
  );

/**
 * The span of a wait (a sleep, a token wait, `triggerAndWait`). One that
 * parks the run ends interrupted, with `runmill.wait.parked` set.
 */
export const waitSpan = <A, E, R>(
  state: PassState,
  name: string,
  attributes: Record<string, unknown>,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  span(name, defined(attributes), effect, {
    end: (exit) => (Exit.hasInterrupts(exit) && endedOrCanceled(state) ? { "runmill.wait.parked": true } : undefined),
  });

/**
 * How `engineCall` guards a wait: one with an id may not run beside another
 * with the same id; one without dies when entered beside any other call.
 */
function waitIdentity(kind: "sleep" | "token", what: string, id: string | undefined, example: string) {
  if (id !== undefined) return { wait: true, sameId: `${kind}:${id}` };
  return {
    wait: true,
    orderOnly:
      `${what} without an id was called while another call of this pass is pending: it runs in a ` +
      `concurrent branch. A wait without an id is known only by its position among the body's waits, ` +
      `and concurrent branches can reach their waits in another order on the next pass, taking each ` +
      `other's wake times or completions. Give every wait in a concurrent branch an id, unique in the ` +
      `run body: ${example}.`,
  };
}

/** Options of `waitForToken`. A `WaitToken` from `createToken` is one. */
export interface WaitForTokenOptions<A = unknown> {
  /** The token's stable id. Omitted, the wait gets an id of its own. */
  readonly id?: string | undefined;
  /** How long the run may wait. Omitted, it waits until the token is completed. */
  readonly timeout?: DurationLike | undefined;
  /**
   * Schema of the completion payload, decoded from its JSON form. Complete
   * the token with the encoded form (`completeToken(id, value, { schema })`
   * does it, and a completion URL's JSON body already is).
   */
  readonly success?: Schema<A> | undefined;
}

/**
 * Park the run until the token is completed, and get its payload. A
 * timeout fails with `WaitTimeout`, which fails the run when it is not
 * caught.
 */
export const waitForToken = <A = unknown>(
  options: WaitForTokenOptions<A> = {}
): Effect.Effect<A, WaitTimeout, CurrentRun> =>
  Effect.flatMap(bodyState("Runmill.waitForToken"), (state) => {
    const timeout = options.timeout === undefined ? undefined : toMillis(options.timeout);
    return engineCall(
      state,
      `Runmill.waitForToken${options.id ? ` "${options.id}"` : ""}`,
      () => state.body.wait.forToken({ id: options.id, timeout }),
      waitIdentity("token", "Runmill.waitForToken", options.id, `Runmill.waitForToken({ id: "approval-42" })`)
    ).pipe(
      Effect.catch((err) => {
        if (!(err instanceof WaitpointTimeoutError)) return Effect.die(err);
        const timedOut = new WaitTimeout({ tokenId: err.tokenId });
        engineErrors.set(timedOut, err);
        return Effect.fail(timedOut);
      }),
      Effect.flatMap((value) => decodeStored(`the completion of token "${options.id ?? "(generated)"}"`, options.success, value) as Effect.Effect<A>),
      (call) =>
        waitSpan(state, "Runmill.waitForToken", { "runmill.wait.kind": "token", "runmill.wait.id": options.id, "runmill.wait.timeout_ms": timeout }, call)
    );
  });

/** Options of `createToken`. */
export interface CreateTokenOptions {
  /** Stable id. Omitted, Runmill makes one, stable across passes inside a run. */
  readonly id?: string | undefined;
  /** How long a run may wait on the token. */
  readonly timeout?: DurationLike | undefined;
  /** Lifetime of the token's `publicAccessToken` and `url`. Defaults to `timeout`, or a day. */
  readonly expiresIn?: DurationLike | undefined;
}

/**
 * Create a waitpoint token with a completion URL. Inside a task body the
 * token is the run's; outside one it comes from `Bindings`, and a trigger
 * payload can carry it to the run that waits on it.
 */
export const createToken = (
  options: CreateTokenOptions = {}
): Effect.Effect<WaitToken, RunmillError, Bindings> =>
  Effect.flatMap(Effect.serviceOption(CurrentRun), (current) => {
    const opts = {
      id: options.id,
      timeout: options.timeout === undefined ? undefined : toMillis(options.timeout),
      expiresIn: options.expiresIn === undefined ? undefined : toMillis(options.expiresIn),
    };
    if (Option.isSome(current)) {
      const state = current.value[PassStateKey];
      const call = () => withTaskContext(state.ctx, () => coreWait.createToken(opts));
      // Without an id the core memoizes a generated one in a step.
      if (opts.id === undefined) {
        if (state.inStep !== undefined) {
          return Effect.die(
            new EngineError(
              `Runmill.createToken without an id was called inside step "${state.inStep}": it records its ` +
                `generated id in a step of its own. Call it from the body, or pass an id.`
            )
          );
        }
        // Its generated id is stored in a step under one id for every such
        // call, told apart by order: one at a time, like a step.
        return engineCall(state, "Runmill.createToken (without an id)", call, { sameId: "$createToken" }).pipe(
          Effect.mapError(runmillError)
        );
      }
      return settle(call()).pipe(Effect.mapError(runmillError));
    }
    return Effect.flatMap(readyBindings, (bindings) =>
      settle(coreWait.createToken({ ...opts, env: bindings.env })).pipe(Effect.mapError(runmillError))
    );
  });

/**
 * Complete a waitpoint by id; every run waiting on it resumes. With
 * `schema`, the payload is sent in its JSON form, for a wait that decodes
 * with the same schema. `true` when the completion was accepted (taken or
 * stored), `false` when refused (see the core `wait.complete`).
 */
export const completeToken = <A>(
  tokenId: string,
  payload: A,
  options: { readonly schema?: Schema<A> | undefined } = {}
): Effect.Effect<boolean, RunmillError, Bindings> =>
  Effect.flatMap(readyBindings, (bindings) => {
    let body: unknown = payload;
    if (options.schema !== undefined) {
      const encoded = encodeJson(options.schema, payload);
      if (!encoded.ok) return Effect.fail(new RunmillError({ message: `completion of "${tokenId}": ${encoded.message}` }));
      body = encoded.value;
    }
    return settle(
      withRunmill(bindings.env, wrapWaitUntil(bindings.waitUntil), () =>
        coreWait.complete(tokenId, body, { env: bindings.env })
      )
    ).pipe(Effect.mapError(runmillError));
  });

/** `waitUntil` as `withRunmill` takes it. */
export function wrapWaitUntil(
  waitUntil: ((p: Promise<unknown>) => void) | undefined
): { waitUntil(p: Promise<unknown>): void } | undefined {
  return waitUntil ? { waitUntil } : undefined;
}

/** A failure of a core call as a `RunmillError`. */
export function runmillError(err: unknown): RunmillError {
  return err instanceof RunmillError
    ? err
    : new RunmillError({ message: err instanceof Error ? err.message : String(err), cause: err });
}

const metadataOf = <A>(f: (state: PassState) => A): Effect.Effect<A, never, CurrentRun> =>
  Effect.map(CurrentRun, (current) => f(current[PassStateKey]));

/**
 * The run's metadata: small key-value records shown in run snapshots and
 * live updates. Works in a step too.
 */
export const metadata = {
  set: (key: string, value: unknown): Effect.Effect<void, never, CurrentRun> =>
    metadataOf((s) => s.ctx.metadata.set(key, value)),
  append: (key: string, value: unknown): Effect.Effect<void, never, CurrentRun> =>
    metadataOf((s) => s.ctx.metadata.append(key, value)),
  get: <A = unknown>(key: string): Effect.Effect<A | undefined, never, CurrentRun> =>
    metadataOf((s) => s.ctx.metadata.get<A>(key)),
  current: (): Effect.Effect<Record<string, unknown>, never, CurrentRun> => metadataOf((s) => s.ctx.metadata.current()),
};

/** Carries a stream's typed failure through the engine's iteration. */
class StreamFailure {
  constructor(readonly error: unknown) {}
}

/**
 * Persist a named stream on the run: each chunk goes to subscribers as it
 * arrives and is stored for later ones. The source is consumed again on
 * every pass. Succeeds with the number of chunks.
 */
export const stream = <A, E = never, R = never>(
  name: string,
  source: Stream.Stream<A, E, R> | AsyncIterable<A> | ReadableStream<A>
): Effect.Effect<number, E, R | CurrentRun> =>
  Effect.flatMap(CurrentRun, (current) => {
    const state = current[PassStateKey];
    const iterable: Effect.Effect<AsyncIterable<unknown> | ReadableStream<unknown>, never, R> = Stream.isStream(source)
      ? Stream.toAsyncIterableEffect(Stream.mapError(source as Stream.Stream<A, E, R>, (e) => new StreamFailure(e)))
      : Effect.succeed(source as AsyncIterable<unknown>);
    return Effect.flatMap(iterable, (it) =>
      settle(state.ctx.stream(name, it)).pipe(
        Effect.catch((err) => (err instanceof StreamFailure ? Effect.fail(err.error as E) : Effect.die(err)))
      )
    );
  });

/** Fail the run at once, with no retries. */
export const abort = (message: string): Effect.Effect<never, AbortRun> => Effect.fail(new AbortRun({ message }));
