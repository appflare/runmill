import { EngineError } from "./errors";

/**
 * Prefix of the deduplication key a derived child run holds on its queue
 * shard, `child:<runId>`. A spawn, a batch member, and a trigger inside a task
 * body all name their child by a run id derived from the parent, and this key
 * is what turns a repeat of the call into a read of the run that exists.
 */
export const CHILD_KEY_PREFIX = "child:";

/** The `child:` key of a derived child run. */
export function childIdemKey(runId: string): string {
  return `${CHILD_KEY_PREFIX}${runId}`;
}

/**
 * Prefix of the deduplication key a schedule tick enqueues with,
 * `sched:<schedule key>:<tick>`, which is also the only record of the run's
 * schedule origin.
 */
export const SCHEDULE_KEY_PREFIX = "sched:";

/**
 * Prefix of the form a caller's idempotency key is stored under on a queue
 * shard, `task:<length of task id>:<task id>:<key>`, which makes a caller's
 * key unique per task. The length makes the form unambiguous whatever either
 * part contains, so no two (task, key) pairs share a stored key.
 */
export const TASK_KEY_PREFIX = "task:";

/** The stored form of a caller's idempotency key for `taskId`. */
export function taskIdemKey(taskId: string, key: string): string {
  return `${TASK_KEY_PREFIX}${taskId.length}:${taskId}:${key}`;
}

/**
 * The caller's key a stored `task:` key was made from, or undefined for any
 * other stored key.
 */
export function callerKeyOf(stored: string): string | undefined {
  if (!stored.startsWith(TASK_KEY_PREFIX)) return undefined;
  const colon = stored.indexOf(":", TASK_KEY_PREFIX.length);
  if (colon === -1) return undefined;
  const length = Number(stored.slice(TASK_KEY_PREFIX.length, colon));
  if (!Number.isInteger(length) || length < 0) return undefined;
  const keyAt = colon + 1 + length + 1;
  if (stored[keyAt - 1] !== ":") return undefined;
  return stored.slice(keyAt);
}

/**
 * Every prefix the engine writes deduplication keys under. A caller's own key
 * may not start with one: the engine's keys are predictable from ids a caller
 * can see, and a caller's key that took one first would make the engine's
 * own call deduplicate onto the caller's run.
 */
export const ENGINE_KEY_PREFIXES: readonly string[] = [
  CHILD_KEY_PREFIX,
  SCHEDULE_KEY_PREFIX,
  TASK_KEY_PREFIX,
];

/** The engine prefix `key` starts with, if any. */
export function reservedKeyPrefix(key: string): string | undefined {
  return ENGINE_KEY_PREFIXES.find((prefix) => key.startsWith(prefix));
}

/** Thrown for a caller's idempotency key that starts with an engine prefix. */
export class ReservedIdempotencyKeyError extends Error {
  override readonly name = "ReservedIdempotencyKeyError";
  constructor(
    readonly key: string,
    readonly prefix: string
  ) {
    super(
      `idempotency key "${key}" starts with "${prefix}", which the engine reserves for its own ` +
        `keys (${ENGINE_KEY_PREFIXES.map((p) => `"${p}"`).join(", ")}). Choose a key without that prefix.`
    );
  }
}

/**
 * The longest idempotency key a caller may send, in characters. The key is
 * kept on the run's record and on its queue shard, so it is bounded like
 * every other label a run is triggered with.
 */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 512;

/**
 * The longest waitpoint token id a caller may give, in characters. A run
 * keeps the id on each wait on it and on its record while it waits.
 */
export const MAX_TOKEN_ID_LENGTH = 512;

/** Refuse a caller's token id longer than `MAX_TOKEN_ID_LENGTH`, as every label's. */
export function assertTokenId(id: string, what: string): void {
  if (id.length > MAX_TOKEN_ID_LENGTH) {
    throw new EngineError(
      `${what}: invalid waitpoint token id of ${id.length} characters; expected at most ${MAX_TOKEN_ID_LENGTH}`
    );
  }
}

/** The error for a caller's idempotency key longer than `MAX_IDEMPOTENCY_KEY_LENGTH`, as every label's. */
export function idempotencyKeyTooLong(length: number): EngineError {
  return new EngineError(
    `invalid idempotency key of ${length} characters; expected at most ${MAX_IDEMPOTENCY_KEY_LENGTH}`
  );
}

/**
 * Refuse a caller's idempotency key that starts with an engine prefix, or
 * is longer than `MAX_IDEMPOTENCY_KEY_LENGTH`.
 */
export function assertCallerKey(key: string | undefined): void {
  if (key === undefined) return;
  const prefix = reservedKeyPrefix(key);
  if (prefix !== undefined) throw new ReservedIdempotencyKeyError(key, prefix);
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw idempotencyKeyTooLong(key.length);
}
