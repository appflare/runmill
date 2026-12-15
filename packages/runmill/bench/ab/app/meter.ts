/**
 * Deployed cost meter for the A/B fixture.
 *
 * Cloudflare's GraphQL Durable Object analytics cannot price an A/B run: a
 * deleted namespace's rows are dropped, and on this account the datasets
 * have also gone days without new rows. So each side meters itself and
 * writes what it counted to Workers Analytics Engine, which is account-level
 * and outlives the Worker. The tool sums it after teardown (`../cost.ts`).
 *
 * What is counted, per object, the way `packages/engine/test/meter.ts`
 * (Layer 1) counts it, so the two layers can be compared:
 * - rows read and written: every `ctx.storage.sql.exec` cursor's own
 *   `rowsRead` / `rowsWritten`, which matched billing analytics exactly on a
 *   deployed build. Counters grow as a cursor is consumed, so a cursor is
 *   read at the end of the entry that made it and once more at the next;
 *   the engine consumes its cursors at once, so later growth is not expected.
 * - key-value storage, which has no cursor: `kv.put` a row written, `kv.delete`
 *   of a present key a row written, `kv.get` that finds its key a row read,
 *   `kv.list` a row read per key yielded; the asynchronous `put` / `delete`
 *   a row written per key.
 * - Durable Object requests: every entry from outside (an RPC method, `fetch`,
 *   or the alarm), told from the object's calls to itself by an
 *   `AsyncLocalStorage` context, as Layer 1 does.
 * - work an entry hands to `ctx.waitUntil`: its rows, and its time as active
 *   time, are counted when it settles (it is not a request).
 * - active time: wall time while at least one entry or `waitUntil` is in
 *   flight. Billed duration is not exactly this (timers can pin an object), so
 *   the report calls it approximate and draws no verdict from it; it was
 *   about 2% of a run's cost when measured by hand.
 * - Worker requests: one per `fetch` to the Worker (`meterWorkerRequest`).
 *
 * Not counted: `setAlarm` (Cloudflare billed no row for one on 13 December
 * 2026) and `deleteAll`, which the fixture's 14-day retention never reaches
 * within a run.
 *
 * One data point per entry, the deltas since the object's last point:
 * index1 the tag (the Worker's name, so a run's sides never mix), doubles in
 * `METER_FIELDS` order. A point that fails to write keeps its deltas for the
 * next one. Metering never throws into the engine.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The Analytics Engine dataset the fixture writes and the tool reads. */
export const METER_DATASET = "runmill_ab_meter";

/** Doubles of a data point, in order. `../cost.ts` reads them by position. */
export const METER_FIELDS = ["doRequests", "rowsRead", "rowsWritten", "activeMs", "workerRequests"] as const;

export interface MeterSink {
  writeDataPoint(point: { indexes?: string[]; doubles?: number[] }): void;
}

interface CursorLike {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** One object's counters and the deltas it has not written yet. */
export class ObjectMeter {
  private current: CursorLike[] = [];
  private previous: CursorLike[] = [];
  private readonly reported = new WeakMap<CursorLike, { read: number; written: number }>();
  private requests = 0;
  private kvRead = 0;
  private kvWritten = 0;
  private inflight = 0;
  private activeSince = 0;
  private activeMs = 0;

  constructor(
    private readonly sink: MeterSink,
    private readonly tag: string,
    private readonly now: () => number = Date.now
  ) {}

  cursor(c: CursorLike): void {
    this.current.push(c);
  }

  kv(read: number, written: number): void {
    this.kvRead += read;
    this.kvWritten += written;
  }

  /** An entry from outside: a request, and active until `leave`. */
  enter(): void {
    this.requests += 1;
    this.hold();
  }

  leave(): void {
    this.release();
  }

  /** Active, but not a request (`waitUntil` work). */
  hold(): void {
    this.accrue();
    this.inflight += 1;
  }

  release(): void {
    this.accrue();
    this.inflight = Math.max(0, this.inflight - 1);
    this.flush();
  }

  /** Add the active time since the last accrual while anything is in flight. */
  private accrue(): void {
    const t = this.now();
    if (this.inflight > 0) this.activeMs += Math.max(0, t - this.activeSince);
    this.activeSince = t;
  }

