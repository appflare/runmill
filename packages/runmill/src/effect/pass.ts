/**
 * One replay pass of an Effect task body: the fiber it runs in, how its
 * operations reach the engine, and what its `Exit` becomes for the engine.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Scheduler from "effect/Scheduler";
import type * as Scope from "effect/Scope";
import {
  AbortRunError,
  EngineError,
  engineWorkOf,
  markConcurrentOf,
  passEndOf,
  passHoldOf,
  type LoggerApi,
  type TaskContext,
} from "@runmill/engine";
import { AbortRun, errorInfoOf } from "./errors";
import { decodeJson, encodeJson, unserializablePart, type AnySchema } from "./codec";
import type { HostServices } from "./host";
import { Bindings, CurrentRun, currentRunOf, PassLock, PassStateKey, type PassState } from "./services";
import { defined, span } from "./tracing";

/**
 * The scheduler every fiber of a pass runs on: it dispatches through
 * microtasks. The default one dispatches through `setImmediate`, a
 * macrotask, and the engine reads a macrotask that goes by with nothing of
 * its own in flight as the body awaiting work outside the engine, after
 * which a call in the run body is no longer matched by its order (see
 * "Which recorded entry a call in the run body takes" in the executor).
 */
export const passScheduler = (): Scheduler.Scheduler => new Scheduler.MixedScheduler("sync");

/**
 * The engine error a failure stands for, when it stands for one: a restored
 * step failure or `StepFailed` maps to the `StepError` the engine threw, a
 * `StepOutcomeUnknown` to the engine's own, a `WaitTimeout` to the
 * `WaitpointTimeoutError`. An uncaught one is thrown as
 * that error, so the engine fails the run the way it does for core code,
 * without a body retry.
 */
export const engineErrors = new WeakMap<object, Error>();

/** An operation's promise as an Effect whose failure is what it rejected with. */
export const settle = <A>(promise: Promise<A>): Effect.Effect<A, unknown> =>
  Effect.callback<A, unknown>((resume) => {
    promise.then(
      (value) => resume(Effect.succeed(value)),
      (err) => resume(Effect.fail(err))
    );
  });

/** Whether `interrupted` came from the pass ending or the run being canceled. */
export const endedOrCanceled = (state: PassState): boolean =>
  state.passEnd?.aborted === true || state.cancel?.aborted === true;

/**
 * `promise` as an Effect for an engine call of the pass, which ends itself
 * once the pass is over or the run is canceled: interrupted, even inside an
 * uninterruptible region, where a fiber interrupt would wait for a promise
 * that never settles (a parked wait). `deliver` runs just before the caller
 * is resumed, however the call ends. `after` runs when the promise settles,
 * once the caller has been resumed with the result: the caller has seen how
 * the call ended before anything else gets its turn.
 */
const engineResult = <A>(
  state: PassState,
  promise: Promise<A>,
  deliver: () => void,
  after: () => void
): Effect.Effect<A, unknown> =>
  Effect.callback<A, unknown>((resume) => {
    let resumed = false;
    const finish = (effect: Effect.Effect<A, unknown>) => {
      if (resumed) return;
      resumed = true;
      unsubscribe();
      deliver();
      resume(effect);
    };
    // In a microtask of its own, like a fiber interrupt (see
    // `interruptOnPassOver`), and never throwing out of the abort event.
    const onOver = () =>
      queueMicrotask(() => {
        try {
          finish(Effect.interrupt);
        } catch {
          // The fiber is gone; nothing to resume.
        }
      });
    const unsubscribe = () => {
      state.passEnd?.removeEventListener("abort", onOver);
      state.cancel?.removeEventListener("abort", onOver);
    };
    promise.then(
      (value) => {
        try {
          finish(Effect.succeed(value));
        } finally {
          after();
        }
      },
      (err) => {
        try {
          finish(Effect.fail(err));
        } finally {
          after();
        }
      }
    );
    if (endedOrCanceled(state)) {
      onOver();
    } else {
      state.passEnd?.addEventListener("abort", onOver, { once: true });
      state.cancel?.addEventListener("abort", onOver, { once: true });
    }
    return Effect.sync(() => {
      resumed = true;
      unsubscribe();
    });
  });

/** Options of `engineCall`. */
export interface EngineCallOptions {
  /**
   * For a call the engine tells apart from others under its id only by the
   * order they reach it (a step, a named wait): a second such call while
   * one is running or waiting its turn dies, since on a replay the two
   * could take each other's stored results.
   */
  readonly sameId?: string | undefined;
  /**
   * For a call the engine knows only by its position (a wait without an
   * id): entered while another call of the pass is pending, it dies with
   * this message, since concurrent branches can reach it in another order
   * on the next pass.
   */
  readonly orderOnly?: string | undefined;
  /**
   * A wait: it takes its turn only when no other call is waiting for one
   * (see `PassLock`), since a wait that parks ends the pass for every
   * branch.
   */
  readonly wait?: boolean | undefined;
}

