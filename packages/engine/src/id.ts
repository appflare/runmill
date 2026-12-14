// Every generated identifier is a TypeID (github.com/jetify-com/typeid): a
// lowercase type prefix, an underscore, and a UUIDv7 in Crockford base32. The
// prefix makes an id self-describing wherever it appears (logs, URLs, support
// requests), and the UUIDv7 suffix sorts ids of the same type by creation
// time at millisecond granularity. The derived ids below
// (a run's batches, its `triggerAndWait` children, and the children it starts
// with `trigger`) keep the shape and give up that ordering; see
// `deriveBatchId`. Implemented here rather than via the
// typeid-js package because its transitive ESM imports do not resolve under
// vitest-pool-workers, which runmill/test users depend on.

/**
 * A run identifier. The template form makes ids self-checking at the type
 * level: a waitpoint id or an arbitrary string does not compile where a run
 * id belongs. Untrusted strings (URL params, database columns from other
 * systems) narrow through `isRunId`.
 */
export type RunId = `run_${string}`;

/** A generated waitpoint token id. Caller-chosen token ids stay plain strings. */
export type WaitpointId = `wpt_${string}`;

/**
 * One batch trigger, stamped on every run it started. The prefix is `batch_`
 * rather than an abbreviation, because a batch id shows up in URLs and support
 * requests where the extra characters cost nothing and guessing does.
 */
export type BatchId = `batch_${string}`;

/**
 * One bulk action: an operator operation over runs that already exist, such as
 * replaying or canceling everything a filter matched. A bulk action is not a
 * batch and never mints one; a batch is runs created together by code, and a
 * bulk action only acts on runs that are already there.
 */
export type BulkId = `bulk_${string}`;

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const RUN_ID = /^run_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const WAITPOINT_ID = /^wpt_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const BATCH_ID = /^batch_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const BULK_ID = /^bulk_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** True for a well-formed run id, narrowing the string to `RunId`. */
export function isRunId(value: string): value is RunId {
  return RUN_ID.test(value);
}

/** True for a well-formed generated waitpoint id, narrowing to `WaitpointId`. */
export function isWaitpointId(value: string): value is WaitpointId {
  return WAITPOINT_ID.test(value);
}

/** True for a well-formed batch id, narrowing the string to `BatchId`. */
export function isBatchId(value: string): value is BatchId {
  return BATCH_ID.test(value);
}

/** True for a well-formed bulk action id, narrowing the string to `BulkId`. */
export function isBulkId(value: string): value is BulkId {
  return BULK_ID.test(value);
}

function uuidv7Bytes(): Uint8Array {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let ms = BigInt(Date.now());
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes;
}

/** Encodes 16 bytes as the 26-character base32 suffix defined by the TypeID spec. */
function encodeSuffix(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = "";
  for (let shift = 125n; shift >= 0n; shift -= 5n) {
    out += ALPHABET[Number((value >> shift) & 0x1fn)];
  }
  return out;
}

/** Mints a run id, `run_` followed by a base32 UUIDv7. */
export function newRunId(): RunId {
  return `run_${encodeSuffix(uuidv7Bytes())}`;
}

/** Mints a waitpoint token id, `wpt_` followed by a base32 UUIDv7. */
export function newWaitpointId(): WaitpointId {
  return `wpt_${encodeSuffix(uuidv7Bytes())}`;
}

/** Mints a batch id, `batch_` followed by a base32 UUIDv7. */
export function newBatchId(): BatchId {
  return `batch_${encodeSuffix(uuidv7Bytes())}`;
}

/**
 * Derive the batch id one logical spawn uses, from the run that made the call
 * and the memo key of the step that makes it. That key names the call by its
 * members (see `spawnMemoKey`), not by its place in the body, so branches that
 * reach their batch calls in another order still each derive their own id.
 *
 * A batch trigger is a step, and a step that throws is retried. Minting a fresh
 * id per attempt means an attempt whose seal landed but whose response was lost
 * leaves behind a fully formed batch that runs its children to completion with
 * nobody holding its id: the parent's memo names the next attempt's batch, and
 * the cancel sweep, which finds open batches through the tokens in the parent's
 * memo, cannot see it either. Deriving the id makes every attempt of one
 * logical spawn address the same batch object, which turns a retried spawn into
 * what its appends and its seal already are, a repeat of the same call.
 *
 * Both inputs are anchors the executor already relies on. A run id is globally
 * unique and fixed for the life of the run, and the memo key is what every
 * other memoized operation is matched on, so a pass that reaches this spawn
 * again derives the same id by construction rather than by remembering
 * anything. A replayed run is a new run with a new id, so it correctly gets a
 * batch of its own.
 *
 * The suffix is 128 bits of SHA-256 over both, shaped into the same grammar a
 * minted id uses, so the result is an ordinary batch id everywhere else:
 * `isBatchId` accepts it, it names a Durable Object, and it reads the same in a
 * URL. The one property it gives up is the creation-time ordering a real
 * UUIDv7 suffix carries, since the timestamp field holds hash bytes. Nothing
 * orders on it: the batch directory sorts by `created_at` and uses the id only
 * to break ties inside a single millisecond, which stays total and stable but
 * is no longer chronological.
 */
export async function deriveBatchId(runId: string, memoKey: string): Promise<BatchId> {
  // The prefix keeps this derivation from ever colliding with some other use of
  // a SHA-256 over the same two values, and gives the scheme a version to move
  // if the inputs ever change.
  return `batch_${await derivedSuffix(`runmill/batch/v1\n${runId}\n${memoKey}`)}`;
}

