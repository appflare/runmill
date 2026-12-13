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
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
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

/**
 * Poll until the park of a run that has just parked has landed in `bucket`:
 * the status is written before the park's index write is sent, so a fault
 * set up after the status alone could catch that write.
 */
async function parkedIn(bucket: string, runId: RunId): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await rowsIn(bucket, runId)).includes("waiting")) {
    if (Date.now() > deadline) throw new Error(`the park never landed in ${bucket}`);
    await new Promise((r) => setTimeout(r, 5));
  }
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

  it("a run that crosses a time bucket keeps exactly one index row", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "gate"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "gate",
      taskId: "gate",
      payload: payload({ token: `move-${testEnv}` }),
    });

    // Parked in the current bucket first.
    await pollQuery(
      { env: testEnv, ...window(), status: "waiting" },
      (rows) => rows.some((r) => r.runId === runId)
    );

    // Jump the run's virtual clock two buckets ahead, then finish it there.
    const run = stub<RunStub>(runDOName(testEnv, runId));
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    await run.completeWaitpoint(`move-${testEnv}`, payload({ done: true }));

    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const rows = await pollQuery(
      { env: testEnv, ...win },
      (r) => r.some((x) => x.runId === runId && x.status === "completed")
    );
    // Only the new bucket retains the run row. The old bucket row is deleted.
    expect(rows.filter((r) => r.runId === runId)).toHaveLength(1);

    // The old bucket no longer returns the run after the move completes.
    const oldWindow = { since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("10m") };
    await pollQuery({ env: testEnv, ...oldWindow }, (r) => !r.some((x) => x.runId === runId));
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
      const base = { taskId: "simple", queue: "q", createdAt: 1_000 } as const;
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

