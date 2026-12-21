/**
 * The reads a queue shard makes on the indexes that hold the default lane's
 * items stay bounded as the shard fills, counted with the write meter.
 *
 * An item with no concurrency key is in one index per state: waiting in
 * `queue_item_lane`, executing in `queue_item_lease`. The questions that
 * `queue_item_due` and `queue_item_executing` answered for it before (is
 * anything due, when to wake, where a new arrival goes among ties) are seeks
 * on those two now, and how many of the lane execute is counted once by the
 * shard's instance and kept; each test here holds one of them to the same
 * rows behind 100 items as behind 3,000, or at a limit of 5,000. The
 * shard's depth count reads every waiting and executing item on purpose, at
 * its own pace (see `#paced` in `runmill.ts`), so its two statements and
 * the depth row it writes are left out. The default lane's count is taken
 * again once it has stood for a while, a second for a full lane (see
 * `#defaultLaneExecuting`), so how often it runs in a window depends on how
 * long the window took: its rows are held apart and compared per count.
 *
 * What an enqueue reads also depends on the items at its score (see
 * `nextSeq`), so the measured enqueues never share a millisecond with each
 * other or with a filled item: a tie there came and went with how fast the
 * machine was (issue #24).
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { queueDOName, type RunId } from "../src/index";
import { nextSeq } from "../src/do/queue-shape";
import { meter } from "./meter";

const ns = () => env.RUNMILL_METER;
let uniq = 0;
const prefix = Math.random().toString(36).slice(2, 7);

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
  configureQueue(args: unknown): Promise<void>;
  finish(runId: RunId, status: "completed" | "failed" | "canceled"): Promise<void>;
}

const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at, seq)
  VALUES (?, 'simple', 'null', ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * The depth sample's counts, which read the backlog on purpose, and its row,
 * which it writes when a count it took doubles what the row holds: on the
 * time its paced counts were taken, not on the backlog.
 */
const DEPTH_COUNT =
  /^SELECT COUNT\(\*\) AS n FROM queue_item INDEXED BY queue_item_(lane|lease) WHERE state = '(pending|executing)'$|^INSERT INTO queue_depth /;

interface Fill {
  /** run id, score, state, started, concurrency key, dispatch_ack, leased_at */
  rows: Array<[string, number, string, number, string | null, number, number | null]>;
}

/**
 * A shard of queue `queue` holding `fill`'s items, written straight into
 * storage, uncounted, after one enqueue made the shard and ran its first lane
 * check. Returns the stub and the shard's object id.
 */
async function shard(queue: string, concurrency: number, fill: Fill) {
  const e = `qr${prefix}${++uniq}`;
  const name = queueDOName(e, queue);
  const id = ns().idFromName(name);
  const q = ns().get(id) as unknown as QueueStub;
  await q.configureQueue({ env: e, queue, config: { concurrency } });
  // Keyed, so this first dispatch runs the shard's first lane check, which
  // reads keyed lanes only, and the next is minutes away; two days out, so
  // it is never among the items a test reads at one score.
  await q.enqueue({
    env: e, queue, taskId: "simple", payload: superjson.stringify({ n: 0 }), delay: 2 * 86_400_000, concurrencyKey: "warm",
  });
  meter.paused = true;
  try {
    await runInDurableObject(ns().get(id), async (_i, state) => {
      const now = Date.now();
      state.storage.transactionSync(() => {
        let seq = 1;
        for (const [runId, score, st, started, key, ack, leased] of fill.rows) {
          state.storage.sql.exec(ITEM, runId, score, st, started, now, key, ack, leased, seq++);
        }
      });
    });
  } finally {
    meter.paused = false;
  }
  return { e, q, obj: id.toString(), name };
}

/** The default lane's executing count (`countDefaultExecuting`). */
const DEFAULT_COUNT =
  /^SELECT COUNT\(\*\) AS n FROM queue_item INDEXED BY queue_item_lease WHERE .* AND \(concurrency_key IS NULL\) = 1$/;

interface Reads {
  /** Rows read, the depth counts and the default lane's counts left out. */
  read: number;
  by: Record<string, number>;
  /** Rows each default lane count read, one entry a count. */
  counts: number[];
}

/** Rows `obj` read in the events since `from`, the depth counts left out. */
function readsSince(obj: string, from: number): Reads {
  const by: Record<string, number> = {};
  const counts: number[] = [];
  let read = 0;
  for (const ev of meter.events.slice(from)) {
    if (ev.obj !== obj || !ev.cursor) continue;
    const text = ev.sql.replace(/\s+/g, " ").trim();
    if (DEPTH_COUNT.test(text)) continue;
    if (DEFAULT_COUNT.test(text)) {
      counts.push(ev.cursor.rowsRead);
      continue;
    }
    read += ev.cursor.rowsRead;
    by[text.slice(0, 90)] = (by[text.slice(0, 90)] ?? 0) + ev.cursor.rowsRead;
  }
  return { read, by, counts };
}

/** Wait until the clock has moved past `t`, so the next call starts in a later millisecond. */
async function past(t: number): Promise<void> {
  while (Date.now() <= t) await new Promise((r) => setTimeout(r, 1));
}

