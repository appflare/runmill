/**
 * Reads on the shared objects stay bounded as their tables grow (storage v26).
 *
 * Each test fills a table with thousands of rows directly, then counts the
 * SQLite rows one operation reads by wrapping the object's `sql.exec` and
 * summing each cursor's `rowsRead`. The bounds are tens of rows; a statement
 * that scanned the table again would read thousands and fail. Larger tables
 * and the before/after numbers live in `bench/` (not part of this suite).
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  indexDOName,
  newRunId,
  queueDOName,
  runDOName,
  tagDOName,
  type IndexRow,
  type RunId,
} from "../src/index";
import { alertDeliveries } from "./fixtures/worker";
import { createLeanTable } from "../src/do/layout";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_PRUNE: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
  }
}

let seq = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stubOf = (ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as any;

interface Reads {
  read: number;
  /** Rows read by statement text, for a failure message that names the scan. */
  by: Record<string, number>;
  /** Statements run, by text. */
  runs: Record<string, number>;
}

/** Start counting rows on one object. */
async function watch(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql as any;
    if (sql.__orig) return;
    sql.__orig = sql.exec;
    sql.__cursors = [];
    sql.exec = function (...args: unknown[]) {
      const cursor = sql.__orig.apply(sql, args);
      sql.__cursors.push([String(args[0]).replace(/\s+/g, " ").trim().slice(0, 70), cursor]);
      return cursor;
    };
  });
}

/** Rows read since the last call, and reset. */
async function reads(stub: DurableObjectStub): Promise<Reads> {
  return runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql as any;
    const out: Reads = { read: 0, by: {}, runs: {} };
    for (const [text, cursor] of sql.__cursors ?? []) {
      out.read += cursor.rowsRead;
      out.by[text] = (out.by[text] ?? 0) + cursor.rowsRead;
      out.runs[text] = (out.runs[text] ?? 0) + 1;
    }
    sql.__cursors = [];
    return out;
  });
}

/** Run `statement` once per row from `values`, in one transaction, unwatched. */
async function fill(
  stub: DurableObjectStub,
  statement: string,
  count: number,
  values: (i: number) => unknown[]
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    state.storage.transactionSync(() => {
      // A lean shard creates its key table with its first key.
      if (statement === IDEM) createLeanTable({ exec: (q: string) => exec.call(sql, q) } as SqlStorage, "idem");
      for (let i = 0; i < count; i++) exec.call(sql, statement, ...values(i));
    });
  });
}

async function count(stub: DurableObjectStub, statement: string, ...params: unknown[]): Promise<number> {
  return runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    return Number(exec.call(sql, statement, ...params).toArray()[0].n);
  });
}

/** A row listed when it was created: the third value is both. */
const INDEX_ROW = `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, started_at, finished_at, attempts)
  VALUES (?1, 'simple', ?2, 'q', ?3, ?3, ?4, ?5, ?6, 1)`;

const row = (status: IndexRow["status"], at = Date.now()): IndexRow => ({
  runId: newRunId(),
  taskId: "simple",
  status,
  queue: "q",
  createdAt: at,
  listedAt: at,
  updatedAt: at,
  startedAt: at,
  finishedAt: status === "running" ? undefined : at,
  attempts: 1,
});

