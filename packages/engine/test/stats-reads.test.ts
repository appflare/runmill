/**
 * What a queue shard's `stats` reads, counted with the write meter. A
 * dashboard polls it on every shard, so no call may read the backlog every
 * time: each figure, `lanes` with the counts, is paced as the depth sample's
 * counts are (a figure of n is at most n ms old), and `lanes` is a seek or
 * two per lane up to `LANES_COUNTED`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { queueDOName, type QueueStats } from "../src/index";
import { LANES_COUNTED } from "../src/do/admission";
import { meter } from "./meter";

const ns = () => env.RUNMILL_METER;
let uniq = 0;
const prefix = Math.random().toString(36).slice(2, 7);

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<unknown>;
  configureQueue(args: unknown): Promise<void>;
  stats(): Promise<QueueStats>;
  destroySelf(): Promise<{ destroyed: boolean }>;
}

const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at, seq, resume_at)
  VALUES (?, 'simple', 'null', ?, ?, ?, ?, ?, 1, ?, ?, ?)`;

/** [state, concurrency key] per item. */
type Fill = Array<[string, string | null]>;

/** A shard of a queue holding `fill`, written straight into storage, uncounted, after one enqueue made it. */
async function shard(fill: Fill) {
  const e = `sr${prefix}${++uniq}`;
  const queue = "stats-reads";
  const name = queueDOName(e, queue);
  const id = ns().idFromName(name);
  const q = ns().get(id) as unknown as QueueStub;
  await q.configureQueue({ env: e, queue, config: { concurrency: 1_000_000 } });
  await q.enqueue({ env: e, queue, taskId: "simple", payload: superjson.stringify({ n: 0 }), delay: 86_400_000 });
  meter.paused = true;
  try {
    await runInDurableObject(ns().get(id), async (_i, state) => {
      const now = Date.now();
      // Waiting items are all due; executing ones hold a lease a day long;
      // parked ones wake in a day.
      state.storage.transactionSync(() => {
        let seq = 1;
        for (const [st, key] of fill) {
          const n = seq++;
          state.storage.sql.exec(
            ITEM,
            `run_${n}`,
            now - 1_000,
            st,
            st === "pending" ? 0 : 1,
            now,
            key,
            st === "executing" ? now + 86_400_000 : null,
            n,
            st === "parked" ? now + 86_400_000 : null
          );
        }
      });
    });
  } finally {
    meter.paused = false;
  }
  return { q, obj: id.toString(), e, queue };
}

/** One `stats` call: its result and the rows it read. */
async function statsCall(s: Awaited<ReturnType<typeof shard>>) {
  const from = meter.events.length;
  const stats = await s.q.stats();
  const by: Record<string, number> = {};
  let read = 0;
  for (const ev of meter.events.slice(from)) {
    if (ev.obj !== s.obj || !ev.cursor) continue;
    read += ev.cursor.rowsRead;
    const text = ev.sql.replace(/\s+/g, " ").trim().slice(0, 80);
    by[text] = (by[text] ?? 0) + ev.cursor.rowsRead;
  }
  return { stats, read, by };
}

const range = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));

describe("a queue shard's stats", () => {
  it("reads the backlog at most once per pace, the same rows at 3,000 waiting as at 30,000", { timeout: 120_000 }, async () => {
    const later: number[] = [];
    for (const size of [3_000, 30_000]) {
      const s = await shard([
        // Half the backlog on the default lane, half over twenty keys.
        ...range(size / 2, (): Fill[number] => ["pending", null]),
        ...range(size / 2, (i): Fill[number] => ["pending", `k${i % 20}`]),
        ...range(1_000, (): Fill[number] => ["executing", null]),
        // Runs parked under ten keys of their own: a parked item belongs
        // to no lane, so these add none.
        ...range(2_000, (i): Fill[number] => ["parked", `p${i % 10}`]),
      ]);
      // The first call counts, as the depth sample's first count does.
      const first = await statsCall(s);
      expect(first.stats).toMatchObject({ pending: size + 1, executing: 1_000, parked: 2_000, duePending: size, lanes: 21 });
      // The next, inside the pace of every count but `lanes` (21 lanes, 21
      // ms), reads no item; at most it walks the lanes again.
      const next = await statsCall(s);
      expect(next.stats).toMatchObject({ pending: size + 1, executing: 1_000, parked: 2_000, duePending: size, lanes: 21 });
      expect(next.read, JSON.stringify(next.by)).toBeLessThanOrEqual(100);
      later.push(next.read);
    }
    // Printed for the record of what a call reads.
    console.log(`rows a second stats call read, at 3,000 and 30,000 waiting: ${JSON.stringify(later)}`);
  });

  it("counts lanes a seek or two each, as far as its ceiling, and not again inside the pace", { timeout: 60_000 }, async () => {
    const s = await shard(range(LANES_COUNTED + 500, (i): Fill[number] => ["pending", `k${i}`]));
    const first = await statsCall(s);
    expect(first.stats.lanes).toBe(LANES_COUNTED);
    // A few rows per lane walked, not one per item.
    const walked = Object.entries(first.by)
      .filter(([sql]) => sql.startsWith("WITH RECURSIVE walk"))
      .reduce((n, [, rows]) => n + rows, 0);
    expect(walked, JSON.stringify(first.by)).toBeGreaterThan(0);
    expect(walked, JSON.stringify(first.by)).toBeLessThanOrEqual(4 * LANES_COUNTED);
    // A count of 1,000 lanes stands for a second.
    const next = await statsCall(s);
    expect(next.stats.lanes).toBe(LANES_COUNTED);
    expect(next.read, JSON.stringify(next.by)).toBeLessThanOrEqual(20);
    console.log(`rows a stats call read at ${LANES_COUNTED + 500} lanes: first ${first.read}, then ${next.read}`);
  });

  it("paces a small count as it does a large one: a count of n is at most n ms old", { timeout: 60_000 }, async () => {
    const s = await shard([
      ...range(300, (): Fill[number] => ["executing", null]),
      ...range(600, (i): Fill[number] => ["parked", `p${i % 10}`]),
    ]);
    const first = await statsCall(s);
    expect(first.stats).toMatchObject({ executing: 300, parked: 600, lanes: 1 });
    // Counted every call, the two would read 900 rows again. Inside 300
    // ms neither is; a slower second call may count the executing again.
    const next = await statsCall(s);
    expect(next.stats).toMatchObject({ executing: 300, parked: 600, lanes: 1 });
    expect(next.read, JSON.stringify(next.by)).toBeLessThanOrEqual(400);
  });

  it("forgets its counts when its storage is cleared", { timeout: 60_000 }, async () => {
    const s = await shard(range(2_000, (i): Fill[number] => ["parked", `p${i % 10}`]));
    expect((await s.q.stats()).parked).toBe(2_000);
    expect(await s.q.destroySelf()).toEqual({ destroyed: true });
    await s.q.configureQueue({ env: s.e, queue: s.queue, config: { concurrency: 1 } });
    await s.q.enqueue({ env: s.e, queue: s.queue, taskId: "simple", payload: superjson.stringify({ n: 0 }), delay: 86_400_000 });
    // Inside the 2-second pace of the count of 2,000 parked runs, which
    // went with the storage.
    expect(await s.q.stats()).toMatchObject({ pending: 1, executing: 0, parked: 0, duePending: 0, lanes: 1 });
  });
});
