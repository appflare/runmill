/**
 * The metrics plane aggregates inside each index shard and merges the slices
 * in the Worker: status counts per bucket are exact, per-task percentiles come
 * from a capped sample, and queue shards keep their own bounded depth buffer.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { meter } from "./meter";
import {
  type RunId,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  QUEUE_DEPTH_SAMPLE_MS,
  indexDOName,
  metricsBucketMs,
  newRunId,
  percentile,
  queryRunsMetrics,
  queueDOName,
  shardOf,
  type IndexRow,
  type MetricsRange,
  type QueueDepthSample,
  type QueueStats,
  type RunStatus,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface IndexStub {
  upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
  indexMetrics(args: { env: string; key: string; since: number; until: number; bucketMs: number }): Promise<{
    buckets: Array<{ bucket: number; status: RunStatus; count: number }>;
    tasks: Array<{ taskId: string; runs: number }>;
  }>;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    delay?: number;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
  depthSeries(args?: { since?: number; limit?: number }): Promise<QueueDepthSample[]>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `mx${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);

/**
 * Seeded tests widen the index bucket so a window lands on a handful of index
 * objects instead of one per hour. Shards stay at the default so the merge
 * across shards is still exercised. One test below uses the real defaults to
 * cover the hourly fan-out.
 */
const WIDE = { bucketMs: 86_400_000, shards: DEFAULT_INDEX_SHARDS };

/**
 * Write one index row straight to the object that owns it, listed when it
 * was created unless `listedAt` says otherwise.
 */
async function seed(
  row: Omit<IndexRow, "runId" | "listedAt"> & { runId?: RunId; listedAt?: number },
  bucketMs = WIDE.bucketMs
): Promise<RunId> {
  const runId = row.runId ?? newRunId();
  const listedAt = row.listedAt ?? row.createdAt;
  const bucket = Math.floor(listedAt / bucketMs);
  const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
  const target = stub<IndexStub>(indexDOName(testEnv, bucket, shard));
  await target.upsertIndexRun({
    env: testEnv,
    key: `${bucket}:${shard}`,
    row: { ...row, runId, listedAt },
  });
  return runId;
}

/**
 * The bucket grid `queryRunsMetrics` builds for a range ending at `until`.
 * Every range yields 24 buckets, so the last one starts on the grid at or
 * before `until` and the first sits 23 buckets earlier.
 */
function grid(range: MetricsRange, until: number) {
  const bucketMs = metricsBucketMs(range);
  const last = Math.floor(until / bucketMs) * bucketMs;
  return { bucketMs, last, since: last - 23 * bucketMs };
}

describe("percentile", () => {
  it("uses nearest rank and has no value for an empty sample", () => {
    expect(percentile([], 0.5)).toBeUndefined();
    expect(percentile([7], 0.95)).toBe(7);
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(ten, 0.5)).toBe(5);
    expect(percentile(ten, 0.95)).toBe(10);
    expect(percentile(ten, 0)).toBe(1);
  });
});