describe("index and tag objects", () => {
  for (const role of ["index", "tag"] as const) {
    it(`a ${role} upsert and listing read the same few rows at 50 rows and at 5,000`, async () => {
      const cost: Array<{ upsert: number; list: number; listRunning: number }> = [];
      for (const size of [50, 5_000]) {
        const envName = `bounds-${role}-${++seq}`;
        const key = role === "index" ? "1:0" : "t";
        const name = role === "index" ? indexDOName(envName, 1, 0) : tagDOName(envName, key);
        const stub = stubOf(env.RUNMILL, name);
        const upsert = (r: IndexRow) =>
          role === "index"
            ? stub.upsertIndexRun({ env: envName, key, row: r })
            : stub.upsertTagRun({ env: envName, key, row: r });
        await upsert(row("completed"));
        const now = Date.now();
        await fill(stub, INDEX_ROW, size, (i) => {
          const status = i % 10 === 0 ? "running" : "completed";
          const at = now - i;
          return [`run_fill${i}`, status, at, at, at, status === "running" ? null : at];
        });
        await watch(stub);
        await upsert(row("running"));
        await reads(stub); // the first write after the fill may clean up; it finds nothing
        const live = row("running");
        await upsert(live);
        await upsert({ ...live, status: "completed", updatedAt: Date.now(), finishedAt: Date.now() });
        const up = await reads(stub);
        const list = (args: Record<string, unknown>) =>
          role === "index"
            ? stub.indexQuery({ env: envName, key, since: now - 3_600_000, until: Date.now() + 1_000, ...args })
            : stub.tagQuery({ env: envName, key, ...args });
        expect(await list({ limit: 50 })).toHaveLength(50);
        const listed = await reads(stub);
        expect(await list({ limit: 5, status: "running" })).toHaveLength(5);
        const listedRunning = await reads(stub);
        cost.push({ upsert: up.read / 2, list: listed.read, listRunning: listedRunning.read });
        expect(up.read / 2, JSON.stringify(up.by)).toBeLessThanOrEqual(10);
        // Newest first through `index_run_updated`: about one row per row returned.
        expect(listed.read, JSON.stringify(listed.by)).toBeLessThanOrEqual(60);
        // One row in ten is running, so five take about fifty.
        expect(listedRunning.read, JSON.stringify(listedRunning.by)).toBeLessThanOrEqual(80);
      }
      // Flat in table size, not merely small.
      expect(cost[1]!.upsert).toBe(cost[0]!.upsert);
    });
  }

  for (const role of ["index", "tag"] as const) {
    it(`a ${role} listing of one schedule's runs reads its rows, not the 5,000 others`, async () => {
      const envName = `bounds-sched-${role}-${++seq}`;
      const key = role === "index" ? "1:0" : "t";
      const name = role === "index" ? indexDOName(envName, 1, 0) : tagDOName(envName, key);
      const stub = stubOf(env.RUNMILL, name);
      await (role === "index"
        ? stub.upsertIndexRun({ env: envName, key, row: row("completed") })
        : stub.upsertTagRun({ env: envName, key, row: row("completed") }));
      const now = Date.now();
      // Newer runs from other schedules and from no schedule, and the three
      // runs of the one asked about older than all of them, so a read that
      // walks the time index newest first passes every other row first.
      await fill(
        stub,
        `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, attempts, schedule_key)
           VALUES (?1, 'simple', 'completed', 'q', ?2, ?2, ?3, 1, ?4)`,
        5_003,
        (i) => {
          const at = now - i;
          const scheduleKey = i >= 5_000 ? "simple::wanted" : i % 2 === 0 ? `simple::other${i % 7}` : null;
          return [`run_fill${i}`, at, at, scheduleKey];
        }
      );
      const plan = await runInDurableObject(stub as DurableObjectStub, async (_i, state) =>
        state.storage.sql
          .exec(
            `EXPLAIN QUERY PLAN SELECT * FROM index_run
               WHERE updated_at >= ? AND updated_at <= ? AND schedule_key = ?
               ORDER BY updated_at DESC LIMIT ?`,
            0,
            now,
            "simple::wanted",
            50
          )
          .toArray()
          .map((r) => String(r.detail))
      );
      expect(plan.join("; ")).toContain("index_run_schedule");
      await watch(stub);
      const listed =
        role === "index"
          ? await stub.indexQuery({
              env: envName,
              key,
              since: now - 3_600_000,
              until: now + 1_000,
              scheduleKey: "simple::wanted",
              limit: 50,
            })
          : await stub.tagQuery({ env: envName, key, scheduleKey: "simple::wanted", limit: 50 });
      expect(listed.map((r: IndexRow) => r.runId).sort()).toEqual(["run_fill5000", "run_fill5001", "run_fill5002"]);
      const cost = await reads(stub);
      expect(cost.read, JSON.stringify(cost.by)).toBeLessThanOrEqual(10);
    });
  }

  it("the retention cleanup deletes expired rows a bounded batch per write until none are left", async () => {
    // RUNMILL_PRUNE keeps completed runs 300 ms and failed runs 600 ms.
    const envName = `bounds-prune-${++seq}`;
    const tag = "sweep";
    const stub = stubOf(env.RUNMILL_PRUNE, tagDOName(envName, tag));
    const upsert = () => stub.upsertTagRun({ env: envName, key: tag, row: row("running") });
    await upsert();
    const old = Date.now() - 3_600_000;
    const statuses = ["completed", "canceled", "failed"] as const;
    await fill(stub, INDEX_ROW, 450, (i) => [`run_gone${i}`, statuses[i % 3], old, old, old, old]);
    // Live runs never expire, however old their last update.
    await fill(stub, INDEX_ROW, 300, (i) => [`run_live${i}`, "running", old, old, old, null]);
    // Wait out the interval the first write started, so the next write cleans.
    await sleep(700);
    await watch(stub);
    const expired = () =>
      count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE 'run_gone%'`);
    // A lean tag object has no index of finished rows: its cleanup walks the
    // rows in stamp order, so the live rows it passes share its batches.
    const lean =
      (await count(stub, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'index_run_expiry'`)) === 0;
    const left: number[] = [];
    // Full: 450 expired rows. Lean: each class walks at least half a batch
    // a pass, and the longest walk passes or deletes all 750 rows, so the
    // walks are done after ceil(750 / 100) passes and one that finds nothing.
    const passes = lean ? Math.ceil(750 / 100) + 1 : 3;
    for (let i = 0; i < passes; i++) {
      await upsert();
      const r = await reads(stub);
      // A batch is at most 200 rows, each read once to find and an expired
      // one once more to delete, whatever the table holds.
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(2 * 200 + 30);
      left.push(await expired());
    }
    if (lean) {
      // Fewer left after every write while a full batch says more is
      // waiting, and none after the passes the rows take.
      expect(left.every((n, i) => i === 0 || n <= left[i - 1]!), JSON.stringify(left)).toBe(true);
      expect(left.at(-1)).toBe(0);
    } else {
      // 200 per write while a full batch says more is waiting.
      expect(left).toEqual([250, 50, 0]);
    }
    expect(await count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE 'run_live%'`)).toBe(300);
    // With nothing left the next write does not clean again straight away.
    await upsert();
    expect((await reads(stub)).read).toBeLessThanOrEqual(10);
  });

  it("a lean object refuses to delete a row without the run's listing time, rather than read every row", async () => {
    for (const role of ["index", "tag"] as const) {
      const envName = `bounds-delete-${role}-${++seq}`;
      const key = role === "index" ? "1:0" : "t";
      const stub = stubOf(env.RUNMILL, role === "index" ? indexDOName(envName, 1, 0) : tagDOName(envName, key));
      const r = row("completed");
      if (role === "index") await stub.upsertIndexRun({ env: envName, key, row: r });
      else await stub.upsertTagRun({ env: envName, key, row: r });
      const lean = (await count(stub, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'index_run_expiry'`)) === 0;
      const del = (listedAt?: number) =>
        role === "index" ? stub.deleteIndexRun(r.runId, listedAt) : stub.deleteTagRun(r.runId, listedAt);
      const held = () => count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id = ?`, r.runId);
      if (lean) {
        await expect(del()).rejects.toThrow(/listing time/);
        expect(await held()).toBe(1);
      }
      await del(r.listedAt);
      expect(await held()).toBe(0);
    }
  });

  it("a page of a shard walk or a listing deep inside a shard reads what it returns, in listing order", async () => {
    // 5,000 rows, listed a millisecond apart, whose run ids sort the other
    // way round: a walk that followed run ids would page out of order.
    const envName = `bounds-deep-${++seq}`;
    const stub = stubOf(env.RUNMILL, indexDOName(envName, 1, 0));
    await stub.upsertIndexRun({ env: envName, key: "1:0", row: row("completed") });
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM index_run`);
    });
    const base = Date.now() - 600_000;
    const N = 5_000;
    const id = (i: number) => `run_deep${String(N - i).padStart(5, "0")}` as RunId;
    await fill(stub, INDEX_ROW, N, (i) => [id(i), "completed", base + i, base + i, base + i, base + i]);
    await watch(stub);
    const window = { env: envName, key: "1:0", since: base - 1, until: base + N };

    // A walk to the end, a page of 100 at a time: every row once, oldest first.
    const walked: string[] = [];
    let after: { listedAt: number; runId: RunId } | undefined;
    for (let page = 0; page < 60; page++) {
      const rows: IndexRow[] = await stub.indexScan({ ...window, after, limit: 100 });
      const r = await reads(stub);
      // The page and the row past it, wherever in the shard it starts.
      expect(r.read, `page ${page}: ${JSON.stringify(r.by)}`).toBeLessThanOrEqual(101 + 5);
      walked.push(...rows.map((x) => x.runId));
      if (rows.length < 100) break;
      const last = rows[rows.length - 1]!;
      after = { listedAt: last.listedAt, runId: last.runId };
    }
    expect(walked).toEqual(Array.from({ length: N }, (_, i) => id(i)));

    // A listing page below a row deep in the shard, newest first.
    for (const at of [4_999, 4_000, 1_000]) {
      const rows: IndexRow[] = await stub.indexQuery({ ...window, before: { at: base + at, runId: id(at) }, limit: 100 });
      const r = await reads(stub);
      expect(r.read, `below row ${at}: ${JSON.stringify(r.by)}`).toBeLessThanOrEqual(101 + 5);
      expect(rows.map((x) => x.runId)).toEqual(Array.from({ length: 100 }, (_, k) => id(at - 1 - k)));
    }
  });

  it("a shard walk names every row once when many share a millisecond", async () => {
    // 40 rows to the millisecond, so every page of 100 ends inside one: a
    // walk that resumed after the millisecond rather than after the row
    // would drop the rest of it, and a bulk action would silently miss them.
    const envName = `bounds-tie-${++seq}`;
    const stub = stubOf(env.RUNMILL, indexDOName(envName, 1, 0));
    await stub.upsertIndexRun({ env: envName, key: "1:0", row: row("completed") });
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM index_run`);
    });
    const base = Date.now() - 600_000;
    const N = 1_200;
    const id = (i: number) => `run_tie${String(i).padStart(5, "0")}` as RunId;
    const at = (i: number) => base + Math.floor(i / 40);
    await fill(stub, INDEX_ROW, N, (i) => [id(i), "completed", at(i), at(i), at(i), at(i)]);
    const window = { env: envName, key: "1:0", since: base - 1, until: base + N };
    const walked: string[] = [];
    let after: { listedAt: number; runId: RunId } | undefined;
    for (let page = 0; page < 20; page++) {
      const rows: IndexRow[] = await stub.indexScan({ ...window, after, limit: 100 });
      walked.push(...rows.map((x) => x.runId));
      if (rows.length < 100) break;
      const last = rows[rows.length - 1]!;
      after = { listedAt: last.listedAt, runId: last.runId };
    }
    expect(walked).toEqual(Array.from({ length: N }, (_, i) => id(i)));
  });

  it("a lean cleanup reads each old live row once a lap, a batch per write at most", async () => {
    // RUNMILL_PRUNE keeps completed runs 300 ms and failed runs 600 ms.
    const envName = `bounds-walk-${++seq}`;
    const tag = "walk";
    const stub = stubOf(env.RUNMILL_PRUNE, tagDOName(envName, tag));
    const upsert = () => stub.upsertTagRun({ env: envName, key: tag, row: row("running") });
    await upsert();
    const lean =
      (await count(stub, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'index_run_expiry'`)) === 0;
    if (!lean) return;
    const old = Date.now() - 3_600_000;
    // 2,000 runs created an hour ago and still live, and 100 expired rows
    // created after them.
    const LIVE = 2_000;
    await fill(stub, INDEX_ROW, LIVE, (i) => [`run_live${i}`, "running", old, old, old, null]);
    await fill(stub, INDEX_ROW, 100, (i) => [`run_old${i}`, "completed", old + 1, old + 1, old + 1, old + 1]);
    await sleep(700);
    await watch(stub);
    // The walk's statement, as `watch` records it (its first 70 characters).
    const WALK = "SELECT listed_at, run_id, status, updated_at FROM index_run";
    const walkedBy = (by: Record<string, number>) =>
      Object.entries(by)
        .filter(([text]) => text.includes(WALK))
        .reduce((sum, [, n]) => sum + n, 0);
    let walked = 0;
    let writes = 0;
    while ((await count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE 'run_old%'`)) > 0 && writes < 40) {
      await upsert();
      writes++;
      const r = await reads(stub);
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(200 + 30);
      walked += walkedBy(r.by);
    }
    expect(await count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE 'run_old%'`)).toBe(0);
    // One lap: every live row once, then the expired ones behind them (and
    // the rows these writes added, once they are old enough to be in range).
    expect(walked).toBeGreaterThanOrEqual(LIVE + 100);
    expect(walked).toBeLessThanOrEqual(LIVE + 100 + 200 + 40);
    expect(writes).toBeLessThanOrEqual(Math.floor((LIVE + 100 + 40) / 200) + 1);
    // A later lap reads them again, a batch per write.
    for (let i = 0; i < 3; i++) {
      await sleep(700);
      await upsert();
      // A batch, and the row past it that ends the range read.
      expect(walkedBy((await reads(stub)).by)).toBeLessThanOrEqual(200 + 1);
    }
    expect(await count(stub, `SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE 'run_live%'`)).toBe(LIVE);
  });
});

