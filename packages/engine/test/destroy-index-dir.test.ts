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
 * may have created one that never joined (`legacyIndexBounds`), or across
 * the whole window when the destroy asks for `full` or the directory cannot
 * vouch for itself.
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
import {
  INDEX_LEGACY_MARGIN_MS,
  indexWalkPage,
  legacyIndexBounds,
  legacyIndexRange,
  type IndexPlace,
} from "../src/destroy";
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
    full?: boolean;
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

/** Start a walk over a window of its own and wait for it to finish. */
async function destroyWindow(since: number, until: number, full?: boolean): Promise<DestroyProgress> {
  const handle = await destroyer().startDestroy({ env: testEnv, since, until, queueKeys: ["solo"], scheduleKeys: [], full });
  expect(handle.started).toBe(true);
  return finished();
}

const indexDir = () => stub<IndexDirStub>(indexDirDOName(testEnv));
const listed = async () =>
  indexDir().indexDirList({ env: testEnv, from: { bucket: 0, shard: 0 }, lastBucket: Number.MAX_SAFE_INTEGER, limit: 1_000 });

/** Write a row as an engine from before the index directory did: without joining it. */
async function writeUnlisted(at: { bucket: number; shard: number; row: IndexRow }): Promise<void> {
  setIndexDirOff(testEnv, true);
  try {
    await writeRow(at);
  } finally {
    setIndexDirOff(testEnv, false);
  }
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
    // The directory listed only objects the walk wiped, so it lists nothing.
    // It keeps its opening, which the next destroy has to go on.
    const dir = await listed();
    expect(dir.places).toEqual([]);
    expect(dir.openedAt).toBeTypeOf("number");
  });

  it("visits one object per populated bucket when runs are spread over the window", { timeout: 90_000 }, async () => {
    // A run now, which gives the environment its queue directory, and rows
    // of runs listed every three days, as a deployment that runs a task now
    // and then would leave them: thirty objects across the window.
    const [runId] = await runSome(1);
    const now = Date.now();
    const spread = Array.from({ length: 30 }, (_, i) => rowAt(now - (i * 3 + 1) * DAY));
    for (const at of spread) await writeRow(at);
    count();
    start90d(now);
    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(31);
    expect(final.destroyed.indexBuckets).toBe(31);
    const scans = calls("index.indexScan");
    const wipes = calls("index.deleteListedRows");
    console.log(`[issue 61] 30 buckets over 90 days: indexScan ${scans}, deleteListedRows ${wipes}`);
    // The thirty, and the legacy range of three buckets around the run.
    expect(scans).toBeGreaterThanOrEqual(30 + 3 * SHARDS);
    expect(scans).toBeLessThanOrEqual(30 + 4 * SHARDS);
    expect(wipes).toBe(30 + 3 * SHARDS);
    expect(await rowsIn(spread.map((at) => at.bucket))).toEqual([]);
    await expect(stub<{ getState(): Promise<RunSnapshot> }>(runDOName(testEnv, runId!)).getState()).rejects.toThrow();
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

  it("finds an index object that joins between two the walk already read", { timeout: 90_000 }, async () => {
    // A run now, then rows on objects 80 and 60 days back. The walk reads
    // the directory once and gets all of them, the legacy range around the
    // run included, which is the whole window's last page.
    const ids = await runSome(2);
    const now = Date.now();
    const early = Array.from({ length: 24 }, () => rowAt(now - 80 * DAY));
    const middle = Array.from({ length: 8 }, () => rowAt(now - 60 * DAY));
    for (const at of [...early, ...middle]) await writeRow(at);
    // Slow every run destroy down, so the walk is still 80 days back when
    // the write lands.
    setChaosInjector(testEnv, { seed: 2, rate: 1, modes: ["delay"], delayMs: 200, roles: ["run"], methods: ["destroy"] });
    start90d(now);
    await waitFor(
      async () => (await destroyer().destroyProgress({ env: testEnv }))!,
      (p) => p.phase === "runs" && p.matched > 0
    );
    // A run listed 30 days back, on an object nobody had created: it joins
    // the directory after the walk read it, at a place between two objects
    // that read returned, and outside the legacy range.
    const late = rowAt(now - 30 * DAY);
    await writeRow(late);
    const progress = (await destroyer().destroyProgress({ env: testEnv }))!;
    expect(progress.phase).toBe("runs");
    expect(Number(progress.cursor!.split(":")[1])).toBeLessThan(Math.floor((now - 60 * DAY) / HOUR));

    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(ids.length + early.length + middle.length + 1);
    expect(final.destroyed.runs).toBe(ids.length);
    expect(await rowsIn([late.bucket])).toEqual([]);
  });

  it("finds an object an older engine created within a day of the directory opening, and the rest with full", { timeout: 90_000 }, async () => {
    // The directory opens with this run. Then an engine from before it,
    // still running during a gradual deployment, lists two runs: one a few
    // hours ahead, inside the day's margin, and one two days ahead, outside.
    await runSome(1);
    const now = Date.now();
    const soon = rowAt(now + 3 * HOUR);
    const later = rowAt(now + 2 * DAY);
    await writeUnlisted(soon);
    await writeUnlisted(later);

    const first = await destroyWindow(now - 2 * HOUR, now + 3 * DAY);
    expect(first.status).toBe("completed");
    expect(first.matched).toBe(2);
    expect(await rowsIn([soon.bucket])).toEqual([]);
    // Past the margin the default walk cannot see it. That is the gap `full`
    // is for.
    expect((await rowsIn([later.bucket])).map((r) => r.runId)).toEqual([later.row.runId]);

    const full = await destroyWindow(now - 2 * HOUR, now + 3 * DAY, true);
    expect(full.status).toBe("completed");
    expect(full.matched).toBe(1);
    expect(await rowsIn([later.bucket])).toEqual([]);
  });

  it("visits every bucket for an environment with no queue directory to bound its legacy range", { timeout: 90_000 }, async () => {
    // An environment from before the queue directory, whose queues never
    // dispatched since: its index objects joined neither directory.
    const now = Date.now();
    const rows = [rowAt(now - DAY), rowAt(now - 5 * HOUR), rowAt(now)];
    for (const at of rows) await writeUnlisted(at);
    count();
    const final = await destroyWindow(now - 2 * DAY, now + HOUR);
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(3);
    expect(await rowsIn(rows.map((at) => at.bucket))).toEqual([]);
    // Every bucket of the window, as the walk before the directory did.
    expect(calls("index.indexScan")).toBeGreaterThanOrEqual(50 * SHARDS);
  });

  it("keeps the legacy bounds across a destroy, so destroying it again after reuse still finds old objects", { timeout: 90_000 }, async () => {
    // An object an older engine created a few hours ahead, then a run on
    // this engine, which opens the directory.
    const now = Date.now();
    const old = rowAt(now + 5 * HOUR);
    await writeUnlisted(old);
    await runSome(2);

    // A destroy whose window stops short of that object. It wipes the queue
    // directory the legacy bounds came from.
    const first = await destroyWindow(now - DAY, now + HOUR);
    expect(first.status).toBe("completed");
    expect(first.matched).toBe(2);
    expect((await listed()).openedAt).toBeTypeOf("number");

    // The environment is used again, by a write that queues nothing, so it
    // has no queue directory now. A wider destroy still has the bounds the
    // first one worked out, and does not need a full walk to use them.
    const reused = rowAt(now);
    await writeRow(reused);
    count();
    const second = await destroyWindow(now - DAY, now + 6 * HOUR);
    expect(second.status).toBe("completed");
    expect(second.matched).toBe(2);
    expect(await rowsIn([old.bucket, reused.bucket])).toEqual([]);
    // About eight buckets around the first run, not the window's thirty-one.
    expect(calls("index.indexScan")).toBeLessThanOrEqual(10 * SHARDS);
  });
});