/**
 * Make one engine call of a pass in turn with the others (see `PassLock`).
 * `call` must reach the engine synchronously. The lock is held until the
 * call's promise has settled and its result reached the caller; a call
 * whose promise never settles (a parked wait, a step retried later) holds
 * it until the pass ends, when the lock opens (see `runBody`).
 *
 * A call entered while another call of the pass has not yet handed its
 * result to its caller is concurrent code: the pass is marked concurrent
 * for the executor, which otherwise sees the queued calls one at a time
 * and judges their order. A strictly sequential body never overlaps itself.
 *
 * Once the pass is over or the run is canceled, the call ends itself as
 * interrupted, inside an uninterruptible region too, and a call made after
 * that (in a finalizer of the pass, say) never reaches the engine.
 *
 * An operation interrupted while the pass goes on was cut short by user code
 * (`Effect.timeout`, `Effect.race`, a failing sibling). A replay would take
 * a different path, so the run log says so; the engine call itself is not
 * undone.
 */
export const engineCall = <A>(
  state: PassState,
  what: string,
  call: () => Promise<A>,
  options: EngineCallOptions = {}
): Effect.Effect<A, unknown> =>
  Effect.suspend(() => {
    const { sameId, orderOnly } = options;
    // A call another branch's park or a cancel overtook: the pass is over,
    // and the engine would only skip the call with a warning.
    if (endedOrCanceled(state)) {
      // A wait without an id reached after another branch parked the run is
      // in a concurrent branch. The guard below can only refuse it on the
      // pass that reaches it while another call is pending, which may be
      // days away, so the run log says so now.
      if (orderOnly !== undefined && state.cancel?.aborted !== true) {
        state.body.logger.warn(
          `${what} without an id was reached after another branch had parked the run, so it runs in a ` +
            `concurrent branch. A later pass that reaches it while another call is pending fails the ` +
            `run. Give every wait in a concurrent branch an id, unique in the run body.`
        );
      }
      return Effect.interrupt;
    }
    if (state.calls.pending > 0) {
      if (orderOnly !== undefined) return Effect.die(new EngineError(orderOnly));
      state.markConcurrent();
    }
    if (sameId !== undefined) {
      if (state.inFlight.has(sameId)) return Effect.die(new EngineError(sameIdMessage(what)));
      state.inFlight.add(sameId);
    }
    state.calls.pending += 1;
    let delivered = false;
    const deliver = () => {
      if (delivered) return;
      delivered = true;
      state.calls.pending -= 1;
      if (sameId !== undefined) state.inFlight.delete(sameId);
    };
    const ticket = state.lock.ticket(options.wait === true);
    const release = () => state.lock.release(ticket);
    let called = false;
    return Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(restore(state.lock.acquire(ticket)), () => {
        if (endedOrCanceled(state)) return Effect.interrupt;
        called = true;
        let promise: Promise<A>;
        try {
          promise = call();
        } catch (err) {
          promise = Promise.reject(err);
        }
        return restore(engineResult(state, promise, deliver, release)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (endedOrCanceled(state)) return;
              state.body.logger.warn(
                `${what} was interrupted by the task body while the pass went on (Effect.timeout, ` +
                  `Effect.race, or a failing sibling). A replay cannot take that path: the engine keeps ` +
                  `the operation's result and hands it back on the next pass. Put a timeout inside the ` +
                  `step (its \`timeout\` option applies Effect.timeout to each attempt), and give a ` +
                  `wait its own \`timeout\` option, instead.`
              );
            })
          )
        );
      })
    ).pipe(
      Effect.onExit(() =>
        Effect.sync(() => {
          deliver();
          // A call that never reached the engine hands its turn on here; one
          // that did, when the engine is done with it (`engineResult`).
          if (!called) release();
        })
      )
    );
  });

const sameIdMessage = (what: string): string =>
  `${what} was called while another call with the same id is running or waiting its turn in this ` +
  `pass. The engine tells calls with the same id apart only by the order they reach it, which in ` +
  `concurrent code can change from one pass to the next, so on a replay each could get the other's ` +
  `stored result. Put what tells them apart in the id, such as the key of the item a branch works ` +
  "on: Runmill.step(`notify-${user.id}`, ...) or Runmill.sleep(\"7 days\", { id: `remind-${user.id}` }).";

