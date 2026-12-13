import type { LeanTable } from "./layout";
import type { MemoEntry, MemoStore, SpanEvent } from "../replay/types";
import type { SerializedError } from "../serialize";
import type { RunId } from "../id";
import type { RunAttemptRecord, SpanRow } from "./trace";

/**
 * A run object's own storage, from format 32: its record and its steps in
 * the object's key-value storage, a step stored once, and the run's
 * bookkeeping on its one record.
 *
 * Cloudflare bills a Durable Object by rows written, and a run is mostly
 * bookkeeping, so the shapes here are chosen for how few rows each phase of
 * a run writes. Key-value storage needs no table: a key costs one row each
 * time it is written, and nothing to create, where a table costs two rows
 * to create before its first row.
 *
 * - The run is one record (`RUN_KEY`), rewritten whole on every change: the
 *   facts it was started with (`info`, under the `_rm_meta` keys an engine
 *   before format 32 stored them in), the pass counter, the leases, the duty
 *   list, the retention time and the index bookkeeping are fields of it, so
 *   a phase that changes several of them writes one row.
 * - A step is one record (`MEMO_PREFIX` and its key). It carries the span of
 *   its latest execution (`span`), so a step that runs once is written once,
 *   when it finishes, with its result and its timing together. A step that
 *   is running is shown from the live pass (`SpanLog.live`), not from
 *   storage: nothing is written when it starts. A wait's record is written
 *   when the run parks, with its span open, and closed by the write that
 *   settles it, or by the first pass that sees it settled.
 * - A lean run object's `_rm_meta` keys are key-value keys too
 *   (`META_PREFIX`), and its `_rm_meta` is a view, so an engine before format
 *   32 still finds the format and refuses the object (see `layout.ts`).
 * - The payload, the output and a step's result are stored as UTF-8 bytes. A
 *   string is stored at one byte a character only while every character
 *   fits in one; one character past that makes it two bytes a character, so
 *   a value at the engine's inline limit (`MAX_INLINE_BYTES`, counted in
 *   UTF-8) could take twice the room it took in an SQL row. As bytes it
 *   takes what it took there.
 * - `run_span` holds what a step's record no longer describes: the earlier
 *   executions of a step that was retried, a span that ended without a memo
 *   write, and every span stored before format 32. It is created on first use.
 * - `run_attempt` and `run_version` hold the earlier body attempts and code
 *   versions; the current ones are on the run record (`attempt`, `version`).
 *   Both are created on first use.
 *
 * An object the ladder built (formats 1 to 31) climbs rung 32, which moves
 * its run's bookkeeping onto its `run` row and its spans onto its `memo` rows
 * (see `schema.ts`); the engine then moves that row and those rows here the
 * first time it opens the object (`moveRunFromSql`), in one transaction, and
 * reads them nowhere else. Spans already in `run_span` stay there, and a span
 * found there is read and closed where it is. Its `_rm_meta` keys stay in its
 * `_rm_meta` table, next to the name an engine before format 32 reads.
 *
 * Keys starting `runmill:` are not the run's: a refused alarm counts its
 * refusals under them, on any object (see `FORMAT_RETRY_KEY` in
 * `runmill.ts`), so no key here may start that way.
 */

/** Key of the run record. */
export const RUN_KEY = "run";
/** Key prefix of a step's record; the step's memo key follows. */
export const MEMO_PREFIX = "memo:";
/** Key prefix of a lean run object's `_rm_meta` keys. */
export const META_PREFIX = "meta:";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** A large text value as stored (see the header). */
export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

/** What a run record holds besides its two large values (see `packRun`). */
interface RunText {
  payload: string;
  output?: string;
}

/** A run record as stored: its payload and output as bytes, absent fields left out. */
export type PackedRun<T extends RunText> = Omit<T, "payload" | "output"> & { payload: Uint8Array; output?: Uint8Array };

export function packRun<T extends RunText>(run: T): PackedRun<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(run)) if (v !== undefined) out[k] = v;
  out.payload = utf8(run.payload);
  if (run.output !== undefined) out.output = utf8(run.output);
  return out as PackedRun<T>;
}

export function unpackRun<T extends RunText>(stored: PackedRun<T>): T {
  const out = { ...stored } as unknown as T & Record<string, unknown>;
  out.payload = fromUtf8(stored.payload);
  if (stored.output !== undefined) out.output = fromUtf8(stored.output);
  return out;
}

/**
 * True for a waitpoint id that has a token directory object. Child tokens,
 * batch tokens, and engine-generated ids stay inside the run that created
 * them: their completion comes from another engine object rather than from a
 * person, so listing them would only add rows nobody can act on. A wait on
 * such a token is one its token object may take a row for (`token_reg`).
 */
export function isDirectoryToken(tokenId: string): boolean {
  return (
    !tokenId.startsWith("$child:") &&
    !tokenId.startsWith("$batch:") &&
    !/^[0-9a-f]{8}#\d+$/.test(tokenId)
  );
}

