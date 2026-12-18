/**
 * Test helpers for Effect tasks: the `runmill/test` engine as a service,
 * its controls as Effects, and a `TestRun` that decodes with the task's
 * schemas. Runs under the same Vitest setup as `runmill/test`.
 *
 * ```ts
 * import * as Effect from "effect/Effect";
 * import * as RunmillTest from "runmill/effect/test";
 *
 * it("sends a day after the order loads", () =>
 *   Effect.gen(function* () {
 *     const run = yield* RunmillTest.track(yield* sendReceipt.trigger({ orderId: "o_1" }));
 *     yield* RunmillTest.settle();
 *     expect(run.status).toBe("waiting");
 *     yield* RunmillTest.advance("1 day");
 *     yield* RunmillTest.settle();
 *     expect((yield* run.result()).orderId).toBe("o_1");
 *   }).pipe(Effect.provide(RunmillTest.layer()), Effect.runPromise));
 * ```
 *
 * The engine keeps its own virtual clock in its Durable Objects, and a
 * task body runs there, not in the test's fiber. Effect's `TestClock`
 * reaches neither: `advance` moves the engine's clock and leaves the
 * test's `Clock` alone. Do not provide `TestClock` to these helpers:
 * `Run.result` polls on the `Clock`, and under a `TestClock` that nothing
 * adjusts it never returns.
 *
 * A separate entry point so `runmill/test` stays free of Effect.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { RunSnapshot, RunStatus } from "@runmill/engine";
import {
  createTestEngine,
  type StepView,
  type TestEngineOptions,
  type TestEngine as CoreTestEngine,
  type TestRun as CoreTestRun,
} from "../test";
import { encodeJson, toMillis, type DurationLike } from "./codec";
import type { ResultTimeout, RunFailed, RunmillError } from "./errors";
import type { Schema } from "./ops";
import { Bindings } from "./services";
import type { Run } from "./task";

export type { StepView, TestEngineOptions } from "../test";

/** The `runmill/test` engine the helpers drive. */
export class TestEngine extends Context.Service<TestEngine, CoreTestEngine>()("runmill/effect/TestEngine") {}

/**
 * A fresh test engine, and `Bindings` that trigger into it. Built in the
 * scope the layer is provided in; closing that scope forgets the engine's
 * injected step failures (see `TestEngine.dispose`).
 */
export const layer = (options: TestEngineOptions = {}): Layer.Layer<TestEngine | Bindings> =>
  Layer.effectContext(
    Effect.acquireRelease(
      Effect.promise(() => createTestEngine(options)),
      (engine) => Effect.sync(() => engine.dispose())
    ).pipe(
      Effect.map((engine) => Context.make(TestEngine, engine).pipe(Context.add(Bindings, { env: engine.bindings })))
    )
  );

/**
 * Run the work due at the engine's current time, then refresh every tracked
 * run. Steps' retry delays pass by themselves; sleeps and token waits stay
 * parked until `advance` or `completeWaitpoint`. 30 seconds by default.
 */
export const settle = (options: { readonly timeout?: DurationLike | undefined } = {}): Effect.Effect<void, never, TestEngine> =>
  Effect.flatMap(TestEngine, (engine) =>
    Effect.promise(() =>
      engine.settle({ timeoutMs: options.timeout === undefined ? undefined : toMillis(options.timeout) })
    )
  );

/** Move the engine's clock forward: sleeps, delays and retry backoffs. Call `settle` after. */
export const advance = (duration: DurationLike): Effect.Effect<void, never, TestEngine> =>
  Effect.flatMap(TestEngine, (engine) =>
    Effect.promise(() => engine.advance(toMillis(duration)))
  );

/**
 * Complete a token wait by its id, before or after a run parks on it. With
 * `schema`, the value is encoded as `Runmill.completeToken` encodes it, so
 * pass the wait's `success` schema and the decoded value. Dies when the
 * engine refuses the completion.
 */
export const completeWaitpoint = <A>(
  tokenId: string,
  payload: A,
  options: { readonly schema?: Schema<A> | undefined } = {}
): Effect.Effect<void, never, TestEngine> =>
  Effect.flatMap(TestEngine, (engine) => {
    let body: unknown = payload;
    if (options.schema !== undefined) {
      const encoded = encodeJson(options.schema, payload);
      if (!encoded.ok) return Effect.die(new Error(`completion of "${tokenId}": ${encoded.message}`));
      body = encoded.value;
    }
    return Effect.promise(() => engine.completeWaitpoint(tokenId, body));
  });

/** Fail the first `times` attempts of a step (1 by default) before running its effect. */
export const failStep = (
  stepId: string,
  options: { readonly times?: number | undefined; readonly error?: Error | undefined } = {}
): Effect.Effect<void, never, TestEngine> =>
  Effect.flatMap(TestEngine, (engine) =>
    Effect.sync(() => engine.failStep(stepId, { times: options.times, error: options.error }))
  );

/** A `TestRun` for a run a trigger started, kept fresh by `settle`. */
export const track = <A>(run: Run<A>): Effect.Effect<TestRun<A>, never, TestEngine> =>
  Effect.flatMap(TestEngine, (engine) =>
    Effect.map(
      Effect.promise(() => engine.track(run.handle)),
      (core) => new TestRun(run, core)
    )
  );

/**
 * A run under test: what the last `settle` or `refresh` read of it, and its
 * output decoded with the task's `success` schema. Step outputs are the
 * stored JSON form, as the engine keeps them.
 */
export class TestRun<A> {
  readonly #core: CoreTestRun<unknown>;

  constructor(
    readonly run: Run<A>,
    core: CoreTestRun<unknown>
  ) {
    this.#core = core;
  }

  get runId(): string {
    return this.run.runId;
  }

  get taskId(): string {
    return this.run.taskId;
  }

  /** Status at the last refresh: `"queued"` before dispatch. */
  get status(): RunStatus | "queued" {
    return this.#core.status;
  }

  /** Metadata at the last refresh. */
  get metadata(): Record<string, unknown> {
    return this.#core.metadata;
  }

  /** One step's status, attempts, stored output and error. Throws when the step is not recorded. */
  step(id: string): StepView {
    return this.#core.step(id);
  }

  /** Read the run's snapshot now. */
  get refresh(): Effect.Effect<RunSnapshot | undefined> {
    return Effect.promise(() => this.#core.refresh());
  }

  /**
   * Wait for the run to settle (30 seconds by default) and decode its
   * output, as `Run.result` does; then refresh.
   */
  result(
    options: { readonly timeout?: DurationLike | undefined } = {}
  ): Effect.Effect<A, RunFailed | ResultTimeout | RunmillError> {
    return Effect.tap(this.run.result(options), () => this.refresh);
  }
}
