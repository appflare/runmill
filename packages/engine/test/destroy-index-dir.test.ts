/**
 * An environment destroy visits the index objects that can hold a row, not
 * every bucket of its window (issue #61).
 *
 * The default window is 90 days, which is 2,161 hourly buckets on four
 * shards: 8,644 index objects, each a SQLite database to open, read in the
 * `runs` phase and asked again in the `index` phase, for an environment that
 * may have run a handful of runs in one hour. The walk now reads the
 * environment's index directory, which every index object joins before it
 * creates its storage, and visits every bucket only where an older engine
 * may have created one that never joined (`legacyIndexRange`).
 *
 * The calls are counted with the chaos seam at rate 0, which wraps every
 * call one engine object makes to another and faults none. This namespace is
 * paced at six calls a tick, so a walk over every bucket of 90 days would
 * take more than a thousand ticks a phase, and these tests would time out.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  destroyerDOName,
  indexDirDOName,
  indexDOName,
  newRunId,
  queueDOName,
  runDOName,
  shardOf,
  type DestroyHandle,
  type DestroyProgress,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { indexWalkPage, legacyIndexRange, type IndexPlace } from "../src/destroy";
import { chaosMethodCounts, setChaosInjector, setIndexDirOff } from "../src/test-hooks";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_DESTROY: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface IndexStub {
  upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
  indexQuery(args: { env: string; key: string; since: number; until: number; limit: number }): Promise<IndexRow[]>;
}

interface IndexDirStub {
  indexDirList(args: {
    env: string;
    from: IndexPlace;
    lastBucket: number;
    limit: number;
  }): Promise<{ openedAt?: number; places: IndexPlace[] }>;
}

interface DestroyerStub {
  startDestroy(args: {
    env: string;
    since: number;
    until: number;
    queueKeys: string[];
    scheduleKeys: string[];
  }): Promise<DestroyHandle>;
  destroyProgress(args: { env: string }): Promise<DestroyProgress | undefined>;
}

const HOUR = DEFAULT_INDEX_BUCKET_MS;
const DAY = 24 * HOUR;
const SHARDS = DEFAULT_INDEX_SHARDS;

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `dixd${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
  setIndexDirOff(testEnv, false);
});

const ns = () => env.RUNMILL_DESTROY;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const queue = () => stub<QueueStub>(queueDOName(testEnv, "solo"));
const index = (bucket: number, shard: number) => stub<IndexStub>(indexDOName(testEnv, bucket, shard));
const destroyer = () => stub<DestroyerStub>(destroyerDOName(testEnv));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 45_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function runSome(n: number): Promise<RunId[]> {
  const ids: RunId[] = [];
  for (let i = 0; i < n; i++) {
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: superjson.stringify({ n: i }),
    });
    ids.push(runId);
  }
  await waitFor(
    () => queue().stats(),
    (s) => s.pending === 0 && s.executing === 0
  );
  return ids;
}

/** Count every call between objects in this environment, faulting none. */
const count = () => setChaosInjector(testEnv, { seed: 1, rate: 0 });
const calls = (method: string) => chaosMethodCounts(testEnv)[method] ?? 0;

/** Start a walk over the default 90 days, the way `destroyEnvironment` does. */
function start90d(now = Date.now()) {
  const window = { since: now - 90 * DAY, until: now + HOUR };
  return {
    ...window,
    handle: destroyer().startDestroy({ env: testEnv, ...window, queueKeys: ["solo"], scheduleKeys: [] }),
  };
}

const finished = () =>
  waitFor(
    async () => (await destroyer().destroyProgress({ env: testEnv }))!,
    (p) => p !== undefined && p.status !== "running",
    60_000
  );

/** Every row the index objects of these buckets hold. */
async function rowsIn(buckets: number[]): Promise<IndexRow[]> {
  const rows: IndexRow[] = [];
  for (const bucket of buckets) {
    for (let shard = 0; shard < SHARDS; shard++) {
      rows.push(
        ...(await index(bucket, shard).indexQuery({
          env: testEnv,
          key: `${bucket}:${shard}`,
          since: 0,
          until: Number.MAX_SAFE_INTEGER,
          limit: 1_000,
        }))
      );
    }
  }
  return rows;
}