/** Tables a lean object may not have yet. */
export interface TableAccess {
  has(table: LeanTable): boolean;
  need(table: LeanTable): void;
}

/** `_rm_meta` keys of a run's start facts, kept in the run row's `info` column. */
export const RUN_INFO_KEYS = [
  "queue_name",
  "parent",
  "idem_key",
  "replay_of",
  "concurrency_key",
  "schedule_key",
  "schedule_tick",
  "parent_run_id",
  "root_run_id",
  "batch_id",
  "batch_settle",
] as const;
export type RunInfoKey = (typeof RUN_INFO_KEYS)[number];
/**
 * The run row's `info`: its start facts, and `token_reg`, set once the run
 * parks on a token (an object that may hold a row for one of its waits).
 */
export type RunInfo = Partial<Record<RunInfoKey | "token_reg", string>>;

/** The run row's `attempt`: the current body attempt, as a `run_attempt` row. */
export interface AttemptRow {
  attempt: number;
  started_at: number;
  ended_at?: number | null;
  /** The error as JSON text, as `run_attempt` stores it. */
  error?: string | null;
}

/** The run row's `version`: the latest code change, as a `run_version` row. */
export interface VersionRow {
  pass: number;
  version?: string | null;
  tag?: string | null;
  source?: string | null;
  app?: string | null;
  at: number;
}

/**
 * Where the run's index row lives, kept only as far as it is needed: `at` is
 * the bucket the last write went to, `old` the buckets it left whose row may
 * still be there, and `landed` the bucket whose write landed, recorded only
 * while there are old buckets to clean (see `#indexWrite`).
 */
export interface IndexState {
  at?: string;
  old?: string[];
  landed?: string;
}

export function attemptRecord(r: AttemptRow): RunAttemptRecord {
  return {
    attempt: Number(r.attempt),
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null || r.ended_at === undefined ? undefined : Number(r.ended_at),
    error: r.error === null || r.error === undefined ? undefined : (JSON.parse(String(r.error)) as SerializedError),
  };
}

/** Every body attempt, oldest first: the earlier ones, then the run row's. */
export function attemptRows(sql: SqlStorage, tables: TableAccess, current: AttemptRow | undefined): AttemptRow[] {
  const rows = tables.has("run_attempt")
    ? (sql.exec(`SELECT * FROM run_attempt ORDER BY attempt`).toArray() as unknown as AttemptRow[])
    : [];
  const out = rows.filter((r) => current === undefined || Number(r.attempt) !== current.attempt);
  if (current !== undefined) out.push(current);
  return out.sort((a, b) => Number(a.attempt) - Number(b.attempt));
}

/** Keep an attempt the run row no longer holds. */
export function keepAttempt(sql: SqlStorage, tables: TableAccess, row: AttemptRow): void {
  tables.need("run_attempt");
  sql.exec(
    `INSERT OR IGNORE INTO run_attempt (attempt, started_at, ended_at, error) VALUES (?, ?, ?, ?)`,
    row.attempt,
    row.started_at,
    row.ended_at ?? null,
    row.error ?? null
  );
}

/** Every version change, oldest first: the earlier ones, then the run row's. */
export function versionRows(sql: SqlStorage, tables: TableAccess, current: VersionRow | undefined): VersionRow[] {
  const rows = tables.has("run_version")
    ? (sql.exec(`SELECT * FROM run_version ORDER BY pass`).toArray() as unknown as VersionRow[])
    : [];
  const out = rows.filter((r) => current === undefined || Number(r.pass) !== current.pass);
  if (current !== undefined) out.push(current);
  return out.sort((a, b) => Number(a.pass) - Number(b.pass));
}

/**
 * Keep a version change the run row no longer holds, and fold the oldest
 * changes past `max` (counting the run row's) into one stretch of unknown
 * code after the first: see `#recordPassVersion`.
 */
export function keepVersion(sql: SqlStorage, tables: TableAccess, row: VersionRow, max: number): void {
  tables.need("run_version");
  sql.exec(
    `INSERT OR IGNORE INTO run_version (pass, version, tag, source, app, at) VALUES (?, ?, ?, ?, ?, ?)`,
    row.pass,
    row.version ?? null,
    row.tag ?? null,
    row.source ?? null,
    row.app ?? null,
    row.at
  );
  // The run row holds one more change than the table.
  const rows = Number(sql.exec(`SELECT COUNT(*) AS n FROM run_version`).toArray()[0]?.n ?? 0) + 1;
  if (rows <= max) return;
  sql.exec(
    `UPDATE run_version SET version = NULL, tag = NULL, source = NULL, app = NULL
       WHERE pass = (SELECT pass FROM run_version ORDER BY pass ASC LIMIT 1 OFFSET 1)`
  );
  sql.exec(
    `DELETE FROM run_version WHERE pass IN
       (SELECT pass FROM run_version ORDER BY pass ASC LIMIT ? OFFSET 2)`,
    rows - max
  );
}

