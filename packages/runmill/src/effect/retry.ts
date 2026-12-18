/**
 * The `retry` option of a step and a task: the core budget, and which typed
 * failures are worth another attempt.
 */
import type { RetryDecision, RetryOptions as CoreRetryOptions } from "@runmill/engine";
import { ChildRunFailed } from "./errors";
import { typedFailureOf } from "./pass";

/**
 * A retry budget (`maxAttempts`, `backoff`, `minDelay`, `maxDelay`, as in
 * core), and which typed failures it retries, in the style of
 * `Effect.retry`'s options.
 *
 * `while` and `until` judge a typed failure: an attempt that fails with one
 * is retried while `while` returns true and until `until` does. A failure
 * that is not retried ends the step at once, as an exhausted step does (it
 * comes back in the error channel, on that pass and on every replay), or
 * fails the run at once for a failure of the body. A defect is always
 * retried under the budget. Each predicate is asked once per failed
 * attempt, on the pass that saw the failure, and must be synchronous: what
 * it decided is stored, and a replay never asks again.
 *
 * On a task they judge the body's own failures. A step is judged only by its
 * own `while` and `until`, never the task's.
 *
 * There is no `schedule`: an Effect `Schedule` decides each delay from the
 * state its earlier steps left, the inputs they saw and when they ran, and a
 * run keeps none of that between passes, only the attempt count, the last
 * failure, and when to try again.
 */
export interface RetryOptions<E = unknown> extends Omit<CoreRetryOptions, "onError"> {
  /** Retry a typed failure only while this returns true. */
  readonly while?: ((error: E) => boolean) | undefined;
  /** Stop retrying at the first typed failure for which this returns true. */
  readonly until?: ((error: E) => boolean) | undefined;
}

/** What `options` decides about `err`, the error a failed attempt threw to the engine. */
function decide(options: RetryOptions<any> | undefined, err: unknown): RetryDecision | undefined {
  const typed = typedFailureOf(err);
  if (typed === undefined) return undefined;
  if (options?.while !== undefined && !options.while(typed.failure)) return { retry: false };
  if (options?.until !== undefined && options.until(typed.failure)) return { retry: false };
  return undefined;
}

/** Core options without the Effect predicates. */
function budgetOf(options: RetryOptions<any> | undefined): CoreRetryOptions {
  if (options === undefined) return {};
  const { while: _while, until: _until, ...budget } = options;
  return budget;
}

/**
 * A step's core retry options. It always carries an `onError`, so the
 * task's, which is over the body's failures, never judges the step's.
 */
export function stepRetry(options: RetryOptions<any> | undefined): CoreRetryOptions {
  return { ...budgetOf(options), onError: (err) => decide(options, err) };
}

/**
 * A task body's core retry options. An uncaught `ChildRunFailed` is never
 * retried: the child's outcome is stored, and every attempt would read the
 * same one.
 */
export function bodyRetry(options: RetryOptions<any> | undefined): CoreRetryOptions {
  return {
    ...budgetOf(options),
    onError: (err) =>
      typedFailureOf(err)?.failure instanceof ChildRunFailed ? { retry: false } : decide(options, err),
  };
}
