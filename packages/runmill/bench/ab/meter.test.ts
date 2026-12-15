import { describe, expect, test } from "bun:test";
import { meterObject, meterTarget, meterWorkerRequest, ObjectMeter, type MeterSink } from "./app/meter";

type Point = { indexes?: string[]; doubles?: number[] };
const sink = (): MeterSink & { points: Point[] } => {
  const points: Point[] = [];
  return { points, writeDataPoint: (p) => void points.push(p) };
};
/** Sum each double across points: [doRequests, rowsRead, rowsWritten, activeMs, workerRequests]. */
const totals = (points: Point[]): number[] =>
  points.reduce((acc, p) => acc.map((v, i) => v + (p.doubles?.[i] ?? 0)), [0, 0, 0, 0, 0]);

/** A cursor whose counters grow as it is consumed, like the runtime's. */
class FakeCursor {
  rowsRead = 0;
  rowsWritten = 0;
  constructor(
    private readonly reads: number,
    writes: number
  ) {
    this.rowsWritten = writes;
  }
  toArray(): unknown[] {
    this.rowsRead = this.reads;
    return [];
  }
}

function fakeCtx() {
  const kv = new Map<string, unknown>();
  const ctx = {
    id: { toString: () => "obj-1" },
    storage: {
      sql: { exec: (_q: string, reads = 0, writes = 0) => new FakeCursor(reads, writes) },
      kv: {
        get: (k: string) => kv.get(k),
        put: (k: string, v: unknown) => void kv.set(k, v),
        delete: (k: string) => kv.delete(k),
        list: () => kv.entries(),
      },
      put: async (_k: unknown, _v?: unknown) => {},
      delete: async (_k: unknown) => true,
    },
  };
  return ctx;
}

class Engine {
  constructor(
    readonly ctx: ReturnType<typeof fakeCtx>,
    readonly env: unknown
  ) {}
  async write(): Promise<void> {
    (this.ctx.storage.sql.exec as (q: string, r: number, w: number) => FakeCursor)("INSERT", 0, 3);
    this.ctx.storage.kv.put("run", { a: 1 });
    await Promise.resolve();
    this.helper();
  }
  /** Called by the object on itself: not a request. */
  helper(): void {
    (this.ctx.storage.sql.exec as (q: string, r: number, w: number) => FakeCursor)("SELECT", 5, 0).toArray();
    this.ctx.storage.kv.get("run");
    this.ctx.storage.kv.get("missing");
  }
  async alarm(): Promise<void> {
    await this.ctx.storage.put({ a: 1, b: 2 });
    this.ctx.storage.kv.delete("run");
    this.ctx.storage.kv.delete("never-there");
  }
  fails(): void {
    throw new Error("boom");
  }
}

const TAG = "runmill-ab-abcd1234-cand";