/**
 * Rows read by each of `n` enqueues after the shard is filled, on average.
 * Each enqueue starts in a later millisecond than the one before, so no two
 * arrive at one score.
 */
async function perEnqueue(
  s: Awaited<ReturnType<typeof shard>>,
  queue: string,
  item: Record<string, unknown>,
  n = 4
): Promise<Reads> {
  const from = meter.events.length;
  for (let i = 0; i < n; i++) {
    await s.q.enqueue({ env: s.e, queue, taskId: "simple", payload: superjson.stringify({ n: i }), ...item });
    await past(Date.now());
  }
  const r = readsSince(s.obj, from);
  return { ...r, read: r.read / n };
}

/** Every default lane count in `r` read the lane's `limit` executing items, and there was one. */
function expectCountsRead(r: Reads, limit: number): void {
  expect(r.counts.length, JSON.stringify(r)).toBeGreaterThanOrEqual(1);
  expect(r.counts, JSON.stringify(r)).toEqual(r.counts.map(() => limit));
}

const sizes = [100, 3_000] as const;

describe("queue shard reads on the default lane's indexes", () => {
  it("an enqueue reads the same rows behind 100 delayed items as behind 3,000", async () => {
    // Is anything due, when to wake, and the arrival order among ties: the
    // default lane's part of `queue_item_lane`.
    // The items fall due a minute before the enqueues do, one a millisecond,
    // so the enqueues land behind all of them and at no item's score. Due
    // just after the fill was made, as they were, the enqueues tied with an
    // item of the 3,000 (three seconds of them) but not of the 100 (a tenth
    // of a second) whenever making the shard took longer than that.
    const cost: number[] = [];
    for (const size of sizes) {
      const last = Date.now() + 86_400_000 - 60_000;
      const s = await shard("reads-delayed", 10, {
        rows: Array.from({ length: size }, (_, i) => [`run_d${i}`, last - size + i, "pending", 0, null, 0, null]),
      });
      const r = await perEnqueue(s, "reads-delayed", { delay: 86_400_000 });
      cost.push(r.read);
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(60);
    }
    expect(cost[1], JSON.stringify(cost)).toBe(cost[0]);
  });

  it("an enqueue behind a full default lane reads the same rows behind 100 waiting as behind 3,000", async () => {
    // Admission takes the lane's executing count from the instance, counted
    // once through `queue_item_lease`.
    const limit = 5;
    const cost: number[] = [];
    for (const size of sizes) {
      const now = Date.now();
      const s = await shard("reads-full", limit, {
        rows: [
          ...Array.from({ length: limit }, (_, i): Fill["rows"][number] => [`run_x${i}`, now, "executing", 1, null, 1, now + 86_400_000]),
          ...Array.from({ length: size }, (_, i): Fill["rows"][number] => [`run_w${i}`, now - size + i, "pending", 0, null, 0, null]),
        ],
      });
      const r = await perEnqueue(s, "reads-full", {});
      expectCountsRead(r, limit);
      cost.push(r.read);
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(60);
    }
    expect(cost[1], JSON.stringify(cost)).toBe(cost[0]);
  });

  it("the default lane's count reads its own executing items, not every keyed one", async () => {
    // The lease index leads with whether an item has a key, so counting the
    // default lane skips however many keyed items execute beside it, and the
    // lease checks seek either half.
    const limit = 5;
    const cost: number[] = [];
    for (const size of sizes) {
      const now = Date.now();
      const s = await shard("reads-mixed", limit, {
        rows: [
          ...Array.from({ length: limit }, (_, i): Fill["rows"][number] => [`run_x${i}`, now, "executing", 1, null, 1, now + 86_400_000]),
          ...Array.from({ length: size }, (_, i): Fill["rows"][number] => [`run_k${i}`, now, "executing", 1, `k${i}`, 1, now + 86_400_000]),
          [`run_w0`, now - 1, "pending", 0, null, 0, null],
        ],
      });
      const r = await perEnqueue(s, "reads-mixed", {});
      // The count reads the default lane's five, not the keyed thousands.
      expectCountsRead(r, limit);
      cost.push(r.read);
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(60);
    }
    expect(cost[1], JSON.stringify(cost)).toBe(cost[0]);
  });

  it("a finish that frees a slot in a full default lane reads the same rows behind 100 waiting as behind 3,000", async () => {
    const limit = 5;
    const cost: number[] = [];
    for (const size of sizes) {
      const now = Date.now();
      const s = await shard("reads-finish", limit, {
        rows: [
          ...Array.from({ length: limit }, (_, i): Fill["rows"][number] => [`run_x${i}`, now, "executing", 1, null, 1, now + 86_400_000]),
          ...Array.from({ length: size }, (_, i): Fill["rows"][number] => [`run_w${i}`, now - size + i, "pending", 0, null, 0, null]),
        ],
      });
      const from = meter.events.length;
      await s.q.finish("run_x0" as RunId, "completed");
      // Only the finish call itself: the run it admits reports back later.
      const finishEntry = meter.events.slice(from).find((ev) => ev.obj === s.obj && ev.entry === "finish")?.entryId;
      const events = meter.events.slice(from).filter((ev) => ev.entryId === finishEntry);
      const read = events.reduce((n, ev) => n + (ev.cursor && !DEPTH_COUNT.test(ev.sql.replace(/\s+/g, " ").trim()) ? ev.cursor.rowsRead : 0), 0);
      const admitted = events.filter((ev) => ev.kind === "UPDATE" && /SET state = 'executing'/.test(ev.sql)).length;
      expect(admitted).toBe(1);
      cost.push(read);
      expect(read).toBeLessThanOrEqual(80);
    }
    expect(cost[1]).toBe(cost[0]);
  });

  it("an enqueue and a finish at a limit of 5,000 with 5,000 executing read a few dozen rows after the first count", { timeout: 60_000 }, async () => {
    // The instance counts the default lane's executing items once and keeps
    // the count from then on (see `#defaultExecuting`), so a dispatch with a
    // due head reads no executing item at all, however many the limit lets
    // run.
    const limit = 5_000;
    const now = Date.now();
    const s = await shard("reads-wide", limit, {
      rows: [
        ...Array.from({ length: limit }, (_, i): Fill["rows"][number] => [`run_x${i}`, now, "executing", 1, null, 1, now + 86_400_000]),
        ...Array.from({ length: 20 }, (_, i): Fill["rows"][number] => [`run_w${i}`, now - 20 + i, "pending", 0, null, 0, null]),
      ],
    });
    // The first enqueue takes the count: a row per executing item.
    const first = await perEnqueue(s, "reads-wide", {}, 1);
    expect(first.counts).toEqual([limit]);
    const later = await perEnqueue(s, "reads-wide", {});
    expect(later.counts).toEqual([]);
    expect(later.read, JSON.stringify(later.by)).toBeLessThanOrEqual(60);
    const admittedBy = (from: number) =>
      meter.events.slice(from).filter((ev) => ev.obj === s.obj && ev.kind === "UPDATE" && /SET state = 'executing'/.test(ev.sql)).length;
    const from = meter.events.length;
    await s.q.finish("run_x0" as RunId, "completed");
    const finishEntry = meter.events.slice(from).find((ev) => ev.obj === s.obj && ev.entry === "finish")?.entryId;
    const events = meter.events.slice(from).filter((ev) => ev.entryId === finishEntry);
    const read = events.reduce((n, ev) => n + (ev.cursor && !DEPTH_COUNT.test(ev.sql.replace(/\s+/g, " ").trim()) ? ev.cursor.rowsRead : 0), 0);
    // The freed slot goes to the head of the line, and only it.
    expect(admittedBy(from)).toBe(1);
    expect(read).toBeLessThanOrEqual(80);
    // The lane is full again: the next enqueue admits nothing.
    const again = meter.events.length;
    await perEnqueue(s, "reads-wide", {}, 1);
    expect(admittedBy(again)).toBe(0);
  });

  it("an arrival among 3,000 waiting items at its score reads one entry to find its place", async () => {
    // `nextSeq` finds the newest never-dispatched item at the score at the
    // end of the score's entries in the default lane, and in `queue_item_due`
    // for the keyed lanes.
    const cost: number[] = [];
    for (const size of sizes) {
      const score = Date.now() + 86_400_000;
      const s = await shard("reads-ties", 10, {
        rows: [
          ...Array.from({ length: size }, (_, i): Fill["rows"][number] => [`run_t${i}`, score, "pending", 0, null, 0, null]),
          ...Array.from({ length: size }, (_, i): Fill["rows"][number] => [`run_u${i}`, score, "pending", 0, `k${i % 7}`, 0, null]),
        ],
      });
      const from = meter.events.length;
      const seq = await runInDurableObject(ns().get(ns().idFromName(s.name)), async (_i, state) =>
        nextSeq(state.storage.sql, 0, score, 0)
      );
      // Above the newest tie, which the fill numbered last.
      expect(seq).toBe(2 * size + 1);
      const read = readsSince(s.obj, from).read;
      cost.push(read);
      expect(read).toBeLessThanOrEqual(4);
    }
    expect(cost[1]).toBe(cost[0]);
  });
});

describe("the lane check on a shard whose work is all on the default lane", () => {
  it("probes for keyed work once, not on every dispatch", async () => {
    const e = `qr${prefix}${++uniq}`;
    const queue = "reads-solo";
    const id = ns().idFromName(queueDOName(e, queue));
    const q = ns().get(id) as unknown as QueueStub;
    await q.configureQueue({ env: e, queue, config: { concurrency: 10 } });
    const from = meter.events.length;
    for (let i = 0; i < 10; i++) {
      await q.enqueue({ env: e, queue, taskId: "simple", payload: superjson.stringify({ n: i }), delay: 86_400_000 });
    }
    // The probe finds nothing keyed, and that stands until keyed work comes.
    const probes = meter.events
      .slice(from)
      .filter((ev) => ev.obj === id.toString() && /FROM queue_lane WHERE lane > ''/.test(ev.sql));
    expect(probes.length).toBe(1);
  });
});