describe("the index directory over time", () => {
  it("forgets an index object retention reclaims, and lists it again when it is written again", { timeout: 30_000 }, async () => {
    const at = rowAt(Date.now());
    const place = { bucket: at.bucket, shard: at.shard };
    // A row whose retention is up at once: the object's alarm prunes it,
    // finds itself empty, and reclaims itself.
    await writeRow({ ...at, row: { ...at.row, pruneAt: Date.now() + 300 } });
    expect((await listed()).places).toContainEqual(place);
    await waitFor(listed, (dir) => dir.places.length === 0, 20_000);
    expect(await rowsIn([at.bucket])).toEqual([]);

    // The same run's row again, on the same object, now with no retention.
    await writeRow({ ...at, row: { ...at.row, updatedAt: at.row.updatedAt + 1 } });
    expect((await listed()).places).toContainEqual(place);
    expect(await rowsIn([at.bucket])).toHaveLength(1);
  });
});

describe("the index objects a destroy visits", () => {
  const H = HOUR;

  it("bound the legacy range by the first queue admission and a day past the directory's opening", () => {
    const m = INDEX_LEGACY_MARGIN_MS;
    const now = 3_000 * H;
    // Born with the directory: the first dispatch and the first index write.
    expect(legacyIndexBounds({ bucketMs: H, now, firstAdmittedAt: 2_000 * H + 5, dirOpenedAt: 2_000 * H + 9 })).toEqual({
      from: 1_999 * H + 5,
      to: 2_000 * H + 9 + m,
    });
    // Upgraded: its history up to the upgrade.
    expect(legacyIndexBounds({ bucketMs: H, now, firstAdmittedAt: 10 * H, dirOpenedAt: 2_500 * H })).toEqual({
      from: 9 * H,
      to: 2_500 * H + m,
    });
    // The directory opened long before any queue admitted a run.
    expect(legacyIndexBounds({ bucketMs: H, now, firstAdmittedAt: 2_900 * H, dirOpenedAt: 10 * H })).toBeUndefined();
    // Nothing to vouch with: no directory, or no queue directory. Everything
    // up to the directory's opening, or now, is legacy.
    expect(legacyIndexBounds({ bucketMs: H, now, firstAdmittedAt: 1_000 * H })).toEqual({ from: 0, to: now + m });
    expect(legacyIndexBounds({ bucketMs: H, now, dirOpenedAt: 1_000 * H })).toEqual({ from: 0, to: 1_000 * H + m });
    expect(legacyIndexBounds({ bucketMs: H, now })).toEqual({ from: 0, to: now + m });
  });

  it("clip the legacy bounds to the window, or take the whole window for a full destroy", () => {
    const window = { firstBucket: 100, lastBucket: 3_000, bucketMs: H };
    expect(legacyIndexRange({ ...window, bounds: { from: 1_999 * H, to: 2_025 * H } })).toEqual([1_999, 2_025]);
    expect(legacyIndexRange({ ...window, bounds: { from: 0, to: 9_000 * H } })).toEqual([100, 3_000]);
    // Bounds that end before the window begins.
    expect(legacyIndexRange({ ...window, bounds: { from: 10 * H, to: 50 * H } })).toBeUndefined();
    expect(legacyIndexRange(window)).toBeUndefined();
    expect(legacyIndexRange({ ...window, full: true })).toEqual([100, 3_000]);
    expect(legacyIndexRange({ ...window, bounds: { from: 10 * H, to: 50 * H }, full: true })).toEqual([100, 3_000]);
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
