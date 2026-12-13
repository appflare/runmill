/**
 * A run object's record and steps as tests read and change them in place,
 * from inside the object (`runInDurableObject`). Since format 32 a run is in
 * the object's key-value storage on either layout (see `run-store.ts`), so
 * one helper serves both test projects.
 *
 * A change made here goes around the object's in-memory copy of the record:
 * reset the object before it uses the record again, as a test that edits
 * SQL storage in place does.
 */
import { metaIsView } from "../../src/do/layout";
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

/**
 * One of a run object's `_rm_meta` values. A lean run object keeps them in
 * key-value storage (its `_rm_meta` is a view holding only the format row);
 * a ladder-built one keeps them in the `_rm_meta` table.
 */
export function readRunMeta(state: DurableObjectState, key: string): string | undefined {
  const sql = state.storage.sql;
  if (metaIsView(sql)) return state.storage.kv.get<string>(META_PREFIX + key);
  const hasTable = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_rm_meta'`).toArray();
  if (hasTable.length === 0) return undefined;
  const row = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray()[0];
  return row === undefined ? undefined : String(row.value);
}

/** Set or (with `undefined`) delete one of a run object's `_rm_meta` values. */
export function writeRunMeta(state: DurableObjectState, key: string, value: string | undefined): void {
  const sql = state.storage.sql;
  if (metaIsView(sql)) {
    if (value === undefined) state.storage.kv.delete(META_PREFIX + key);
    else state.storage.kv.put(META_PREFIX + key, value);
  } else if (value === undefined) sql.exec(`DELETE FROM _rm_meta WHERE key = ?`, key);
  else sql.exec(`INSERT OR REPLACE INTO _rm_meta (key, value) VALUES (?, ?)`, key, value);
}

type Row = Record<string, SqlStorageValue>;

const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const column = (v: unknown): SqlStorageValue =>
  v === undefined || v === null ? null : typeof v === "object" ? JSON.stringify(v) : (v as SqlStorageValue);

/**
 * Take a run object's run out of key-value storage, as rows of the SQL `run`
 * and `memo` tables an engine before this one kept it in, and its `_rm_meta`
 * keys as `_rm_meta` rows. The keys are deleted, so writing the rows back
 * leaves the object the way such an engine left it.
 */
export function takeRunAsSqlRows(state: DurableObjectState): { run: Row[]; memo: Row[]; meta: Row[] } {
  const kv = state.storage.kv;
  const run: Row[] = [];
  const record = readRun(state);
  if (record !== undefined) {
    run.push(Object.fromEntries(Object.entries(record).map(([k, v]) => [snake(k), column(v)])));
  }
  const memo = readSteps(state).map(({ key, resultText, result: _bytes, aborted, tokenReg, ...m }) => {
    // Every column, null where the step has no value, as a row read back gives it.
    const row: Row = {
      key,
      result: resultText ?? null,
      error: null,
      resume_at: null,
      token_id: null,
      aborted: aborted ? 1 : 0,
      body_attempt: null,
      span: null,
      took: null,
      token_reg: tokenReg ? 1 : null,
    };
    for (const [k, v] of Object.entries(m)) row[snake(k)] = column(v);
    return row;
  });
  const meta = [...kv.list<string>({ prefix: META_PREFIX })].map(([k, value]) => ({ key: k.slice(META_PREFIX.length), value }));
  kv.delete(RUN_KEY);
  deleteSteps(state);
  for (const { key } of meta) kv.delete(META_PREFIX + key);
  return { run, memo, meta };
}
