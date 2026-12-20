/**
 * The services `runmill/effect` defines: `CurrentRun`, what a task body sees
 * of its run, and `Bindings`, what triggering needs to reach the engine.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type { EnvironmentInfo, RunInfo, ScheduleInfo, TaskContext } from "@runmill/engine";
import { RunmillError } from "./errors";

/**
 * Where a pass keeps what its operations share. A symbol, so it stays off
 * the documented shape of `CurrentRun`.
 */
export const PassStateKey: unique symbol = Symbol.for("runmill/effect/PassState") as never;

/**
 * Engine calls of one pass, one at a time. The engine runs one step at a
 * time and drops the result of a step that was running when a wait parked,
 * so every call holds the lock until its result has reached the fiber that
 * called it: a step, and a wait too, which an app host can keep resident
 * for a few seconds instead of parking it at once.
 * Waiters are served first come, first served, except that a wait lets
 * any other call waiting for its turn go first. Plain JavaScript rather than
 * an Effect `Semaphore`: a step whose caller is interrupted keeps the engine
 * busy until its callback settles, so the release belongs to the engine's
 * promise, not to a fiber.
 */
export class PassLock {
  #held = false;
  #open = false;
  readonly #queue: LockTicket[] = [];

  /**
   * Grant every turn, waiting or to come: for a pass that is over, whose
   * engine call may never settle (a parked wait, a step retried later), so
   * each waiter goes on and finds the pass over.
   */
  open(): void {
    this.#open = true;
    for (let next = this.#queue.shift(); next; next = this.#queue.shift()) next.grant?.();
  }

  /** A ticket for one turn at the lock; `wait` for a wait (see `release`). */
  ticket(wait = false): LockTicket {
    return { wait, granted: false, released: false, grant: undefined };
  }

  /**
   * Take the lock for `ticket`, waiting in line. Interrupting the wait
   * leaves the line. The ticket is marked granted the moment it is, so a
   * caller interrupted after that can still hand the lock on (`release`).
   */
  acquire(ticket: LockTicket): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      if (!this.#held || this.#open) {
        this.#held = true;
        ticket.granted = true;
        resume(Effect.void);
        return;
      }
      ticket.grant = () => {
        ticket.granted = true;
        resume(Effect.void);
      };
      this.#queue.push(ticket);
      return Effect.sync(() => {
        const at = this.#queue.indexOf(ticket);
        if (at >= 0) this.#queue.splice(at, 1);
      });
    });
  }

  /** Hand the lock on, once per granted ticket. */
  release(ticket: LockTicket): void {
    if (!ticket.granted || ticket.released) return;
    ticket.released = true;
    if (this.#open) return;
    // A wait that parks ends the pass for every branch: let the calls
    // queued beside it run first, so a branch whose wait is over goes on
    // to its next step before another branch parks the run.
    const at = this.#queue.findIndex((t) => !t.wait);
    const next = this.#queue.splice(at >= 0 ? at : 0, 1)[0];
    if (next) next.grant?.();
    else this.#held = false;
  }
}

/** One turn at a `PassLock`. */
export interface LockTicket {
  readonly wait: boolean;
  granted: boolean;
  released: boolean;
  grant: (() => void) | undefined;
}

/** What every operation of one pass reads. Internal. */
export interface PassState {
  /**
   * The context engine calls go through: the body's, or inside a step the
   * step attempt's, whose `trigger`s are recorded against the step.
   */
  readonly ctx: TaskContext;
  /** The body's context, whose `step.do` and waits the operations call. */
  readonly body: TaskContext;
  readonly lock: PassLock;
  /** Aborts when the pass is over for the body (see `passEndOf`). */
  readonly passEnd: AbortSignal | undefined;
  /** Aborts when the run is canceled. */
  readonly cancel: AbortSignal | undefined;
  /** The step whose effect is running, inside one. */
  readonly inStep: string | undefined;
  /** The pass scope: the body's, which a step attempt's scope is forked from. */
  readonly scope: Scope.Scope;
  /**
   * Ids of the calls of this pass that are running or waiting their turn:
   * a second call under the same id dies (see `engineCall`).
   */
  readonly inFlight: Set<string>;
  /**
   * Engine calls of this pass whose result has not yet reached their
   * caller. Shared by reference with every step's state. A call entered
   * while one is pending is concurrent code (see `engineCall`).
   */
  readonly calls: { pending: number };
  /** Marks the pass concurrent for the executor (see `markConcurrentOf`). */
  readonly markConcurrent: () => void;
}