/** A row as a run listed at `listedAt` writes it. */
function rowAt(listedAt: number): { bucket: number; shard: number; row: IndexRow } {
  const runId = newRunId();
  const row: IndexRow = {
    runId,
    taskId: "simple",
    status: "completed",
    createdAt: listedAt,
    listedAt,
    updatedAt: listedAt,
  };
  return { bucket: Math.floor(listedAt / HOUR), shard: shardOf(runId, SHARDS), row };
}

async function writeRow(at: { bucket: number; shard: number; row: IndexRow }): Promise<void> {
  await index(at.bucket, at.shard).upsertIndexRun({ env: testEnv, key: `${at.bucket}:${at.shard}`, row: at.row });
}

describe("an environment destroy over the default window", () => {
  it("visits a few index objects for a few runs, and still removes them all", { timeout: 90_000 }, async () => {
    const ids = await runSome(3);
    const bucket = Math.floor(Date.now() / HOUR);
    count();
    const { handle } = start90d();
    expect((await handle).started).toBe(true);
    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(3);
    expect(final.destroyed.runs).toBe(3);
    expect(final.destroyed.indexBuckets).toBeGreaterThan(0);

    // Three buckets around the first run, on four shards, are what either
    // phase visits: the legacy range of an environment born with the
    // directory. A tick that runs out of calls inside an object's runs reads
    // that object again, which this namespace's six calls a tick do a few
    // times. Every bucket of the window would be 8,644 objects a phase.
    const scans = calls("index.indexScan");
    const wipes = calls("index.deleteListedRows");
    console.log(`[issue 61] a few runs, 90 days: indexScan ${scans}, deleteListedRows ${wipes}`);
    expect(scans).toBeLessThanOrEqual(4 * SHARDS);
    expect(wipes).toBeLessThanOrEqual(3 * SHARDS);

    for (const runId of ids) {
      await expect(stub<{ getState(): Promise<RunSnapshot> }>(runDOName(testEnv, runId)).getState()).rejects.toThrow();
    }
    expect(await rowsIn([bucket - 1, bucket, bucket + 1])).toEqual([]);
    // The directory listed only objects the walk wiped, so it is gone too.
    expect(
      await stub<IndexDirStub>(indexDirDOName(testEnv)).indexDirList({
        env: testEnv,
        from: { bucket: 0, shard: 0 },
        lastBucket: Number.MAX_SAFE_INTEGER,
        limit: 1_000,
      })
    ).toEqual({ places: [] });
  });

  it("visits one object per populated bucket when runs are spread over the window", { timeout: 90_000 }, async () => {
    // Rows of runs listed every three days, as a deployment that runs a task
    // now and then would leave them: thirty objects across the window.
    const now = Date.now();
    const spread = Array.from({ length: 30 }, (_, i) => rowAt(now - (i * 3 + 1) * DAY));
    for (const at of spread) await writeRow(at);
    count();
    start90d(now);
    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(30);
    expect(final.destroyed.indexBuckets).toBe(30);
    const scans = calls("index.indexScan");
    const wipes = calls("index.deleteListedRows");
    console.log(`[issue 61] 30 buckets over 90 days: indexScan ${scans}, deleteListedRows ${wipes}`);
    // No queue ever admitted anything here, so there is no legacy range.
    expect(scans).toBe(30);
    expect(wipes).toBe(30);
    expect(await rowsIn(spread.map((at) => at.bucket))).toEqual([]);
  });

  it("destroys the index an older engine wrote, which never joined the directory", { timeout: 90_000 }, async () => {
    // Runs on an engine from before the directory: their index objects
    // never joined it. Their queue shard joined the queue directory, as it
    // did then.
    setIndexDirOff(testEnv, true);
    const old = await runSome(4);
    // A row a run on a virtual clock an hour ahead would have written.
    const ahead = rowAt(Date.now() + HOUR);
    await writeRow(ahead);
    setIndexDirOff(testEnv, false);
    // And runs after the upgrade, which open the directory.
    const later = await runSome(2);
    const bucket = Math.floor(Date.now() / HOUR);

    count();
    start90d();
    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(old.length + later.length + 1);
    expect(final.destroyed.runs).toBe(old.length + later.length);
    for (const runId of [...old, ...later]) {
      await expect(stub<{ getState(): Promise<RunSnapshot> }>(runDOName(testEnv, runId)).getState()).rejects.toThrow();
    }
    expect(await rowsIn([bucket - 1, bucket, bucket + 1, ahead.bucket])).toEqual([]);
    // Still the legacy range of a few buckets, not the window.
    const scans = calls("index.indexScan");
    console.log(`[issue 61] older engine's index, 90 days: indexScan ${scans}`);
    expect(scans).toBeLessThanOrEqual(6 * SHARDS);
  });

  it("removes a row written to a new index object while the walk is running", { timeout: 90_000 }, async () => {
    const ids = await runSome(12);
    const bucket = Math.floor(Date.now() / HOUR);
    // Slow every run destroy down, so the walk is still on this bucket's
    // runs when the write lands.
    setChaosInjector(testEnv, { seed: 2, rate: 1, modes: ["delay"], delayMs: 150, roles: ["run"], methods: ["destroy"] });
    const { until } = start90d();
    const lastBucket = Math.floor(until / HOUR);
    await waitFor(
      async () => (await destroyer().destroyProgress({ env: testEnv }))!,
      (p) => p.phase === "runs"
    );
    // A run listed in the window's newest bucket, which no object held before
    // the walk started: its object joins the directory as it is created.
    const late = rowAt(lastBucket * HOUR + 1);
    await writeRow(late);
    const progress = (await destroyer().destroyProgress({ env: testEnv }))!;
    expect(progress.phase).toBe("runs");
    expect(Number(progress.cursor!.split(":")[1])).toBeLessThan(lastBucket);

    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(ids.length + 1);
    expect(final.destroyed.runs).toBe(ids.length);
    expect(await rowsIn([bucket, lastBucket])).toEqual([]);
  });
});

