/**
 * Write meter: attributes every billed storage write of an engine object to
 * the object, the table, and the phase of the run that caused it.
 *
 * Cloudflare bills a SQLite-backed Durable Object by rows written, and the SQL
 * cursor's own `rowsWritten` matched billing analytics exactly on a deployed
 * build. So this counts with the cursor: a subclass of an engine class wraps
 * `ctx.storage.sql.exec` before the engine captures it, keeps every cursor,
 * and reads each one's `rowsWritten` and `rowsRead` when a report is taken
 * (a cursor's counters grow as it is consumed, so they are read late). It
 * also counts `setAlarm` (as one row written, though Cloudflare billed no
 * row for one on 13 December 2026), `deleteAlarm`, and
 * `deleteAll`, and how many rows a `deleteAll` dropped, since the cursor never
 * sees those.
 *
 * Key-value storage has no cursor. A `put` is counted as one row written,
 * which is what Cloudflare billed for one on 13 December 2026 (a fresh object:
 * one `ctx.storage.kv.put` wrote 1 row, five wrote 5). A `delete` of a key
 * that was there is counted as one row written, which the pricing page says
 * ("deletes are counted as rows written") but nobody has measured; a delete
 * of a missing key as none, also unmeasured. A `get` that finds its key
 * reads one row, and a `list` one per key it yields. The key names the
 * "table": the run record is `run`, a step is `memo`, and a run object's
 * `_rm_meta` keys are `_rm_meta` with their key.
 *
 * The asynchronous `ctx.storage.put` and `delete`, which only the alarm's
 * refusal counters use (`runmill:` keys), are counted the same way, a row
 * per key: a `put` as measured for the synchronous one (assumed to bill
 * alike), and a `delete` as one row whether or not the key was there, which
 * nobody has measured either.
 *
 * Attribution:
 * - the object: its id, resolved to the engine's role and key from a run
 *   object's run record, or from `_rm_meta` on any other;
 * - the statement: its kind (DDL, INSERT, UPDATE, DELETE, SELECT) and table,
 *   parsed from the SQL text, and for `_rm_meta` the key it writes;
 * - the phase: the RPC method or alarm the object was entered through (an
 *   `AsyncLocalStorage` context set by the subclass), a label taken from the
 *   call's arguments where one call serves several phases, and a mark the task
 *   body sets with `meterMark` so a pass can be split step by step.
 *
 * Requests and calls: every entry into an object (an RPC method called from
 * outside it, or its alarm) is kept as an `EntryEvent`, which is what
 * Cloudflare bills as a Durable Object request. Every call an object makes on
 * another object's stub is kept as a `CallEvent`, from the caller's side: the
 * subclass hands the engine an `env` whose Durable Object namespaces return
 * counting stubs. A call the harness makes (standing in for the Worker) has an
 * entry but no call, which is how the two are told apart. The namespace also
 * learns each id's name, so an object that never stores an identity still has
 * a role.
 *
 * Production code is untouched: the subclass exists only in the test worker.
 * Each counted object belongs to the global `meter`, which a test resets and
 * reads; objects are told apart by id, and scenarios by environment name.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type StatementKind =
  | "DDL"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "SELECT"
  | "OTHER"
  | "setAlarm"
  | "deleteAlarm"
  | "deleteAll"
  | "put"
  | "delete"
  | "get"
  | "list";

/** Key-value operations (see the header). */
export const KV_KINDS: ReadonlySet<StatementKind> = new Set(["put", "delete", "get", "list"]);

/** Storage operations that mutate durable state and pay Cloudflare's SQLite output gate. */
const WRITE_KINDS: ReadonlySet<StatementKind> = new Set([
  "DDL",
  "INSERT",
  "UPDATE",
  "DELETE",
  "setAlarm",
  "deleteAlarm",
  "deleteAll",
  "put",
  "delete",
]);

/**
 * Optional per-object Cloudflare physics used by Layer 2 load simulations:
 * - `outputGateMs`: serialized durable-commit latency per Durable Object when
 *   flushing writes before an outbound RPC or reply (calibrated `outputGateMeanMs`).
 * - `alarmFloorMs`: minimum scheduling latency for `setAlarm(at)`, while
 *   `getAlarm()` still reports the logical `at` requested (so repeated overdue
 *   `setAlarm(Date.now() + 1)` calls postpone the firing, as on Cloudflare).
 * - `maxConcurrentPerIoContext`: Cloudflare's 6 simultaneous outgoing
 *   subrequests limit per invocation (`IoContext`), shared by any `waitUntil`
 *   or microtask continuation running under the same incoming request.
 * - `freshBootMs`: fresh Durable Object cold-start / provisioning time charged
 *   inside the RPC on an object's first entry (so outbound callers hold an
 *   in-flight connection slot while the fresh DO boots, as on Cloudflare).
 */
