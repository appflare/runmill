/**
 * Oversized serialized values move to R2 and leave a small reference in
 * Durable Object storage. Every read path resolves the reference before the
 * value reaches user code or an API response.
 */
import { EngineError } from "../errors";
import { newSpillSuffix, type RunId } from "../id";
import type { MemoEntry, MemoStore } from "../replay/types";

export interface PayloadSpillOptions {
  /** R2 bucket binding that receives values above the threshold. */
  spillTo: string;
  /** Serialized byte size above which a value spills. Defaults to 128 KiB. */
  threshold?: number;
}

/** Serialized bytes above which a value spills when `payloads` is configured. */
export const DEFAULT_SPILL_THRESHOLD = 131_072;

/**
 * Largest value stored inline without a `payloads` binding. It stays under the
 * Durable Object row limit, so a larger value would fail the write instead of
 * being stored.
 */
export const MAX_INLINE_BYTES = 1_048_576;

/**
 * Marker key of a stored reference. SuperJSON wraps every encoded value in a
 * `{"json":...}` envelope, so no stored user value can carry this key at the
 * top level and be mistaken for a reference.
 */
const SPILL_MARKER = "__runmillR2__";

/** Which value a spilled object holds, used in its object key. */
export type SpillKind = "payload" | "output" | "step";

export interface SpillRef {
  /** R2 object key holding the value. */
  key: string;
  /** Serialized size of the stored value. */
  bytes: number;
}

/** Every object spilled for one run, so retention can delete them together. */
export function spillPrefix(env: string, runId: RunId): string {
  return `runmill/spill/${env}/${runId}/`;
}

export function spillObjectKey(env: string, runId: RunId, kind: SpillKind): string {
  return `${spillPrefix(env, runId)}${kind}-${newSpillSuffix()}`;
}

/**
 * Object holding a dynamic schedule's payload. It belongs to the schedule,
 * not to any run: each tick sends the payload itself, and the queue stores a
 * copy for the run under the run's own prefix, so retention of a run never
 * reaches it and replacing or deleting the schedule's never reaches a run's.
 */
export function scheduleSpillKey(env: string, scheduleKey: string): string {
  return `runmill/spill/${env}/schedules/${encodeURIComponent(scheduleKey)}/payload-${newSpillSuffix()}`;
}

/** Encoded size of a stored string. R2 and SQLite both count bytes. */
export function byteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Read a stored value as a reference. A value is a reference only when it
 * parses as JSON with exactly the marker and byte-count fields.
 */
export function spillRef(stored: string): SpillRef | undefined {
  if (!stored.startsWith(`{"${SPILL_MARKER}":`)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const fields = parsed as Record<string, unknown>;
  const key = fields[SPILL_MARKER];
  const bytes = fields.bytes;
  if (Object.keys(fields).length !== 2) return undefined;
  if (typeof key !== "string" || typeof bytes !== "number") return undefined;
  return { key, bytes };
}

export function spillRefString(ref: SpillRef): string {
  return JSON.stringify({ [SPILL_MARKER]: ref.key, bytes: ref.bytes });
}

/** The configured R2 bucket, or an error naming the binding that is missing. */
export function spillBucket(env: unknown, binding: string): R2Bucket {
  const bucket = (env as Record<string, unknown>)[binding];
  if (!bucket) {
    throw new EngineError(
      `payloads.spillTo names R2 binding "${binding}", which this Worker does not have`
    );
  }
  return bucket as R2Bucket;
}

/**
 * A memo view whose entries carry resolved results while the database keeps
 * holding references. Writes map a resolved value back to its reference, so a
 * re-persisted entry cannot inline a spilled result.
 *
 * The executor reads the memo once per pass, so this snapshot does not track
 * writes made during the pass.
 */
export function resolvedMemoStore(
  inner: MemoStore,
  entries: MemoEntry[],
  resolved: Map<string, { ref: string; value: string }>
): MemoStore {
  return {
    all: () => entries.map((entry) => ({ ...entry })),
    put: (entry) => {
      const hit = resolved.get(entry.key);
      inner.put(hit !== undefined && entry.result === hit.value ? { ...entry, result: hit.ref } : entry);
    },
  };
}