export function parseJson<T>(raw: unknown): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(String(raw)) as T;
}

// Steps

/**
 * A step as key-value storage holds it, under `MEMO_PREFIX` and its key: a
 * `MemoEntry` with its result as bytes (see the header), the span of its
 * latest execution, and on a token wait the delivery it took and whether the
 * token object holds a row for it. Fields that are not set are left out.
 */
export interface StoredMemo {
  id: string;
  kind: MemoEntry["kind"];
  seq: number;
  status: MemoEntry["status"];
  attempts: number;
  result?: Uint8Array;
  error?: SerializedError;
  resumeAt?: number;
  tokenId?: string;
  aborted?: true;
  createdAt: number;
  bodyAttempt?: number;
  span?: StoredSpan;
  /** The delivery a token wait took (see `RunMemoStore.complete`). */
  took?: string;
  /** Set while the token object may hold a row for this wait. */
  tokenReg?: true;
}

/** The run's steps in key-value storage, by memo key. */
export class MemoRows {
  constructor(private readonly kv: SyncKvStorage) {}

  get(key: string): StoredMemo | undefined {
    return this.kv.get<StoredMemo>(MEMO_PREFIX + key);
  }

  /**
   * Every step, in key order, read as it is iterated. A scan that keeps
   * only some steps holds one step's result at a time, not every result the
   * run stored.
   */
  *list(): Generator<[string, StoredMemo]> {
    for (const [k, v] of this.kv.list<StoredMemo>({ prefix: MEMO_PREFIX })) yield [k.slice(MEMO_PREFIX.length), v];
  }

  put(key: string, row: StoredMemo): void {
    this.kv.put(MEMO_PREFIX + key, row);
  }

  /** Replace a step's span; a step not stored stays so. */
  setSpan(key: string, span: StoredSpan): void {
    const row = this.get(key);
    if (row !== undefined) this.put(key, { ...row, span });
  }
}

/** A step from an SQL `memo` row an object the ladder built held (see `moveRunFromSql`). */
export function memoFromSqlRow(r: Record<string, unknown>): StoredMemo {
  const m: StoredMemo = {
    id: String(r.id),
    kind: r.kind as MemoEntry["kind"],
    seq: Number(r.seq),
    status: r.status as MemoEntry["status"],
    attempts: Number(r.attempts),
    createdAt: Number(r.created_at),
  };
  if (r.result !== null && r.result !== undefined) m.result = utf8(String(r.result));
  if (r.error !== null && r.error !== undefined) m.error = JSON.parse(String(r.error)) as SerializedError;
  if (r.resume_at !== null && r.resume_at !== undefined) m.resumeAt = Number(r.resume_at);
  if (r.token_id !== null && r.token_id !== undefined) m.tokenId = String(r.token_id);
  if (Number(r.aborted)) m.aborted = true;
  if (r.body_attempt !== null && r.body_attempt !== undefined) m.bodyAttempt = Number(r.body_attempt);
  const span = parseJson<StoredSpan>(r.span);
  if (span !== undefined) m.span = span;
  if (r.took !== null && r.took !== undefined) m.took = String(r.took);
  if (r.token_reg !== null && r.token_reg !== undefined) m.tokenReg = true;
  return m;
}

/**
 * Move the run an object the ladder built holds in its SQL `run` and `memo`
 * tables into key-value storage: the record `toRecord` makes of the run row,
 * and each memo row. The rows go, so this runs once; the caller wraps it in a
 * transaction, so the run is in one place or the other, never both or
 * neither. Returns whether there was a run to move.
 */
export function moveRunFromSql<T extends RunText>(
  sql: SqlStorage,
  kv: SyncKvStorage,
  toRecord: (row: Record<string, unknown>) => T
): boolean {
  const run = sql.exec(`SELECT * FROM run LIMIT 1`).toArray()[0] as Record<string, unknown> | undefined;
  if (run === undefined) return false;
  kv.put(RUN_KEY, packRun(toRecord(run)));
  const memo = new MemoRows(kv);
  for (const raw of sql.exec(`SELECT * FROM memo`)) {
    const r = raw as Record<string, unknown>;
    memo.put(String(r.key), memoFromSqlRow(r));
  }
  sql.exec(`DELETE FROM memo`);
  sql.exec(`DELETE FROM run`);
  return true;
}

// Steps and their spans

/**
 * Span numbers: a pass numbers its spans from its pass number times this,
 * so no pass needs to read what an earlier one numbered. A pass may number
 * this many spans, and a run may take 2^29 passes, before a number passes
 * `Number.MAX_SAFE_INTEGER`; a run's spans are capped far below either.
 * Spans stored before format 32 are numbered from 1 up, below every pass's.
 */