export interface SimPhysics {
  outputGateMs?: number;
  alarmFloorMs?: number;
  maxConcurrentPerIoContext?: number;
  freshBootMs?: number;
}

export interface MeterEvent {
  seq: number;
  /** Durable Object id, as a string. */
  obj: string;
  /** Entry point: RPC method name or `alarm`. */
  entry: string;
  /** One number per entry into an object, so the events of one call group together. */
  entryId: number;
  /** Detail of the entry, from its arguments (an index row's status, a finish status). */
  label?: string;
  /** Mark the task body set last in this entry, see `meterMark`. */
  mark?: string;
  /** True while the object is creating its schema. */
  schema: boolean;
  kind: StatementKind;
  /** Table written, index name for `CREATE INDEX`, or `(alarm)`/`(storage)`. */
  table: string;
  /** For DDL: what it creates or alters (`table`, `index`, `trigger`, `alter`). */
  ddl?: string;
  /** The `_rm_meta` key an INSERT or DELETE on `_rm_meta` touched. */
  metaKey?: string;
  sql: string;
  /** The statement's bindings, for replaying it under another schema. */
  bindings?: unknown[];
  cursor?: SqlStorageCursor<Record<string, SqlStorageValue>>;
  /** For `deleteAll`: the table and index rows it dropped, and the keys. */
  dropped?: number;
  /** For `setAlarm`: the time it set, in epoch ms. */
  alarmAt?: number;
  /** For a key-value operation: the rows it wrote and read (a `list` counts as it is read). */
  kv?: { written: number; read: number };
  /** For a `put` of the run record: the record before it and the record it wrote. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  at: number;
}

interface EntryContext {
  self: object;
  obj: string;
  entry: string;
  entryId: number;
  label?: string;
  mark?: string;
  wrote?: boolean;
  inFlight?: number;
  waiters?: Array<() => void>;
}

/** A rewrite of DDL for a throwaway variant run. Returns the SQL to run instead. */
export type DdlRewrite = (sql: string) => string;

const als = new AsyncLocalStorage<EntryContext>();
/** An engine object name: environment, role, key (see `parseDOName`). */
const DO_NAME =
  /^(.+?):(run|queuedir|queue|indexdir|index|schedule|schedowner|schedshard|tokendir|token|tag|alert|batchdir|batch|bulkdir|bulk|destroyer|apps|pool):(.+)$/;
let entrySeq = 0;

export interface ObjectInfo {
  obj: string;
  env?: string;
  role?: string;
  key?: string;
}

/** One entry into an object: a Durable Object request as Cloudflare bills it. */
export interface EntryEvent {
  seq: number;
  obj: string;
  /** RPC method name, or `alarm`. */
  method: string;
  entryId: number;
  at: number;
}

/** One call an object made on another object's stub, seen from the caller. */
export interface CallEvent {
  seq: number;
  /** Caller's id. */
  from: string;
  /** The entry of the caller the call was made in, if any. */
  fromEntry?: string;
  /** Callee's id. */
  to: string;
  method: string;
  at: number;
}

class Meter {
  events: MeterEvent[] = [];
  entries: EntryEvent[] = [];
  calls: CallEvent[] = [];
  /** Object names, by id, learned from `idFromName` calls the engine and the harness make. */
  names = new Map<string, string>();
  objects = new Map<string, ObjectInfo>();
  /** Objects creating their schema: between their first DDL and their `format_version` write. */
  schemaOpen = new Set<string>();
  #seq = 0;
  /** True while the meter itself reads storage, which is not counted. */
  paused = false;
  /** DDL rewrite for a variant run, applied by every metered object. */
  ddlRewrite: DdlRewrite | undefined;
  /** Optional per-object Cloudflare physics for Layer 2 load simulation. */
  simPhysics: SimPhysics | undefined;
  /** Objects with unflushed writes executed outside an entry context (e.g. `ctx.waitUntil`). */
  #dirtyOutside = new Set<string>();
  /** Next wall time (ms) when an object's serialized output gate finishes flushing. */
  #gateAt = new Map<string, number>();
  /** Requested alarm timestamp per object when `simPhysics.alarmFloorMs` is active. */
  logicalAlarm = new Map<string, number | null>();
  /**
   * Most recent incoming request context per Durable Object (`workerd`'s
   * `IoContext::getCurrentIncomingRequest`, matching `depth.ts`'s `newest` rule):
   * background `waitUntil` work after incoming requests stop shares this context.
   */
  currentEntry = new Map<string, EntryContext>();
  /** Objects that have already paid their cold-start boot in this measurement. */
  booted = new Set<string>();
  /**
   * Entries each object is serving now, by id: begun and not yet answered,
   * counted or not. The load simulation never evicts an object with one
   * open (`__simEvict`), which would drop work it holds only in memory.
   */
  inFlight = new Map<string, number>();
  /** Objects `__simEvict` reset, by id, to the event sequence number at the reset: an entry with a later `seq` woke the object again. */
  simEvicted = new Map<string, number>();
  /** Resets `__simEvict` made since the last `reset()`. */
  simEvictions = 0;