describe("runs metrics", () => {
  it("buckets status counts across the range by when each run was listed", async () => {
    const until = Date.now();
    const { bucketMs, since } = grid("6h", until);
    for (let i = 0; i < 3; i++) {
      await seed({ taskId: "a", status: "completed", createdAt: since, updatedAt: since });
    }
    for (let i = 0; i < 2; i++) {
      await seed({
        taskId: "b",
        status: "failed",
        createdAt: since + 10 * bucketMs,
        updatedAt: since + 10 * bucketMs,
      });
    }
    // Counted where it was listed, not where it was created, with the
    // status it has now, however much later it last changed.
    await seed({
      taskId: "b",
      status: "running",
      createdAt: since + 2 * bucketMs,
      listedAt: since + 23 * bucketMs,
      updatedAt: until + 5 * bucketMs,
    });

    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h", until }, WIDE);
    expect(m.range).toBe("6h");
    expect(m.bucketMs).toBe(900_000);
    expect(m.since).toBe(since);
    expect(m.series).toHaveLength(24);
    expect(m.series.map((p) => p.at)).toEqual(
      Array.from({ length: 24 }, (_, i) => since + i * bucketMs)
    );
    expect(m.series[0]).toMatchObject({ total: 3 });
    expect(m.series[0]!.counts.completed).toBe(3);
    expect(m.series[10]!.counts.failed).toBe(2);
    expect(m.series[23]!.counts.running).toBe(1);
    // Untouched buckets are zero-filled for every status, so a chart can map
    // straight over the series without filling gaps itself.
    expect(m.series[5]).toEqual({
      at: since + 5 * bucketMs,
      total: 0,
      counts: {
        running: 0,
        waiting: 0,
        completed: 0,
        failed: 0,
        canceled: 0,
        "pending-version": 0,
      } satisfies Record<RunStatus, number>,
    });
    expect(m.totals).toEqual({
      running: 1,
      waiting: 0,
      completed: 3,
      failed: 2,
      canceled: 0,
      "pending-version": 0,
    });
    // Busiest task first, then task id, so equal counts stay in a stable order.
    expect(m.tasks.map((t) => [t.taskId, t.runs])).toEqual([
      ["a", 3],
      ["b", 3],
    ]);
  });

  it("merges rows spread over the default hourly index objects", async () => {
    const until = Date.now();
    const { since } = grid("6h", until);
    // One row per hour of the window. The default configuration puts each in
    // its own index bucket, and the run id picks the shard, so the merge has
    // to cross both dimensions.
    for (let hour = 0; hour < 6; hour++) {
      await seed(
        {
          taskId: "spread",
          status: "completed",
          createdAt: since + hour * DEFAULT_INDEX_BUCKET_MS,
          updatedAt: since + hour * DEFAULT_INDEX_BUCKET_MS,
        },
        DEFAULT_INDEX_BUCKET_MS
      );
    }
    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h", until });
    expect(m.totals.completed).toBe(6);
    expect(m.tasks).toEqual([{ taskId: "spread", runs: 6, sampled: 0, p50: undefined, p95: undefined }]);
    expect(m.series.filter((p) => p.total > 0)).toHaveLength(6);
  });

  it("sizes buckets from the range and never below 15 minutes", async () => {
    const until = Date.now();
    expect(metricsBucketMs("6h")).toBe(900_000);
    expect(metricsBucketMs("12h")).toBe(1_800_000);
    expect(metricsBucketMs("24h")).toBe(3_600_000);
    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "12h", until }, WIDE);
    expect(m.bucketMs).toBe(1_800_000);
    expect(m.series).toHaveLength(24);
    expect(m.until - m.since).toBeLessThanOrEqual(43_200_000);
  });

  it("defaults to 24h and reports empty environments as all zeros", async () => {
    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv }, WIDE);
    expect(m.range).toBe("24h");
    expect(m.series).toHaveLength(24);
    expect(m.series.every((p) => p.total === 0)).toBe(true);
    expect(m.tasks).toEqual([]);
    expect(m.truncated).toBe(false);
  });

  it("computes per-task p50 and p95 from run duration stamps", async () => {
    const until = Date.now();
    const { since, bucketMs } = grid("6h", until);
    const at = since + 12 * bucketMs;
    // 100ms through 2000ms, in a shuffled order so nothing depends on arrival.
    const durations = [900, 100, 1700, 400, 2000, 1200, 300, 1500, 700, 1900,
      200, 1000, 1400, 600, 1800, 500, 1300, 800, 1600, 1100];
    for (const d of durations) {
      await seed({
        taskId: "pct",
        status: "completed",
        createdAt: at,
        updatedAt: at + 50,
        startedAt: at - d,
        finishedAt: at,
      });
    }
    // Live rows carry no finish stamp: they count but never reach a percentile.
    for (let i = 0; i < 3; i++) {
      await seed({ taskId: "pct", status: "running", createdAt: at, updatedAt: at });
    }
    // A row with no stamps is counted and never sampled.
    await seed({ taskId: "pct", status: "completed", createdAt: at, updatedAt: at });

    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h", until }, WIDE);
    const task = m.tasks.find((t) => t.taskId === "pct")!;
    expect(task.runs).toBe(24);
    expect(task.sampled).toBe(20);
    // Nearest rank over 20 samples: p50 is the 10th, p95 the 19th.
    expect(task.p50).toBe(1000);
    expect(task.p95).toBe(1900);
    expect(m.sampleCap).toBe(1000);
    expect(m.truncated).toBe(false);
  });

  it("leaves a task with no finished runs without percentiles", async () => {
    const until = Date.now();
    const { since } = grid("6h", until);
    await seed({ taskId: "live", status: "running", createdAt: since, updatedAt: since });
    const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h", until }, WIDE);
    expect(m.tasks).toEqual([
      { taskId: "live", runs: 1, sampled: 0, p50: undefined, p95: undefined },
    ]);
  });

  it("reads each row in the window once", async () => {
    // Durable Object SQLite bills rows read, and a metrics read touches every
    // row in its window on every index object it covers. Counting through
    // GROUP BY reads each row twice (once from the table, once back out of
    // SQLite's temporary grouping tree), and the series and the task totals
    // were two such passes.
    const name = indexDOName(testEnv, 1, 0);
    const shard = stub<IndexStub>(name);
    // Recent enough that retention keeps every row.
    const since = Math.floor(Date.now() / 600_000) * 600_000 - 4 * 3_600_000;
    const inWindow = 3_000;
    await shard.upsertIndexRun({
      env: testEnv,
      key: "1:0",
      row: { runId: newRunId(), taskId: "t0", status: "completed", createdAt: since, listedAt: since, updatedAt: since },
    });
    await runInDurableObject(shard as unknown as DurableObjectStub, async (_i, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() => {
        for (let i = 1; i < inWindow + 500; i++) {
          // The last 500 fall after the window.
          const at = since + i * 1_000;
          sql.exec(
            `INSERT INTO index_run (run_id, task_id, status, created_at, listed_at, updated_at, started_at, finished_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            `run_m${i}`,
            `t${i % 3}`,
            i % 2 === 0 ? "completed" : "failed",
            at,
            at,
            at,
            at - 10,
            at
          );
        }
      });
      const exec = sql.exec;
      const cursors: Array<{ rowsRead: number }> = [];
      (sql as { exec: unknown }).exec = (...a: Parameters<typeof exec>) => {
        const c = exec.apply(sql, a);
        cursors.push(c);
        return c;
      };
      (state as unknown as { __cursors: typeof cursors }).__cursors = cursors;
    });
    const until = since + (inWindow - 1) * 1_000;
    const slice = await shard.indexMetrics({ env: testEnv, key: "1:0", since, until, bucketMs: 600_000 });
    const read = await runInDurableObject(shard as unknown as DurableObjectStub, async (_i, state) => {
      const cursors = (state as unknown as { __cursors: Array<{ rowsRead: number }> }).__cursors;
      (state.storage.sql as { exec: unknown }).exec = Object.getPrototypeOf(state.storage.sql).exec;
      return cursors.reduce((n, c) => n + c.rowsRead, 0);
    });
    // Exact counts still.
    expect(slice.buckets.reduce((n, b) => n + b.count, 0)).toBe(inWindow);
    expect(slice.tasks.reduce((n, t) => n + t.runs, 0)).toBe(inWindow);
    expect(slice.buckets.find((b) => b.bucket === 0 && b.status === "failed")?.count).toBe(300);
    // One read per row in the window, plus the duration sample (capped at 201
    // rows) and a few identity reads.
    expect(read).toBeLessThanOrEqual(inWindow + 201 + 20);
  });

  it("ignores rows outside the window and rows from another environment", async () => {
    const until = Date.now();
    const { since, bucketMs } = grid("6h", until);
    // Listed before the window, finished inside it.
    await seed({ taskId: "old", status: "completed", createdAt: since - bucketMs, updatedAt: since + bucketMs });
    await seed({ taskId: "now", status: "completed", createdAt: since, updatedAt: since });

    const mine = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h", until }, WIDE);
    expect(mine.tasks.map((t) => t.taskId)).toEqual(["now"]);

    const other = await queryRunsMetrics(env.RUNMILL, { env: `${testEnv}-other`, range: "6h", until }, WIDE);
    expect(other.tasks).toEqual([]);
  });

  it("carries duration stamps through the real index write path", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "simple"));
    await q.enqueue({ env: testEnv, queue: "simple", taskId: "simple", payload: payload({ n: 2 }) });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const s = await q.stats();
      if (s.pending + s.executing + s.parked === 0) break;
      if (Date.now() > deadline) throw new Error("queue did not drain");
      await new Promise((r) => setTimeout(r, 10));
    }

    let task: { runs: number; sampled: number; p50?: number } | undefined;
    for (const tryAt of [0, 25, 50, 100, 200, 400, 800]) {
      if (tryAt > 0) await new Promise((r) => setTimeout(r, tryAt));
      const m = await queryRunsMetrics(env.RUNMILL, { env: testEnv, range: "6h" });
      task = m.tasks.find((t) => t.taskId === "simple");
      if (task?.sampled === 1) break;
    }
    expect(task).toMatchObject({ runs: 1, sampled: 1 });
    expect(task!.p50).toBeGreaterThanOrEqual(0);
  });
});

describe("queue depth samples", () => {
  it("returns an empty series for a queue that never received work", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "untouched"));
    expect(await q.depthSeries()).toEqual([]);
  });

  it("records a sample on enqueue and keeps the peak of a burst", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "simple"));
    // Delayed items stay pending, so the burst is what the sample sees. A
    // count of n stands for n milliseconds, so the enqueues are spaced past
    // that for each to be counted.
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await q.enqueue({
        env: testEnv,
        queue: "simple",
        taskId: "simple",
        payload: payload({ n: i }),
        delay: 7_200_000,
      });
    }
    const series = await q.depthSeries();
    expect(series.length).toBeGreaterThan(0);
    const newest = series[series.length - 1]!;
    expect(newest.at % QUEUE_DEPTH_SAMPLE_MS).toBe(0);
    expect(newest).toMatchObject({ pending: 3, executing: 0 });
    // Every sample in a bucket collapses onto one row, so three enqueues in
    // the same minute leave one point, not three.
    expect(series.filter((s) => s.at === newest.at)).toHaveLength(1);
  });

  it("writes a burst's peak a few times rather than on every enqueue that raises it", async () => {
    const name = queueDOName(testEnv, "burstq");
    const q = stub<QueueStub>(name);
    const writes: string[] = [];
    await runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(name)), async (_i, state) => {
      const sql = state.storage.sql as unknown as { exec: (...a: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>> };
      const exec = sql.exec.bind(sql);
      sql.exec = (...a: unknown[]) => {
        if (/INSERT INTO queue_depth/.test(String(a[0]))) writes.push(String(a[2]));
        return exec(...a);
      };
    });
    for (let i = 0; i < 100; i++) {
      await q.enqueue({ env: testEnv, queue: "burstq", taskId: "simple", payload: payload({ n: i }), delay: 7_200_000 });
    }
    // A count of n stands for n milliseconds, so the burst's last counts may
    // trail it; one more enqueue past that pace is counted, at 101.
    await new Promise((r) => setTimeout(r, 150));
    await q.enqueue({ env: testEnv, queue: "burstq", taskId: "simple", payload: payload({ n: 100 }), delay: 7_200_000 });
    // At one, two, four and so on to 64: a row per doubling of the height.
    expect(writes.length).toBeLessThanOrEqual(8);
    const stored = async () =>
      runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(name)), async (_i, state) =>
        state.storage.sql.exec(`SELECT at, pending FROM queue_depth ORDER BY at`).toArray()
      );
    // What is stored holds at least half the peak, and the series reads the
    // peak in memory on top of it.
    const held = (await stored()).at(-1)!;
    expect(Number(held.pending)).toBeGreaterThanOrEqual(50);
    expect((await q.depthSeries()).at(-1)).toMatchObject({ at: held.at, pending: 101 });
    // The next bucket's first dispatch writes the peak of the one before.
    await q.advanceClock(QUEUE_DEPTH_SAMPLE_MS);
    const rows = await stored();
    expect(rows.find((r) => r.at === held.at)).toMatchObject({ pending: 101 });
    expect(rows.at(-1)).toMatchObject({ pending: 101 });
  });

  it("a new instance does not write a bucket's row again when it holds the same", { timeout: 60_000 }, async () => {
    // A quiet shard's object is evicted between most runs. Each new
    // instance's first dispatch reads the bucket's row and writes only what
    // its reading adds to it.
    const ns = env.RUNMILL_METER;
    const name = queueDOName(testEnv, "evictq");
    const id = ns.idFromName(name);
    const q = () => ns.get(id) as unknown as QueueStub;
    const from = meter.events.length;
    for (let i = 0; i < 4; i++) {
      await q().enqueue({ env: testEnv, queue: "evictq", taskId: "meter-busy", payload: payload(null) });
      for (const deadline = Date.now() + 10_000; ; ) {
        const st = await q().stats();
        if (st.pending + st.executing + st.parked === 0) break;
        if (Date.now() > deadline) throw new Error("the run did not finish");
        await new Promise((r) => setTimeout(r, 20));
      }
      await runInDurableObject(ns.get(id), async (_i, state) => {
        try {
          state.abort("evicted between runs");
        } catch {
          // abort() throws once it has scheduled the reset.
        }
      }).catch(() => {});
    }
    const writes = meter.events
      .slice(from)
      .filter((ev) => ev.obj === id.toString() && /INSERT INTO queue_depth/.test(ev.sql) && (ev.cursor?.rowsWritten ?? 0) > 0);
    // A row per bucket the four runs fell in, each written once: one bucket,
    // or two when a minute turned while they ran.
    const buckets = new Set(writes.map((ev) => String(ev.bindings?.[0])));
    expect(writes.length, writes.map((ev) => JSON.stringify(ev.bindings)).join(" ")).toBe(buckets.size);
  });

  it("stores a bucket's peak once the shard empties", async () => {
    const name = queueDOName(testEnv, "drainq");
    const q = stub<QueueStub>(name);
    for (let i = 0; i < 3; i++) {
      await q.enqueue({ env: testEnv, queue: "drainq", taskId: "simple", payload: payload({ n: i }), delay: 7_200_000 });
    }
    // Three waiting, of which the row was last written at two.
    for (const item of await runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(name)), async (_i, state) =>
      state.storage.sql.exec(`SELECT run_id FROM queue_item`).toArray()
    )) {
      await (q as unknown as { cancelPending(id: string): Promise<boolean> }).cancelPending(String(item.run_id));
    }
    const rows = await runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(name)), async (_i, state) =>
      state.storage.sql.exec(`SELECT pending FROM queue_depth`).toArray()
    );
    expect(rows.map((r) => Number(r.pending))).toContain(3);
  });

  it("bounds the ring buffer and returns it oldest first", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "ringq"));
    await q.enqueue({
      env: testEnv,
      queue: "ringq",
      taskId: "simple",
      payload: payload({ n: 1 }),
      delay: 86_400_000, // Never due, so the queue stays quiet while sampling.
    });
    // Each advance runs the dispatch pass the queue already had, which is the
    // only thing that samples. 300 minutes produce 300 buckets.
    for (let i = 0; i < 300; i++) await q.advanceClock(QUEUE_DEPTH_SAMPLE_MS);

    const series = await q.depthSeries();
    expect(series).toHaveLength(288);
    expect(series.map((s) => s.at)).toEqual([...series.map((s) => s.at)].sort((a, b) => a - b));
    expect(new Set(series.map((s) => s.at)).size).toBe(288);
    expect(series.every((s) => s.pending === 1)).toBe(true);

    // `since` trims the series without changing its order.
    const half = series[144]!.at;
    const trimmed = await q.depthSeries({ since: half });
    expect(trimmed).toHaveLength(144);
    expect(trimmed[0]!.at).toBe(half);
  });
});
