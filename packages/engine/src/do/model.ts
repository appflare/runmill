/**
 * Run statuses and engine constants shared by every host. This module has no
 * Cloudflare dependency, so an app that runs task code outside a Worker can
 * import it through the package index without pulling in the Durable Object.
 */
import { EngineError } from "../errors";
import { idempotencyKeyTooLong, MAX_IDEMPOTENCY_KEY_LENGTH, reservedKeyPrefix } from "../keys";

export type RunStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "canceled"
  | "pending-version";

/**
 * Every status a run can hold, in lifecycle order. Metrics series and charts
 * iterate this so a new status appears everywhere at once.
 */
export const RUN_STATUSES: readonly RunStatus[] = [
  "running",
  "waiting",
  "completed",
  "failed",
  "canceled",
  "pending-version",
];

/** A terminal run never executes another replay pass. */
export function isTerminalStatus(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

/** Concurrency of a queue with no configured limit. */
export const DEFAULT_CONCURRENCY = 100;

/**
 * How far past its recorded resume time a parked item may sit before the queue
 * treats it as stranded and re-kicks it.
 *
 * The grace is what separates "late" from "lost". A run resuming normally has
 * to travel: its alarm fires, it acquires a slot, and it replays. Sweeping the
 * instant a resume time passes would race every healthy wake and re-kick runs
 * that were about to come back on their own, which costs a duplicate pass for
 * nothing. A minute is well past any healthy resume and still far inside the
 * window where a person is waiting on the answer.
 */
export const PARKED_GRACE_MS = 60_000;

/** Upper bound on queue shards. Beyond this, fan-out reads cost more than they save. */
export const MAX_QUEUE_SHARDS = 64;

/** Sample bucket width. Readings inside one bucket collapse to their peak. */
export const QUEUE_DEPTH_SAMPLE_MS = 60_000;

/**
 * Distinct task ids one batch summary names. A batch is usually one task
 * fanned out, so a handful is the whole story; a wider batch reports
 * `moreTasks` instead of listing them all. It lives here rather than in the
 * batch plane because the index object applies it while grouping, and the
 * batch plane already imports its statuses from this module.
 */
export const BATCH_TASK_SAMPLE = 5;

/**
 * Rows the environment's waitpoint directory keeps. A registration past this
 * drops the oldest rows, so the listing is the newest tokens rather than all
 * of them. Nothing reads the directory to run a task, so a dropped row costs
 * a line in a listing and nothing else.
 */
export const WAITPOINT_DIRECTORY_CAP = 2_000;

export const MAX_TAGS_PER_RUN = 10;
export const MAX_TAG_LENGTH = 128;
export const MAX_CONCURRENCY_KEY_LENGTH = 128;

/**
 * The checks a trigger's tags and concurrency key pass. A dynamic schedule
 * applies the same ones when it is created, so a bad value is refused there
 * rather than failing every tick.
 */
/**
 * Refuse labels a run may not be triggered with. `idempotencyKey` is the key
 * as the queue received it: a caller's key is bounded (see
 * `MAX_IDEMPOTENCY_KEY_LENGTH`), and one the engine derived (`child:`,
 * `sched:`) is bounded by what it was derived from.
 */
export function validateRunLabels(
  tags: string[] | undefined,
  concurrencyKey: string | undefined,
  idempotencyKey?: string
): void {
  if (idempotencyKey !== undefined && reservedKeyPrefix(idempotencyKey) === undefined) {
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw idempotencyKeyTooLong(idempotencyKey.length);
  }
  if (concurrencyKey !== undefined) {
    if (concurrencyKey.length === 0 || concurrencyKey.length > MAX_CONCURRENCY_KEY_LENGTH) {
      throw new EngineError(
        `invalid concurrencyKey ${JSON.stringify(concurrencyKey)}; expected 1 to ${MAX_CONCURRENCY_KEY_LENGTH} characters`
      );
    }
  }
  if (tags !== undefined) {
    if (tags.length > MAX_TAGS_PER_RUN) {
      throw new EngineError(`too many tags (${tags.length}); max ${MAX_TAGS_PER_RUN}`);
    }
    for (const tag of tags) {
      if (tag.length === 0 || tag.length > MAX_TAG_LENGTH) {
        throw new EngineError(
          `invalid tag ${JSON.stringify(tag)}; expected 1 to ${MAX_TAG_LENGTH} characters`
        );
      }
    }
  }
}