async function settled(envName: string, runId: RunId): Promise<boolean> {
  try {
    const snap = await stubOf(env.RUNMILL, runDOName(envName, runId)).getState();
    return snap.status === "completed" || snap.status === "failed";
  } catch {
    return false;
  }
}

async function waitSettled(envName: string, runId: RunId): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await settled(envName, runId)) return;
    await sleep(10);
  }
  throw new Error(`run ${runId} did not settle`);
}

const IDEM = `INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`;
const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at)
  VALUES (?, 'simple', 'null', ?, ?, ?, ?, ?, 1, ?)`;

describe("queue shards", () => {
  it("a run's dispatch reads the same few rows with 5,000 idempotency keys stored", async () => {
    const envName = `bounds-idem-${++seq}`;
    const stub = stubOf(env.RUNMILL, queueDOName(envName, "default"));
    const runOnce = async (key?: string) => {
      const { runId } = await stub.enqueue({
        env: envName,
        queue: "default",
        taskId: "simple",
        payload: superjson.stringify({ n: 1 }),
        idempotencyKey: key,
      });
      await waitSettled(envName, runId);
      await sleep(50);
    };
    await runOnce();
    const far = Date.now() + 86_400_000;
    await fill(stub, IDEM, 5_000, (i) => [`child:run_k${i}`, `run_k${i}`, far]);
    await watch(stub);
    await runOnce("user-key");
    const r = await reads(stub);
    // A whole run, enqueue to finish, is about 45 rows; reading the key table
    // once would be 5,000.
    expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(150);
  });

  it("expired keys are purged, keys of queued runs and live keys stay, and deduplication is unchanged", async () => {
    const envName = `bounds-purge-${++seq}`;
    const stub = stubOf(env.RUNMILL, queueDOName(envName, "solo"));
    // Storage without a dispatch, so the shard's first cleanup sees the fill.
    // A read creates nothing; a pause made ahead of any work does.
    await stub.pauseQueue();
    await stub.resumeQueue();
    const now = Date.now();
    await fill(stub, IDEM, 450, (i) => [`expired-${i}`, `run_e${i}`, now - 1_000 - i]);
    await fill(stub, IDEM, 10, (i) => [`live-${i}`, `run_l${i}`, now + 86_400_000]);
    // An expired key whose run is still waiting in the queue: dispatch reads
    // it back to stamp the run, so it stays until the item is gone.
    await fill(stub, IDEM, 1, () => [`sched:nightly:1`, `run_waiting`, now - 1_000]);
    await fill(stub, ITEM, 1, () => [`run_waiting`, now + 86_400_000, "pending", 0, now, null, null]);
    await watch(stub);
    const enqueueLater = () =>
      stub.enqueue({ env: envName, queue: "solo", taskId: "simple", payload: "null", delay: 86_400_000 });
    for (let i = 0; i < 3; i++) {
      await enqueueLater();
      const r = await reads(stub);
      // At most one batch of 200 expired keys, read to find and to delete.
      expect(r.read, JSON.stringify(r.by)).toBeLessThanOrEqual(2 * 200 + 60);
    }
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'expired-%'`)).toBe(0);
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'live-%'`)).toBe(10);
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key = 'sched:nightly:1'`)).toBe(1);

    // A live key still deduplicates; a purged one admits new work, as an
    // expired one always did.
    const live = await stub.enqueue({
      env: envName, queue: "solo", taskId: "simple", payload: "null", delay: 86_400_000, idempotencyKey: "live-3",
    });
    expect(live).toEqual({ runId: "run_l3", deduplicated: true });
    const reused = await stub.enqueue({
      env: envName, queue: "solo", taskId: "simple", payload: "null", delay: 86_400_000, idempotencyKey: "expired-3",
    });
    expect(reused.deduplicated).toBe(false);
  });

  it("expired keys behind more than a batch of queued runs' keys are still purged", async () => {
    const envName = `bounds-held-${++seq}`;
    const stub = stubOf(env.RUNMILL, queueDOName(envName, "solo"));
    await stub.pauseQueue();
    await stub.resumeQueue();
    const now = Date.now();
    // More keys held by queued runs than one batch reads, all of them older
    // than the keys that can go.
    await fill(stub, IDEM, 250, (i) => [`held-${i}`, `run_h${i}`, now - 100_000 - i]);
    await fill(stub, ITEM, 250, (i) => [`run_h${i}`, now + 86_400_000, "pending", 0, now, null, null]);
    await fill(stub, IDEM, 50, (i) => [`free-${i}`, `run_f${i}`, now - 1_000 - i]);
    await stub.enqueue({ env: envName, queue: "solo", taskId: "simple", payload: "null", delay: 86_400_000 });
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'free-%'`)).toBe(0);
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'held-%'`)).toBe(250);
  });

  it("a run of full purge batches reads the held keys ahead of it once, not once per batch", async () => {
    const envName = `bounds-held-sweep-${++seq}`;
    const stub = stubOf(env.RUNMILL, queueDOName(envName, "solo"));
    await stub.pauseQueue();
    await stub.resumeQueue();
    const now = Date.now();
    // A deep backlog whose keys expired first, then five batches of keys
    // that can go.
    const HELD = 2_000;
    await fill(stub, IDEM, HELD, (i) => [`held-${i}`, `run_h${i}`, now - 1_000_000 - i]);
    await fill(stub, ITEM, HELD, (i) => [`run_h${i}`, now + 86_400_000, "pending", 0, now, null, null]);
    await fill(stub, IDEM, 1_000, (i) => [`free-${i}`, `run_f${i}`, now - 1_000 - i]);
    await watch(stub);
    let purgeReads = 0;
    for (let i = 0; i < 6; i++) {
      await stub.enqueue({ env: envName, queue: "solo", taskId: "simple", payload: "null", delay: 86_400_000 });
      const r = await reads(stub);
      purgeReads += Object.entries(r.by)
        .filter(([text]) => text.includes("FROM idem INDEXED BY idem_expiry"))
        .reduce((sum, [, n]) => sum + n, 0);
    }
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'free-%'`)).toBe(0);
    expect(await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key LIKE 'held-%'`)).toBe(HELD);
    // The held keys once, plus the batches. Reading them on every batch
    // would be about 6 × 2,000.
    expect(purgeReads).toBeLessThanOrEqual(HELD * 1.5 + 6 * 400);
  });

  it("a completed run keeps its key and a failed run frees it", async () => {
    const envName = `bounds-free-${++seq}`;
    const stub = stubOf(env.RUNMILL, queueDOName(envName, "default"));
    const enqueue = (taskId: string, key: string) =>
      stub.enqueue({ env: envName, queue: "default", taskId, payload: superjson.stringify({ n: 2 }), idempotencyKey: key });
    const done = await enqueue("simple", "once");
    await waitSettled(envName, done.runId);
    await sleep(50);
    expect(await enqueue("simple", "once")).toEqual({ runId: done.runId, deduplicated: true });
    const failed = await enqueue("boom", "retry-me");
    await waitSettled(envName, failed.runId);
    for (let i = 0; i < 100 && (await count(stub, `SELECT COUNT(*) AS n FROM idem WHERE key = 'retry-me'`)) > 0; i++) {
      await sleep(20);
    }
    const again = await enqueue("boom", "retry-me");
    expect(again.deduplicated).toBe(false);
    expect(again.runId).not.toBe(failed.runId);
  });

  /**
   * One enqueue against a backlog it cannot admit. The depth count reads the
   * backlog on purpose, at its own pace (see `QUEUE_DEPTH_EXACT_BELOW`), so it
   * is counted apart from the dispatch.
   */
  async function enqueueCost(
    queue: string,
    fillQueue: (stub: DurableObjectStub, now: number) => Promise<void>,
    item: (i: number) => Record<string, unknown> = () => ({}),
    ns: DurableObjectNamespace = env.RUNMILL
  ): Promise<{ perEnqueue: number; depthCounts: number; by: Record<string, number>; envName: string }> {
    const envName = `bounds-backlog-${++seq}`;
    const stub = stubOf(ns, queueDOName(envName, queue));
    const enqueue = (i: number) =>
      stub.enqueue({
        env: envName, queue, taskId: "simple", payload: "null", delay: 86_400_000, ...item(i),
      });
    await enqueue(-1);
    await fillQueue(stub, Date.now());
    await enqueue(-2);
    await watch(stub);
    const N = 5;
    for (let i = 0; i < N; i++) await enqueue(i);
    const r = await reads(stub);
    const depth = Object.keys(r.by).find((text) => text.startsWith("SELECT COUNT(*) AS n FROM queue_item INDEXED BY queue_item_lane"));
    const depthRead = depth === undefined ? 0 : r.by[depth]!;
    return {
      perEnqueue: (r.read - depthRead) / N,
      depthCounts: depth === undefined ? 0 : r.runs[depth]!,
      by: r.by,
      envName,
    };
  }

  const BACKLOG = 5_000;

  it("an enqueue reads a few rows behind 5,000 delayed items", async () => {
    const cost = await enqueueCost("solo", (stub, now) =>
      fill(stub, ITEM, BACKLOG, (i) => [`run_d${i}`, now + 86_400_000 + i, "pending", 0, now, null, null])
    );
    expect(cost.perEnqueue, JSON.stringify(cost.by)).toBeLessThanOrEqual(60);
    expect(cost.depthCounts).toBeLessThan(5);
  });

  it("a queue.depth rule at 3,000 adds no reads behind 5,000 items", async () => {
    // The depth check takes the depth sample's paced reading. It used to
    // count up to the highest threshold on every dispatch, 3,000 rows here.
    const cost = await enqueueCost(
      "deepq",
      (stub, now) =>
        fill(stub, ITEM, BACKLOG, (i) => [`run_a${i}`, now + 86_400_000 + i, "pending", 0, now, null, null]),
      () => ({}),
      env.RUNMILL_ALERT
    );
    expect(cost.perEnqueue, JSON.stringify(cost.by)).toBeLessThanOrEqual(60);
    expect(cost.depthCounts).toBeLessThan(5);
    // And the rule still fires on the reading it shares.
    let fired: unknown[] = [];
    for (let i = 0; i < 100 && fired.length === 0; i++) {
      fired = alertDeliveries.filter(
        (d) => d.delivery.env === cost.envName && d.delivery.event.type === "queue.depth"
      );
      if (fired.length === 0) await sleep(40);
    }
    expect(fired).toHaveLength(1);
  });

  it("an enqueue reads a few rows behind 5,000 due items in a full lane", async () => {
    const cost = await enqueueCost("solo", async (stub, now) => {
      await fill(stub, ITEM, 1, () => [`run_busy`, now, "executing", 1, now, null, now + 86_400_000]);
      await fill(stub, ITEM, BACKLOG, (i) => [`run_w${i}`, now - BACKLOG + i, "pending", 0, now, null, null]);
    });
    expect(cost.perEnqueue, JSON.stringify(cost.by)).toBeLessThanOrEqual(60);
    expect(cost.depthCounts).toBeLessThan(5);
  });

  it("an enqueue reads a few rows behind 5,000 due items when the rate budget is spent", async () => {
    // `throttled-one` allows one start per 10 s, and the fill spends it.
    const cost = await enqueueCost("throttled-one", async (stub, now) => {
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          `INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('rate_admits', ?)`,
          JSON.stringify([now])
        );
      });
      await fill(stub, ITEM, BACKLOG, (i) => [`run_r${i}`, now - BACKLOG + i, "pending", 0, now, null, null]);
    });
    expect(cost.perEnqueue, JSON.stringify(cost.by)).toBeLessThanOrEqual(60);
  });

  it("an enqueue behind full lanes reads a few rows per lane, not per item", async () => {
    const LANES = 50;
    const cost = await enqueueCost(
      "solo",
      async (stub, now) => {
        await fill(stub, ITEM, LANES, (i) => [`run_busy${i}`, now, "executing", 1, now, `lane-${i}`, now + 86_400_000]);
        await fill(stub, ITEM, BACKLOG, (i) => [
          `run_l${i}`, now - BACKLOG + i, "pending", 0, now, `lane-${i % LANES}`, null,
        ]);
      },
      (i) => ({ concurrencyKey: `lane-${Math.abs(i) % LANES}` })
    );
    // About a dozen rows per lane: the lane walks and the counts of executing
    // items, which are one per lane here. A read of the backlog is 5,000.
    expect(cost.perEnqueue, JSON.stringify(cost.by)).toBeLessThanOrEqual(LANES * 15);
  });
});
