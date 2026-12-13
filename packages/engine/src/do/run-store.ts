import type { LeanTable } from "./layout";
import type { MemoEntry, MemoStore, SpanEvent } from "../replay/types";
import type { SerializedError } from "../serialize";
import type { RunId } from "../id";
import type { RunAttemptRecord, SpanRow } from "./trace";

/**
 * A run object's own storage, from format 32: a step stored once, and the
 * run's bookkeeping on its one row.
 *
 * Cloudflare bills a Durable Object by rows written, and a run is mostly
 * bookkeeping, so the shapes here are chosen for how few rows each phase of
 * a run writes:
 *
 * - A step is one `memo` row. The row carries the span of its latest
 *   execution in its `span` column, so a step that runs once is written
 *   once, when it finishes, with its result and its timing together. A step
 *   that is running is shown from the live pass (`SpanLog.live`), not from
 *   storage: nothing is written when it starts. A wait's row is written when
 *   the run parks, with its span open, and closed by the write that settles
 *   it, or by the first pass that sees it settled.
 * - `run_span` holds what a memo row no longer describes: the earlier
 *   executions of a step that was retried, a span that ended without a memo
 *   write, and every span stored before format 32. It is created on first use.
 * - `run_attempt` and `run_version` hold the earlier body attempts and code
 *   versions; the current ones are on the run row (`attempt`, `version`).
 *   Both are created on first use.
 * - The facts a run is started with (its queue, parent, lane, schedule, ...)
 *   are one JSON column of the run row (`info`), under the `_rm_meta` keys an
 *   engine before format 32 stored them in. The pass counter, the leases,
 *   the duty list, the retention time and the index bookkeeping are columns
 *   of the run row too, so a phase that changes several of them writes one
 *   row.
 *
 * Rung 32 moves an object the ladder built to these shapes (see `schema.ts`):
 * it adds the columns and moves what was in `_rm_meta`, and the newest
 * attempt and version, onto the run row. Spans already in `run_span` stay
 * there, so the rung does not grow with the number of steps; a span found
 * there is read and closed where it is.
 */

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
/**
 * Where a run's index row is. `at` is the index object that holds it, for
 * good; `old` lists objects an engine before format 32 moved the row away
 * from whose rows are not deleted yet (see `#indexWrite`).
 */
export interface IndexState {
  at?: string;
  old?: string[];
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
 * A span as a memo row's `span` column holds it: the columns of a `run_span`
 * row that the memo row does not already say (its key, kind, name, child and
 * token). `seq` grows across the run, shared with `run_span`, and orders
 * spans the way `run_span`'s did (see `PASS_SPANS`).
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

function spanFromMemoRow(r: Record<string, unknown>, s: StoredSpan): SpanRow {
  const tokenId = r.token_id === null || r.token_id === undefined ? undefined : String(r.token_id);
  const kind = spanKindOf(String(r.kind), tokenId);
  return {
    seq: s.seq,
    kind,
    memoKey: String(r.key),
    name: String(r.id),
    execution: s.execution,
    attempt: s.attempt,
    pass: s.pass,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    status: s.status,
    error: s.error === undefined ? undefined : (JSON.parse(s.error) as SerializedError),
    childRunId: kind === "child" ? (tokenId!.slice("$child:".length) as RunId) : undefined,
    resumeAt: s.resume_at,
    tokenId: kind === "step" ? undefined : tokenId,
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
      const memo = this.tables.has("memo")
        ? this.sql
            .exec(
              `SELECT MAX(json_extract(span, '$.seq')) AS n FROM memo
                WHERE json_extract(span, '$.seq') >= ? AND json_extract(span, '$.seq') < ?`,
              from,
              to
            )
            .toArray()[0]?.n
        : null;
      const spans = this.tables.has("run_span")
        ? this.sql.exec(`SELECT MAX(seq) AS n FROM run_span WHERE seq >= ? AND seq < ?`, from, to).toArray()[0]?.n
        : null;
      n = Math.max(Number(memo ?? from), Number(spans ?? from)) - from;
    }
    this.#numbered.set(pass, n + 1);
    return pass * PASS_SPANS + n + 1;
  }

  /** A memo row's identity columns and the span it carries. */
  memoRow(key: string): { span?: StoredSpan; row?: Record<string, unknown> } {
    if (!this.tables.has("memo")) return {};
    const row = this.sql
      .exec(`SELECT key, id, kind, token_id, span FROM memo WHERE key = ?`, key)
      .toArray()[0] as Record<string, unknown> | undefined;
    return { row, span: parseJson<StoredSpan>(row?.span) };
  }