  record(e: Omit<MeterEvent, "seq" | "at">): MeterEvent {
    const full = { ...e, seq: ++this.#seq, at: Date.now() };
    this.events.push(full);
    if (this.simPhysics?.outputGateMs && WRITE_KINDS.has(e.kind)) {
      const ec = als.getStore();
      if (ec && ec.obj === e.obj) ec.wrote = true;
      else this.#dirtyOutside.add(e.obj);
    }
    return full;
  }

  /** Wait out an object's serialized output gate if the current entry (or background task) has unflushed writes. */
  flushGate(obj: string, ec?: EntryContext): Promise<void> | undefined {
    const ms = this.simPhysics?.outputGateMs;
    if (!ms) return undefined;
    let dirty = false;
    if (ec && ec.obj === obj && ec.wrote) {
      ec.wrote = false;
      dirty = true;
    } else if (this.#dirtyOutside.delete(obj)) {
      dirty = true;
    }
    if (!dirty) return undefined;
    const now = Date.now();
    const next = Math.max(now, this.#gateAt.get(obj) ?? now) + ms;
    this.#gateAt.set(obj, next);
    const wait = next - now;
    return wait > 0 ? new Promise((r) => setTimeout(r, wait)) : undefined;
  }

  recordEntry(e: Omit<EntryEvent, "seq" | "at">): void {
    this.entries.push({ ...e, seq: ++this.#seq, at: Date.now() });
  }

  recordCall(c: Omit<CallEvent, "seq" | "at">): void {
    this.calls.push({ ...c, seq: ++this.#seq, at: Date.now() });
  }

  /** Forget every event so far. Object identities are kept. */
  reset(): void {
    this.events = [];
    this.entries = [];
    this.calls = [];
    this.#dirtyOutside.clear();
    this.#gateAt.clear();
    this.logicalAlarm.clear();
    this.currentEntry.clear();
    this.booted.clear();
    this.inFlight.clear();
    this.simEvicted.clear();
    this.simEvictions = 0;
  }

  /** Note that `__simEvict` is resetting `obj` now. */
  noteSimEvicted(obj: string): void {
    this.simEvicted.set(obj, ++this.#seq);
    this.simEvictions++;
  }

  /** The object's identity: its stored one, or else the one its name gives. */
  identity(obj: string): ObjectInfo | undefined {
    const known = this.objects.get(obj);
    if (known?.role !== undefined) return known;
    const name = this.names.get(obj);
    const m = name === undefined ? null : DO_NAME.exec(name);
    return m ? { obj, env: m[1], role: m[2], key: m[3] } : known;
  }

  /** Entries into objects of `env`, with their role. */
  entryRows(env?: string): EntryRow[] {
    return this.entries
      .map((e) => ({ e, info: this.identity(e.obj) }))
      .filter(({ info }) => env === undefined || info?.env === env)
      .map(({ e, info }) => ({ ...e, role: info?.role ?? "?" }));
  }

  /** Calls objects of `env` made, with the caller's and callee's roles. */
  callRows(env?: string): CallRow[] {
    return this.calls
      .map((c) => ({ c, from: this.identity(c.from), to: this.identity(c.to) }))
      .filter(({ from, to }) => env === undefined || (from ?? to)?.env === env)
      .map(({ c, from, to }) => ({ ...c, fromRole: from?.role ?? "?", toRole: to?.role ?? "?" }));
  }

  /** Events of objects in `env`, read from their cursors now. */
  rows(env?: string): MeterRow[] {
    return this.events
      .filter((e) => env === undefined || this.objects.get(e.obj)?.env === env)
      .map((e) => {
        const info = this.objects.get(e.obj);
        let written = 0;
        let read = 0;
        if (e.cursor) {
          written = e.cursor.rowsWritten;
          read = e.cursor.rowsRead;
        } else if (e.kv) {
          written = e.kv.written;
          read = e.kv.read;
        } else if (e.kind === "setAlarm") {
          written = 1;
        }
        return { ...e, role: info?.role ?? "?", key: info?.key ?? "?", written, read };
      });
  }

  /** Time of the newest event in `env`. */
  lastAt(env: string): number {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]!;
      if (this.objects.get(e.obj)?.env === env) return e.at;
    }
    return 0;
  }
}

export type EntryRow = EntryEvent & { role: string };
export type CallRow = CallEvent & { fromRole: string; toRole: string };

export interface MeterRow extends MeterEvent {
  role: string;
  key: string;
  /** Rows written as billed: the cursor's count, or 1 for `setAlarm`. */
  written: number;
  read: number;
}

export const meter = new Meter();

/**
 * Name the part of the task body that runs next, for the writes it causes.
 * Called from task code inside a pass; a no-op anywhere else.
 */
export function meterMark(mark: string): void {
  const ctx = als.getStore();
  if (ctx) ctx.mark = mark;
}

/** Statement kind, table, and DDL target, from the SQL text. */
export function classifySql(sql: string): { kind: StatementKind; table: string; ddl?: string } {
  const s = sql.replace(/--[^\n]*\n/g, " ").replace(/\s+/g, " ").trim();
  let m = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(\w+) ON (\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[2]!, ddl: `index ${m[1]}` };
  m = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[1]!, ddl: "table" };
  m = /^CREATE VIEW (?:IF NOT EXISTS )?(\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[1]!, ddl: "view" };
  m = /^CREATE TRIGGER (?:IF NOT EXISTS )?(\w+) .*? ON (\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[2]!, ddl: `trigger ${m[1]}` };
  m = /^ALTER TABLE (\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[1]!, ddl: "alter" };
  m = /^DROP (?:TABLE|INDEX|TRIGGER|VIEW) (?:IF EXISTS )?(\w+)/i.exec(s);
  if (m) return { kind: "DDL", table: m[1]!, ddl: "drop" };
  // The first write verb names the table, also after a CTE.
  m = /\b(INSERT(?: OR \w+)? INTO|REPLACE INTO|DELETE FROM|UPDATE(?: OR \w+)?) (\w+)/i.exec(s);
  if (m && !/^SELECT\b/i.test(s)) {
    const verb = m[1]!.toUpperCase();
    const kind: StatementKind = verb.startsWith("DELETE")
      ? "DELETE"
      : verb.startsWith("UPDATE")
        ? "UPDATE"
        : "INSERT";
    return { kind, table: m[2]! };
  }
  m = /\bFROM (\w+)/i.exec(s);
  if (/^(SELECT|WITH)\b/i.test(s)) return { kind: "SELECT", table: m?.[1] ?? "(none)" };
  return { kind: "OTHER", table: "(none)" };
}

/** A label for entries that serve more than one phase, from their arguments. */
function labelOf(entry: string, args: unknown[]): string | undefined {
  const a0 = args[0] as Record<string, unknown> | undefined;
  if (entry === "upsertIndexRun" || entry === "upsertTagRun") {
    const row = a0?.row as { status?: string } | undefined;
    return row?.status;
  }
  if (entry === "finish") return typeof args[1] === "string" ? args[1] : undefined;
  return undefined;
}

/** Rows a `deleteAll` is about to drop: every table row and every index entry. */
function countStoredRows(sql: SqlStorage): number {
  let total = 0;
  const objects = sql
    .exec(`SELECT name, type, tbl_name FROM sqlite_master WHERE type IN ('table', 'index')`)
    .toArray() as Array<{ name: string; type: string; tbl_name: string }>;
  for (const o of objects) {
    if (o.name.startsWith("_cf_") || o.name === "sqlite_sequence") continue;
    // An index holds one entry per row it covers; count the rows the table
    // holds for a full index, which is an upper bound for a partial one.
    if (o.type === "index") continue;
    const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM "${o.name}"`).one().n);
    const indexes = objects.filter((x) => x.type === "index" && x.tbl_name === o.name).length;
    total += n * (1 + indexes);
  }
  return total;
}

/** The "table" a key-value key belongs to, and the `_rm_meta` key it holds (see the header). */
function kvTable(key: string): { table: string; metaKey?: string } {
  if (key === "run") return { table: "run" };
  if (key.startsWith("memo:")) return { table: "memo" };
  if (key.startsWith("meta:")) return { table: "_rm_meta", metaKey: key.slice("meta:".length) };
  return { table: "(kv)" };
}

/**
 * Wrap an engine class so every object of it reports to `meter`. The wrap
 * patches the object's own storage before the engine's constructor reads it.
 */
export function metered<T extends new (ctx: DurableObjectState, env: any) => object>(Base: T): T {
  const Metered = class extends (Base as new (ctx: DurableObjectState, env: unknown) => object) {
    constructor(ctx: DurableObjectState, env: unknown) {
      instrument(ctx);
      super(ctx, countingEnv(env, ctx.id.toString()));
    }

    /** Size, identity, and pending alarm of this object, read without counting. */
    async __meterProbe(): Promise<{
      size: number;
      alarm: number | null;
      role?: string;
      key?: string;
      env?: string;
      tables: Record<string, number>;
    }> {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
      meter.paused = true;
      try {
        const sql = ctx.storage.sql;
        const tables: Record<string, number> = {};
        const names = sql
          .exec(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .toArray()
          .map((r) => String(r.name));
        for (const name of names) {
          if (name.startsWith("_cf_")) continue;
          const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM "${name}"`).one().n);
          if (n > 0) tables[name] = n;
        }
        const keys = [...ctx.storage.kv.list()].length;
        if (keys > 0) tables["(kv)"] = keys;
        const ident = identityOf(ctx.storage);
        return { size: sql.databaseSize, alarm: await ctx.storage.getAlarm(), tables, ...ident };
      } finally {
        meter.paused = false;
      }
    }

