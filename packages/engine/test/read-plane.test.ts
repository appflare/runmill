/**
 * Run objects write status rows to index objects selected by environment,
 * time bucket, and a shard derived from the run id. Time-window queries read
 * each matching shard and merge the results without using D1.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunId,
  chaosFaults,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  newRunId,
  setChaosInjector,
  shardOf,
  indexDOName,
  parseDuration,
  tagDOName,
  type IndexRow,
  queryRuns,
  queryRunsPage,
  type RunsCursor,
  queueDOName,
  runDOName,
  type QueueStats,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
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
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string; tags?: string[] }): Promise<unknown>;
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
  destroy(): Promise<unknown>;
  cancel(): Promise<unknown>;
  resume(): Promise<unknown>;
}

/** Poll a run until its status is `status`. */
async function statusOf(run: RunStub, status: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while ((await run.getState()).status !== status) {
    if (Date.now() > deadline) throw new Error(`the run never reached ${status}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The statuses one index or tag object holds for `runId`. */
const rowsIn = (name: string, runId: RunId) =>
  runInDurableObject(
    env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as DurableObjectStub,
    async (_i, state) => {
      try {
        return state.storage.sql
          .exec(`SELECT status FROM index_run WHERE run_id = ?`, runId)
          .toArray()
          .map((r) => String(r.status));
      } catch {
        return []; // An object that never took a row has no table.
      }
    }
  );

/** Wait until the chaos log holds `n` faults. */
async function faults(n: number): Promise<ReturnType<typeof chaosFaults>> {
  const deadline = Date.now() + 5_000;
  while (chaosFaults(testEnv).length < n) {
    if (Date.now() > deadline) throw new Error(`only ${chaosFaults(testEnv).length} faults`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return chaosFaults(testEnv);
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `rp${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);

async function drainQueue(queue: string, taskId: string, payloads: unknown[]): Promise<string[]> {
  const q = stub<QueueStub>(queueDOName(testEnv, queue));
  const ids: string[] = [];
  for (const p of payloads) {
    const { runId } = await q.enqueue({ env: testEnv, queue, taskId, payload: payload(p) });
    ids.push(runId);
  }
  const deadline = Date.now() + 20_000;
  for (;;) {
    const s = await q.stats();
    if (s.pending + s.executing + s.parked === 0) return ids;
    if (Date.now() > deadline) throw new Error("queue did not drain");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function pollQuery(
  args: Parameters<typeof queryRuns>[1],
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await queryRuns(env.RUNMILL, args);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`query never converged; last: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const window = () => ({ since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("4h") });

describe("sharded read plane", () => {
  it("lists runs across shards with status and task filters", async () => {
    const okIds = await drainQueue("simple", "simple", [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    const boomIds = await drainQueue("boom", "boom", [null, null, null]);

    const failed = await pollQuery(
      { env: testEnv, ...window(), status: "failed" },
      (rows) => rows.length === 3
    );
    expect(new Set(failed.map((r) => r.runId))).toEqual(new Set(boomIds));
    expect(failed.every((r) => r.taskId === "boom" && r.errorName === "AbortRunError")).toBe(true);

    const completed = await pollQuery(
      { env: testEnv, ...window(), status: "completed" },
      (rows) => rows.length === 5
    );
    expect(new Set(completed.map((r) => r.runId))).toEqual(new Set(okIds));

    const byTask = await queryRuns(env.RUNMILL, { env: testEnv, ...window(), taskId: "simple" });
    expect(byTask).toHaveLength(5);

    const limited = await queryRuns(env.RUNMILL, { env: testEnv, ...window(), limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it("environments are isolated in the index", async () => {
    await drainQueue("simple", "simple", [{ n: 1 }]);
    const other = await queryRuns(env.RUNMILL, { env: "some-other-env", ...window() });
    expect(other).toHaveLength(0);
  });

  it("a run that crosses a time bucket keeps its one row in the bucket it was listed in", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "gate"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "gate",
      taskId: "gate",
      payload: payload({ token: `move-${testEnv}` }),
    });

    // Parked in the current bucket first.
    const [parked] = (
      await pollQuery({ env: testEnv, ...window(), status: "waiting" }, (rows) => rows.some((r) => r.runId === runId))
    ).filter((r) => r.runId === runId);
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const created = Math.floor(parked!.listedAt / DEFAULT_INDEX_BUCKET_MS);

    // Jump the run's virtual clock two buckets ahead, then finish it there.
    const run = stub<RunStub>(runDOName(testEnv, runId));
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    await run.completeWaitpoint(`move-${testEnv}`, payload({ done: true }));

    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const rows = await pollQuery(
      { env: testEnv, ...win },
      (r) => r.some((x) => x.runId === runId && x.status === "completed")
    );
    expect(rows.filter((r) => r.runId === runId)).toHaveLength(1);
    // The finish replaced the row where the run was listed, and wrote
    // nothing in the bucket of its own time.
    expect(await rowsIn(indexDOName(testEnv, created, shard), runId)).toEqual(["completed"]);
    expect(await rowsIn(indexDOName(testEnv, created + 2, shard), runId)).toEqual([]);
    // A window that ends before the finish still lists it, finished: it is
    // ordered and found by when it was first listed.
    const early = { since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("10m") };
    const listed = (await queryRuns(env.RUNMILL, { env: testEnv, ...early })).filter((r) => r.runId === runId);
    expect(listed.map((r) => r.status)).toEqual(["completed"]);
  });
});

describe("index and tag rows under out-of-order writes", () => {
  // A run's index writes can land out of order: `start` awaits its first
  // write while a repeated start or a rescue resume runs the pass and settles
  // the run, so a retried `running` write can arrive after `completed`.
  for (const role of ["index", "tag"] as const) {
    it(`the ${role} row keeps a finished status against a late live write and an older write`, async () => {
      const envName = `index-order-${role}-${Date.now()}`;
      const name = role === "index" ? indexDOName(envName, 1, 0) : tagDOName(envName, "t");
      const stub = env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as {
        upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
        upsertTagRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
      };
      const upsert = (row: IndexRow) =>
        role === "index"
          ? stub.upsertIndexRun({ env: envName, key: "1:0", row })
          : stub.upsertTagRun({ env: envName, key: "t", row });
      const stored = () =>
        runInDurableObject(stub as unknown as DurableObjectStub, async (_i, state) =>
          state.storage.sql
            .exec(`SELECT run_id, status, updated_at FROM index_run ORDER BY run_id`)
            .toArray()
            .map((r) => `${r.run_id}:${r.status}@${r.updated_at}`)
        );
      // A tag object also sends each row to live views, which must not see
      // the writes the listing drops.
      const live: string[] = [];
      let ws: WebSocket | undefined;
      if (role === "tag") {
        const res = await (stub as unknown as DurableObjectStub).fetch(
          `https://runmill/stream?env=${envName}&tag=t`,
          { headers: { Upgrade: "websocket" } }
        );
        ws = res.webSocket!;
        ws.accept();
        ws.addEventListener("message", (evt) => {
          const msg = JSON.parse(String((evt as MessageEvent).data)) as { type: string; run?: IndexRow };
          if (msg.type === "run") live.push(`${msg.run!.runId}:${msg.run!.status}@${msg.run!.updatedAt}`);
        });
      }
      const base = { taskId: "simple", queue: "q", createdAt: 1_000, listedAt: 1_000 } as const;
      const row = (runId: string, status: IndexRow["status"], updatedAt: number): IndexRow => ({
        ...base,
        runId: runId as RunId,
        status,
        updatedAt,
      });

      // In order: queued, running, completed.
      await upsert(row("run_a", "running", 1_000));
      await upsert(row("run_a", "completed", 2_000));
      // The start's retried `running` write, computed before the completion.
      await upsert(row("run_a", "running", 1_000));
      // A live status stamped later still does not reopen a finished run.
      await upsert(row("run_a", "waiting", 3_000));
      // A live row takes a newer live write and drops an older one.
      await upsert(row("run_b", "waiting", 2_000));
      await upsert(row("run_b", "running", 1_500));
      await upsert(row("run_b", "running", 2_500));
      // A finished row still takes a newer finished write.
      await upsert(row("run_c", "failed", 1_000));
      await upsert(row("run_c", "canceled", 1_200));
      expect(await stored()).toEqual(["run_a:completed@2000", "run_b:running@2500", "run_c:canceled@1200"]);
      if (ws) {
        await new Promise((r) => setTimeout(r, 100));
        ws.close();
        expect(live).toEqual([
          "run_a:running@1000",
          "run_a:completed@2000",
          "run_b:waiting@2000",
          "run_b:running@2500",
          "run_c:failed@1000",
          "run_c:canceled@1200",
        ]);
      }
    });
  }
});

