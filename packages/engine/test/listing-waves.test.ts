/**
 * A run listing reads its index objects in waves, newest bucket first, keeps
 * only the rows the page can still use, and stops once the newest buckets fill
 * the page or the request's read budget is spent. These tests hold it against
 * the listing it replaced, which read every object at once and merged
 * everything, over random index data: the result must be the same, row for
 * row, for any window, filter, limit and budget. A listing paged with `next`
 * to its end must give exactly the rows of one long listing.
 *
 * Some of the rows are as an engine before format 32 left them: in the
 * bucket of the run's last update rather than of its creation. A listing
 * puts such a row with the bucket that holds it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type BatchId,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  indexDOName,
  indexTargets,
  MAX_LIST_SPAN_MS,
  mulberry32,
  newRunId,
  queryRuns,
  queryRunsPage,
  retryDOCall,
  shardOf,
  type IndexRow,
  type RunId,
  type RunsCursor,
  type RunsQuery,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const SHARDS = DEFAULT_INDEX_SHARDS;
const BUCKET = DEFAULT_INDEX_BUCKET_MS;

/**
 * Now, or a few minutes into the hour when the hour has only just begun. The
 * tests below seed 150 runs created over the last 150 seconds and count on the
 * newest 100 sharing one hourly bucket, which is not so in the first minutes
 * of an hour.
 */
function wellIntoTheHour(): number {
  const t = Date.now();
  const into = t % BUCKET;
  return into < 200_000 ? t - into + 200_000 : t;
}

/**
 * The listing as it was before waves: every object at once, all rows merged,
 * newest bucket first and newest created first within it. A row in a bucket
 * other than its creation's carries that bucket, as a listing gives it.
 */