describe("the index objects a destroy visits", () => {
  const H = HOUR;

  it("bound the legacy range by the first queue admission and the directory's opening", () => {
    const window = { firstBucket: 100, lastBucket: 3_000, bucketMs: H };
    // Born with the directory: the first dispatch and the first index write.
    expect(legacyIndexRange({ ...window, firstAdmittedAt: 2_000 * H + 5, dirOpenedAt: 2_000 * H + 9 })).toEqual([
      1_999, 2_001,
    ]);
    // Upgraded: its history up to the upgrade, as far back as the window goes.
    expect(legacyIndexRange({ ...window, firstAdmittedAt: 10 * H, dirOpenedAt: 2_500 * H })).toEqual([100, 2_501]);
    // Never upgraded: everything since the first admission.
    expect(legacyIndexRange({ ...window, firstAdmittedAt: 1_000 * H })).toEqual([999, 3_000]);
    // Never admitted anything: no run, so no index object outside the directory.
    expect(legacyIndexRange({ ...window, dirOpenedAt: 1_000 * H })).toBeUndefined();
    // Upgraded before the window began.
    expect(legacyIndexRange({ ...window, firstAdmittedAt: 10 * H, dirOpenedAt: 50 * H })).toBeUndefined();
  });

  it("merge the directory with the legacy range without stepping over either", () => {
    const p = (bucket: number, shard: number) => ({ bucket, shard });
    // Both sources whole: their union, in walk order, and the end.
    expect(
      indexWalkPage({ from: p(0, 0), listed: [p(3, 1), p(9, 0)], limit: 10, shards: 2, lastBucket: 20, legacy: [4, 5] })
    ).toEqual({ places: [p(3, 1), p(4, 0), p(4, 1), p(5, 0), p(5, 1), p(9, 0)], end: true });
    // A full directory page is cut at its last object: the legacy objects
    // after it wait for the next page, which starts there.
    expect(
      indexWalkPage({ from: p(0, 0), listed: [p(1, 0), p(2, 0)], limit: 2, shards: 2, lastBucket: 20, legacy: [2, 3] })
    ).toEqual({ places: [p(1, 0), p(2, 0)], end: false });
    // A cut legacy range bounds the directory objects after it.
    expect(
      indexWalkPage({ from: p(0, 0), listed: [p(9, 0)], limit: 3, shards: 2, lastBucket: 20, legacy: [1, 5] })
    ).toEqual({ places: [p(1, 0), p(1, 1), p(2, 0)], end: false });
    // From partway through the legacy range, and past the window.
    expect(
      indexWalkPage({ from: p(5, 1), listed: [], limit: 10, shards: 2, lastBucket: 6, legacy: [1, 9] })
    ).toEqual({ places: [p(5, 1), p(6, 0), p(6, 1)], end: true });
    expect(indexWalkPage({ from: p(7, 0), listed: [], limit: 10, shards: 2, lastBucket: 6, legacy: [1, 9] })).toEqual({
      places: [],
      end: true,
    });
  });
});