describe("index rows across a bucket boundary under a slow write", () => {
  // A new run's first index write goes out alongside its body. If that write
  // is slow, the run can park, and the clock can cross a bucket by the time
  // it settles. Every write of a run goes to the bucket it was listed in,
  // so the slow `running` write and the settle meet in one object, which
  // keeps the newer.
  it("leaves one finished row, in the bucket the run was listed in", async () => {
    const runId = newRunId();
    const tag = `xb-${testEnv}`;
    const token = `xb-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    // Exactly the run's first index write, held back before it reaches the
    // index object.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 2_000,
      maxFaults: 1,
    });
    const startArgs = { env: testEnv, runId, taskId: "gate", payload: payload({ token }), tags: [tag] };
    const first = run.start(startArgs);
    const slowBucket = (await faults(1))[0]!.target;
    await statusOf(run, "waiting");
    // Two buckets later, the run settles while that write is still out.
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    await run.completeWaitpoint(token, payload({ done: true }));
    await statusOf(run, "completed");
    await first;

    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const listed = (await queryRuns(env.RUNMILL, { env: testEnv, ...win })).filter((r) => r.runId === runId);
    expect(listed.map((r) => r.status)).toEqual(["completed"]);
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const created = Math.floor(listed[0]!.listedAt / DEFAULT_INDEX_BUCKET_MS);
    expect(slowBucket).toBe(indexDOName(testEnv, created, shard));
    expect(await rowsIn(slowBucket, runId)).toEqual(["completed"]);
    expect(await rowsIn(indexDOName(testEnv, created + 2, shard), runId)).toEqual([]);
    // The tag object orders its own writes, so the late `running` row never
    // replaces the finished one there.
    expect(await rowsIn(tagDOName(testEnv, tag), runId)).toEqual(["completed"]);
  });
});

describe("index rows the run must not lose or leave behind", () => {
  it("a write that fails after the clock crossed a bucket, and a reset of the run, leave no live row behind", async () => {
    // Before, the write after the crossing went to a newer bucket and the
    // older one kept the live row until a later write landed there and
    // cleared it. Now the failed write and the one after it go where the
    // first did.
    const runId = newRunId();
    const token = `orphan-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    await run.start({ env: testEnv, runId, taskId: "gate", payload: payload({ token }) });
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const [parked] = (
      await pollQuery({ env: testEnv, ...win }, (rows) => rows.some((r) => r.runId === runId && r.status === "waiting"))
    ).filter((r) => r.runId === runId);
    const home = indexDOName(testEnv, Math.floor(parked!.listedAt / DEFAULT_INDEX_BUCKET_MS), shard);
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    // Every index write fails, retries included, while a pass parks the run
    // again; then the run object is reset.
    setChaosInjector(testEnv, { seed: 2, rate: 1, methods: ["upsertIndexRun"], modes: ["before"] });
    await run.resume();
    expect(chaosFaults(testEnv).every((f) => f.target === home)).toBe(true);
    setChaosInjector(testEnv, undefined);
    await runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
      try {
        state.abort("reset");
      } catch {
        // abort() throws once it has scheduled the reset.
      }
    }).catch(() => {});

    await stub<RunStub>(runDOName(testEnv, runId)).completeWaitpoint(token, payload({ done: true }));
    const done = await pollQuery({ env: testEnv, ...win }, (rows) =>
      rows.some((r) => r.runId === runId && r.status === "completed")
    );
    expect(done.filter((r) => r.runId === runId)).toHaveLength(1);
    expect(await rowsIn(home, runId)).toEqual(["completed"]);
    for (const b of [1, 2]) {
      const later = indexDOName(testEnv, Math.floor(parked!.listedAt / DEFAULT_INDEX_BUCKET_MS) + b, shard);
      expect(await rowsIn(later, runId)).toEqual([]);
    }
  });

  it("a clock that steps back does not leave a finished run listed as live", async () => {
    const runId = newRunId();
    const token = `back-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    await run.start({ env: testEnv, runId, taskId: "gate", payload: payload({ token }) });
    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("2h") };
    const [parked] = await pollQuery({ env: testEnv, ...win }, (rows) =>
      rows.some((r) => r.runId === runId && r.status === "waiting")
    );
    // Back, but inside the same bucket, so the finished row goes to the object
    // that holds the live one, stamped earlier than it.
    const intoBucket = parked!.updatedAt % DEFAULT_INDEX_BUCKET_MS;
    const back = Math.max(1, Math.min(60_000, Math.floor(intoBucket / 2)));
    await run.advanceClock(-back);
    await run.completeWaitpoint(token, payload({ done: true }));
    expect((await run.getState()).status).toBe("completed");

    const rows = await pollQuery({ env: testEnv, ...win }, (r) =>
      r.some((x) => x.runId === runId && x.status === "completed")
    );
    const row = rows.find((r) => r.runId === runId)!;
    // Stamped no earlier than the row it replaced.
    expect(row.updatedAt).toBeGreaterThanOrEqual(parked!.updatedAt);
  });

  it("a write that returns while the run is being deleted leaves no index or tag row", async () => {
    const runId = newRunId();
    const tag = `wipe-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    // The start's first index write is slow.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 400,
      maxFaults: 1,
    });
    const first = run
      .start({ env: testEnv, runId, taskId: "gate", payload: payload({ token: `wipe-${testEnv}` }), tags: [tag] })
      .catch(() => undefined);
    const indexName = (await faults(1))[0]!.target;
    // The deletion's tag cleanup is slower still, so the slow index write
    // returns after the deletion removed the index row and before it clears
    // storage.
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["deleteTagRun"],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    await run.destroy();
    setChaosInjector(testEnv, undefined);
    await first;
    // Let anything the start had out finish.
    await new Promise((r) => setTimeout(r, 300));
    expect(await rowsIn(indexName, runId)).toEqual([]);
    expect(await rowsIn(tagDOName(testEnv, tag), runId)).toEqual([]);
  });
});