describe("the fixture's cost meter", () => {
  test("counts requests from outside, rows read and written, and key-value rows", async () => {
    const s = sink();
    const Metered = meterObject(Engine as never) as unknown as typeof Engine;
    const ctx = fakeCtx();
    const obj = new Metered(ctx, { AB_METER: s, RUNMILL_AB_METER_TAG: TAG });
    await obj.write();
    await obj.alarm();
    obj.helper(); // from outside this time: one more request
    const [requests, read, written] = totals(s.points);
    expect(requests).toBe(3);
    // write: 3 SQL + 1 kv put; alarm: 2 async puts + 1 kv delete of a present key
    expect(written).toBe(3 + 1 + 2 + 1);
    // helper twice: 5 SQL rows each, and a kv hit only the first time (the alarm deleted "run")
    expect(read).toBe(5 + 1 + 5);
    expect(s.points.every((p) => p.indexes?.[0] === TAG)).toBe(true);
  });

  test("a throwing entry is still counted and still throws", () => {
    const s = sink();
    const Metered = meterObject(Engine as never) as unknown as typeof Engine;
    const obj = new Metered(fakeCtx(), { AB_METER: s, RUNMILL_AB_METER_TAG: TAG });
    expect(() => obj.fails()).toThrow("boom");
    expect(totals(s.points)[0]).toBe(1);
  });

  test("without the binding the class is unmetered and unchanged", async () => {
    const Metered = meterObject(Engine as never) as unknown as typeof Engine;
    const ctx = fakeCtx();
    const exec = ctx.storage.sql.exec;
    const obj = new Metered(ctx, {});
    await obj.write();
    expect(ctx.storage.sql.exec).toBe(exec);
    expect(meterTarget({ AB_METER: sink() })).toBeUndefined();
  });

  test("a cursor consumed after its entry is counted at the next point, and only once", () => {
    const s = sink();
    let t = 0;
    const m = new ObjectMeter(s, TAG, () => t);
    const late = new FakeCursor(4, 1);
    m.enter();
    m.cursor(late);
    t = 10;
    m.leave();
    late.toArray(); // consumed later
    m.enter();
    t = 15;
    m.leave();
    m.enter();
    m.leave();
    const [requests, read, written, activeMs] = totals(s.points);
    expect([requests, read, written, activeMs]).toEqual([3, 4, 1, 15]);
  });

  test("active time counts overlapping entries once", () => {
    const s = sink();
    let t = 0;
    const m = new ObjectMeter(s, TAG, () => t);
    m.enter(); // t=0
    t = 5;
    m.enter();
    t = 8;
    m.leave();
    t = 20;
    m.leave();
    t = 100; // idle: not active
    m.enter();
    t = 101;
    m.leave();
    expect(totals(s.points)[3]).toBe(21);
  });

  test("a failing sink never breaks the engine", async () => {
    const Metered = meterObject(Engine as never) as unknown as typeof Engine;
    const broken: MeterSink = { writeDataPoint: () => { throw new Error("quota"); } };
    const obj = new Metered(fakeCtx(), { AB_METER: broken, RUNMILL_AB_METER_TAG: TAG });
    await expect(obj.write()).resolves.toBeUndefined();
  });

  test("waitUntil work is active time and its rows count when it settles, without a request", async () => {
    const s = sink();
    let t = 0;
    const m = new ObjectMeter(s, TAG, () => t);
    let finish!: () => void;
    const later = new Promise<void>((r) => (finish = r));
    m.enter(); // t=0
    m.hold(); // waitUntil(later) handed off inside the entry
    t = 2;
    m.leave();
    const work = new FakeCursor(0, 7);
    m.cursor(work);
    t = 30;
    finish();
    await later;
    m.release();
    expect(totals(s.points)).toEqual([1, 0, 7, 30, 0]);
  });

  test("ctx.waitUntil is wrapped so the meter sees the work", async () => {
    const s = sink();
    const handed: Promise<unknown>[] = [];
    class WithWaitUntil extends Engine {
      kick(): void {
        (this.ctx as unknown as { waitUntil: (p: Promise<unknown>) => void }).waitUntil(
          (async () => {
            await Promise.resolve();
            (this.ctx.storage.sql.exec as (q: string, r: number, w: number) => FakeCursor)("UPDATE", 0, 4);
          })()
        );
      }
    }
    const ctx = Object.assign(fakeCtx(), { waitUntil: (p: Promise<unknown>) => void handed.push(p) });
    const Metered = meterObject(WithWaitUntil as never) as unknown as typeof WithWaitUntil;
    const obj = new Metered(ctx as never, { AB_METER: s, RUNMILL_AB_METER_TAG: TAG });
    obj.kick();
    await Promise.all(handed);
    await new Promise((r) => setTimeout(r, 0));
    const [requests, , written] = totals(s.points);
    expect(handed.length).toBe(1);
    expect([requests, written]).toEqual([1, 4]);
  });

  test("a point that fails to write keeps its counts for the next one", () => {
    let fail = true;
    const points: Point[] = [];
    const flaky: MeterSink = { writeDataPoint: (p) => { if (fail) throw new Error("limit"); points.push(p); } };
    const m = new ObjectMeter(flaky, TAG, () => 0);
    m.enter();
    m.kv(0, 3);
    m.leave(); // write fails
    fail = false;
    m.enter();
    m.leave();
    expect(totals(points)).toEqual([2, 0, 3, 0, 0]);
  });

  test("a Worker request is one point with workerRequests = 1", () => {
    const s = sink();
    meterWorkerRequest({ AB_METER: s, RUNMILL_AB_METER_TAG: TAG });
    meterWorkerRequest({});
    expect(totals(s.points)).toEqual([0, 0, 0, 0, 1]);
  });
});