const PASS_SPANS = 2 ** 24;

/**
 * A span as a step's record holds it (`StoredMemo.span`): the columns of a
 * `run_span` row that the step does not already say (its key, kind, name,
 * child and token). `seq` grows across the run, shared with `run_span`, and
 * orders spans the way `run_span`'s did (see `PASS_SPANS`).
 */
export interface StoredSpan {
  seq: number;
  execution: number;
  attempt: number;
  pass: number;
  started_at: number;
  ended_at?: number;
  status: SpanRow["status"];
  /** JSON text, as `run_span` stores it. */
  error?: string;
  resume_at?: number;
}

/** A span the live pass holds and storage does not: a step that is running. */
interface LiveSpan extends StoredSpan {
  key: string;
  kind: SpanRow["kind"];
  name: string;
  childRunId?: RunId;
  tokenId?: string;
}

/** The pass a memo write or a span event comes from. */
export interface PassSpans {
  log: SpanLog;
  pass: number;
  attempt: number;
  now(): number;
  /**
   * Whether the write that settles an execution also closes its span, at
   * `now()`. True for a pass run here and for an app that stamps its step
   * frames; false for an app on an SDK that does not, whose spans close with
   * the span frame that reports their end.
   */
  closeOnPut: boolean;
  /**
   * Whether a step's start is written when it opens, as every start was
   * before format 32, rather than held by the live pass. True only in a pass
   * that follows one that was cut off, so a step that cuts this pass off too
   * stays in the trace, as running.
   */
  durableStarts?: boolean;
}

const liveKey = (key: string, execution: number) => `${key}\u0000${execution}`;

function spanKindOf(kind: string, tokenId: string | null | undefined): SpanRow["kind"] {
  if (kind === "step") return "step";
  return tokenId?.startsWith("$child:") ? "child" : "wait";
}

function spanFromMemo(key: string, m: StoredMemo, s: StoredSpan): SpanRow {
  const kind = spanKindOf(m.kind, m.tokenId);
  return {
    seq: s.seq,
    kind,
    memoKey: key,
    name: m.id,
    execution: s.execution,
    attempt: s.attempt,
    pass: s.pass,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    status: s.status,
    error: s.error === undefined ? undefined : (JSON.parse(s.error) as SerializedError),
    childRunId: kind === "child" ? (m.tokenId!.slice("$child:".length) as RunId) : undefined,
    resumeAt: s.resume_at,
    tokenId: kind === "step" ? undefined : m.tokenId,
  };
}

function spanFromSpanRow(r: Record<string, unknown>): SpanRow {
  return {
    seq: Number(r.seq),
    kind: r.kind as SpanRow["kind"],
    memoKey: String(r.memo_key),
    name: String(r.name),
    execution: Number(r.execution),
    attempt: Number(r.attempt),
    pass: Number(r.pass),
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? undefined : Number(r.ended_at),
    status: r.status as SpanRow["status"],
    error: r.error === null ? undefined : (JSON.parse(String(r.error)) as SerializedError),
    childRunId: r.child_run_id === null ? undefined : (String(r.child_run_id) as RunId),
    resumeAt: r.resume_at === null ? undefined : Number(r.resume_at),
    tokenId: r.token_id === null ? undefined : String(r.token_id),
  };
}

function settledStatus(status: MemoEntry["status"]): SpanRow["status"] {
  return status === "completed" ? "completed" : "failed";
}

/**
 * The spans of one run object: where each is stored, and the ones only the
 * live pass holds. One per object instance; `reset` forgets it all when the
 * storage goes.
 */
export class SpanLog {
  /** Spans that are open and stored nowhere: steps running in a live pass. */
  readonly live = new Map<string, LiveSpan>();
  /** Spans each pass this instance has seen has numbered. */
  readonly #numbered = new Map<number, number>();

  constructor(
    private readonly sql: SqlStorage,
    private readonly memo: MemoRows,
    private readonly tables: TableAccess,
    private readonly cap: number,
    private readonly markTruncated: () => void,
    private readonly truncatedMark: () => boolean
  ) {}

  /** Forget everything held, for storage that was deleted. */
  reset(): void {
    this.live.clear();
    this.#numbered.clear();
  }

  /** A pass opened here: it has numbered nothing yet. */
  beginPass(pass: number): void {
    this.#numbered.set(pass, 0);
  }

  /** Forget the spans of a pass that ended: what it left open never closes. */
  endPass(pass: number): void {
    for (const [k, s] of this.live) if (s.pass === pass) this.live.delete(k);
    this.#numbered.delete(pass);
  }