/**
 * The pass state of the body a call is made in, dying at once inside a
 * step: a step, wait or spawn there would wait for the lock the step holds.
 */
export const bodyState = (what: string): Effect.Effect<PassState, never, CurrentRun> =>
  Effect.flatMap(CurrentRun, (current) => outsideStep(current[PassStateKey], what));

/** `state`, or a defect naming the step a call was made inside of. */
export const outsideStep = (state: PassState, what: string): Effect.Effect<PassState> =>
  state.inStep === undefined
    ? Effect.succeed(state)
    : Effect.die(
        new EngineError(
          `${what} was called inside step "${state.inStep}". A step runs to completion before ` +
            `anything else in the run body: call ${what} from the body, before or after the step.`
        )
      );

/**
 * Interrupt `fiber` once the pass ends or the run is canceled, in a
 * microtask of its own: the signal fires inside the engine call that parked,
 * which runs inside one of this pass's fibers. A fiber the sync scheduler
 * ran up to a park before this is called has already seen the signal fire,
 * so an aborted signal interrupts at once. Returns the unsubscribe.
 */
export function interruptOnPassOver(
  fiber: { interruptUnsafe(): void },
  passEnd: AbortSignal | undefined,
  cancel: AbortSignal | undefined
): () => void {
  return onPassOver(passEnd, cancel, () => fiber.interruptUnsafe());
}

/**
 * Run `f` once the pass ends or the run is canceled, in a microtask of its
 * own and never throwing out of the abort event; at once (in a microtask)
 * when that already happened. Returns the unsubscribe.
 */
function onPassOver(passEnd: AbortSignal | undefined, cancel: AbortSignal | undefined, f: () => void): () => void {
  let done = false;
  const run = () =>
    queueMicrotask(() => {
      if (done) return;
      done = true;
      try {
        f();
      } catch {
        // Nothing left to act on.
      }
    });
  if (passEnd?.aborted || cancel?.aborted) {
    run();
    return () => {};
  }
  passEnd?.addEventListener("abort", run, { once: true });
  cancel?.addEventListener("abort", run, { once: true });
  return () => {
    passEnd?.removeEventListener("abort", run);
    cancel?.removeEventListener("abort", run);
  };
}

/** What a task body definition needs to run. */
export interface BodyDef {
  readonly id: string;
  readonly payload: AnySchema | undefined;
  readonly success: AnySchema | undefined;
  readonly run: (payload: any) => Effect.Effect<unknown, unknown, any>;
}

/**
 * Where a body's services come from on each pass: a layer built in the pass
 * scope, a `ManagedRuntime`'s context, or nothing.
 */
export type ServiceSource = (scope: Scope.Scope) => Effect.Effect<Context.Context<any>, unknown, Bindings>;

/**
 * `effect` run as the engine's own work (see `engineWorkOf`): the services
 * a pass builds before its body runs (a layer, a runtime's context), so a
 * layer that awaits a timer or a connection is not seen as the body
 * awaiting work outside the engine, after which a call is no longer matched
 * by its order.
 */
function asEngineWork<A, E>(ctx: TaskContext, effect: Effect.Effect<A, E>): Effect.Effect<A, E> {
  const work = engineWorkOf(ctx);
  if (work === undefined) return effect;
  return Effect.flatMap(Effect.context<never>(), (context) =>
    Effect.callback<A, E>((resume) => {
      let fiber: Fiber.Fiber<A, E> | undefined;
      let interrupted = false;
      work(
        () =>
          new Promise<Exit.Exit<A, E>>((done) => {
            if (interrupted) return done(Exit.interrupt());
            fiber = Effect.runForkWith(context)(effect);
            fiber.addObserver(done);
          })
      ).then(
        (exit) => resume(exit),
        (err) => resume(Effect.die(err))
      );
      return Effect.suspend(() => {
        interrupted = true;
        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
      });
    })
  );
}