describe("index rows across a bucket move under a slow write", () => {
  // A new run's first index write goes out alongside its body. If that write
  // is slow, the run can park, and when the clock has crossed a bucket by
  // the time it settles, the settle writes into a newer bucket. The slow
  // `running` write then lands in the older bucket after the run moved on.
  // The index object orders writes inside one bucket; it cannot see across
  // buckets, so the run has to clean up behind it.
  it("leaves one finished row in the newer bucket and nothing in the older one", async () => {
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

    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const rowsIn = (name: string) =>
      runInDurableObject(
        stub<DurableObjectStub>(name),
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
    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const listed = (await queryRuns(env.RUNMILL, { env: testEnv, ...win })).filter((r) => r.runId === runId);
    expect(listed.map((r) => r.status)).toEqual(["completed"]);
    const finishedBucket = indexDOName(testEnv, Math.floor(listed[0]!.updatedAt / DEFAULT_INDEX_BUCKET_MS), shard);
    expect(finishedBucket).not.toBe(slowBucket);
    expect(await rowsIn(finishedBucket)).toEqual(["completed"]);
    // Whatever the slow write put in the older bucket is gone.
    expect(await rowsIn(slowBucket)).toEqual([]);
    // The tag object orders its own writes, so the late `running` row never
    // replaces the finished one there.
    const tagged = await runInDurableObject(stub<DurableObjectStub>(tagDOName(testEnv, tag)), async (_i, state) =>
      state.storage.sql.exec(`SELECT status FROM index_run WHERE run_id = ?`, runId).toArray()
    );
    expect(tagged.map((r) => String(r.status))).toEqual(["completed"]);
  });
});

describe("index rows the run must not lose or leave behind", () => {
  it("a failed write into a newer bucket leaves the older row standing for a slow write that returns after it", async () => {
    // Two writes overlap across a bucket boundary: the start's first write is
    // slow, and a pass two buckets later parks the run again, where every
    // write fails. When the slow write returns, the run must still have a row.
    const runId = newRunId();
    const run = stub<RunStub>(runDOName(testEnv, runId));
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 2_500,
      maxFaults: 1,
    });
    const startArgs = { env: testEnv, runId, taskId: "gate", payload: payload({ token: `lost-${testEnv}` }) };
    const first = run.start(startArgs);
    const slowBucket = (await faults(1))[0]!.target;
    await parkedIn(slowBucket, runId);
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    // From here every index write fails, retries included: the pass's write
    // into the newer bucket.
    setChaosInjector(testEnv, { seed: 2, rate: 1, methods: ["upsertIndexRun"], modes: ["before"] });
    await run.resume();
    expect((await run.getState()).status).toBe("waiting");
    const failed = chaosFaults(testEnv);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((f) => f.target !== slowBucket)).toBe(true);
    setChaosInjector(testEnv, undefined);
    await first;

    // The parked run is still listed, from the older bucket, until its next
    // write moves it on.
    expect(await rowsIn(slowBucket, runId)).toHaveLength(1);
    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    expect((await queryRuns(env.RUNMILL, { env: testEnv, ...win })).map((r) => r.runId)).toContain(runId);

    // That next write lands in the newer bucket and clears the older one.
    await run.completeWaitpoint(`lost-${testEnv}`, payload({ done: true }));
    const done = await pollQuery({ env: testEnv, ...win }, (rows) =>
      rows.some((r) => r.runId === runId && r.status === "completed")
    );
    expect(done.filter((r) => r.runId === runId)).toHaveLength(1);
    expect(await rowsIn(slowBucket, runId)).toEqual([]);
  });

  it("a failed move into a newer bucket does not undo a finished write to the same bucket still out", async () => {
    // The start's first write is slow, and the pass parks meanwhile. Two
    // buckets later a pass parks again and its write moves the row to the
    // newer bucket; that write hangs and fails. While it is out, a cancel
    // sends the terminal write to the same bucket, which lands after the
    // failure. The finished row must be the one listed.
    const runId = newRunId();
    const run = stub<RunStub>(runDOName(testEnv, runId));
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 300,
      maxFaults: 1,
    });
    const startArgs = { env: testEnv, runId, taskId: "gate", payload: payload({ token: `undo-${testEnv}` }) };
    const first = run.start(startArgs);
    await parkedIn((await faults(1))[0]!.target, runId);
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    // The pass's `waiting` write into the newer bucket hangs and fails.
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["timeout"],
      delayMs: 800,
      maxFaults: 1,
    });
    const second = run.resume().catch(() => undefined);
    const newBucket = (await faults(1))[0]!.target;
    // The cancel's write to that bucket is out when the failure returns.
    setChaosInjector(testEnv, {
      seed: 3,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    const canceled = run.cancel();
    expect((await faults(1))[0]!.target).toBe(newBucket);
    await Promise.all([first, second, canceled]);
    setChaosInjector(testEnv, undefined);
    expect((await run.getState()).status).toBe("canceled");

    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const listed = (await queryRuns(env.RUNMILL, { env: testEnv, ...win })).filter((r) => r.runId === runId);
    expect(listed.map((r) => r.status)).toEqual(["canceled"]);
    expect(await rowsIn(newBucket, runId)).toEqual(["canceled"]);
  });

  it("an older write returning while the newer one is still out keeps its row until the newer one lands", async () => {
    // The start's first write is slow and the run parks meanwhile; a pass two
    // buckets later parks it again, and that write is slower still. When the
    // older write returns, the newer one has not landed, so the older
    // bucket's row is the only one the run has and has to stay; once the
    // newer one lands it goes.
    const runId = newRunId();
    const run = stub<RunStub>(runDOName(testEnv, runId));
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 1_000,
      maxFaults: 1,
    });
    const startArgs = { env: testEnv, runId, taskId: "gate", payload: payload({ token: `older-${testEnv}` }) };
    const first = run.start(startArgs);
    const oldBucket = (await faults(1))[0]!.target;
    await parkedIn(oldBucket, runId);
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 2_500,
      maxFaults: 1,
    });
    const second = run.resume();
    const newBucket = (await faults(1))[0]!.target;
    expect(newBucket).not.toBe(oldBucket);
    // The older write has returned and the newer one is still out.
    await first;
    expect(await rowsIn(oldBucket, runId)).toHaveLength(1);
    expect(await rowsIn(newBucket, runId)).toEqual([]);
    await second;
    setChaosInjector(testEnv, undefined);
    expect(await rowsIn(newBucket, runId)).toEqual(["waiting"]);
    expect(await rowsIn(oldBucket, runId)).toEqual([]);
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