/**
 * Derive the run id of one child a `triggerAndWait` starts, from the run that
 * made the call, the child's task, the memo key of its `$spawn` step, and the
 * child's position in that spawn. That key names the call by its key or its
 * payload (see `spawnMemoKey`), not by its place in the body. A run an older
 * engine recorded keeps the position key it was recorded under.
 *
 * The spawn's memo entry is written after the queue answers. A reply lost on
 * the way back, or a reset of the parent before the write, sends the next
 * pass into the same spawn with nothing recorded. A minted id made that a
 * second child, and the first one ran on with nobody waiting for it. A
 * derived id makes the second spawn ask for the run that already exists, and
 * the queue's `child:<runId>` key answers it with that run. The task id is
 * part of the input so a spawn that a deploy pointed at another task can never
 * be answered with the old task's run.
 *
 * The inputs are the ones `deriveBatchId` uses, for the same reasons, and the
 * suffix is shaped the same way, so the result is an ordinary run id
 * everywhere: `isRunId` accepts it and it names a Durable Object. What it
 * gives up is the creation-time ordering of a minted id. Nothing reads time
 * out of a run id: the index buckets and orders by `listed_at`, the time the
 * run was first listed, breaks ties in one millisecond by id, and shards by a
 * hash of the id.
 */
export async function deriveChildRunId(
  parentRunId: string,
  taskId: string,
  memoKey: string,
  position: number
): Promise<RunId> {
  return `run_${await derivedSuffix(
    `runmill/child/v2\n${parentRunId}\n${taskId}\n${memoKey}\n${position}`
  )}`;
}

/**
 * Derive the run id of a child a task body starts with `trigger`, from the
 * run whose memo records the call, the child's task, and the call's child key.
 *
 * The child key is what the executor hands the call (see `recordTrigger`):
 * the call's scope (the run body, or the memo key of the step it is inside)
 * and its identity there, which is the caller's idempotency key or the
 * payload's digest and the call's occurrence among identical calls. Every
 * pass, and every attempt of a step, that makes the same call derives the
 * same id, so a call whose reply was lost, or whose run reset before the memo
 * recorded it, asks the queue for the run that already exists instead of a
 * second one. The task id is part of the input, so calls of two tasks never
 * derive the same id, whatever keys they hold.
 *
 * The prefix differs from `deriveChildRunId`'s so a trigger and a
 * `triggerAndWait` never derive the same id.
 */
export async function deriveTriggeredRunId(
  parentRunId: string,
  taskId: string,
  childKey: string
): Promise<RunId> {
  return `run_${await derivedSuffix(`runmill/trigger/v2\n${parentRunId}\n${taskId}\n${childKey}`)}`;
}

/**
 * Derive the run id a bulk replay gives the replay of one target, from the
 * action and the run it replays.
 *
 * A bulk action records a target's outcome after the replay's enqueue
 * answers. A reset of the action's object between the two leaves the target
 * pending, and the next tick acts on it again. A minted id made that a second
 * replay of the same run. A derived id makes the repeat name the run that
 * already exists: its queue item is ignored as a repeat while the shard still
 * holds it (`INSERT OR IGNORE` on the run id), and once the run has settled
 * a repeated start is answered by the run object that holds it, which starts
 * nothing. So one target makes one run however often it is acted on, with no
 * deduplication key and no write beyond the repeat itself.
 *
 * An action holds each run at most once, so the pair names one target. Two
 * actions replaying the same run derive different ids and make two runs,
 * which is what two actions ask for.
 *
 * The protection is the queue item and the run object, and it lasts as long
 * as one of them does. Once retention has pruned the replay run and its item
 * is gone, a repeat finds nothing under the id and starts it again. A repeat
 * follows the reset that caused it by a tick, or by the backoff of a callee
 * in trouble (minutes), so this needs a retention shorter than that. It also
 * assumes the task's queue and its shard count are the same on both
 * attempts, since the shard is computed from them: a change in between sends
 * the repeat to a shard that holds no item for the id, which admits it as a
 * second item for the same run. Neither is guarded by a row of its own, which
 * would cost a write per replay to cover a reset inside a tick.
 *
 * The prefix differs from the other derivations', so no other call derives
 * the same id. The suffix is shaped as theirs are, and gives up the same
 * creation-time ordering, which nothing reads (see `deriveChildRunId`).
 */
export async function deriveBulkReplayRunId(bulkId: string, sourceRunId: string): Promise<RunId> {
  return `run_${await derivedSuffix(`runmill/bulk-replay/v1\n${bulkId}\n${sourceRunId}`)}`;
}

/** 128 bits of SHA-256 over `input`, shaped as a TypeID suffix. */
async function derivedSuffix(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  const bytes = digest.slice(0, 16);
  // The leading base32 character is the top three bits of the first byte, so it
  // lands in `[0-7]` on its own. These two writes only restore the version and
  // variant nibbles, which keeps the suffix a well-formed UUID rather than
  // sixteen arbitrary bytes wearing the same encoding.
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return encodeSuffix(bytes);
}

/** Mints a bulk action id, `bulk_` followed by a base32 UUIDv7. */
export function newBulkId(): BulkId {
  return `bulk_${encodeSuffix(uuidv7Bytes())}`;
}

/**
 * Mints the unique suffix of an R2 spill key: a bare base32 UUIDv7 with no
 * prefix, because the surrounding key already names the kind. Creation-time
 * ordering keeps a run's spilled objects listed in write order.
 */
export function newSpillSuffix(): string {
  return encodeSuffix(uuidv7Bytes());
}