    /**
     * Run `statements` on this (fresh, unused) object and report the rows each
     * one wrote. For pricing a schema layout without building an engine for it.
     */
    async __meterDdlProbe(statements: string[]): Promise<{ rows: number[]; size: number }> {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
      meter.paused = true;
      try {
        const rows: number[] = [];
        ctx.storage.transactionSync(() => {
          for (const s of statements) {
            const cur = ctx.storage.sql.exec(s);
            cur.toArray();
            rows.push(cur.rowsWritten);
          }
        });
        return { rows, size: ctx.storage.sql.databaseSize };
      } finally {
        meter.paused = false;
      }
    }

    /**
     * On a fresh, unused object: create `schema`, run `prefill` uncounted,
     * then run `dml` and report the rows each statement wrote. Prices a schema
     * layout against the exact write stream a real object saw.
     */
    async __meterReplay(args: {
      schema: string[];
      prefill: Array<{ sql: string; bindings: unknown[] }>;
      dml: Array<{ sql: string; bindings: unknown[] }>;
    }): Promise<{ ddl: number[]; dml: number[]; errors: string[]; size: number }> {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
      const sql = ctx.storage.sql;
      meter.paused = true;
      const errors: string[] = [];
      const run = (s: { sql: string; bindings: unknown[] }) => {
        try {
          const cur = sql.exec(s.sql, ...s.bindings);
          cur.toArray();
          return cur.rowsWritten;
        } catch (err) {
          errors.push(`${String(err).slice(0, 160)} :: ${s.sql.replace(/\s+/g, " ").slice(0, 80)}`);
          return 0;
        }
      };
      try {
        const ddl = args.schema.map((s) => run({ sql: s, bindings: [] }));
        for (const s of args.prefill) run(s);
        const dml = args.dml.map(run);
        return { ddl, dml, errors, size: sql.databaseSize };
      } finally {
        meter.paused = false;
      }
    }

