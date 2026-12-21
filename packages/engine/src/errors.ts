import type { DurationInput } from "./duration";
import { thrownText } from "./serialize";
/**
 * Fail the run immediately, without retrying the step or task body. User code
 * may catch this error like any other error.
 */
export class AbortRunError extends Error {
  override readonly name = "AbortRunError";
}

/**
 * A failure no retry can fix. Thrown inside a step, it fails that step at
 * once, as an exhausted step does: the body gets a `StepError` it can catch,
 * and the run goes on. Thrown from the task body, it fails the run at once.
 * `retry.onError` is not asked about it.
 */
export class NonRetryableError extends Error {
  override readonly name = "NonRetryableError";
}

/**
 * A failure worth another attempt after `delay` rather than after the
 * backoff, such as a rate limit that says when it resets. The retry budget
 * still caps the attempts, and `retry.onError` is not asked about it. A
 * `delay` that is not a valid duration gets the normal backoff, and the run
 * log says so.
 */
export class RetryAfterError extends Error {
  override readonly name = "RetryAfterError";
  readonly delay: DurationInput;

  constructor(message: string, options: { delay: DurationInput; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.delay = options.delay;
  }
}

/**
 * Thrown into the task body when a step exhausts its retry budget.
 * User code may catch it to compensate for or roll back failed work. If it is
 * not caught, the run fails because replay would read the same failure from
 * the memo.
 */
export class StepError extends Error {
  override readonly name = "StepError";
  readonly stepId: string;
  readonly attempts: number;

  constructor(stepId: string, cause: unknown, attempts: number) {
    const msg = thrownText(() => (cause instanceof Error ? cause.message : cause), "(could not be read)");
    super(`step "${stepId}" failed after ${attempts} attempt(s): ${msg}`, { cause });
    this.stepId = stepId;
    this.attempts = attempts;
  }
}

/**
 * Thrown into the task body by a `once` step whose attempt started but never
 * stored an outcome: the pass running it was cut off (the isolate died, the
 * object was evicted, the pass ended) while the callback ran. The callback
 * may or may not have taken effect, so the engine does not run it again, and
 * no retry runs another attempt. Every later pass gets the same error.
 *
 * Not a `StepError`: a `StepError` says the step failed, and a handler that
 * compensates for one must not run when the step may have succeeded. An
 * uncaught one still fails the run without a body retry, as a `StepError`
 * does. `attempt` is the attempt whose outcome is unknown.
 */
export class StepOutcomeUnknown extends Error {
  override readonly name = "StepOutcomeUnknown";
  readonly stepId: string;
  readonly attempt: number;

  constructor(stepId: string, attempt: number) {
    super(`step "${stepId}" attempt ${attempt} started and stored no outcome, so it was not run again`);
    this.stepId = stepId;
    this.attempt = attempt;
  }
}

/**
 * Thrown by `wait.forToken` when its timeout elapses and `onTimeout` is
 * `"fail"`, the default. User code may catch it. Otherwise, the run fails.
 */
export class WaitpointTimeoutError extends Error {
  override readonly name = "WaitpointTimeoutError";
  readonly tokenId?: string;

  constructor(tokenId?: string) {
    super(`waitpoint${tokenId ? ` "${tokenId}"` : ""} timed out`);
    this.tokenId = tokenId;
  }
}

/**
 * Reports unsupported usage, corrupt state, or a version mismatch. The engine
 * does not retry these errors.
 */
export class EngineError extends Error {
  override readonly name: string = "EngineError";
}

/**
 * A runs listing or metrics read whose time window touches more index
 * objects than one read may. The caller's to fix by narrowing the window, so
 * an HTTP handler answers it with a 400. Thrown in the Worker that reads the
 * index, never across a Durable Object boundary.
 */
export class IndexWindowTooWideError extends EngineError {
  override readonly name = "IndexWindowTooWideError";
}

/**
 * Token carried inside the message of a version refusal, so the refusal is
 * still identifiable after it crosses a Durable Object RPC boundary.
 *
 * Only the message reliably survives that hop: a custom class arrives on the
 * far side as a plain `Error`, so an `instanceof` check or a `code` property
 * reads as "some unknown failure" and the caller answers 500 for what is
 * actually a deployment version skew, which is a thing an operator can fix in
 * one step if they are told. Every other cross-boundary classification in this
 * codebase matches on message text for the same reason. This one gets a token
 * that cannot be hit by accident rather than a prose phrase that reads well
 * today and gets reworded later.
 */
export const FORMAT_REFUSAL_CODE = "runmill_storage_format_too_new";

/**
 * Storage written by a newer engine than the one now running. Nothing is
 * wrong with the data and nothing has been changed: an older deployment met
 * storage it does not understand and stopped rather than guess at it.
 *
 * Separate from `EngineError` because it is the one engine failure with an
 * obvious operator action behind it, and because a caller answering an HTTP
 * request needs to say "your deployments disagree" rather than "something
 * broke".
 */
export class EngineFormatError extends EngineError {
  override readonly name = "EngineFormatError";
}

/** True for a version refusal, including one that arrived over an RPC hop. */
export function isFormatRefusal(err: unknown): boolean {
  if (err instanceof EngineFormatError) return true;
  return err instanceof Error && err.message.includes(FORMAT_REFUSAL_CODE);
}

/** Token carried inside the message of a replay refusal; see `FORMAT_REFUSAL_CODE`. */
export const REPLAY_PAYLOAD_UNAVAILABLE_CODE = "runmill_replay_payload_unavailable";

/**
 * A replay that cannot start because the source run's payload, kept in R2,
 * cannot be read: the object is gone (the source was pruned, or a bucket rule
 * removed it), or this deployment has no `payloads` option to read it with.
 * No run is created. Replaying with a `payload` of your own still works. An
 * HTTP route answers 409.
 */
export class ReplayPayloadUnavailableError extends EngineError {
  override readonly name = "ReplayPayloadUnavailableError";
}

/** True for a replay refusal, including one that arrived over an RPC hop. */
export function isReplayPayloadUnavailable(err: unknown): boolean {
  if (err instanceof ReplayPayloadUnavailableError) return true;
  return err instanceof Error && err.message.includes(REPLAY_PAYLOAD_UNAVAILABLE_CODE);
}

/**
 * A payload larger than this deployment can store: over the inline limit with
 * no `payloads` R2 binding to move it to. An HTTP route answers 413.
 */
export class PayloadTooLargeError extends EngineError {
  override readonly name = "PayloadTooLargeError";
}

/**
 * True for an oversized payload, including one refused on the far side of a
 * Durable Object RPC hop, where only the message survives. Every refusal of
 * this kind says "exceeds the <n> byte limit".
 */
export function isPayloadTooLarge(err: unknown): boolean {
  if (err instanceof PayloadTooLargeError) return true;
  return err instanceof Error && /exceeds the \d+ byte limit/.test(err.message);
}
