/**
 * Tagged errors of `runmill/effect`. Each is a `Data.TaggedError`, so
 * `Effect.catchTag` matches it and `yield*` fails with it.
 */
import * as Data from "effect/Data";
import {
  AbortRunError,
  EngineError,
  isPayloadTooLarge,
  ReservedIdempotencyKeyError,
} from "@runmill/engine";
import { EngineQueueUnknownError, PayloadValidationError, TaskDisabledError } from "../task";
import type { StandardSchemaV1 } from "../types/standard-schema";

/** A `{ name, message }` pair, the part of an error the engine stores. */
export interface ErrorInfo {
  readonly name: string;
  readonly message: string;
}

/**
 * Fail the run at once, with no step or body retry. Fail with it inside a
 * step or in the body (`Runmill.abort(message)` does); the engine sees its
 * `AbortRunError`. A step that aborted fails with `AbortRun` on every later
 * replay too, so catching it is deterministic.
 */
export class AbortRun extends Data.TaggedError("AbortRun")<{ readonly message: string }> {}

/**
 * A step exhausted its retries on a defect (`Effect.die`, a thrown
 * exception, a timeout) rather than on a typed failure, or a replay found no
 * record of how it failed. A typed failure comes back as itself instead.
 */
export class StepFailed extends Data.TaggedError("StepFailed")<{
  readonly stepId: string;
  readonly attempts: number;
  readonly error: ErrorInfo;
}> {
  constructor(args: { readonly stepId: string; readonly attempts: number; readonly error: ErrorInfo }) {
    super(args);
    setMessage(
      this,
      `step "${args.stepId}" failed after ${args.attempts} attempt(s): ${args.error.name}: ${args.error.message}`
    );
  }
}

/**
 * A `once` step whose attempt started and stored no outcome: the pass
 * running it was cut off, or the attempt ran past the step's `timeout`. The
 * effect may or may not have taken effect, so it is not run again and no
 * retry runs another attempt. Every later pass fails with it too. Left
 * uncaught, it fails the run without a body retry, as `StepFailed` does.
 */
export class StepOutcomeUnknown extends Data.TaggedError("StepOutcomeUnknown")<{
  readonly stepId: string;
  readonly attempt: number;
}> {
  constructor(args: { readonly stepId: string; readonly attempt: number }) {
    super(args);
    setMessage(this, `step "${args.stepId}" attempt ${args.attempt} started and stored no outcome, so it was not run again`);
  }
}

/** A `waitForToken` whose timeout elapsed before the token was completed. */
export class WaitTimeout extends Data.TaggedError("WaitTimeout")<{ readonly tokenId?: string | undefined }> {
  constructor(args: { readonly tokenId?: string | undefined } = {}) {
    super(args);
    setMessage(this, `waitpoint${args.tokenId ? ` "${args.tokenId}"` : ""} timed out`);
  }
}

/** A child run that `triggerAndWait` started failed or was canceled. */
export class ChildRunFailed extends Data.TaggedError("ChildRunFailed")<{
  readonly runId?: string | undefined;
  readonly taskId: string;
  readonly error: ErrorInfo;
}> {
  constructor(args: { readonly runId?: string | undefined; readonly taskId: string; readonly error: ErrorInfo }) {
    super(args);
    setMessage(this, `child run of "${args.taskId}" failed (${args.error.name}): ${args.error.message}`);
  }
}

/** The task's `enabled` predicate refused the trigger in this environment. */
export class TaskDisabled extends Data.TaggedError("TaskDisabled")<{ readonly message: string }> {}

/** The payload did not match the task's `payload` schema, or cannot be stored. */
export class PayloadInvalid extends Data.TaggedError("PayloadInvalid")<{
  readonly message: string;
  readonly issues: ReadonlyArray<StandardSchemaV1.Issue>;
}> {}

/** The payload is larger than this deployment can store. */
export class PayloadTooLarge extends Data.TaggedError("PayloadTooLarge")<{ readonly message: string }> {}

/** A trigger named a queue the deployment does not configure. */
export class QueueUnknown extends Data.TaggedError("QueueUnknown")<{ readonly message: string }> {}

/** An idempotency key used an engine prefix (`child:`, `sched:`, `task:`). */
export class IdempotencyKeyReserved extends Data.TaggedError("IdempotencyKeyReserved")<{
  readonly message: string;
}> {}

/** `schedules.update` named a dynamic schedule that does not exist. */
export class ScheduleNotFound extends Data.TaggedError("ScheduleNotFound")<{ readonly message: string }> {}

/**
 * `runs.replay` without a payload could not read the source run's payload
 * (kept in R2, and gone or unreadable). Replaying with a `payload` still works.
 */
export class ReplayPayloadUnavailable extends Data.TaggedError("ReplayPayloadUnavailable")<{
  readonly message: string;
}> {}

/** Anything else the core SDK threw: a missing binding, an engine refusal, a network error. */
export class RunmillError extends Data.TaggedError("RunmillError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** `Run.result` read a run that failed or was canceled. */
export class RunFailed extends Data.TaggedError("RunFailed")<{
  readonly runId: string;
  readonly status: "failed" | "canceled";
  readonly error: ErrorInfo;
}> {
  constructor(args: { readonly runId: string; readonly status: "failed" | "canceled"; readonly error: ErrorInfo }) {
    super(args);
    setMessage(this, `run ${args.runId} ${args.status} (${args.error.name}): ${args.error.message}`);
  }
}

/** `Run.result` gave up before the run settled. */
export class ResultTimeout extends Data.TaggedError("ResultTimeout")<{
  readonly runId: string;
  readonly status: string;
}> {
  constructor(args: { readonly runId: string; readonly status: string }) {
    super(args);
    setMessage(this, `run ${args.runId} did not settle in time (status: ${args.status})`);
  }
}

/** What triggering a task can fail with. */
export type TriggerError =
  | TaskDisabled
  | PayloadInvalid
  | PayloadTooLarge
  | QueueUnknown
  | IdempotencyKeyReserved
  | RunmillError;

/** The message of an error class whose fields do not include it. */
function setMessage(error: Error, message: string): void {
  Object.defineProperty(error, "message", { value: message, writable: true, configurable: true, enumerable: false });
}

/**
 * Map what a core trigger call threw to its tagged error. `EngineError`s
 * other than a payload too large are left for the caller to die with: they
 * report misuse or corrupt state, which no caller can recover from.
 */
export function triggerErrorOf(err: unknown): TriggerError | undefined {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof TaskDisabledError) return new TaskDisabled({ message });
  if (err instanceof PayloadValidationError) return new PayloadInvalid({ message, issues: err.issues });
  if (isPayloadTooLarge(err)) return new PayloadTooLarge({ message });
  if (err instanceof EngineQueueUnknownError) return new QueueUnknown({ message });
  if (err instanceof ReservedIdempotencyKeyError) return new IdempotencyKeyReserved({ message });
  if (err instanceof EngineError || err instanceof AbortRunError) return undefined;
  return new RunmillError({ message, cause: err });
}

/** `{ name, message }` of anything thrown or failed with. */
export function errorInfoOf(err: unknown): ErrorInfo {
  if (err !== null && typeof err === "object") {
    const tag = (err as { _tag?: unknown })._tag;
    const name = (err as { name?: unknown }).name;
    const message = (err as { message?: unknown }).message;
    return {
      name: typeof tag === "string" ? tag : typeof name === "string" ? name : "Error",
      message: typeof message === "string" && message.length > 0 ? message : describe(err),
    };
  }
  return { name: "Error", message: String(err) };
}

function describe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
