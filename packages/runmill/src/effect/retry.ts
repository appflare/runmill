/**
 * The `retry` option of a step and a task: the core budget, and which typed
 * failures are worth another attempt.
 */
import { NonRetryableError, RetryAfterError, type RetryDecision, type RetryOptions as CoreRetryOptions } from "@runmill/engine";
import { toMillis, type DurationLike } from "./codec";
import { ChildRunFailed } from "./errors";
import { typedFailureOf } from "./pass";

/**
 * A retry budget (`maxAttempts`, `backoff`, `minDelay`, `maxDelay`, as in
 * core), and which typed failures it retries and when, in the style of
 * `Effect.retry`'s options.
 *
 * `while`, `until` and `delay` judge a typed failure: an attempt that fails
 * with one is retried while `while` returns true and until `until` does,
 * after the delay `delay` gives, or after the backoff when it gives none. A
 * failure that is not retried ends the step at once, as an exhausted step
 * does (it comes back in the error channel, on that pass and on every
 * replay), or fails the run at once for a failure of the body. A defect is
 * retried under the budget after the backoff, unless it is a
 * `NonRetryableError` (not retried) or a `RetryAfterError` (retried after
 * its delay). A typed failure that is one of those classes, or has one as
 * its direct `cause` (as `Effect.tryPromise`'s `UnknownError` does), decides
 * the same way, before `while`, `until` and `delay`. Each function is asked once per failed attempt, on the pass
 * that saw the failure, and must be synchronous: what it decided is stored,
 * and a replay never asks again.
 *
 * On a task they judge the body's own failures. A step is judged only by its
 * own `while`, `until` and `delay`, never the task's.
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
  /** The delay before retrying a typed failure, instead of the backoff; undefined keeps the backoff. */
  readonly delay?: ((error: E) => DurationLike | undefined) | undefined;
}

/** What `options` decides about `err`, the error a failed attempt threw to the engine. */
function decide(options: RetryOptions<any> | undefined, err: unknown): RetryDecision | undefined {
  const typed = typedFailureOf(err);
  if (typed === undefined) return undefined;
  // A typed failure that is, or wraps (as `Effect.tryPromise`'s `UnknownError`
  // does), one of the core classes decides by itself, as it does in core.
  const marked = markedFailure(typed.failure);
  if (marked instanceof NonRetryableError) return { retry: false };
  if (marked instanceof RetryAfterError) return { delay: marked.delay };
  if (options?.while !== undefined && !options.while(typed.failure)) return { retry: false };
  if (options?.until !== undefined && options.until(typed.failure)) return { retry: false };
  const delay = options?.delay?.(typed.failure);
  return delay === undefined ? undefined : { delay: toMillis(delay) };
}

/** `failure` or its direct `cause`, when either is `NonRetryableError` or `RetryAfterError`. */
function markedFailure(failure: unknown): NonRetryableError | RetryAfterError | undefined {
  const isMarked = (v: unknown): v is NonRetryableError | RetryAfterError =>
    v instanceof NonRetryableError || v instanceof RetryAfterError;
  if (isMarked(failure)) return failure;
  const cause = failure instanceof Error ? failure.cause : undefined;
  return isMarked(cause) ? cause : undefined;
}

/** Core options without the Effect functions. */
function budgetOf(options: RetryOptions<any> | undefined): CoreRetryOptions {
  if (options === undefined) return {};
  const { while: _while, until: _until, delay: _delay, ...budget } = options;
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