/** The function a task handle runs: one pass of an Effect body. */
export function runBody(def: BodyDef, source: ServiceSource, host?: HostServices) {
  return (payload: unknown, ctx: TaskContext): Promise<unknown> => {
    const passEnd = passEndOf(ctx);
    const cancel = ctx.signal;
    let state: PassState | undefined;
    const bindings = { env: ctx.env };
    const hosted = host === undefined ? Context.empty() : host(ctx.env);
    const markConcurrent = markConcurrentOf(ctx);
    const lock = new PassLock();
    // When the pass is over, a call holding the lock may never settle (a
    // parked wait, a step retried later): open it, so every waiter goes on,
    // finds the pass over and ends, and the pass scope can close.
    onPassOver(passEnd, cancel, () => lock.open());
    const program = Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        state = {
          ctx,
          body: ctx,
          lock,
          passEnd,
          cancel,
          inStep: undefined,
          scope,
          inFlight: new Set(),
          calls: { pending: 0 },
          markConcurrent: () => {
            try {
              markConcurrent?.();
            } catch {
              // A pass that is over has nothing left to judge.
            }
          },
        };
        const built = yield* asEngineWork(
          ctx,
          source(scope).pipe(Effect.provideService(Bindings, bindings), Effect.provideContext(hosted))
        );
        // What the layer or runtime provides replaces what the host gives.
        const services = Context.merge(hosted, built);
        let input = payload;
        if (def.payload !== undefined) {
          const decoded = decodeJson(def.payload, payload);
          if (!decoded.ok) {
            return yield* Effect.die(
              new EngineError(
                `the stored payload of task "${def.id}" does not decode with its payload schema: ${decoded.message}`
              )
            );
          }
          input = decoded.value;
        }
        const existing = yield* Effect.provideContext(Logger.CurrentLoggers, services);
        const loggers = new Set([...existing].filter((l) => l !== Logger.defaultLogger));
        loggers.add(runLogger(ctx.logger));
        return yield* passSpan(ctx, passEnd, cancel, Effect.suspend(() => def.run(input))).pipe(
          Effect.provideService(CurrentRun, currentRunOf(state)),
          Effect.provideService(Bindings, bindings),
          Effect.provideService(Logger.CurrentLoggers, loggers),
          Effect.provideContext(services)
        );
      })
    ) as Effect.Effect<unknown, unknown>;

    const fiber = Effect.runFork(program, { scheduler: passScheduler() });
    const unsubscribe = interruptOnPassOver(fiber, passEnd, cancel);
    // On an app host, the outcome waits for the pass scope to close.
    passHoldOf(ctx)?.(new Promise<void>((done) => fiber.addObserver(() => done())));
    return new Promise<unknown>((resolve, reject) => {
      fiber.addObserver((exit) => {
        unsubscribe();
        const result = bodyResult(def, exit, passEnd, cancel);
        if (result === NEVER) return;
        if (result.ok) resolve(result.value);
        else reject(result.error);
      });
    });
  };
}

const NEVER = Symbol("never");

/**
 * The span of one pass of the body. A pass the run parked or a cancel
 * stopped ends interrupted, with `runmill.pass.end` saying which.
 */
function passSpan<A, E, R>(
  ctx: TaskContext,
  passEnd: AbortSignal | undefined,
  cancel: AbortSignal | undefined,
  body: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> {
  return span(
    `Runmill.pass ${ctx.run.taskId}`,
    defined({
      "runmill.run.id": ctx.run.id,
      "runmill.task.id": ctx.run.taskId,
      "runmill.run.attempt": ctx.run.attempt,
      "runmill.queue": ctx.run.queue,
      "runmill.environment": ctx.environment.name,
      "runmill.run.root_id": ctx.run.rootId,
      "runmill.schedule.id": ctx.schedule?.id,
    }),
    body,
    {
      kind: "consumer",
      end: (exit) => {
        if (!Exit.hasInterrupts(exit)) return undefined;
        if (cancel?.aborted) return { "runmill.pass.end": "canceled" };
        if (passEnd?.aborted) return { "runmill.pass.end": "suspended" };
        return undefined;
      },
    }
  );
}

/**
 * What a body's `Exit` becomes for the engine.
 *
 * - Success: the output, encoded with `success` when the task has one.
 * - `AbortRun` anywhere in the cause, or an `AbortRunError` defect: an
 *   `AbortRunError`, which fails the run as aborted.
 * - A failure that stands for an engine error (an exhausted step, a token
 *   timeout): that error, which fails the run without a body retry.
 * - `EngineError` defects: as they are.
 * - Any other typed failure: an `Error` named after its `_tag`, which the
 *   engine retries under the task's budget unless the task's `retry`
 *   refuses it (see `bodyRetry`). Other defects: as they are.
 * - Interrupted because the pass is over: nothing. The engine has moved on,
 *   and a body that settles after its pass suspended draws a warning.
 *   Because the run was canceled: an error, which a canceled run ignores.
 */
function bodyResult(
  def: BodyDef,
  exit: Exit.Exit<unknown, unknown>,
  passEnd: AbortSignal | undefined,
  cancel: AbortSignal | undefined
): typeof NEVER | { ok: true; value: unknown } | { ok: false; error: unknown } {
  if (passEnd?.aborted) return NEVER;
  if (Exit.isSuccess(exit)) {
    const out = encodeOutput(`the output of task "${def.id}"`, def.success, exit.value);
    return out.ok ? { ok: true, value: out.value } : { ok: false, error: new EngineError(out.message) };
  }
  const error = errorOfCause(exit.cause);
  if (error !== undefined) return { ok: false, error };
  if (cancel?.aborted) return { ok: false, error: new Error("the run was canceled") };
  return { ok: false, error: new Error(`the body of task "${def.id}" was interrupted`) };
}

/**
 * What a failed `Cause` throws to the engine, or undefined for one that
 * holds only interruptions. Shared by the body and a step attempt.
 */
export function errorOfCause(cause: Cause.Cause<unknown>): Error | undefined {
  for (const reason of cause.reasons) {
    const value = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined;
    if (value instanceof AbortRun) return new AbortRunError(value.message);
    if (value instanceof AbortRunError) return value;
  }
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      const e = reason.error;
      if (e !== null && typeof e === "object") {
        const mapped = engineErrors.get(e);
        if (mapped) return mapped;
      }
      return typedFailureError(e);
    }
    if (Cause.isDieReason(reason)) {
      const d = reason.defect;
      return d instanceof Error ? d : typedFailureError(d, false);
    }
  }
  return undefined;
}