/** What a task body sees of its run. */
export interface CurrentRunShape {
  /** Facts about the run: id, task, queue, attempt, tags, keys. */
  readonly run: RunInfo;
  /** The environment the run executes in. */
  readonly environment: EnvironmentInfo;
  /** The schedule tick the run is for, on a run a schedule created. */
  readonly schedule: ScheduleInfo | undefined;
  /** The Worker bindings (or an app's variables). */
  readonly env: unknown;
  /** Aborts when the run is canceled. The body fiber is interrupted then too. */
  readonly signal: AbortSignal | undefined;
  /** @internal */
  readonly [PassStateKey]: PassState;
}

/**
 * The run a task body is executing. Every operation that only makes sense
 * in a task body (`step`, `sleep`, `waitForToken`, `triggerAndWait`,
 * `metadata`) requires it, so using one outside a body is a type error. The
 * adapter provides it; nothing else can.
 */
export class CurrentRun extends Context.Service<CurrentRun, CurrentRunShape>()("runmill/effect/CurrentRun") {}

/** What `CurrentRun` holds for a pass whose operations share `state`. */
export function currentRunOf(state: PassState): CurrentRunShape {
  const ctx = state.body;
  return {
    run: ctx.run,
    environment: ctx.environment,
    schedule: ctx.schedule,
    env: ctx.env,
    signal: ctx.signal,
    [PassStateKey]: state,
  };
}

/** What triggering needs: the Worker bindings, and `waitUntil` for work that outlives a request. */
export interface BindingsShape {
  /**
   * The Worker's `env`, holding the Runmill Durable Object binding, or an
   * app's variables, holding `RUNMILL_URL` and `RUNMILL_API_KEY`.
   */
  readonly env: unknown;
  readonly waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /**
   * Resolves once this isolate can reach the engine. `runmill/alchemy`'s
   * `bindings` sets it, because it loads the engine's settings only when a
   * call needs them. A call that reaches the engine waits for it first, and
   * fails with `RunmillError` if it rejects.
   */
  readonly ready?: (() => Promise<void>) | undefined;
}

/**
 * How `trigger`, `batch.trigger`, `createToken` and `completeToken` reach the
 * engine outside a task body: what the core SDK reads from
 * `withRunmill(env, ctx, fn)` or `{ env }`. Inside a task body the adapter
 * provides it from the run's own bindings.
 */
export class Bindings extends Context.Service<Bindings, BindingsShape>()("runmill/effect/Bindings") {}

/** `Bindings`, after its `ready` resolves: for a call that reaches the engine. */
export const readyBindings: Effect.Effect<BindingsShape, RunmillError, Bindings> = Effect.flatMap(
  Bindings,
  (bindings) =>
    bindings.ready === undefined
      ? Effect.succeed(bindings)
      : Effect.tryPromise({
          try: bindings.ready,
          catch: (cause) =>
            new RunmillError({
              message: `the Runmill engine failed to load: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }).pipe(Effect.as(bindings))
);

/**
 * `Bindings` from a Worker's `env` and, for a trigger that is not awaited,
 * its `ExecutionContext`.
 */
export function layerBindings(
  env: unknown,
  executionCtx?: { waitUntil(promise: Promise<unknown>): void }
): Layer.Layer<Bindings> {
  return Layer.succeed(Bindings, {
    env,
    waitUntil: executionCtx ? executionCtx.waitUntil.bind(executionCtx) : undefined,
  });
}

/**
 * `Bindings` for an app that reaches the engine over HTTP: the engine's URL
 * and API key, as `RUNMILL_URL` and `RUNMILL_API_KEY` would give them. `vars`
 * adds other variables the core reads (`RUNMILL_APP`, `RUNMILL_APP_URL`,
 * `RUNMILL_DEPLOYMENT_ID`, `RUNMILL_FETCH`, ...).
 */
export function layerApp(options: {
  readonly url: string;
  readonly apiKey?: string | undefined;
  readonly vars?: Record<string, unknown> | undefined;
}): Layer.Layer<Bindings> {
  const env: Record<string, unknown> = { ...options.vars, RUNMILL_URL: options.url };
  if (options.apiKey !== undefined) env.RUNMILL_API_KEY = options.apiKey;
  return Layer.succeed(Bindings, { env });
}