  /** Write one data point with everything counted since the last one. */
  flush(): void {
    // Cursor growth is folded into the pending counters first, so a failed
    // write keeps it for the next point.
    for (const c of [...this.previous, ...this.current]) {
      const last = this.reported.get(c) ?? { read: 0, written: 0 };
      const read = c.rowsRead;
      const written = c.rowsWritten;
      this.kvRead += read - last.read;
      this.kvWritten += written - last.written;
      this.reported.set(c, { read, written });
    }
    this.previous = this.current;
    this.current = [];
    const doubles = [this.requests, this.kvRead, this.kvWritten, this.activeMs, 0];
    if (doubles.every((d) => d === 0)) return;
    if (!write(this.sink, this.tag, doubles)) return;
    this.requests = 0;
    this.kvRead = 0;
    this.kvWritten = 0;
    this.activeMs = 0;
  }
}

/** True when the point was handed to the sink. */
function write(sink: MeterSink, tag: string, doubles: number[]): boolean {
  try {
    sink.writeDataPoint({ indexes: [tag], doubles });
    return true;
  } catch {
    // Never let the meter break the engine; the caller keeps the deltas.
    return false;
  }
}

/** Run a meter call; a metering bug must never surface in the engine. */
function safely(f: () => void): void {
  try {
    f();
  } catch {
    // ignored: see above
  }
}

/** The sink and tag from the fixture's env, or undefined when it is not metered. */
export function meterTarget(env: unknown): { sink: MeterSink; tag: string } | undefined {
  const e = env as Record<string, unknown> | undefined;
  const sink = e?.AB_METER as MeterSink | undefined;
  const tag = e?.RUNMILL_AB_METER_TAG;
  if (typeof sink?.writeDataPoint !== "function" || typeof tag !== "string" || tag === "") return undefined;
  return { sink, tag };
}

/** Count one Worker request. */
export function meterWorkerRequest(env: unknown): void {
  const t = meterTarget(env);
  if (t !== undefined) write(t.sink, t.tag, [0, 0, 0, 0, 1]);
}

interface EntryContext {
  self: object;
}
const als = new AsyncLocalStorage<EntryContext>();

/**
 * The engine's Durable Object class, metered. Without the meter binding (a
 * local `wrangler dev`) the class behaves exactly as `Base`.
 */
export function meterObject<T extends new (ctx: DurableObjectState, env: any) => object>(Base: T): T {
  const meters = new WeakMap<object, ObjectMeter>();
  const Metered = class extends (Base as new (ctx: DurableObjectState, env: unknown) => object) {
    constructor(ctx: DurableObjectState, env: unknown) {
      const t = meterTarget(env);
      const m = t === undefined ? undefined : new ObjectMeter(t.sink, t.tag);
      if (m !== undefined) instrumentStorage(ctx, m);
      super(ctx, env);
      if (m !== undefined) meters.set(this, m);
    }
  };
  for (const name of entryNames(Base)) {
    const orig = (Base.prototype as Record<string, unknown>)[name] as (...a: unknown[]) => unknown;
    Object.defineProperty(Metered.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: object, ...args: unknown[]) {
        const m = meters.get(this);
        if (m === undefined || als.getStore()?.self === this) return orig.apply(this, args);
        safely(() => m.enter());
        let result: unknown;
        try {
          result = als.run({ self: this }, () => orig.apply(this, args));
        } catch (err) {
          safely(() => m.leave());
          throw err;
        }
        if (result instanceof Promise) {
          return result.then(
            (v) => {
              safely(() => m.leave());
              return v;
            },
            (err) => {
              safely(() => m.leave());
              throw err;
            }
          );
        }
        safely(() => m.leave());
        return result;
      },
    });
  }
  return Metered as unknown as T;
}

/** Methods an object can be entered through: every function on the class's own prototype chain below the runtime's base. */
function entryNames(Base: abstract new (...a: any[]) => object): string[] {
  const names = new Set<string>();
  for (let p = Base.prototype as object | null; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    if ((p as { constructor?: { name?: string } }).constructor?.name === "DurableObject") break;
    for (const name of Object.getOwnPropertyNames(p)) {
      if (name === "constructor" || names.has(name)) continue;
      const desc = Object.getOwnPropertyDescriptor(p, name);
      if (desc !== undefined && typeof desc.value === "function") names.add(name);
    }
  }
  return [...names];
}

function instrumentStorage(ctx: DurableObjectState, m: ObjectMeter): void {
  const c = ctx as unknown as { waitUntil?: (p: Promise<unknown>) => void };
  if (typeof c.waitUntil === "function") {
    const waitUntil = c.waitUntil.bind(ctx);
    Object.defineProperty(ctx, "waitUntil", {
      configurable: true,
      value: (p: Promise<unknown>) => {
        safely(() => m.hold());
        const done = () => safely(() => m.release());
        Promise.resolve(p).then(done, done);
        return waitUntil(p);
      },
    });
  }
  const sql = ctx.storage.sql as unknown as Record<string, unknown>;
  const exec = (sql.exec as (...a: unknown[]) => CursorLike).bind(sql);
  Object.defineProperty(sql, "exec", {
    configurable: true,
    value: (...args: unknown[]) => {
      const cursor = exec(...args);
      safely(() => m.cursor(cursor));
      return cursor;
    },
  });

  const real = ctx.storage.kv;
  const kv: SyncKvStorage = {
    get<V>(key: string): V | undefined {
      const value = real.get<V>(key);
      if (value !== undefined) safely(() => m.kv(1, 0));
      return value;
    },
    list<V>(options?: SyncKvListOptions): Iterable<[string, V]> {
      const entries = real.list<V>(options);
      return (function* () {
        for (const entry of entries) {
          safely(() => m.kv(1, 0));
          yield entry;
        }
      })();
    },
    put<V>(key: string, value: V): void {
      real.put(key, value);
      safely(() => m.kv(0, 1));
    },
    delete(key: string): boolean {
      const existed = real.delete(key);
      if (existed) safely(() => m.kv(0, 1));
      return existed;
    },
  };
  Object.defineProperty(ctx.storage, "kv", { configurable: true, value: kv });

  const storage = ctx.storage as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const op of ["put", "delete"] as const) {
    const fn = storage[op]!.bind(storage);
    Object.defineProperty(storage, op, {
      configurable: true,
      value: (...args: unknown[]) => {
        safely(() => {
          const a = args[0];
          m.kv(0, typeof a === "string" ? 1 : Array.isArray(a) ? a.length : Object.keys(a as object).length);
        });
        return fn(...args);
      },
    });
  }
}