/**
 * A typed failure as an `Error` the engine stores: named after its tag. A
 * defect that is no `Error` is made into one the same way, with `typed`
 * false.
 */
export function typedFailureError(e: unknown, typed = true): Error {
  const info = errorInfoOf(e);
  const err = new Error(info.message, { cause: e });
  err.name = info.name;
  if (typed) typedFailures.set(err, e);
  return err;
}

/** The typed failure each error `typedFailureError` made for one stands for. */
const typedFailures = new WeakMap<Error, unknown>();

/**
 * The typed failure `err` stands for, when `typedFailureError` made it for
 * one, so a retry predicate is asked about the failure itself. A defect
 * gives none.
 */
export function typedFailureOf(err: unknown): { readonly failure: unknown } | undefined {
  if (!(err instanceof Error) || !typedFailures.has(err)) return undefined;
  return { failure: typedFailures.get(err) };
}

/**
 * A value as it is stored: encoded with `schema` when there is one, and
 * otherwise as it is, provided SuperJSON reads it back as itself.
 */
export function encodeOutput(
  what: string,
  schema: AnySchema | undefined,
  value: unknown
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (schema !== undefined) {
    const encoded = encodeJson(schema, value);
    return encoded.ok ? encoded : { ok: false, message: `${what} does not encode with its schema: ${encoded.message}` };
  }
  const bad = unserializablePart(value);
  if (bad === undefined) return { ok: true, value };
  return {
    ok: false,
    message:
      `${what} holds ${bad.what} at ${bad.path}, which Runmill's storage (SuperJSON) does not read ` +
      `back as itself. Give it an Effect schema (the \`success\` option) to store it through ` +
      `Schema.toCodecJson.`,
  };
}

/** A value read back from storage, decoded with `schema` when there is one. */
export function decodeStored(
  what: string,
  schema: AnySchema | undefined,
  value: unknown
): Effect.Effect<unknown> {
  if (schema === undefined) return Effect.succeed(value);
  const decoded = decodeJson(schema, value);
  return decoded.ok
    ? Effect.succeed(decoded.value)
    : Effect.die(new EngineError(`${what} does not decode with its schema: ${decoded.message}`));
}

/**
 * An Effect logger that writes to the run's stored log: the message parts
 * joined with spaces, and the fiber's annotations, spans and cause as data.
 */
function runLogger(logger: LoggerApi): Logger.Logger<unknown, void> {
  return Logger.make(({ message, logLevel, cause, fiber, date }) => {
    const parts = Array.isArray(message) ? message : [message];
    const text = parts.map((p) => (typeof p === "string" ? p : jsonText(p))).join(" ");
    const data: Record<string, unknown> = { ...fiber.getRef(References.CurrentLogAnnotations) };
    const spans = fiber.getRef(References.CurrentLogSpans);
    if (spans.length > 0) {
      data.spans = Object.fromEntries(spans.map(([label, start]) => [label, date.getTime() - start]));
    }
    if (cause.reasons.length > 0) data.cause = Cause.pretty(cause);
    const level =
      logLevel === "Fatal" || logLevel === "Error"
        ? "error"
        : logLevel === "Warn"
          ? "warn"
          : logLevel === "Info"
            ? "info"
            : "debug";
    logger[level](text, Object.keys(data).length > 0 ? data : undefined);
  });
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