describe("the time a run is listed under", () => {
  const HOUR = DEFAULT_INDEX_BUCKET_MS;

  /** The listing time the run's start stored on its own row. */
  const storedListedAt = (runId: RunId) =>
    runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
      const raw = state.storage.sql.exec(`SELECT index_state FROM run`).one().index_state;
      return (JSON.parse(String(raw)) as { listedAt?: number }).listedAt;
    });

  /** Reset an object: its instance goes, and the next call gets a new one. */
  const reset = (name: string) =>
    runInDurableObject(stub<DurableObjectStub>(name), async (_i, state) => {
      try {
        state.abort("reset");
      } catch {
        // abort() throws once it has scheduled the reset.
      }
    }).catch(() => {});

  /** Retry a call that may land on an instance a reset just dropped. */
  async function settled<T>(call: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i < 40; i++) {
      try {
        return await call();
      } catch (err) {
        last = err;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    throw last;
  }

  /** Every row the index holds for `runId` in `win`, once its status is `status`. */
  async function rowsOf(runId: RunId, win: { since: number; until: number }, status: string): Promise<IndexRow[]> {
    const rows = await pollQuery({ env: testEnv, ...win }, (r) => r.some((x) => x.runId === runId && x.status === status));
    return rows.filter((r) => r.runId === runId);
  }

  it("a delayed run and one let go from a paused queue list at the top when they start, in a window around their start", async () => {
    // Both are enqueued before the runs that start at once, and start after
    // them: the delayed one two hours on, the held one when its queue
    // resumes an hour on.
    const later = stub<QueueStub>(queueDOName(testEnv, "later"));
    const { runId: delayed } = await later.enqueue({
      env: testEnv,
      queue: "later",
      taskId: "simple",
      payload: payload({ n: 1 }),
      delay: 2 * HOUR,
    });
    const paused = stub<QueueStub>(queueDOName(testEnv, "paused"));
    await paused.pauseQueue();
    const { runId: held } = await paused.enqueue({ env: testEnv, queue: "paused", taskId: "simple", payload: payload({ n: 2 }) });
    const prompt = await drainQueue("simple", "simple", [{ n: 3 }, { n: 4 }, { n: 5 }]);
    await later.advanceClock(2 * HOUR);
    await paused.advanceClock(HOUR);
    await paused.resumeQueue();

    const win = window();
    const rows = await pollQuery(
      { env: testEnv, ...win },
      (r) => r.filter((x) => x.status === "completed").length === 5
    );
    // Listed in the order they started, the delayed and the held one first,
    // though both were created before the others.
    expect(rows.slice(0, 2).map((r) => r.runId)).toEqual([delayed, held]);
    expect(new Set(rows.slice(2).map((r) => r.runId))).toEqual(new Set(prompt));
    const byId = new Map(rows.map((r) => [r.runId, r]));
    for (const id of prompt) {
      expect(byId.get(delayed)!.createdAt).toBeLessThan(byId.get(id as RunId)!.createdAt);
      expect(byId.get(held)!.createdAt).toBeLessThan(byId.get(id as RunId)!.createdAt);
    }
    expect(byId.get(delayed)!.listedAt - byId.get(delayed)!.createdAt).toBeGreaterThanOrEqual(2 * HOUR);
    expect(byId.get(held)!.listedAt - byId.get(held)!.createdAt).toBeGreaterThanOrEqual(HOUR);

    // A window around each start finds that run alone; one around their
    // creation does not find them.
    const around = (at: number) => ({ since: at - 10 * 60_000, until: at + 10 * 60_000 });
    const now = Date.now();
    expect((await queryRuns(env.RUNMILL, { env: testEnv, ...around(now + 2 * HOUR) })).map((r) => r.runId)).toEqual([delayed]);
    expect((await queryRuns(env.RUNMILL, { env: testEnv, ...around(now + HOUR) })).map((r) => r.runId)).toEqual([held]);
    const atCreation = (await queryRuns(env.RUNMILL, { env: testEnv, ...around(now) })).map((r) => r.runId);
    expect(atCreation).not.toContain(delayed);
    expect(atCreation).not.toContain(held);
  });

  it("pages every run once while delayed runs start between pages, and lists them first afterwards", async () => {
    const later = stub<QueueStub>(queueDOName(testEnv, "later"));
    const enqueueLater = (n: number, delay: number) =>
      later.enqueue({ env: testEnv, queue: "later", taskId: "simple", payload: payload({ n }), delay });
    // Created first, started last.
    const { runId: first } = await enqueueLater(1, HOUR);
    const { runId: second } = await enqueueLater(2, 2 * HOUR);
    const prompt = await drainQueue("simple", "simple", [3, 4, 5, 6, 7, 8].map((n) => ({ n })));
    const win = window();
    const before = await pollQuery(
      { env: testEnv, ...win },
      (r) => r.filter((x) => x.status === "completed").length === prompt.length
    );

    const paged: IndexRow[] = [];
    let after: RunsCursor | undefined;
    for (let page = 0; page < 10; page++) {
      const got = await queryRunsPage(env.RUNMILL, { env: testEnv, ...win, limit: 2, after });
      paged.push(...got.runs);
      if (got.next === undefined) break;
      after = got.next;
      // A delayed run starts between pages, and is listed before the next.
      if (page < 2) {
        await later.advanceClock(HOUR);
        await rowsOf(page === 0 ? first : second, win, "completed");
      }
    }
    expect(paged.map((r) => r.runId)).toEqual(before.map((r) => r.runId));
    const top = await queryRuns(env.RUNMILL, { env: testEnv, ...win });
    expect(top.map((r) => r.runId)).toEqual([second, first, ...before.map((r) => r.runId)]);
  });

  it("a reset after the first index write landed, before the run heard back, leaves one row under the time its start stored", async () => {
    const runId = newRunId();
    const token = `landed-${testEnv}`;
    const name = runDOName(testEnv, runId);
    // The start's first index write lands at once, and its answer is held.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay-after"],
      delayMs: 5_000,
      maxFaults: 1,
    });
    void stub<RunStub>(name).start({ env: testEnv, runId, taskId: "gate", payload: payload({ token }) }).catch(() => {});
    const home = (await faults(1))[0]!.target;
    await statusOf(stub<RunStub>(name), "waiting");
    const deadline = Date.now() + 5_000;
    while ((await rowsIn(home, runId)).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    const listedAt = await storedListedAt(runId);
    expect(listedAt).toBeTypeOf("number");
    await reset(name);
    setChaosInjector(testEnv, undefined);

    // Two buckets on, the run finishes and writes its row again.
    await settled(() => stub<RunStub>(name).advanceClock(2 * HOUR));
    await settled(() => stub<RunStub>(name).completeWaitpoint(token, payload({ done: true })));
    const win = { since: Date.now() - HOUR, until: Date.now() + 3 * HOUR };
    const rows = await rowsOf(runId, win, "completed");
    expect(rows.map((r) => [r.status, r.listedAt])).toEqual([["completed", listedAt]]);
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    expect(home).toBe(indexDOName(testEnv, Math.floor(listedAt! / HOUR), shard));
    expect(await rowsIn(home, runId)).toEqual(["completed"]);
    expect(await rowsIn(indexDOName(testEnv, Math.floor(listedAt! / HOUR) + 2, shard), runId)).toEqual([]);
  });

  it("a first index write that never landed is retried by the next under the time the start stored", async () => {
    const runId = newRunId();
    const token = `retried-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    // Every index write fails, retries included, while the run starts and
    // parks.
    setChaosInjector(testEnv, { seed: 2, rate: 1, methods: ["upsertIndexRun"], modes: ["before"] });
    await run.start({ env: testEnv, runId, taskId: "gate", payload: payload({ token }) });
    await statusOf(run, "waiting");
    const home = chaosFaults(testEnv)[0]!.target;
    expect(chaosFaults(testEnv).every((f) => f.target === home)).toBe(true);
    expect(await rowsIn(home, runId)).toEqual([]);
    setChaosInjector(testEnv, undefined);
    const listedAt = await storedListedAt(runId);
    expect(listedAt).toBeTypeOf("number");
    expect(home).toBe(indexDOName(testEnv, Math.floor(listedAt! / HOUR), shardOf(runId, DEFAULT_INDEX_SHARDS)));

    // Two buckets on, the run finishes: its first row lands then.
    await run.advanceClock(2 * HOUR);
    await run.completeWaitpoint(token, payload({ done: true }));
    const win = { since: Date.now() - HOUR, until: Date.now() + 3 * HOUR };
    const rows = await rowsOf(runId, win, "completed");
    expect(rows.map((r) => [r.status, r.listedAt])).toEqual([["completed", listedAt]]);
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    expect(await rowsIn(home, runId)).toEqual(["completed"]);
    expect(await rowsIn(indexDOName(testEnv, Math.floor(listedAt! / HOUR) + 2, shard), runId)).toEqual([]);
  });
});