    /**
     * Evict this object, as workerd does with an idle one: `ctx.abort()`
     * resets it and closes its SQLite database, and its storage stays for
     * the next request to wake it from. Neither counted nor delayed. For the
     * load simulation, which evicts settled run objects to stay under local
     * SQLite's limit on open databases (`SETTLED_IDLE_MS` in
     * `test/sim/profile.ts`). The call itself rejects, since the object it
     * runs in is reset. An object serving a request (`meter.inFlight`) is
     * left alone, and the call answers false.
     */
    async __simEvict(): Promise<false> {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
      const obj = ctx.id.toString();
      if ((meter.inFlight.get(obj) ?? 0) > 0) return false;
      meter.noteSimEvicted(obj);
      meter.currentEntry.delete(obj);
      ctx.abort("evicted by the load simulation");
      return false; // Not reached: abort throws.
    }

    /** The CREATE statements this object's schema holds now, in creation order. */
    async __meterSchema(): Promise<Array<{ type: string; name: string; tbl: string; sql: string }>> {
      const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
      meter.paused = true;
      try {
        return ctx.storage.sql
          .exec(`SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid`)
          .toArray() as Array<{ type: string; name: string; tbl: string; sql: string }>;
      } finally {
        meter.paused = false;
      }
    }
  };
  const proto = (Base as unknown as { prototype: Record<string, unknown> }).prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== "function") continue;
    const orig = desc.value as (...a: unknown[]) => unknown;
    Object.defineProperty(Metered.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: object, ...args: unknown[]) {
        const outer = als.getStore();
        if (outer && outer.self === this) return orig.apply(this, args);
        const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
        const obj = ctx.id.toString();
        const store: EntryContext = {
          self: this,
          obj,
          entry: name,
          entryId: ++entrySeq,
          label: labelOf(name, args),
        };
        if (!meter.paused) meter.recordEntry({ obj, method: name, entryId: store.entryId });
        meter.currentEntry.set(obj, store);
        if (name === "alarm") meter.logicalAlarm.delete(obj);
        const done = () => learnIdentity(obj, ctx.storage);
        const bootMs = meter.simPhysics?.freshBootMs;
        const needBoot =
          bootMs !== undefined && bootMs > 0 && name !== "alarm" && !meter.booted.has(obj);
        if (needBoot) meter.booted.add(obj);
        const invoke = () => {
          const result = als.run(store, () => orig.apply(this, args));
          if (result instanceof Promise) {
            return result.then(
              async (v) => {
                const gate = meter.flushGate(obj, store);
                if (gate) await gate;
                done();
                return v;
              },
              async (err) => {
                const gate = meter.flushGate(obj, store);
                if (gate) await gate;
                done();
                throw err;
              }
            );
          }
          done();
          const gate = meter.flushGate(obj, store);
          return gate ? gate.then(() => result) : result;
        };
        meter.inFlight.set(obj, (meter.inFlight.get(obj) ?? 0) + 1);
        const settled = () => {
          const n = (meter.inFlight.get(obj) ?? 1) - 1;
          if (n > 0) meter.inFlight.set(obj, n);
          else meter.inFlight.delete(obj);
        };
        let out: unknown;
        try {
          out = needBoot ? new Promise<void>((r) => setTimeout(r, bootMs)).then(invoke) : invoke();
        } catch (err) {
          settled();
          throw err;
        }
        if (out instanceof Promise) return out.finally(settled);
        settled();
        return out;
      },
    });
  }
  return Metered as unknown as T;
}