async function queryRunsAllAtOnce(ns: DurableObjectNamespace, query: RunsQuery): Promise<IndexRow[]> {
  const limit = query.limit ?? 100;
  if (query.until < query.since) return [];
  const targets = indexTargets(query.since, query.until, SHARDS, BUCKET, 5_000);
  // Read in chunks: the result is the same, and hundreds of fresh objects at
  // once run the local runtime out of SQLite memory.
  const results: IndexRow[][] = [];
  for (let i = 0; i < targets.length; i += 64) {
    const chunk = targets.slice(i, i + 64);
    const read = await readAll(ns, query, chunk, limit);
    read.forEach((rows, k) => {
      const at = chunk[k]!.bucket * BUCKET;
      results.push(rows.map((r) => (Math.floor(r.createdAt / BUCKET) * BUCKET === at ? r : { ...r, bucketAt: at })));
    });
  }
  const merged = results.flat();
  merged.sort((a, b) => held(b) - held(a) || b.createdAt - a.createdAt);
  const seen = new Set<string>();
  const out: IndexRow[] = [];
  for (const row of merged) {
    if (seen.has(row.runId)) continue;
    seen.add(row.runId);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function readAll(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  targets: Array<{ bucket: number; shard: number }>,
  limit: number
): Promise<IndexRow[][]> {
  return Promise.all(
    targets.map(({ bucket, shard }) =>
      retryDOCall(() => {
        const stub = ns.get(ns.idFromName(indexDOName(query.env, bucket, shard))) as any;
        return stub.indexQuery({
          env: query.env,
          key: `${bucket}:${shard}`,
          since: query.since,
          until: query.until,
          status: query.status,
          taskId: query.taskId,
          rootOnly: query.rootOnly,
          concurrencyKey: query.concurrencyKey,
          scheduleKey: query.scheduleKey,
          batchKey: query.batchKey,
          drifted: query.drifted,
          codeVersion: query.codeVersion,
          limit,
        }) as Promise<IndexRow[]>;
      })
    )
  );
}

/** The test namespace, counting every object call made through it. */
function counted(): { ns: DurableObjectNamespace; calls: () => number } {
  let calls = 0;
  const ns = {
    idFromName: (name: string) => env.RUNMILL.idFromName(name),
    get: (id: DurableObjectId) => {
      calls++;
      return env.RUNMILL.get(id);
    },
  } as unknown as DurableObjectNamespace;
  return { ns, calls: () => calls };
}

const STATUSES = ["running", "waiting", "completed", "failed", "canceled"] as const;

/** The bucket that holds a row: its creation's, or the one an older engine left it in. */
const held = (row: IndexRow) => Math.floor((row.bucketAt ?? row.createdAt) / BUCKET);
const TASKS = ["alpha", "beta", "gamma"];

/**
 * Write `rows` straight into the index objects their creation times name, or
 * for a row with `bucketAt`, the bucket an older engine left it in.
 */
async function seed(envName: string, rows: IndexRow[]): Promise<void> {
  const byTarget = new Map<string, IndexRow[]>();
  for (const row of rows) {
    const key = `${held(row)}:${shardOf(row.runId, SHARDS)}`;
    byTarget.set(key, [...(byTarget.get(key) ?? []), row]);
  }
  await Promise.all(
    [...byTarget].map(async ([key, list]) => {
      const [bucket, shard] = key.split(":").map(Number) as [number, number];
      const stub = env.RUNMILL.get(env.RUNMILL.idFromName(indexDOName(envName, bucket, shard)));
      // A write creates the object and its tables (a read of a bucket
      // nothing was written to does not), and the row goes straight out again.
      await (stub as any).upsertIndexRun({ env: envName, key, row: list[0] });
      await (stub as any).deleteIndexRun(list[0]!.runId, list[0]!.createdAt);
      await runInDurableObject(stub, async (_i, state) => {
        state.storage.transactionSync(() => {
          for (const r of list) {
            state.storage.sql.exec(
              `INSERT INTO index_run (run_id, task_id, status, queue, created_at, updated_at, attempts,
                 parent_run_id, concurrency_key, schedule_key, batch_key, drifted, code_version, tags)
               VALUES (?, ?, ?, 'q', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
              r.runId,
              r.taskId,
              r.status,
              r.createdAt,
              r.updatedAt,
              r.parentRunId ?? null,
              r.concurrencyKey ?? null,
              r.scheduleKey ?? null,
              r.batchKey ?? null,
              r.drifted ? 1 : null,
              r.codeVersion ?? null,
              r.tags ? JSON.stringify(r.tags) : null
            );
          }
        });
      });
    })
  );
}

/**
 * Random rows over `buckets` hours ending at `end`. Creation times come from
 * a coarse grid so many rows share one; each run was last updated some time
 * after it was created. About one row in five is as an older engine left it,
 * in the bucket of its last update when that is a later one.
 */
function randomRows(rand: () => number, end: number, buckets: number, count: number): IndexRow[] {
  const rows: IndexRow[] = [];
  const start = end - buckets * BUCKET;
  const stamp = () => start + Math.floor(rand() * buckets * 40) * (BUCKET / 40);
  for (let i = 0; i < count; i++) {
    const createdAt = stamp();
    const updatedAt = createdAt + Math.floor(rand() * 3 * BUCKET);
    const row: IndexRow = {
      runId: newRunId(),
      taskId: TASKS[Math.floor(rand() * TASKS.length)]!,
      status: STATUSES[Math.floor(rand() * STATUSES.length)]!,
      queue: "q",
      createdAt,
      updatedAt,
      attempts: 1,
    };
    const lastBucket = Math.floor(updatedAt / BUCKET);
    if (rand() < 0.2 && lastBucket !== Math.floor(createdAt / BUCKET)) row.bucketAt = lastBucket * BUCKET;
    rows.push(row);
  }
  return rows;
}

const LANES = ["lane-a", "lane-b"];
const SCHEDULES = ["nightly", "hourly"];
const BATCHES = ["batch_0", "batch_1", "batch_2"] as unknown as BatchId[];
const VERSIONS = ["v1", "v2", "v3"];

/**
 * Rows over `buckets` buckets ending at `end`, `perBucket` creation times a bucket
 * and about `perStamp` rows on each, one row per run, with every column a
 * listing filters on drawn at random.
 */
function filterRows(rand: () => number, end: number, buckets: number, perBucket: number, perStamp: number): IndexRow[] {
  const rows: IndexRow[] = [];
  const maybe = <T,>(p: number, v: T) => (rand() < p ? v : undefined);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
  for (let b = 0; b < buckets; b++) {
    for (let k = 0; k < perBucket; k++) {
      const at = end - (b + 1) * BUCKET + Math.floor(rand() * BUCKET);
      const n = perStamp - 3 + Math.floor(rand() * 7);
      for (let i = 0; i < n; i++) {
        // One row in ten as an older engine left it: up to two buckets on.
        const later = b > 0 && rand() < 0.1 ? 1 + Math.floor(rand() * Math.min(2, b)) : 0;
        rows.push({
          ...(later > 0 ? { bucketAt: (Math.floor(at / BUCKET) + later) * BUCKET } : {}),
          runId: newRunId(),
          taskId: pick(TASKS),
          status: pick(STATUSES),
          queue: "q",
          createdAt: at,
          updatedAt: at + 1,
          attempts: 1,
          parentRunId: maybe(0.4, newRunId()),
          concurrencyKey: maybe(0.5, pick(LANES)),
          scheduleKey: maybe(0.3, pick(SCHEDULES)),
          batchKey: maybe(0.3, pick(BATCHES)),
          drifted: maybe(0.2, true),
          codeVersion: maybe(0.8, pick(VERSIONS)),
        });
      }
    }
  }
  return rows;
}

/**
 * A namespace of index objects held in memory: each answers `indexQuery` the
 * way an index object does, for the filters the cost test uses, and every
 * object reached counts one call.
 */
function memoryIndex(rows: IndexRow[]): { ns: DurableObjectNamespace; calls: number } {
  const byName = new Map<string, IndexRow[]>();
  for (const row of rows) {
    const name = indexDOName("mem", Math.floor(row.createdAt / BUCKET), shardOf(row.runId, SHARDS));
    byName.set(name, [...(byName.get(name) ?? []), row]);
  }
  const mem = {
    calls: 0,
    ns: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        mem.calls++;
        return {
          indexQuery: async (args: RunsQuery & { before?: { at: number; runId: string }; limit: number }) =>
            (byName.get(name) ?? [])
              .filter(
                (r) =>
                  r.createdAt >= args.since &&
                  r.createdAt <= args.until &&
                  (args.taskId === undefined || r.taskId === args.taskId) &&
                  (args.before === undefined ||
                    r.createdAt < args.before.at ||
                    (r.createdAt === args.before.at && r.runId < args.before.runId))
              )
              .sort((a, b) => b.createdAt - a.createdAt || (a.runId < b.runId ? 1 : -1))
              .slice(0, args.limit),
        };
      },
    } as unknown as DurableObjectNamespace,
  };
  return mem;
}

const ids = (rows: IndexRow[]) => rows.map((r) => `${r.runId}@${r.createdAt}:${r.status}`);

describe("run listing in waves", () => {
  it("returns what the all-at-once listing returned, for random windows, filters and limits", async () => {
    const envName = `waves-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(20261211);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    const buckets = 30;
    await seed(envName, randomRows(rand, end, buckets, 1_500));

    let oldCalls = 0;
    let newCalls = 0;
    for (let i = 0; i < 40; i++) {
      const since = end - Math.floor(rand() * (buckets + 2)) * BUCKET - Math.floor(rand() * BUCKET);
      const until = Math.min(end + BUCKET, since + Math.floor(rand() * (buckets + 3) * BUCKET));
      const filter = rand();
      const query: RunsQuery = {
        env: envName,
        since,
        until,
        status: filter < 0.25 ? STATUSES[Math.floor(rand() * STATUSES.length)] : undefined,
        taskId: filter > 0.75 ? TASKS[Math.floor(rand() * TASKS.length)] : undefined,
        limit: [1, 3, 20, 100, 400, 1_000][Math.floor(rand() * 6)],
      };
      const before = counted();
      const want = await queryRunsAllAtOnce(before.ns, query);
      const after = counted();
      const got = await queryRuns(after.ns, query);
      expect(ids(got), JSON.stringify(query)).toEqual(ids(want));
      oldCalls += before.calls();
      newCalls += after.calls();
    }
    expect(newCalls).toBeLessThan(oldCalls);
  });

  it("pages to the end under any read budget to exactly the rows of one long listing, for every filter", async () => {
    // Heavy ties: about 15 rows on every stamp, spread over the shards. No
    // run has a second row, so the data is what a listing of runs that are
    // not changing sees, and paging must neither repeat nor drop a row.
    const envName = `waves-budget-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(20261212);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    const buckets = 24;
    const stamps = 6;
    const rows = filterRows(rand, end, buckets, stamps, 15);
    await seed(envName, rows);

    const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
    const filters: Array<() => Partial<RunsQuery>> = [
      () => ({}),
      () => ({ status: pick(STATUSES) }),
      () => ({ taskId: pick(TASKS) }),
      () => ({ rootOnly: true }),
      () => ({ concurrencyKey: pick(LANES) }),
      () => ({ scheduleKey: pick(SCHEDULES) }),
      () => ({ batchKey: pick(BATCHES) }),
      () => ({ drifted: true }),
      () => ({ codeVersion: pick(VERSIONS) }),
      () => ({ status: pick(STATUSES), taskId: pick(TASKS), rootOnly: true }),
    ];
    let pagesRead = 0;
    let budgetStops = 0;
    for (let i = 0; i < 60; i++) {
      const filter = filters[i % filters.length]!();
      const since = end - Math.floor(rand() * (buckets + 2)) * BUCKET - Math.floor(rand() * BUCKET);
      const until = Math.min(end + BUCKET, since + Math.floor(rand() * (buckets + 3) * BUCKET));
      const query: RunsQuery = { env: envName, since, until, ...filter };
      const all = await queryRunsAllAtOnce(env.RUNMILL, { ...query, limit: 100_000 });
      // Limits from 1 to 1,000, kept to a couple hundred pages per listing.
      let limit = pick([1, 2, 7, 15, 16, 31, 100, 1_000]);
      if (all.length / limit > 200) limit = Math.ceil(all.length / 200);
      // Budgets of one bucket up to the default, most of them far narrower
      // than the window.
      const maxQueryTargets = pick([SHARDS, 2 * SHARDS, 3 * SHARDS, 5 * SHARDS, 800]);
      const label = JSON.stringify({ ...query, limit, maxQueryTargets });

      // One page with room for the whole window is the old listing's page.
      const whole = await queryRunsPage(env.RUNMILL, { ...query, limit }, { maxQueryTargets: 5_000 });
      expect(ids(whole.runs), label).toEqual(ids(all.slice(0, limit)));

      const paged: IndexRow[] = [];
      let after: RunsCursor | undefined;
      for (let page = 0; ; page++) {
        expect(page, label).toBeLessThan(1_000);
        const counter = counted();
        const got = await queryRunsPage(counter.ns, { ...query, limit, after }, { maxQueryTargets });
        pagesRead++;
        expect(counter.calls(), label).toBeLessThanOrEqual(maxQueryTargets);
        expect(got.runs.length, label).toBeLessThanOrEqual(limit);
        if (got.next !== undefined && got.runs.length < limit) {
          // Cut short by the budget: a bucket boundary, at or below the
          // bucket of every row on the page.
          budgetStops++;
          expect(got.next.runId, label).toBeUndefined();
          expect(got.next.createdAt % BUCKET, label).toBe(0);
          for (const r of got.runs) expect(held(r) * BUCKET, label).toBeGreaterThanOrEqual(got.next.createdAt);
        }
        paged.push(...got.runs);
        if (got.next === undefined) break;
        after = got.next;
      }
      expect(ids(paged), label).toEqual(ids(all));
    }
    console.log(`${pagesRead} pages read, ${budgetStops} of them cut short by the read budget`);
    expect(budgetStops).toBeGreaterThan(0);
  });

  it("a cursor from before the read budget, a row's own, still pages strictly", async () => {
    const envName = `waves-oldcursor-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(99);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    await seed(envName, filterRows(rand, end, 4, 4, 15));
    const query: RunsQuery = { env: envName, since: end - 4 * BUCKET, until: end };
    const all = await queryRunsAllAtOnce(env.RUNMILL, { ...query, limit: 100_000 });
    // Resume after each tied row in turn, as a cursor names it.
    for (const at of [0, 3, 14, 15, 16, 40]) {
      const row = all[at]!;
      const got = await queryRunsPage(env.RUNMILL, {
        ...query,
        limit: 10,
        after: { createdAt: row.createdAt, runId: row.runId, ...(row.bucketAt === undefined ? {} : { bucketAt: row.bucketAt }) },
      });
      expect(ids(got.runs)).toEqual(ids(all.slice(at + 1, at + 11)));
    }
  });

  it("pages a listing whose runs change while it is paged to each run once, in the order it began in", async () => {
    // Listed by update, a run that changed between two pages moved above the
    // cursor and was skipped. Listed by creation, a run's place never moves:
    // its row is written again where it was, with its new status.
    const envName = `waves-page-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(7);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    const rows = randomRows(rand, end, 12, 600);
    await seed(envName, rows);
    for (const [limit, maxQueryTargets] of [
      [7, 800],
      [50, SHARDS],
      [13, 2 * SHARDS],
    ] as const) {
      const query: RunsQuery = { env: envName, since: end - 12 * BUCKET, until: end };
      const all = await queryRunsAllAtOnce(env.RUNMILL, { ...query, limit: 10_000 });
      const paged: IndexRow[] = [];
      let after: RunsCursor | undefined;
      for (let page = 0; page < 1_000; page++) {
        const got = await queryRunsPage(env.RUNMILL, { ...query, limit, after }, { maxQueryTargets });
        paged.push(...got.runs);
        if (got.next === undefined) break;
        after = got.next;
        // Between pages a few runs move on: each is written again, through
        // the index object, with a later stamp and another status.
        for (let k = 0; k < 3; k++) {
          const row = rows[Math.floor(rand() * rows.length)]!;
          row.updatedAt = end + page * 10 + k;
          row.status = STATUSES[Math.floor(rand() * STATUSES.length)]!;
          // A run an older engine indexed writes again where its row is.
          const bucket = held(row);
          const shard = shardOf(row.runId, SHARDS);
          const stub = env.RUNMILL.get(env.RUNMILL.idFromName(indexDOName(envName, bucket, shard))) as any;
          const { bucketAt: _held, ...written } = row;
          await stub.upsertIndexRun({ env: envName, key: `${bucket}:${shard}`, row: written });
        }
      }
      expect(paged.map((r) => r.runId)).toEqual(all.map((r) => r.runId));
    }
  });

  it("pages every run once past a row an older engine left in the bucket of a later update", async () => {
    // A run created in B-3 that last changed in B, before the upgrade: its
    // row is in bucket B. It lists with bucket B, after B's own rows, and a
    // cursor at it stays in bucket B.
    const B = Math.floor(Date.now() / BUCKET);
    const row = (bucket: number, k: number, bucketAt?: number): IndexRow => {
      const createdAt = bucket * BUCKET + 60_000 * (k + 1);
      return { runId: newRunId(), taskId: "alpha", status: "completed", queue: "q", createdAt, updatedAt: createdAt + 1, attempts: 1, ...(bucketAt === undefined ? {} : { bucketAt }) };
    };
    const pageAll = async (envName: string, limit: number) => {
      const query: RunsQuery = { env: envName, since: (B - 3) * BUCKET, until: (B + 1) * BUCKET - 1, limit };
      const out: IndexRow[] = [];
      let after: RunsCursor | undefined;
      for (let page = 0; page < 100; page++) {
        const got = await queryRunsPage(env.RUNMILL, { ...query, after });
        out.push(...got.runs);
        if (got.next === undefined) break;
        after = got.next;
      }
      return out;
    };
    const newestFirst = (rows: IndexRow[]) => [...rows].sort((a, b) => b.createdAt - a.createdAt);

    // Six rows in each of buckets B to B-3, and the old row: once the cursor
    // left bucket B, the old row was lost.
    const lostEnv = `waves-legacy-lost-${crypto.randomUUID().slice(0, 8)}`;
    const own = [0, 1, 2, 3].flatMap((back) => Array.from({ length: 6 }, (_, k) => row(B - back, k)));
    const old = row(B - 3, 9, B * BUCKET);
    await seed(lostEnv, [...own, old]);
    const lost = await pageAll(lostEnv, 10);
    const inB = own.filter((r) => Math.floor(r.createdAt / BUCKET) === B);
    expect(lost.map((r) => r.runId)).toEqual(
      [...newestFirst(inB), old, ...newestFirst(own.filter((r) => !inB.includes(r)))].map((r) => r.runId)
    );
    expect(lost.find((r) => r.runId === old.runId)?.bucketAt).toBe(B * BUCKET);

    // Nine rows in B and the old row fill a page of ten, and its cursor is
    // the old row: the rows created in B-2 and B-3 were skipped.
    const skipEnv = `waves-legacy-skip-${crypto.randomUUID().slice(0, 8)}`;
    const nine = Array.from({ length: 9 }, (_, k) => row(B, k));
    const older = [2, 3].flatMap((back) => Array.from({ length: 6 }, (_, k) => row(B - back, k)));
    const old2 = row(B - 3, 9, B * BUCKET);
    await seed(skipEnv, [...nine, old2, ...older]);
    const skipped = await pageAll(skipEnv, 10);
    expect(skipped.map((r) => r.runId)).toEqual([...newestFirst(nine), old2, ...newestFirst(older)].map((r) => r.runId));
  });

  it("what a listing costs on the default layout: 7 and 30 day first pages, and a sparse filter over 30 days", async () => {
    // Thousands of fresh objects run the local runtime out of SQLite memory,
    // so these listings read a namespace held in memory, which answers the
    // way an index object does and counts the calls.
    const now = wellIntoTheHour();
    const rows: IndexRow[] = [];
    for (let i = 0; i < 150; i++) {
      rows.push({ runId: newRunId(), taskId: "alpha", status: "completed", queue: "q", createdAt: now - i * 1_000, updatedAt: now, attempts: 1 });
    }
    // The one run the sparse filter matches: created 20 days ago, and parked.
    const parked: IndexRow = { runId: newRunId(), taskId: "approve", status: "waiting", queue: "q", createdAt: now - 20 * 86_400_000, updatedAt: now - 20 * 86_400_000, attempts: 1 };
    rows.push(parked);
    const mem = memoryIndex(rows);
    const window = (days: number) => ({ env: "mem", since: now - days * 86_400_000, until: now + 3_600_000 });

    mem.calls = 0;
    const week = await queryRunsPage(mem.ns, { ...window(7), limit: 100 });
    const weekCalls = mem.calls;
    mem.calls = 0;
    const month = await queryRunsPage(mem.ns, { ...window(30), limit: 100 });
    const monthCalls = mem.calls;
    expect(week.runs).toHaveLength(100);
    expect(month.runs).toHaveLength(100);
    expect([weekCalls, monthCalls]).toEqual([8, 8]);

    const perRequest: number[] = [];
    const found: IndexRow[] = [];
    let after: RunsCursor | undefined;
    for (;;) {
      mem.calls = 0;
      const page = await queryRunsPage(mem.ns, { ...window(30), taskId: "approve", limit: 100, after });
      perRequest.push(mem.calls);
      found.push(...page.runs);
      if (page.next === undefined) break;
      after = page.next;
    }
    console.log(
      `first page: 7 days ${weekCalls} object calls, 30 days ${monthCalls}; ` +
        `sparse filter over 30 days: ${perRequest.join(" + ")} = ${perRequest.reduce((a, b) => a + b, 0)} over ${perRequest.length} requests`
    );
    expect(found.map((r) => r.runId)).toEqual([parked.runId]);
    // 722 hourly buckets on 4 shards, 800 objects a request.
    expect(perRequest).toEqual([800, 800, 800, 488]);

    // A window from the epoch is read back `MAX_LIST_SPAN_MS` from its end,
    // 366 days, and paged there in requests of 800 objects.
    let pages = 0;
    let total = 0;
    after = undefined;
    for (;;) {
      mem.calls = 0;
      const page = await queryRunsPage(mem.ns, { env: "mem", since: 0, until: now + 3_600_000, taskId: "none", after });
      pages++;
      total += mem.calls;
      expect(mem.calls).toBeLessThanOrEqual(800);
      if (page.next === undefined) break;
      after = page.next;
    }
    const spanBuckets = Math.floor((now + 3_600_000) / BUCKET) - Math.floor((now + 3_600_000 - MAX_LIST_SPAN_MS) / BUCKET) + 1;
    expect(total).toBe(spanBuckets * SHARDS);
    expect(pages).toBe(Math.ceil((spanBuckets * SHARDS) / 800));
  });

  it("a first page of an unfiltered 7 day listing reads the newest buckets only once they fill it", async () => {
    const envName = `waves-7d-${crypto.randomUUID().slice(0, 8)}`;
    const now = wellIntoTheHour();
    // A busy hour: 150 runs created in the last few minutes, and a quiet week
    // behind them.
    const rows: IndexRow[] = [];
    for (let i = 0; i < 150; i++) {
      rows.push({ runId: newRunId(), taskId: "alpha", status: "completed", queue: "q", createdAt: now - i * 1_000, updatedAt: now, attempts: 1 });
    }
    for (let d = 1; d <= 6; d++) {
      rows.push({ runId: newRunId(), taskId: "beta", status: "failed", queue: "q", createdAt: now - d * 86_400_000, updatedAt: now - d * 86_400_000, attempts: 1 });
    }
    await seed(envName, rows);
    const query: RunsQuery = { env: envName, since: now - 7 * 86_400_000, until: now + 3_600_000, limit: 100 };
    const after = counted();
    const got = await queryRuns(after.ns, query);
    // The all-at-once listing's answer, worked out rather than read: reading
    // 680 fresh objects runs the local runtime out of SQLite memory.
    const want = [...rows].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100);
    expect(ids(got)).toEqual(ids(want));
    // It read one object per bucket per shard: 170 hourly buckets on 4 shards.
    const before = indexTargets(query.since, query.until, SHARDS, BUCKET, 5_000).length;
    console.log(`7 day first page: ${before} object calls before, ${after.calls()} after`);
    expect(before).toBe(680);
    // The hour ahead and the current hour, on 4 shards.
    expect(after.calls()).toBe(8);
  });
});
