/// <reference path="./types/node-async-hooks.d.ts" />
import { AsyncLocalStorage } from "node:async_hooks";
import {
  outsideCallOf,
  stepRecordTrigger,
  watchFetch,
  withoutEngineWork,
  type StepContext,
  type TaskContext,
} from "@runmill/engine";

/**
 * Worker bindings and `waitUntil` for task handles called inside
 * `withRunmill`. This uses AsyncLocalStorage and requires `nodejs_compat`.
 */
export interface AmbientContext {
  env: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

const als = new AsyncLocalStorage<AmbientContext>();

export function withRunmill<T>(
  env: unknown,
  executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  fn: () => T
): T {
  return als.run(
    {
      env: env as Record<string, unknown>,
      waitUntil: executionCtx ? executionCtx.waitUntil.bind(executionCtx) : undefined,
    },
    fn
  );
}

export function ambientContext(): AmbientContext | undefined {
  return als.getStore();
}

/**
 * The `TaskContext` for the task body currently executing in a run Durable
 * Object. Task handles use it to implement `triggerAndWait` without an
 * explicit context argument.
 */
const taskAls = new AsyncLocalStorage<TaskContext>();

/**
 * A `fetch` a task body calls outside a step is work outside the engine,
 * which turns order matching off for the rest of the pass, and the engine
 * sees it as the call is made rather than as time passing (see `outside.ts`
 * in the engine). The task context of the calling code names the pass to
 * tell: a run body's context has an `OutsideCall`, a step body's does not
 * (see `withoutEngineWork`), and code outside any task, such as a request
 * handler, has no context at all. Two passes running at once in this
 * isolate each see only their own calls.
 *
 * Watched from when this module loads, so a library that captures `fetch`
 * when it loads after the SDK captures the watched one.
 */
watchFetch(() => {
  const ctx = taskAls.getStore();
  return ctx === undefined ? undefined : outsideCallOf(ctx);
});

/**
 * Run a task body with `ctx` as its ambient context, and each of its step
 * bodies with a context of its own.
 *
 * A `trigger` is identified within the step it is made in, or within the run
 * body. Which one is a property of the code that made the call, so it is read
 * from the async context: a step body runs with a context whose
 * `recordTrigger` is the step attempt's, and everything the step body awaits
 * or starts inherits it, while a branch of the body running beside the step
 * keeps the body's. The body receives the same wrapped context, so
 * `ctx.step.do` and an ambient call scope alike.
 */
export function runTaskBody<P, O>(
  ctx: TaskContext,
  payload: P,
  run: (payload: P, ctx: TaskContext) => O
): O {
  const scoped = withStepScopes(ctx);
  return taskAls.run(scoped, () => run(payload, scoped));
}

function withStepScopes(ctx: TaskContext): TaskContext {
  const stepDo = ctx.step.do as (id: string, a: unknown, b?: unknown) => Promise<unknown>;
  const enter =
    (fn: (step: StepContext) => unknown) =>
    (step: StepContext): unknown => {
      const record = stepRecordTrigger(step);
      // Inside a step everything is the step's work, so a step body has no
      // engine work of its own (see `engineWorkOf`).
      const inStep = withoutEngineWork(scoped);
      return taskAls.run(record ? { ...inStep, recordTrigger: record } : inStep, () => fn(step));
    };
  const scoped: TaskContext = {
    ...ctx,
    step: {
      do: ((id: string, a: unknown, b?: unknown) => {
        // Anything that is not a function goes through untouched, so the
        // executor reports a misuse the way it always has.
        if (typeof a === "function") return stepDo(id, enter(a as (step: StepContext) => unknown));
        if (typeof b === "function") return stepDo(id, a, enter(b as (step: StepContext) => unknown));
        return stepDo(id, a, b);
      }) as TaskContext["step"]["do"],
    },
  };
  return scoped;
}

export function currentTaskContext(): TaskContext | undefined {
  return taskAls.getStore();
}

/**
 * Call `fn` with `ctx` as the current task context. For an adapter that
 * carries the context itself rather than in AsyncLocalStorage (`runmill/effect`
 * keeps it in a service), and calls SDK functions that read the store, such
 * as `TaskHandle.trigger`. Internal: the package does not export it.
 */
export function withTaskContext<T>(ctx: TaskContext, fn: () => T): T {
  return taskAls.run(ctx, fn);
}