/** A Durable Object namespace, told apart from the other bindings by shape. */
function isNamespace(v: unknown): v is DurableObjectNamespace {
  return typeof v === "object" && v !== null && typeof (v as Record<string, unknown>).idFromName === "function" &&
    typeof (v as Record<string, unknown>).get === "function";
}

/**
 * `env` with every Durable Object namespace replaced by one that learns the
 * names of the ids it makes and returns stubs that count each call `from`
 * makes on them (see the header). Every other binding is passed through.
 */
function countingEnv(env: unknown, from: string): unknown {
  if (typeof env !== "object" || env === null) return env;
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(env as Record<PropertyKey, unknown>, {
    get(target, prop) {
      const v = Reflect.get(target, prop);
      if (!isNamespace(v)) return v;
      if (!wrapped.has(prop)) wrapped.set(prop, countingNamespace(v, from));
      return wrapped.get(prop);
    },
  });
}

/** A namespace whose stubs count the calls made on them; see `countingEnv`. */
export function countingNamespace(ns: DurableObjectNamespace, from?: string): DurableObjectNamespace {
  return new Proxy(ns, {
    get(target, prop) {
      if (prop === "idFromName") {
        return (name: string) => {
          const id = target.idFromName(name);
          meter.names.set(id.toString(), name);
          return id;
        };
      }
      if (prop === "get" && from !== undefined) {
        return (id: DurableObjectId, opts?: unknown) =>
          countingStub(target.get(id, opts as DurableObjectNamespaceGetDurableObjectOptions), id.toString(), from);
      }
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

function countingStub(stub: DurableObjectStub, to: string, from: string): DurableObjectStub {
  return new Proxy(stub, {
    get(target, prop) {
      const v = Reflect.get(target, prop);
      if (typeof prop === "symbol" || prop === "then" || prop === "id" || prop === "name" || typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const ec = als.getStore();
        if (!meter.paused) {
          meter.recordCall({ from, fromEntry: ec?.obj === from ? ec.entry : undefined, to, method: prop });
        }
        const gate = meter.flushGate(from, ec);
        // Called on the stub itself: an RPC method taken off it and applied
        // fails to serialize the stub as `this`.
        const send = () => (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args);
        const cap = meter.simPhysics?.maxConcurrentPerIoContext;
        const ioCtx = meter.currentEntry.get(from) ?? (ec?.obj === from ? ec : undefined);
        if (cap && ioCtx) {
          return (async () => {
            if (gate) await gate;
            while ((ioCtx.inFlight ?? 0) >= cap) {
              await new Promise<void>((r) => (ioCtx.waiters ??= []).push(r));
            }
            ioCtx.inFlight = (ioCtx.inFlight ?? 0) + 1;
            try {
              return await send();
            } finally {
              ioCtx.inFlight--;
              const next = ioCtx.waiters?.shift();
              if (next) next();
            }
          })();
        }
        return gate ? gate.then(send) : send();
      };
    },
  });
}

function identityOf(storage: DurableObjectStorage): { env?: string; role?: string; key?: string } {
  try {
    // A run object is named by its run record (see `RUN_KEY`).
    const run = storage.kv.get<{ id?: string; env?: string }>("run");
    if (run !== undefined) return run.id === undefined ? {} : { env: run.env, role: "run", key: run.id };
    // Every other object's identity is JSON on its format row.
    const format = storage.sql.exec(`SELECT * FROM _rm_meta WHERE key = 'format_version'`).toArray()[0]?.object;
    if (format === undefined || format === null) return {};
    const o = JSON.parse(String(format)) as { env?: string; role?: string; key?: string };
    return o.env === undefined ? {} : { env: o.env, role: o.role, key: o.key };
  } catch {
    return {};
  }
}

/** Read and keep an object's identity once it has one, uncounted. */
function learnIdentity(obj: string, storage: DurableObjectStorage): void {
  const known = meter.objects.get(obj);
  if (known?.role !== undefined) return;
  meter.paused = true;
  try {
    const ident = identityOf(storage);
    if (ident.role !== undefined) meter.objects.set(obj, { obj, ...ident });
  } catch {
    // Storage deleted or unreadable: identity stays unknown.
  } finally {
    meter.paused = false;
  }
}

function instrument(ctx: DurableObjectState): void {
  const obj = ctx.id.toString();
  const storage = ctx.storage as unknown as Record<string, unknown>;
  const sql = ctx.storage.sql as unknown as Record<string, unknown>;
  const exec = (sql.exec as (...a: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>).bind(sql);
  const context = () => als.getStore();
  Object.defineProperty(sql, "exec", {
    configurable: true,
    value: (query: string, ...bindings: unknown[]) => {
      if (meter.paused) return exec(query, ...bindings);
      const c = classifySql(query);
      if (c.kind === "DDL" && meter.ddlRewrite) query = meter.ddlRewrite(query);
      // Creating an object starts with `_rm_meta` and ends with the version
      // write; everything
      // between is schema creation. A lazy table created later is DDL, which
      // counts as schema on its own.
      if (c.kind === "DDL" && c.ddl === "table" && c.table === "_rm_meta") {
        meter.schemaOpen.add(obj);
      }
      // `metaSet` and `DELETE ... WHERE key = ?` bind the key first; a key
      // written as a literal is read from the text.
      const metaKey =
        c.table !== "_rm_meta" || (c.kind !== "INSERT" && c.kind !== "DELETE")
          ? undefined
          : /VALUES \(\?|key = \?/i.test(query) && typeof bindings[0] === "string"
            ? (bindings[0] as string)
            : (/'(\w+)'/.exec(query)?.[1] ?? undefined);
      const schema = meter.schemaOpen.has(obj) || c.kind === "DDL";
      const cursor = exec(query, ...bindings);
      const ec = context();
      meter.record({
        obj,
        entry: ec?.obj === obj ? ec.entry : "(outside)",
        entryId: ec?.obj === obj ? ec.entryId : 0,
        label: ec?.obj === obj ? ec.label : undefined,
        mark: ec?.obj === obj ? ec.mark : undefined,
        schema,
        kind: c.kind,
        table: c.table,
        ddl: c.ddl,
        metaKey,
        sql: query,
        bindings,
        cursor,
      });
      if (metaKey === "format_version") meter.schemaOpen.delete(obj);
      return cursor;
    },
  });
  instrumentKv(ctx, obj, context);
  instrumentAsyncKv(ctx, obj, context);
  const origGetAlarm = (storage.getAlarm as (...a: unknown[]) => Promise<number | null>).bind(storage);
  Object.defineProperty(storage, "getAlarm", {
    configurable: true,
    value: (...args: unknown[]) => {
      if (meter.simPhysics?.alarmFloorMs && meter.logicalAlarm.has(obj)) {
        return Promise.resolve(meter.logicalAlarm.get(obj)!);
      }
      return origGetAlarm(...args);
    },
  });
  for (const op of ["setAlarm", "deleteAlarm", "deleteAll"] as const) {
    const fn = (storage[op] as (...a: unknown[]) => Promise<unknown>).bind(storage);
    Object.defineProperty(storage, op, {
      configurable: true,
      value: (...args: unknown[]) => {
        const ec = context();
        let dropped: number | undefined;
        if (op === "deleteAll") {
          meter.paused = true;
          try {
            dropped = countStoredRows(ctx.storage.sql) + [...ctx.storage.kv.list()].length;
          } finally {
            meter.paused = false;
          }
        }
        const alarmAt = op === "setAlarm" ? Number(args[0] instanceof Date ? args[0].getTime() : args[0]) : undefined;
        meter.record({
          obj,
          entry: ec?.obj === obj ? ec.entry : "(outside)",
          entryId: ec?.obj === obj ? ec.entryId : 0,
          label: ec?.obj === obj ? ec.label : undefined,
          mark: ec?.obj === obj ? ec.mark : undefined,
          schema: false,
          kind: op,
          table: op === "deleteAll" ? "(storage)" : "(alarm)",
          sql: op,
          dropped,
          alarmAt,
        });
        const floor = meter.simPhysics?.alarmFloorMs;
        if (floor && op === "setAlarm" && alarmAt !== undefined) {
          meter.logicalAlarm.set(obj, alarmAt);
          return fn(Math.max(alarmAt, Date.now() + floor));
        }
        if (op === "deleteAlarm" || op === "deleteAll") {
          meter.logicalAlarm.delete(obj);
        }
        return fn(...args);
      },
    });
  }
}

/**
 * Count the asynchronous `put` and `delete` (see the header): a row per key.
 * Reads are not counted, as no billed scenario makes one on a path it counts.
 */
function instrumentAsyncKv(ctx: DurableObjectState, obj: string, context: () => EntryContext | undefined): void {
  const storage = ctx.storage as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const op of ["put", "delete"] as const) {
    const fn = storage[op]!.bind(storage);
    Object.defineProperty(storage, op, {
      configurable: true,
      value: (...args: unknown[]) => {
        if (!meter.paused) {
          const keys =
            typeof args[0] === "string"
              ? [args[0]]
              : Array.isArray(args[0])
                ? (args[0] as string[])
                : Object.keys(args[0] as Record<string, unknown>);
          const ec = context();
          for (const key of keys) {
            meter.record({
              obj,
              entry: ec?.obj === obj ? ec.entry : "(outside)",
              entryId: ec?.obj === obj ? ec.entryId : 0,
              label: ec?.obj === obj ? ec.label : undefined,
              mark: ec?.obj === obj ? ec.mark : undefined,
              schema: false,
              kind: op,
              table: "(kv)",
              sql: `async ${op} ${key}`,
              kv: { written: 1, read: 0 },
            });
          }
        }
        return fn(...args);
      },
    });
  }
}

/** Count the object's key-value operations (see the header). */
function instrumentKv(ctx: DurableObjectState, obj: string, context: () => EntryContext | undefined): void {
  const real = ctx.storage.kv;
  const record = (kind: StatementKind, key: string, kv: { written: number; read: number }, extra: Partial<MeterEvent> = {}) => {
    if (meter.paused) return;
    const ec = context();
    const { table, metaKey } = kvTable(key);
    meter.record({
      obj,
      entry: ec?.obj === obj ? ec.entry : "(outside)",
      entryId: ec?.obj === obj ? ec.entryId : 0,
      label: ec?.obj === obj ? ec.label : undefined,
      mark: ec?.obj === obj ? ec.mark : undefined,
      schema: false,
      kind,
      table,
      metaKey,
      sql: `${kind} ${key}`,
      kv,
      ...extra,
    });
  };
  const wrapped: SyncKvStorage = {
    get<T>(key: string): T | undefined {
      const value = real.get<T>(key);
      record("get", key, { written: 0, read: value === undefined ? 0 : 1 });
      return value;
    },
    list<T>(options?: SyncKvListOptions): Iterable<[string, T]> {
      const counted = { written: 0, read: 0 };
      record("list", options?.prefix ?? "", counted);
      const entries = real.list<T>(options);
      return (function* () {
        for (const entry of entries) {
          counted.read++;
          yield entry;
        }
      })();
    },
    put<T>(key: string, value: T): void {
      let before: Record<string, unknown> | undefined;
      if (key === "run") {
        meter.paused = true;
        try {
          before = real.get<Record<string, unknown>>(key);
        } finally {
          meter.paused = false;
        }
      }
      real.put(key, value);
      record("put", key, { written: 1, read: 0 }, key === "run" ? { before, after: structuredClone(value) as Record<string, unknown> } : {});
    },
    delete(key: string): boolean {
      const existed = real.delete(key);
      record("delete", key, { written: existed ? 1 : 0, read: 0 });
      return existed;
    },
  };
  Object.defineProperty(ctx.storage, "kv", { configurable: true, value: wrapped });
}