  /**
   * The next span number of `pass` (see `PASS_SPANS`). Counted here: every
   * span is numbered through this, and a number taken by a span that is
   * never stored is only a gap. A pass this instance did not open (an app's,
   * going on after the instance before this one hibernated) is counted on
   * from what it stored.
   */
  #nextSeq(pass: number): number {
    let n = this.#numbered.get(pass);
    if (n === undefined) {
      const from = pass * PASS_SPANS;
      const to = from + PASS_SPANS;
      let memo = from;
      for (const [, m] of this.memo.list()) {
        const seq = m.span?.seq;
        if (seq !== undefined && seq >= from && seq < to && seq > memo) memo = seq;
      }
      const spans = this.tables.has("run_span")
        ? this.sql.exec(`SELECT MAX(seq) AS n FROM run_span WHERE seq >= ? AND seq < ?`, from, to).toArray()[0]?.n
        : null;
      n = Math.max(memo, Number(spans ?? from)) - from;
    }
    this.#numbered.set(pass, n + 1);
    return pass * PASS_SPANS + n + 1;
  }

  /**
   * The span a memo write by a pass leaves on the step's record, and a span
   * the record held that must move to `run_span` first. Undefined keeps the
   * record's span.
   */
  onPut(e: MemoEntry, ctx: PassSpans, existing: StoredMemo | undefined): { span?: StoredSpan; history?: StoredSpan } {
    const stored = existing?.span;
    if (e.kind === "step") {
      // A step is written when an execution of it ends, and that execution's
      // span is the one the live pass holds.
      const k = liveKey(e.key, e.attempts);
      const live = this.live.get(k);
      if (live === undefined || !ctx.closeOnPut) return {};
      this.live.delete(k);
      const span: StoredSpan = {
        seq: live.seq,
        execution: live.execution,
        attempt: live.attempt,
        pass: live.pass,
        started_at: live.started_at,
        ended_at: ctx.now(),
        status: settledStatus(e.status),
      };
      if (e.status !== "completed" && e.error !== undefined) span.error = JSON.stringify(e.error);
      if (e.status === "pending" && e.resumeAt !== undefined) span.resume_at = e.resumeAt;
      return { span, history: stored !== undefined && stored.execution !== span.execution ? stored : undefined };
    }
    if (stored === undefined) {
      // A wait recorded before spans lived on memo rows has its span in
      // `run_span`, where the event that closes it finds it.
      if (existing !== undefined) return {};
      const span: StoredSpan = {
        seq: this.#nextSeq(ctx.pass),
        execution: 1,
        attempt: ctx.attempt,
        pass: ctx.pass,
        started_at: e.createdAt,
        status: "waiting",
      };
      if (e.resumeAt !== undefined) span.resume_at = e.resumeAt;
      if (e.status !== "pending" && ctx.closeOnPut) this.#close(span, e, ctx.now());
      return { span };
    }
    if (stored.ended_at === undefined && e.status !== "pending" && ctx.closeOnPut) {
      return { span: this.#close({ ...stored }, e, ctx.now()) };
    }
    return {};
  }

  #close(span: StoredSpan, e: MemoEntry, at: number): StoredSpan {
    span.ended_at = at;
    span.status = settledStatus(e.status);
    if (e.status === "failed" && e.error !== undefined) span.error = JSON.stringify(e.error);
    return span;
  }

  /**
   * Record one span boundary the executor reported. A closed span stays
   * closed: the first observation is the real end. A span stored nowhere
   * that opens is held for the live pass; one that ends is written where the
   * step's memo row can carry it, or kept in `run_span`.
   */
  event(ctx: PassSpans, ev: SpanEvent): void {
    const row = this.memo.get(ev.key);
    const stored = row?.span;
    if (stored !== undefined && stored.execution === ev.execution) {
      if (stored.ended_at !== undefined || ev.endedAt === undefined) return;
      const closed: StoredSpan = { ...stored, ended_at: ev.endedAt, status: ev.status };
      if (ev.error !== undefined) closed.error = JSON.stringify(ev.error);
      if (closed.resume_at === undefined && ev.resumeAt !== undefined) closed.resume_at = ev.resumeAt;
      this.memo.put(ev.key, { ...row!, span: closed });
      return;
    }
    if (
      this.tables.has("run_span") &&
      this.sql
        .exec(`SELECT 1 FROM run_span WHERE memo_key = ? AND execution = ?`, ev.key, ev.execution)
        .toArray().length > 0
    ) {
      // Stored before format 32, or kept as history: closed where it is.
      if (ev.endedAt === undefined) return;
      this.sql.exec(
        `UPDATE run_span SET
           ended_at = COALESCE(ended_at, ?),
           status = CASE WHEN ended_at IS NULL THEN ? ELSE status END,
           error = CASE WHEN ended_at IS NULL THEN ? ELSE error END,
           resume_at = COALESCE(resume_at, ?)
         WHERE memo_key = ? AND execution = ? AND ended_at IS NULL`,
        ev.endedAt,
        ev.status,
        ev.error ? JSON.stringify(ev.error) : null,
        ev.resumeAt ?? null,
        ev.key,
        ev.execution
      );
      return;
    }
    const k = liveKey(ev.key, ev.execution);
    const live = this.live.get(k);
    if (ev.endedAt === undefined && live === undefined && ctx.durableStarts && ev.kind === "step") {
      // Kept in `run_span` from the start; its end is written there too (the
      // branch above), and the step's memo write leaves its row's span alone.
      this.#keepSpan({
        seq: this.#nextSeq(ctx.pass),
        kind: ev.kind,
        memoKey: ev.key,
        name: ev.name,
        execution: ev.execution,
        attempt: ctx.attempt,
        pass: ctx.pass,
        startedAt: ev.startedAt,
        status: ev.status,
      });
      return;
    }
    if (ev.endedAt === undefined) {
      if (live === undefined) {
        const span: LiveSpan = {
          key: ev.key,
          kind: ev.kind,
          name: ev.name,
          seq: this.#nextSeq(ctx.pass),
          execution: ev.execution,
          attempt: ctx.attempt,
          pass: ctx.pass,
          started_at: ev.startedAt,
          status: ev.status,
        };
        if (ev.childRunId !== undefined) span.childRunId = ev.childRunId;
        if (ev.tokenId !== undefined) span.tokenId = ev.tokenId;
        if (ev.resumeAt !== undefined) span.resume_at = ev.resumeAt;
        this.live.set(k, span);
      }
      return;
    }
    // A span that ended without the memo write that would have stored it:
    // an execution that failed outside the step's own handling, one whose
    // result came after the pass suspended, or an app pass's step.
    this.live.delete(k);
    const span: StoredSpan = {
      seq: live?.seq ?? this.#nextSeq(ctx.pass),
      execution: ev.execution,
      attempt: live?.attempt ?? ctx.attempt,
      pass: live?.pass ?? ctx.pass,
      started_at: live?.started_at ?? ev.startedAt,
      ended_at: ev.endedAt,
      status: ev.status,
    };
    if (ev.error !== undefined) span.error = JSON.stringify(ev.error);
    const resumeAt = live?.resume_at ?? ev.resumeAt;
    if (resumeAt !== undefined) span.resume_at = resumeAt;
    if (row !== undefined && (stored === undefined || stored.execution < ev.execution)) {
      if (stored !== undefined) this.keep(ev.key, row, stored);
      this.memo.put(ev.key, { ...row, span });
      return;
    }
    this.#keepSpan({
      seq: span.seq,
      kind: ev.kind,
      memoKey: ev.key,
      name: ev.name,
      execution: span.execution,
      attempt: span.attempt,
      pass: span.pass,
      startedAt: span.started_at,
      endedAt: span.ended_at,
      status: span.status,
      error: ev.error,
      childRunId: ev.childRunId,
      resumeAt: span.resume_at,
      tokenId: ev.tokenId,
    });
  }

  /** Move a span a step's record no longer describes to `run_span`. */
  keep(key: string, row: StoredMemo, span: StoredSpan): void {
    this.#keepSpan(spanFromMemo(key, row, span));
  }

  #keepSpan(s: SpanRow): void {
    this.tables.need("run_span");
    this.sql.exec(
      `INSERT OR IGNORE INTO run_span
         (seq, kind, memo_key, name, execution, attempt, pass, started_at, ended_at, status, error, child_run_id, resume_at, token_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.seq,
      s.kind,
      s.memoKey,
      s.name,
      s.execution,
      s.attempt,
      s.pass,
      s.startedAt,
      s.endedAt ?? null,
      s.status,
      s.error ? JSON.stringify(s.error) : null,
      s.childRunId ?? null,
      s.resumeAt ?? null,
      s.tokenId ?? null
    );
    this.#trim();
  }

  /**
   * Drop the oldest `run_span` rows past the cap. Spans on memo rows go with
   * their rows; past the cap they are left out when read (see `rows`).
   */
  #trim(): void {
    const rows = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM run_span`).toArray()[0]!.n);
    const excess = rows - this.cap;
    if (excess <= 0) return;
    this.sql.exec(`DELETE FROM run_span WHERE seq IN (SELECT seq FROM run_span ORDER BY seq LIMIT ?)`, excess);
    this.markTruncated();
  }

  /**
   * Every span of the run, oldest first and at most the cap's newest, with
   * whether any were dropped: the ones stored on memo rows, the ones in
   * `run_span`, and the steps the live pass is running.
   */
  rows(): { spans: SpanRow[]; truncated: boolean } {
    const spans: SpanRow[] = [];
    const stored = new Set<string>();
    for (const [key, m] of this.memo.list()) {
      if (m.span === undefined) continue;
      spans.push(spanFromMemo(key, m, m.span));
      stored.add(liveKey(key, m.span.execution));
    }
    if (this.tables.has("run_span")) {
      for (const raw of this.sql.exec(`SELECT * FROM run_span`).toArray()) {
        const s = spanFromSpanRow(raw as Record<string, unknown>);
        spans.push(s);
        stored.add(liveKey(s.memoKey, s.execution));
      }
    }
    for (const [k, s] of this.live) {
      if (stored.has(k)) continue;
      spans.push({
        seq: s.seq,
        kind: s.kind,
        memoKey: s.key,
        name: s.name,
        execution: s.execution,
        attempt: s.attempt,
        pass: s.pass,
        startedAt: s.started_at,
        status: s.status,
        childRunId: s.childRunId,
        resumeAt: s.resume_at,
        tokenId: s.tokenId,
      });
    }
    spans.sort((a, b) => a.seq - b.seq);
    const over = spans.length > this.cap;
    return { spans: over ? spans.slice(spans.length - this.cap) : spans, truncated: over || this.truncatedMark() };
  }
}

