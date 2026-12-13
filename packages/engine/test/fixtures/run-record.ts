/**
 * A run object's record and steps as tests read and change them in place,
 * from inside the object (`runInDurableObject`). A run is in the object's
 * key-value storage (see `run-store.ts`).
 *
 * A change made here goes around the object's in-memory copy of the record:
 * reset the object before it uses the record again, as a test that edits
 * SQL storage in place does.
 */
import {
  fromUtf8,
  META_PREFIX,
  MEMO_PREFIX,
  packRun,
  RUN_KEY,
  unpackRun,
  type PackedRun,
  type StoredMemo,
} from "../../src/do/run-store";

/** The run record's fields, as the engine reads them (see `RunRow` in `runmill.ts`). */
export type RunRecord = Record<string, any> & { payload: string; output?: string };

export function readRun(state: DurableObjectState): RunRecord | undefined {
  const stored = state.storage.kv.get<PackedRun<RunRecord>>(RUN_KEY);
  return stored === undefined ? undefined : unpackRun(stored);
}

/** Change the run record in place. */
export function editRun(state: DurableObjectState, change: (run: RunRecord) => void): void {
  const run = readRun(state);
  if (run === undefined) throw new Error("no run record to edit");
  change(run);
  state.storage.kv.put(RUN_KEY, packRun(run));
}

/** The run's steps by memo key, with their result as text. */
export function readSteps(state: DurableObjectState): Array<StoredMemo & { key: string; resultText?: string }> {
  return [...state.storage.kv.list<StoredMemo>({ prefix: MEMO_PREFIX })].map(([k, m]) => ({
    ...m,
    key: k.slice(MEMO_PREFIX.length),
    ...(m.result === undefined ? {} : { resultText: fromUtf8(m.result) }),
  }));
}

/** Change one step in place. */
export function editStep(state: DurableObjectState, key: string, change: (step: StoredMemo) => void): void {
  const step = state.storage.kv.get<StoredMemo>(MEMO_PREFIX + key);
  if (step === undefined) throw new Error(`no step ${key}`);
  change(step);
  state.storage.kv.put(MEMO_PREFIX + key, step);
}

/** Delete every step. */
export function deleteSteps(state: DurableObjectState): void {
  for (const [k] of [...state.storage.kv.list({ prefix: MEMO_PREFIX })]) state.storage.kv.delete(k);
}

/** One of a run object's `_rm_meta` values, which it keeps in key-value storage. */
export function readRunMeta(state: DurableObjectState, key: string): string | undefined {
  return state.storage.kv.get<string>(META_PREFIX + key);
}

/** Set or (with `undefined`) delete one of a run object's `_rm_meta` values. */
export function writeRunMeta(state: DurableObjectState, key: string, value: string | undefined): void {
  if (value === undefined) state.storage.kv.delete(META_PREFIX + key);
  else state.storage.kv.put(META_PREFIX + key, value);
}