  /**
   * The span column a memo write by a pass leaves on its row, and a span the
   * row held that must move to `run_span` first. Undefined keeps the column.
   */
  onPut(
    e: MemoEntry,
    ctx: PassSpans,
    existing: { row?: Record<string, unknown>; span?: StoredSpan }
  ): { span?: StoredSpan; history?: StoredSpan } {
    const stored = existing.span;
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
      if (existing.row !== undefined) return {};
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
    const { row, span: stored } = this.memoRow(ev.key);
    if (stored !== undefined && stored.execution === ev.execution) {
      if (stored.ended_at !== undefined || ev.endedAt === undefined) return;
      const closed: StoredSpan = { ...stored, ended_at: ev.endedAt, status: ev.status };
      if (ev.error !== undefined) closed.error = JSON.stringify(ev.error);
      if (closed.resume_at === undefined && ev.resumeAt !== undefined) closed.resume_at = ev.resumeAt;
      this.sql.exec(`UPDATE memo SET span = ? WHERE key = ?`, JSON.stringify(closed), ev.key);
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
      if (stored !== undefined) this.keep(row, stored);
      this.sql.exec(`UPDATE memo SET span = ? WHERE key = ?`, JSON.stringify(span), ev.key);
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

  /** Move a span a memo row no longer describes to `run_span`. */
  keep(row: Record<string, unknown>, span: StoredSpan): void {
    this.#keepSpan(spanFromMemoRow(row, span));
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
    const memo = this.tables.has("memo")
      ? this.sql.exec(`SELECT key, id, kind, token_id, span FROM memo WHERE span IS NOT NULL`).toArray()
      : [];
    for (const raw of memo) {
      const r = raw as Record<string, unknown>;
      const s = parseJson<StoredSpan>(r.span)!;
      spans.push(spanFromMemoRow(r, s));
      stored.add(liveKey(String(r.key), s.execution));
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

/** Call order of memo rows: see `SqliteMemoStore.all`. */
function MEMO_ORDER(tables: TableAccess): string {
  const fromSpans = tables.has("run_span")
    ? `COALESCE(json_extract(span, '$.seq'), (SELECT MIN(s.seq) FROM run_span s WHERE s.memo_key = memo.key))`
    : `json_extract(span, '$.seq')`;
  return `seq, CASE WHEN seq < 0 THEN ${fromSpans} END, created_at, key`;
}

/**
 * MemoStore over the DO's synchronous SQLite. The `memo` table is created by
 * the first entry written, so a run with no steps never has one; reads before
 * then answer empty. A store a pass writes through (`spans` given) also keeps
 * each entry's span on its row; any other writer (a token completion, a kept
 * completion applied) leaves the span as it is.
 */
export class SqliteMemoStore implements MemoStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly tables: TableAccess,
    private readonly spans?: PassSpans
  ) {}

  /** The status of one entry, or undefined when there is none. */
  status(key: string): MemoEntry["status"] | undefined {
    if (!this.tables.has("memo")) return undefined;
    const row = this.sql.exec(`SELECT status FROM memo WHERE key = ?`, key).toArray()[0];
    return row === undefined ? undefined : (String(row.status) as MemoEntry["status"]);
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
    if (!this.tables.has("memo")) return false;
    return (
      this.sql
        .exec(
          `UPDATE memo SET status = 'completed', result = ?, resume_at = NULL,
             took = COALESCE(?, took), token_reg = NULL,
             span = CASE WHEN json_extract(span, '$.ended_at') IS NULL
                         THEN json_set(span, '$.status', 'completed', '$.ended_at', ?) ELSE span END
           WHERE key = ? AND status = 'pending' RETURNING key`,
          resultJson,
          delivery ?? null,
          at,
          key
        )
        .toArray().length > 0
    );
  }

  /**
   * The run's waits on token `tokenId`, in call order (as `all` orders
   * them), with the delivery each took.
   */
  waitsOn(tokenId: string): Array<{ key: string; status: MemoEntry["status"]; took?: string }> {
    if (!this.tables.has("memo")) return [];
    return this.sql
      .exec(
        `SELECT key, status, took FROM memo WHERE kind = 'token' AND token_id = ?
         ORDER BY ${MEMO_ORDER(this.tables)}`,
        tokenId
      )
      .toArray()
      .map((r) => ({
        key: String(r.key),
        status: r.status as MemoEntry["status"],
        ...(r.took === null || r.took === undefined ? {} : { took: String(r.took) }),
      }));
  }

  /** The token the entry under `key` waits on, if it is a wait on one. */
  tokenOf(key: string): string | undefined {
    if (!this.tables.has("memo")) return undefined;
    const row = this.sql.exec(`SELECT token_id FROM memo WHERE key = ?`, key).toArray()[0];
    return row?.token_id === null || row?.token_id === undefined ? undefined : String(row.token_id);
  }

  /** Token waits whose token object holds a row for them. */
  registered(): Array<{ key: string; tokenId: string }> {
    if (!this.tables.has("memo")) return [];
    return this.sql
      .exec(`SELECT key, token_id FROM memo WHERE token_reg IS NOT NULL`)
      .toArray()
      .map((r) => ({ key: String(r.key), tokenId: String(r.token_id) }));
  }

  /**
   * Record whether the token object holds a row for the wait under `key`. A
   * row that says so already is not written: a wait on a directory token is
   * stored registered (see `put`).
   */
  setRegistered(key: string, registered: boolean): void {
    const value = registered ? 1 : null;
    this.sql.exec(`UPDATE memo SET token_reg = ? WHERE key = ? AND token_reg IS NOT ?`, value, key, value);
  }

  /** How many entries the run holds. */
  count(): number {
    if (!this.tables.has("memo")) return 0;
    return Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memo`).toArray()[0]?.n ?? 0);
  }

  /**
   * In call order. A token created ahead of its await (a child's, a
   * batch's) has no call position yet (`seq` -1); those come in the order
   * they were created, which the span each one opened records (the span's
   * `seq` counts up, on the memo row or in `run_span`), on either layout.
   * Spans can be trimmed, so the time and the key settle what is left.
   */
  all(): MemoEntry[] {
    if (!this.tables.has("memo")) return [];
    return this.sql
      .exec(`SELECT * FROM memo ORDER BY ${MEMO_ORDER(this.tables)}`)
      .toArray()
      .map((row) => rowToEntry(row as Record<string, unknown>));
  }

  /**
   * Store an entry. A write that would leave the row as it is writes
   * nothing: the executor persists an entry again whenever its view of it
   * changes, some of which storage does not keep (a pre-created child wait's
   * call position, see `checkDrift`), and a row rewritten unchanged is still
   * a row written.
   */
  put(e: MemoEntry): void {
    let span: StoredSpan | undefined;
    let history: StoredSpan | undefined;
    this.tables.need("memo");
    const row = this.sql.exec(`SELECT * FROM memo WHERE key = ?`, e.key).toArray()[0] as
      | Record<string, unknown>
      | undefined;
    if (this.spans !== undefined) {
      ({ span, history } = this.spans.log.onPut(e, this.spans, { row, span: parseJson<StoredSpan>(row?.span) }));
    }
    const error = e.error ? JSON.stringify(e.error) : null;
    if (
      row !== undefined &&
      row.status === e.status &&
      Number(row.attempts) === e.attempts &&
      row.result === (e.result ?? null) &&
      row.error === error &&
      row.resume_at === (e.resumeAt ?? null) &&
      Number(row.aborted) === (e.aborted ? 1 : 0) &&
      (span === undefined || row.span === JSON.stringify(span))
    ) {
      return;
    }
    // A new wait on a directory token is stored as one its token object may
    // hold a row for (`token_reg`), before the registration that makes one:
    // the park that registers it then has nothing more to write, and a
    // registration that landed but whose reply was lost is undone like any
    // other once the wait ends (`#releaseEndedTokenWaits`). A wait the put
    // completes was completed by its token, which keeps no row for it.
    const registers = e.kind === "token" && e.status === "pending" && e.tokenId !== undefined && isDirectoryToken(e.tokenId);
    this.sql.exec(
      `INSERT INTO memo (key, id, kind, seq, status, attempts, result, error, resume_at, token_id, aborted, created_at, body_attempt, span, token_reg)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         status = excluded.status,
         attempts = excluded.attempts,
         result = excluded.result,
         error = excluded.error,
         resume_at = excluded.resume_at,
         aborted = excluded.aborted,
         span = COALESCE(excluded.span, span),
         token_reg = CASE WHEN excluded.status = 'completed' THEN NULL ELSE token_reg END`,
      e.key,
      e.id,
      e.kind,
      e.seq,
      e.status,
      e.attempts,
      e.result ?? null,
      error,
      e.resumeAt ?? null,
      e.tokenId ?? null,
      e.aborted ? 1 : 0,
      e.createdAt,
      e.bodyAttempt ?? null,
      span === undefined ? null : JSON.stringify(span),
      registers ? 1 : null
    );
    if (history !== undefined && row !== undefined) this.spans!.log.keep(row, history);
  }
}

function rowToEntry(row: Record<string, unknown>): MemoEntry {
  return {
    key: String(row.key),
    id: String(row.id),
    kind: row.kind as MemoEntry["kind"],
    seq: Number(row.seq),
    status: row.status as MemoEntry["status"],
    attempts: Number(row.attempts),
    result: row.result === null ? undefined : String(row.result),
    error: row.error === null ? undefined : (JSON.parse(String(row.error)) as SerializedError),
    resumeAt: row.resume_at === null ? undefined : Number(row.resume_at),
    tokenId: row.token_id === null ? undefined : String(row.token_id),
    aborted: !!row.aborted,
    createdAt: Number(row.created_at),
    ...(row.body_attempt === null || row.body_attempt === undefined
      ? {}
      : { bodyAttempt: Number(row.body_attempt) }),
  };
}