// The memo

/**
 * The steps in call order: by `seq`; a token created ahead of its await (a
 * child's, a batch's) has no call position yet (`seq` -1), and those come in
 * the order they were created, which the span each one opened records (the
 * span's `seq` counts up, on the step or in `run_span`, on either layout).
 * Spans can be trimmed, so the time and the key settle what is left. The
 * order an SQL `memo` gave them, before format 32 moved steps out of SQL:
 * a step with no span to go by comes first among its equals.
 */
function inCallOrder(sql: SqlStorage, tables: TableAccess, rows: Array<[string, StoredMemo]>): Array<[string, StoredMemo]> {
  let firstSpans: Map<string, number> | undefined;
  const spanSeq = (key: string, m: StoredMemo): number => {
    if (m.span !== undefined) return m.span.seq;
    if (!tables.has("run_span")) return -Infinity;
    firstSpans ??= new Map(
      sql
        .exec(`SELECT memo_key, MIN(seq) AS seq FROM run_span GROUP BY memo_key`)
        .toArray()
        .map((r) => [String(r.memo_key), Number(r.seq)])
    );
    return firstSpans.get(key) ?? -Infinity;
  };
  const keyed = rows.map(([key, m]) => ({ key, m, early: m.seq < 0 ? spanSeq(key, m) : 0 }));
  keyed.sort(
    (a, b) =>
      a.m.seq - b.m.seq ||
      (a.early === b.early ? 0 : a.early < b.early ? -1 : 1) ||
      a.m.createdAt - b.m.createdAt ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
  return keyed.map(({ key, m }) => [key, m]);
}

/**
 * MemoStore over the run's steps in key-value storage (see `MemoRows`). A
 * store a pass writes through (`spans` given) also keeps each entry's span on
 * its record; any other writer (a token completion, a kept completion
 * applied) leaves the span as it is.
 */
export class RunMemoStore implements MemoStore {
  readonly #rows: MemoRows;

  constructor(
    kv: SyncKvStorage,
    private readonly sql: SqlStorage,
    private readonly tables: TableAccess,
    private readonly spans?: PassSpans
  ) {
    this.#rows = new MemoRows(kv);
  }

  /** The status of one entry, or undefined when there is none. */
  status(key: string): MemoEntry["status"] | undefined {
    return this.#rows.get(key)?.status;
  }

  /**
   * Complete the pending wait under `key`: its result, and in the same write
   * the delivery it took (answered as taken from then on, see `took`), the
   * end of its registration, since the token object that completed it
   * removed its own row, and the end of its span at `at`, which is when the
   * wait ended (the pass that resumes the run finds it closed, and writes
   * nothing for it). A span stored before format 32, in `run_span`, is
   * closed there by that pass as before. Returns false when the wait is not
   * pending.
   */
  complete(key: string, resultJson: string, delivery: string | undefined, at: number): boolean {
    const row = this.#rows.get(key);
    if (row === undefined || row.status !== "pending") return false;
    const next: StoredMemo = { ...row, status: "completed", result: utf8(resultJson) };
    delete next.resumeAt;
    delete next.tokenReg;
    if (delivery !== undefined) next.took = delivery;
    if (next.span !== undefined && next.span.ended_at === undefined) {
      next.span = { ...next.span, status: "completed", ended_at: at };
    }
    this.#rows.put(key, next);
    return true;
  }

  /**
   * The run's waits on token `tokenId`, in call order (as `all` orders
   * them), with the delivery each took.
   */
  waitsOn(tokenId: string): Array<{ key: string; status: MemoEntry["status"]; took?: string }> {
    const waits: Array<[string, StoredMemo]> = [];
    for (const [key, m] of this.#rows.list()) if (m.kind === "token" && m.tokenId === tokenId) waits.push([key, m]);
    return inCallOrder(this.sql, this.tables, waits).map(([key, m]) => ({
      key,
      status: m.status,
      ...(m.took === undefined ? {} : { took: m.took }),
    }));
  }

  /** The token the entry under `key` waits on, if it is a wait on one. */
  tokenOf(key: string): string | undefined {
    return this.#rows.get(key)?.tokenId;
  }

  /** Token waits whose token object holds a row for them. */
  registered(): Array<{ key: string; tokenId: string }> {
    const out: Array<{ key: string; tokenId: string }> = [];
    for (const [key, m] of this.#rows.list()) if (m.tokenReg === true) out.push({ key, tokenId: String(m.tokenId) });
    return out;
  }

  /**
   * Record whether the token object holds a row for the wait under `key`. A
   * record that says so already is not written: a wait on a directory token
   * is stored registered (see `put`).
   */
  setRegistered(key: string, registered: boolean): void {
    const row = this.#rows.get(key);
    if (row === undefined || (row.tokenReg === true) === registered) return;
    const next = { ...row };
    if (registered) next.tokenReg = true;
    else delete next.tokenReg;
    this.#rows.put(key, next);
  }

  /** How many entries the run holds. */
  count(): number {
    let n = 0;
    for (const _ of this.#rows.list()) n++;
    return n;
  }

  /** In call order (see `inCallOrder`). */
  all(): MemoEntry[] {
    return inCallOrder(this.sql, this.tables, [...this.#rows.list()]).map(([key, m]) => toEntry(key, m));
  }

  /**
   * Store an entry. A write that would leave the record as it is writes
   * nothing: the executor persists an entry again whenever its view of it
   * changes, some of which storage does not keep (a pre-created child wait's
   * call position, see `checkDrift`), and a record rewritten unchanged is
   * still a row written.
   */
  put(e: MemoEntry): void {
    let span: StoredSpan | undefined;
    let history: StoredSpan | undefined;
    const row = this.#rows.get(e.key);
    if (this.spans !== undefined) ({ span, history } = this.spans.log.onPut(e, this.spans, row));
    if (
      row !== undefined &&
      row.status === e.status &&
      row.attempts === e.attempts &&
      (row.result === undefined ? undefined : fromUtf8(row.result)) === e.result &&
      JSON.stringify(row.error) === JSON.stringify(e.error) &&
      row.resumeAt === e.resumeAt &&
      (row.aborted === true) === !!e.aborted &&
      (span === undefined || JSON.stringify(row.span) === JSON.stringify(span))
    ) {
      return;
    }
    // An entry's identity (its id, kind, call position, token, creation and
    // body attempt) is what it was first stored with; a write changes its
    // state. A new wait on a directory token is stored as one its token
    // object may hold a row for (`tokenReg`), before the registration that
    // makes one: the park that registers it then has nothing more to write,
    // and a registration that landed but whose reply was lost is undone like
    // any other once the wait ends (`#releaseEndedTokenWaits`). A wait the
    // put completes was completed by its token, which keeps no row for it.
    const next: StoredMemo =
      row !== undefined
        ? { ...row }
        : {
            id: e.id,
            kind: e.kind,
            seq: e.seq,
            status: e.status,
            attempts: e.attempts,
            createdAt: e.createdAt,
            ...(e.tokenId === undefined ? {} : { tokenId: e.tokenId }),
            ...(e.bodyAttempt === undefined ? {} : { bodyAttempt: e.bodyAttempt }),
            ...(e.kind === "token" && e.status === "pending" && e.tokenId !== undefined && isDirectoryToken(e.tokenId)
              ? { tokenReg: true as const }
              : {}),
          };
    next.status = e.status;
    next.attempts = e.attempts;
    setOrDrop(next, "result", e.result === undefined ? undefined : utf8(e.result));
    setOrDrop(next, "error", e.error);
    setOrDrop(next, "resumeAt", e.resumeAt);
    setOrDrop(next, "aborted", e.aborted ? (true as const) : undefined);
    if (span !== undefined) next.span = span;
    if (row !== undefined && e.status === "completed") delete next.tokenReg;
    this.#rows.put(e.key, next);
    if (history !== undefined && row !== undefined) this.spans!.log.keep(e.key, row, history);
  }
}

function setOrDrop<K extends keyof StoredMemo>(m: StoredMemo, k: K, v: StoredMemo[K] | undefined): void {
  if (v === undefined) delete m[k];
  else m[k] = v;
}

function toEntry(key: string, m: StoredMemo): MemoEntry {
  return {
    key,
    id: m.id,
    kind: m.kind,
    seq: m.seq,
    status: m.status,
    attempts: m.attempts,
    result: m.result === undefined ? undefined : fromUtf8(m.result),
    error: m.error,
    resumeAt: m.resumeAt,
    tokenId: m.tokenId,
    aborted: m.aborted === true,
    createdAt: m.createdAt,
    ...(m.bodyAttempt === undefined ? {} : { bodyAttempt: m.bodyAttempt }),
  };
}
