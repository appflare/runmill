/**
 * The writes the shared objects no longer make, each read back after a reset.
 *
 * A queue shard, an index shard, a tag object and a schedule each stopped
 * writing something a run used to cost them (see `write-budget.test.ts` for
 * the counts). Every one of those writes had a reader that a reset leaves
 * with only what storage holds, and each test here resets the object at the
 * point that matters and shows that reader still gets the answer it got
 * before: the lost-dispatch check for a run started as it was enqueued, a
 * lane's slot count without a record, a run's key on its item, the
 * retention walk's place, the queue's alarm, a tag's sequence, and a
 * schedule's tick times.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";
import {
  batchDOName,
  indexDOName,
  newRunId,
  queueDOName,
  runDOName,
  scheduleDOName,
  setChaosInjector,
  tagDOName,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { slotHold } from "./fixtures/worker";
import { chaosMethodCounts, setDeadAlarm } from "../src/test-hooks";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_LOST: DurableObjectNamespace;
    RUNMILL_PRUNE: DurableObjectNamespace;
  }
}

let uniq = 0;
const fresh = (tag: string) => `sw${++uniq}${tag}`;
const payload = (v: unknown) => superjson.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stubIn = <T>(ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as unknown as T;
const raw = (ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name));

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
}
interface RunStub {
  getState(): Promise<RunSnapshot>;
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    let value: T | undefined;
    try {
      value = await fn();
      if (pred(value)) return value;
    } catch {
      // A stub from before a reset throws once; the next one reaches the new instance.
    }
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await sleep(20);
  }
}

/** Reset an object: its memory is gone, its storage stays. */
async function reset(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

const settled = (ns: DurableObjectNamespace, e: string, runId: RunId, ms?: number) =>
  waitFor(
    () => stubIn<RunStub>(ns, runDOName(e, runId)).getState(),
    (s) => s.status === "completed" || s.status === "failed",
    ms
  );

/** Whether the shard is lean, read from its own storage. */
const leanQueue = (ns: DurableObjectNamespace, name: string) =>
  runInDurableObject(raw(ns, name), async (_i, state) =>
    state.storage.sql.exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'seq'`).toArray().length > 0
  );

afterEach(() => expectTouchedQueuesInStep());
afterEach(() => slotHold.release?.());

describe("a run started as it is enqueued", () => {
  it("is stored executing under its lease, and a start lost to a reset is made by the lost-dispatch check", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL_LOST;
    const e = fresh("direct");
    const name = touchQueue(queueDOName(e, "solo"), ns);
    // Every attempt of the first start fails: the dispatch is lost.
    setChaosInjector(e, { seed: 1, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 3 });
    try {
      const { runId } = await stubIn<QueueStub>(ns, name).enqueue({
        env: e,
        queue: "solo",
        taskId: "simple",
        payload: payload({ n: 4 }),
      });
      // Written once, already executing and not yet acknowledged: the shape
      // the lost-dispatch check reads.
      const item = await runInDurableObject(raw(ns, name), async (_i, state) =>
        state.storage.sql
          .exec(`SELECT state, started, dispatch_ack, leased_at IS NOT NULL AS leased FROM queue_item WHERE run_id = ?`, runId)
          .toArray()[0]
      );
      expect(item).toEqual({ state: "executing", started: 1, dispatch_ack: 0, leased: 1 });
      await reset(raw(ns, name));
      const done = await settled(ns, e, runId, 20_000);
      expect(superjson.parse(done.output!)).toBe(8);
    } finally {
      setChaosInjector(e, undefined);
    }
  });

  it("is started again by a retried enqueue that reaches a new instance, and not by one that reaches the same", { timeout: 60_000 }, async () => {
    // RUNMILL_LOST's lost-dispatch check asks the run after 1 s
    // (`run.checkDispatch`), then starts it again.
    const ns = env.RUNMILL_LOST;
    const e = fresh("restart");
    const name = touchQueue(queueDOName(e, "solo"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const item = { env: e, queue: "solo", taskId: "simple", payload: payload({ n: 5 }), idempotencyKey: "retry-me" };
    const calls = (method: string) => chaosMethodCounts(e)[method] ?? 0;
    // Every attempt of the first start fails: the dispatch is lost. Later
    // calls go through, and are counted.
    setChaosInjector(e, { seed: 1, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 3 });
    try {
      const { runId } = await q().enqueue(item);
      await waitFor(async () => calls("run.start"), (n) => n === 3, 5_000);
      // A repeat on the instance that sent the start sends no other.
      expect(await q().enqueue(item)).toEqual({ runId, deduplicated: true });
      await sleep(100);
      expect(calls("run.start")).toBe(3);
      // A repeat after a reset sends it again, before the check would ask;
      // a second repeat on that instance sends no other.
      await reset(raw(ns, name));
      expect(await waitFor(() => q().enqueue(item), () => true)).toEqual({ runId, deduplicated: true });
      expect(await q().enqueue(item)).toEqual({ runId, deduplicated: true });
      const done = await settled(ns, e, runId, 20_000);
      expect(superjson.parse(done.output!)).toBe(10);
      expect(calls("run.start")).toBe(4);
      expect(calls("run.checkDispatch")).toBe(0);
    } finally {
      setChaosInjector(e, undefined);
    }
  });

  it("leaves a lost start to the lost-dispatch check when the repeat arrives at the chain limit", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL_LOST;
    const e = fresh("restartdeep");
    const name = touchQueue(queueDOName(e, "solo"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const item = { env: e, queue: "solo", taskId: "simple", payload: payload({ n: 5 }), idempotencyKey: "retry-deep" };
    const calls = (method: string) => chaosMethodCounts(e)[method] ?? 0;
    setChaosInjector(e, { seed: 1, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 3 });
    try {
      const { runId } = await q().enqueue(item);
      await waitFor(async () => calls("run.start"), (n) => n === 3, 5_000);
      await reset(raw(ns, name));
      // `DISPATCH_CHAIN_MAX` deep: this call starts no run, as no other path
      // at this depth does. The check the alarm runs starts it instead.
      expect(await waitFor(() => q().enqueue({ ...item, chain: 8 }), () => true)).toEqual({ runId, deduplicated: true });
      await sleep(100);
      expect(calls("run.start")).toBe(3);
      const done = await settled(ns, e, runId, 20_000);
      expect(superjson.parse(done.output!)).toBe(10);
      expect(calls("run.checkDispatch")).toBeGreaterThanOrEqual(1);
    } finally {
      setChaosInjector(e, undefined);
    }
  });

  it("waits its turn behind a one-slot lane whose only run holds no lane record, across a reset", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL_LOST;
    const e = fresh("slot");
    const name = touchQueue(queueDOName(e, "solo"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const held = await q().enqueue({ env: e, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => slotHold.release, (r) => r !== undefined);
    const lanes = () =>
      runInDurableObject(raw(ns, name), async (_i, state) =>
        state.storage.sql.exec(`SELECT lane, executing FROM queue_lane`).toArray()
      );
    // A lean shard keeps no record for a lane with one run executing; the
    // slot is counted from the items.
    if (await leanQueue(ns, name)) expect(await lanes()).toEqual([]);
    await reset(raw(ns, name));
    const { runId } = await q().enqueue({ env: e, queue: "solo", taskId: "simple", payload: payload({ n: 1 }) });
    await sleep(300);
    const stats = await q().stats();
    expect([stats.executing, stats.pending]).toEqual([1, 1]);
    slotHold.release!();
    await settled(ns, e, held.runId);
    await settled(ns, e, runId);
  });
});

describe("runs enqueued together", () => {
  /** Enqueue runs on "duo" (two slots) in one call, with every start lost, and read their items. A priority is milliseconds taken off the score. */
  async function enqueueTogether(tag: string, priorities: number[]) {
    const ns = env.RUNMILL_LOST;
    const e = fresh(tag);
    const name = touchQueue(queueDOName(e, "duo"), ns);
    setChaosInjector(e, { seed: 3, rate: 1, methods: ["start"], modes: ["before"], maxFaults: 1_000 });
    const { runIds } = await stubIn<{ enqueueMany(a: unknown): Promise<{ runIds: RunId[] }> }>(ns, name).enqueueMany({
      env: e,
      queue: "duo",
      items: priorities.map((priority, i) => ({ taskId: "simple", payload: payload({ n: i }), priority })),
    });
    const states = await runInDurableObject(raw(ns, name), async (_i, state) =>
      runIds.map((runId) =>
        String(state.storage.sql.exec(`SELECT state FROM queue_item WHERE run_id = ?`, runId).toArray()[0]!.state)
      )
    );
    setChaosInjector(e, undefined);
    // The lost-dispatch check starts what was admitted, and the rest follow.
    for (const runId of runIds) await settled(ns, e, runId, 30_000);
    return states;
  }

  it("are all started as they are stored when the dispatch would start every one", { timeout: 60_000 }, async () => {
    expect(await enqueueTogether("all", [0, 0])).toEqual(["executing", "executing"]);
  });

  it("wait for the dispatch when one would not start, which admits them by priority", { timeout: 60_000 }, async () => {
    expect(await enqueueTogether("some", [0, 60_000, 30_000])).toEqual(["pending", "executing", "executing"]);
  });

  // What the call left: items by state, and the tokens the rate window holds.
  const leftOn = (ns: DurableObjectNamespace, name: string) =>
    runInDurableObject(raw(ns, name), async (_i, state) => {
      const sql = state.storage.sql;
      const items = sql.exec(`SELECT run_id, state FROM queue_item ORDER BY run_id`).toArray().map((r) => `${r.run_id}:${r.state}`);
      const window = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'rate_admits'`).toArray()[0]?.value;
      return { items, tokens: window === undefined ? 0 : (JSON.parse(String(window)) as number[]).length };
    });

  it("store none of a call whose later item is refused for its labels", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("badlabel");
    const name = touchQueue(queueDOName(e, "throttled"), ns);
    const stub = () => stubIn<{ enqueueMany(a: unknown): Promise<{ runIds: RunId[] }> }>(ns, name);
    await stub().enqueueMany({ env: e, queue: "throttled", items: [] }).catch(() => {});
    // The raw queue API takes labels the SDK would have refused.
    await expect(
      stub().enqueueMany({
        env: e,
        queue: "throttled",
        items: [
          { taskId: "simple", payload: payload({ n: 1 }) },
          { taskId: "simple", payload: payload({ n: 2 }), tags: [""] },
        ],
      })
    ).rejects.toThrow(/invalid tag/);
    expect(await leftOn(ns, name)).toEqual({ items: [], tokens: 0 });
  });

  it("store none of a call started together whose later item throws as it is stored", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("latethrow");
    const name = touchQueue(queueDOName(e, "throttled"), ns);
    type Q = { enqueue(a: unknown): Promise<{ runId: RunId }>; enqueueMany(a: unknown): Promise<{ runIds: RunId[] }> };
    const stub = () => stubIn<Q>(ns, name);
    // A run held back an hour whose item holds the most keys it may.
    const held = newRunId();
    const keyed = (key: string, delay: number) => ({ taskId: "simple", payload: payload({ n: 1 }), runId: held, idempotencyKey: key, delay });
    await stub().enqueue({ env: e, queue: "throttled", ...keyed("k0", 3_600_000) });
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'idem_key'`).toArray().length > 0
    );
    if (!lean) return;
    for (let i = 1; i < 16; i++) await stub().enqueue({ env: e, queue: "throttled", ...keyed(`k${i}`, 3_600_000) });
    const before = await leftOn(ns, name);
    // Both items would start at once, and the second throws inside its own
    // admission, after the first is stored executing.
    await expect(
      stub().enqueueMany({
        env: e,
        queue: "throttled",
        items: [{ taskId: "simple", payload: payload({ n: 2 }) }, keyed("k16", 0)],
      })
    ).rejects.toThrow(/at most 16 idempotency keys/);
    expect(await leftOn(ns, name)).toEqual(before);
  });

  it("that wait for the dispatch still run the items stored before one that is refused", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("partial");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    type Q = { enqueue(a: unknown): Promise<{ runId: RunId }>; enqueueMany(a: unknown): Promise<{ runIds: RunId[] }> };
    const stub = () => stubIn<Q>(ns, name);
    // A run held back an hour whose item holds the most keys it may; the
    // shard's alarm is armed for it, an hour out.
    const held = newRunId();
    const keyed = (key: string, delay: number) => ({ taskId: "simple", payload: payload({ n: 1 }), runId: held, idempotencyKey: key, delay });
    await stub().enqueue({ env: e, queue: "simple", ...keyed("k0", 3_600_000) });
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'idem_key'`).toArray().length > 0
    );
    if (!lean) return;
    for (let i = 1; i < 16; i++) await stub().enqueue({ env: e, queue: "simple", ...keyed(`k${i}`, 3_600_000) });
    // The first item is delayed a second, so the two are not started
    // together: each is stored as it is admitted, and the second throws.
    const first = newRunId();
    await expect(
      stub().enqueueMany({
        env: e,
        queue: "simple",
        items: [{ taskId: "simple", payload: payload({ n: 2 }), runId: first, delay: 1_000 }, keyed("k16", 0)],
      })
    ).rejects.toThrow(/at most 16 idempotency keys/);
    // The first is stored, and runs when it is due, not when the alarm for
    // the held run comes round.
    expect((await settled(ns, e, first, 10_000)).status).toBe("completed");
  });

  it("on a rate-limited queue spend their tokens in one write, each at the time its item holds", { timeout: 60_000 }, async () => {
    // "throttled" admits two runs per 10 s, with no concurrency limit.
    const ns = env.RUNMILL;
    const e = fresh("rate");
    const name = touchQueue(queueDOName(e, "throttled"), ns);
    const stub = () => stubIn<{ enqueueMany(a: unknown): Promise<{ runIds: RunId[] }> }>(ns, name);
    // The shard exists, so its writes can be watched from the first item.
    await stub().enqueueMany({ env: e, queue: "throttled", items: [] }).catch(() => {});
    // The rate window each write stores, and the token time each item holds.
    const windows: number[][] = [];
    const tokens: number[] = [];
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      const sql = state.storage.sql as unknown as Record<string, unknown>;
      const exec = (sql.exec as (...a: unknown[]) => unknown).bind(state.storage.sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          if (/^\s*INSERT INTO _rm_meta/i.test(query) && bindings[0] === "rate_admits") {
            windows.push(JSON.parse(String(bindings[1])) as number[]);
          }
          if (/^\s*INSERT OR IGNORE INTO queue_item/i.test(query)) tokens.push(Number(bindings[18]));
          return exec(query, ...bindings);
        },
      });
    });
    let runIds: RunId[];
    try {
      ({ runIds } = await stub().enqueueMany({
        env: e,
        queue: "throttled",
        items: [0, 1].map((n) => ({ taskId: "simple", payload: payload({ n }) })),
      }));
    } finally {
      await runInDurableObject(raw(ns, name), async (_i, state) => {
        delete (state.storage.sql as unknown as Record<string, unknown>).exec;
      });
    }
    // Both started as they were stored, each holding a token.
    expect(tokens).toHaveLength(2);
    expect(tokens.every((t) => t > 0)).toBe(true);
    // One write of the window, with a token at the time each item holds, so
    // a dispatch that runs no task code gives back the one it spent.
    expect(windows).toHaveLength(1);
    expect([...windows[0]!].sort()).toEqual([...tokens].sort());
    for (const runId of runIds) await settled(ns, e, runId);
  });
});

describe("a run's idempotency key", () => {
  it("is read from its item after a reset: the dispatch stamps it, and a failed run frees it", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("key");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const first = await q().enqueue({
      env: e,
      queue: "simple",
      taskId: "simple",
      payload: payload({ n: 2 }),
      idempotencyKey: "order-7",
      delay: 400,
    });
    await reset(raw(ns, name));
    // Deduplicated against the stored key, whatever the instance.
    const again = await waitFor(
      () => q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 2 }), idempotencyKey: "order-7" }),
      () => true
    );
    expect(again).toEqual({ runId: first.runId, deduplicated: true });
    const done = await settled(ns, e, first.runId);
    expect(done.idempotencyKey).toBe("order-7");

    // A run that fails gives its key back, read off its item after a reset.
    const failing = await q().enqueue({
      env: e,
      queue: "simple",
      taskId: "boom",
      payload: payload(null),
      idempotencyKey: "order-8",
    });
    await reset(raw(ns, name));
    await settled(ns, e, failing.runId);
    // The run reports its status before its finish reaches the queue.
    await waitFor(() => q().stats(), (s) => s.executing === 0 && s.pending === 0);
    const retried = await waitFor(
      () => q().enqueue({ env: e, queue: "simple", taskId: "boom", payload: payload(null), idempotencyKey: "order-8" }),
      () => true
    );
    expect(retried.deduplicated).toBe(false);
    expect(retried.runId).not.toBe(failing.runId);
    await settled(ns, e, retried.runId);
  });

  it("bound by a second enqueue of the same run id is freed with the first when the run fails", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("keys2");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const runId = newRunId();
    const item = (key: string) => ({ env: e, queue: "simple", taskId: "boom", payload: payload(null), runId, idempotencyKey: key, delay: 400 });
    // The raw queue API can send a run id whose item is already here with
    // another key; both keys then name the run, as a full shard's index of
    // keys by run finds them.
    expect(await q().enqueue(item("first"))).toEqual({ runId, deduplicated: false });
    expect(await q().enqueue(item("second"))).toEqual({ runId, deduplicated: false });
    for (const key of ["first", "second"]) {
      const hit = await q().enqueue({ ...item(key), runId: undefined });
      expect(hit, key).toEqual({ runId, deduplicated: true });
    }
    await reset(raw(ns, name));
    const failed = await settled(ns, e, runId);
    expect(failed.status).toBe("failed");
    // The key bound first is the one the run is stamped with.
    expect(failed.idempotencyKey).toBe("first");
    // The run reports its status before its finish reaches the queue.
    await waitFor(() => q().stats(), (s) => s.executing === 0 && s.pending === 0);
    // A failed run gives back every caller's key it held.
    for (const key of ["first", "second"]) {
      const again = await waitFor(() => q().enqueue({ ...item(key), runId: undefined, delay: 0 }), () => true);
      expect(again.deduplicated, key).toBe(false);
      await settled(ns, e, again.runId);
    }
  });

  it("refuses a key past the cap a lean item holds, and binds nothing of that call", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("keycap");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const runId = newRunId();
    const item = (key: string) => ({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), runId, idempotencyKey: key, delay: 60_000 });
    await q().enqueue(item("k0"));
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'idem_key'`).toArray().length > 0
    );
    if (!lean) return;
    for (let i = 1; i < 16; i++) expect(await q().enqueue(item(`k${i}`))).toEqual({ runId, deduplicated: false });
    await expect(q().enqueue(item("k16"))).rejects.toThrow(/at most 16 idempotency keys/);
    // The refused key names no run: a call with it alone makes a new one.
    const fresh16 = await q().enqueue({ ...item("k16"), runId: undefined });
    expect(fresh16.runId).not.toBe(runId);
    expect(fresh16.deduplicated).toBe(false);
    // The keys held still name the run.
    expect(await q().enqueue({ ...item("k15"), runId: undefined })).toEqual({ runId, deduplicated: true });
  });

  it("is not stamped on the run once the shard no longer holds it for the run, as when it was read by run id", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("gone");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const kept = await q().enqueue({
      env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), idempotencyKey: "kept", delay: 300,
    });
    const gone = await q().enqueue({
      env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), idempotencyKey: "gone", delay: 300,
    });
    // The key is purged, or taken over by a later run, while its item waits.
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM idem WHERE run_id = ?`, gone.runId);
    });
    await reset(raw(ns, name));
    expect((await settled(ns, e, kept.runId)).idempotencyKey).toBe("kept");
    expect((await settled(ns, e, gone.runId)).idempotencyKey).toBeUndefined();
  });
});


/** A row listed when it was created: the third value is both. */
const INDEX_ROW = `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, started_at, finished_at, attempts)
  VALUES (?1, 'simple', ?2, 'q', ?3, ?3, ?4, ?5, ?6, 1)`;
const indexRow = (runId: string, status: IndexRow["status"], at: number): IndexRow => ({
  runId: runId as RunId,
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

describe("a lean index or tag object's retention walk", () => {
  for (const role of ["index", "tag"] as const) {
    it(`goes on from its stored place after a reset, and keeps a ${role} row created long ago until its retention from its finish runs out`, { timeout: 60_000 }, async () => {
      // RUNMILL_PRUNE keeps completed runs 300 ms and failed runs 600 ms.
      const ns = env.RUNMILL_PRUNE;
      const e = fresh(`walk${role}`);
      const key = role === "index" ? "1:0" : "t";
      const name = role === "index" ? indexDOName(e, 1, 0) : tagDOName(e, key);
      type Stub = Record<string, (a: unknown) => Promise<unknown>>;
      const s = () => stubIn<Stub>(ns, name);
      const upsert = (r: IndexRow) =>
        role === "index" ? s().upsertIndexRun!({ env: e, key, row: r }) : s().upsertTagRun!({ env: e, key, row: r });
      const write = () => waitFor(() => upsert(indexRow(newRunId(), "running", Date.now())), () => true);
      await write();
      const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
        state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'index_run_expiry'`).toArray().length === 0
      );
      // 300 live rows, then 300 expired ones, all created an hour ago.
      const old = Date.now() - 3_600_000;
      const id = (p: string, i: number) => `run_${p}${String(i).padStart(3, "0")}`;
      await runInDurableObject(raw(ns, name), async (_i, state) => {
        state.storage.transactionSync(() => {
          for (let i = 0; i < 300; i++) state.storage.sql.exec(INDEX_ROW, id("a", i), "running", old, old, old, null);
          for (let i = 0; i < 300; i++) state.storage.sql.exec(INDEX_ROW, id("b", i), "completed", old, old, old, old);
        });
      });
      const count = (like: string) =>
        runInDurableObject(raw(ns, name), async (_i, state) =>
          Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE ?`, like).toArray()[0]!.n)
        );
      const place = async () =>
        JSON.parse(
          String(
            await runInDurableObject(raw(ns, name), async (_i, state) =>
              state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'prune_from'`).toArray()[0]?.value
            )
          )
        );
      // Out of the interval the first write started.
      await sleep(700);
      // The first pass reads a batch: 200 live rows, kept, and with more to
      // read it stores its place, since rows it kept are what a reset would
      // read again.
      await write();
      if (lean) expect(await place()).toEqual([old, id("a", 199)]);
      await reset(raw(ns, name));
      // After the reset the walk goes on from that place, not the front.
      await write();
      if (lean) {
        expect(await count("run_b%")).toBe(200);
        expect(await place()).toEqual([old, id("b", 99)]);
      }
      for (let i = 0; i < 8 && (await count("run_b%")) > 0; i++) await write();
      expect(await count("run_b%")).toBe(0);
      expect(await count("run_a%")).toBe(300);
      // A run created as long ago that finished just now is kept, however
      // far back its creation: retention counts from the finish.
      await upsert({ ...indexRow("run_0late", "completed", old), updatedAt: Date.now(), finishedAt: Date.now() });
      await reset(raw(ns, name));
      await write();
      expect(await count("run_0late")).toBe(1);
      // Once its retention has run out, a later lap deletes it.
      await sleep(700);
      for (let i = 0; i < 6 && (await count("run_0late")) > 0; i++) {
        await write();
        await sleep(100);
      }
      expect(await count("run_0late")).toBe(0);
      expect(await count("run_a%")).toBe(300);
    });
  }
});

describe("a lean index shard's retention walk across resets", () => {
  // RUNMILL_PRUNE keeps completed runs 300 ms and failed runs 600 ms.
  const BATCH = 200;
  /** The stated bound: a row is gone within this many passes of expiring, with at most `rows` in range. */
  const bound = (rows: number) => 2 * (Math.floor(rows / BATCH) + 1);
  const setup = async (tag: string, live: number, failed: number) => {
    const ns = env.RUNMILL_PRUNE;
    const e = fresh(tag);
    const key = "1:0";
    const name = indexDOName(e, 1, 0);
    type Stub = Record<string, (a: unknown) => Promise<unknown>>;
    const write = () =>
      waitFor(
        () => stubIn<Stub>(ns, name).upsertIndexRun!({ env: e, key, row: indexRow(newRunId(), "running", Date.now()) }),
        () => true
      );
    await write();
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'index_run_expiry'`).toArray().length === 0
    );
    // Old live rows, then expired failed rows created after them.
    const old = Date.now() - 3_600_000;
    const id = (p: string, i: number) => `run_${p}${String(i).padStart(4, "0")}`;
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      state.storage.transactionSync(() => {
        for (let i = 0; i < live; i++) state.storage.sql.exec(INDEX_ROW, id("a", i), "running", old, old, old, null);
        for (let i = 0; i < failed; i++) state.storage.sql.exec(INDEX_ROW, id("f", i), "failed", old + 1, old + 1, old + 1, old + 1);
      });
    });
    const left = (like: string) =>
      runInDurableObject(raw(ns, name), async (_i, state) =>
        Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM index_run WHERE run_id LIKE ?`, like).toArray()[0]!.n)
      );
    // Out of the interval the first write started.
    await sleep(700);
    return { ns, name, write, lean, old, id, left };
  };

  it("prunes every expired row when each write lands in a fresh instance", { timeout: 90_000 }, async () => {
    const { ns, name, write, lean, left } = await setup("walkcold", 300, 50);
    // The walk reads a batch past its stored place on every pass and stores
    // the place it reached, so the failed rows behind 300 live ones go on the
    // second pass, within the stated bound.
    let writes = 0;
    while ((await left("run_f%")) > 0 && writes < 12) {
      await reset(raw(ns, name));
      await write();
      writes++;
    }
    expect(await left("run_f%")).toBe(0);
    if (lean) expect(writes).toBeLessThanOrEqual(Math.min(2, bound(300 + 50 + 1)));
  });

  it("deletes a row that expired behind its place within the bound, with a reset before every write", { timeout: 90_000 }, async () => {
    const { ns, name, write, lean, old, id, left } = await setup("walkbehind", 500, 0);
    if (!lean) return;
    // The walk is already past every live row, and a finished row lands among
    // them, behind it. Only a lap from the front reaches it, and the lap has
    // to survive the reset that follows its end.
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      state.storage.sql.exec(`INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('prune_from', ?)`, JSON.stringify([old, id("a", 499)]));
      state.storage.sql.exec(INDEX_ROW, `${id("a", 250)}x`, "failed", old, old, old, old);
    });
    // Each write waits out the time between laps (300 ms here), which a
    // reset no longer cuts short, so each is a pass: the bound counts passes.
    let writes = 0;
    while ((await left("run_a0250x")) > 0 && writes < 20) {
      await reset(raw(ns, name));
      await sleep(350);
      await write();
      writes++;
    }
    expect(await left("run_a0250x")).toBe(0);
    expect(writes).toBeLessThanOrEqual(bound(500 + 1 + writes));
    expect(await left("run_a%")).toBe(500);
  });
});

describe("a lean index shard's wait between retention laps", () => {
  it("is kept across resets: once a lap ends, a fresh instance's write neither walks nor stores a place", { timeout: 90_000 }, async () => {
    // RUNMILL keeps the default retention, 14 days completed and 60 failed,
    // so the walk reads rows created more than 14 days ago and waits 14 hours
    // between laps.
    const ns = env.RUNMILL;
    const e = fresh("lapwait");
    const key = "1:0";
    const name = indexDOName(e, 1, 0);
    type Stub = Record<string, (a: unknown) => Promise<unknown>>;
    const write = () =>
      waitFor(
        () => stubIn<Stub>(ns, name).upsertIndexRun!({ env: e, key, row: indexRow(newRunId(), "running", Date.now()) }),
        () => true
      );
    await write();
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'index_run_expiry'`).toArray().length === 0
    );
    if (!lean) return;
    // 500 live runs created 20 days ago: kept, and more than one pass reads.
    const old = Date.now() - 20 * 86_400_000;
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      state.storage.transactionSync(() => {
        for (let i = 0; i < 500; i++) {
          state.storage.sql.exec(INDEX_ROW, `run_live${String(i).padStart(3, "0")}`, "running", old + i, old, old, null);
        }
      });
    });
    const stored = () =>
      runInDurableObject(raw(ns, name), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'prune_from'`).toArray()[0]?.value as string | undefined
      );
    /** Rows the walk's statement reads in the instance's next write. */
    const walked = async () => {
      await runInDurableObject(raw(ns, name), async (_i, state) => {
        const sql = state.storage.sql as any;
        if (sql.__orig) return;
        sql.__orig = sql.exec;
        sql.__walk = [];
        sql.exec = function (...args: unknown[]) {
          const cursor = sql.__orig.apply(sql, args);
          if (String(args[0]).includes("SELECT listed_at, run_id, status, updated_at FROM index_run")) sql.__walk.push(cursor);
          return cursor;
        };
      });
      await write();
      return runInDurableObject(raw(ns, name), async (_i, state) =>
        ((state.storage.sql as any).__walk as Array<{ rowsRead: number }>).reduce((n, c) => n + c.rowsRead, 0)
      );
    };
    // The first write's lap read nothing and ended; a fresh instance starts
    // the lap over the 500 rows: 200, 200, then 100 and the lap's end.
    await reset(raw(ns, name));
    for (let i = 0; i < 3; i++) await write();
    const end = await stored();
    for (let i = 0; i < 4; i++) {
      await reset(raw(ns, name));
      expect(await walked()).toBe(0);
      expect(await stored()).toBe(end);
    }
    // What is stored: the front, and when the next lap may start.
    const value = JSON.parse(end!) as unknown[];
    expect(value.slice(0, 2)).toEqual([Number.MIN_SAFE_INTEGER, ""]);
    expect(Number(value[2])).toBeGreaterThan(Date.now() + 13 * 3_600_000);
  });
});

describe("a lean index shard's retention walk under two retention periods", () => {
  it("reads to the shorter period's cutoff: a completed row created between the two cutoffs goes, a failed one stays", { timeout: 60_000 }, async () => {
    // RUNMILL keeps completed runs 14 days and failed runs 60. A run created
    // 20 days ago and finished 15 days ago is past the completed cutoff and
    // inside the failed one: the walk has to read that far to delete it.
    const ns = env.RUNMILL;
    const e = fresh("twoperiods");
    const key = "1:0";
    const name = indexDOName(e, 1, 0);
    type Stub = Record<string, (a: unknown) => Promise<unknown>>;
    const write = () =>
      waitFor(
        () => stubIn<Stub>(ns, name).upsertIndexRun!({ env: e, key, row: indexRow(newRunId(), "running", Date.now()) }),
        () => true
      );
    await write();
    const lean = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'index_run_expiry'`).toArray().length === 0
    );
    if (!lean) return;
    const day = 86_400_000;
    const created = Date.now() - 20 * day;
    const finished = Date.now() - 15 * day;
    await runInDurableObject(raw(ns, name), async (_i, state) => {
      state.storage.sql.exec(INDEX_ROW, "run_done", "completed", created, finished, created, finished);
      state.storage.sql.exec(INDEX_ROW, "run_fail", "failed", created, finished, created, finished);
    });
    // A fresh instance runs a pass on its first write.
    await reset(raw(ns, name));
    await write();
    const left = await runInDurableObject(raw(ns, name), async (_i, state) =>
      state.storage.sql.exec(`SELECT run_id FROM index_run WHERE run_id IN ('run_done', 'run_fail')`).toArray().map((r) => r.run_id)
    );
    expect(left).toEqual(["run_fail"]);
  });
});

describe("the queue's alarm", () => {
  it("is kept when it is already set sooner, and a pass that finds it gone sets it again", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("alarm");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const alarm = () => runInDurableObject(raw(ns, name), async (_i, state) => state.storage.getAlarm());
    // A delayed run arms the alarm for its due time.
    const later = await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 60_000 });
    const armed = await alarm();
    expect(armed).not.toBeNull();
    // A second, due later still, leaves it where it is.
    await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 120_000 });
    expect(await alarm()).toBe(armed);
    // Lost while the instance stays up, it is set again by the next pass.
    await runInDurableObject(raw(ns, name), async (_i, state) => state.storage.deleteAlarm());
    await reset(raw(ns, name));
    await waitFor(() => q().stats(), () => true);
    await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 90_000 });
    const again = await alarm();
    expect(again).not.toBeNull();
    expect(again!).toBeLessThanOrEqual(armed! + 1_000);
    expect(later.deduplicated).toBe(false);
  });

  it("set by the pass its own firing runs is set again for what comes next", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("refire");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const soon = await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 300 });
    // Due well after the first, so a slow machine cannot run it before the check.
    const laterDue = Date.now() + 30_000;
    await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 2 }), delay: 30_000 });
    await settled(ns, e, soon.runId);
    // The firing for the first item kept nothing set; its pass armed the next.
    // A later firing (a lease or lane check) can be mid-pass when this reads,
    // its own alarm spent and the next not yet set, so the read waits for it.
    const armed = await waitFor(
      () => runInDurableObject(raw(ns, name), async (_i, state) => state.storage.getAlarm()),
      (at) => at !== null,
      5_000
    );
    expect(armed!).toBeGreaterThan(Date.now());
    expect(armed!).toBeLessThanOrEqual(laterDue + 1_000);
  });
});

/**
 * Count the `setAlarm` calls an object makes while `body` runs. The engine
 * reads `ctx.storage` on every call, so wrapping the method on the instance's
 * storage sees each one.
 */
async function alarmWrites(stub: DurableObjectStub, body: () => Promise<void>): Promise<number> {
  const counter = { n: 0 };
  await runInDurableObject(stub, async (_i, state) => {
    const storage = state.storage as unknown as Record<string, unknown>;
    const set = (storage.setAlarm as (...a: unknown[]) => Promise<void>).bind(state.storage);
    Object.defineProperty(storage, "setAlarm", {
      configurable: true,
      value: (...a: unknown[]) => {
        counter.n++;
        return set(...a);
      },
    });
  });
  try {
    await body();
  } finally {
    await runInDurableObject(stub, async (_i, state) => {
      delete (state.storage as unknown as Record<string, unknown>).setAlarm;
    });
  }
  return counter.n;
}

describe("an alarm storage reports that will never fire", () => {
  // An alarm whose handler threw through every retry can go on being
  // reported at its old time; local workerd reports one it will not fire
  // after a restart. `setDeadAlarm` makes storage report such a time.
  let deadEnv = "";
  afterEach(() => setDeadAlarm(deadEnv, undefined));

  it("does not stop a queue setting its alarm: a delayed run is admitted when due", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("deadq"));
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    const alarm = () => runInDurableObject(raw(ns, name), async (_i, state) => state.storage.getAlarm());
    // Storage reports an alarm 134 s overdue, and none is live.
    setDeadAlarm(e, Date.now() - 134_000);
    const { runId } = await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 1_000 });
    expect(await alarm()).not.toBeNull();
    expect(superjson.parse((await settled(ns, e, runId, 10_000)).output!)).toBe(2);
  });

  it("does not stop a schedule setting its alarm for its next tick", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("deads"));
    const key = "simple::every";
    type Stub = { configureSchedule(a: unknown): Promise<unknown>; deleteSchedule(): Promise<boolean> };
    const s = () => stubIn<Stub>(ns, scheduleDOName(e, key));
    setDeadAlarm(e, Date.now() - 134_000);
    await s().configureSchedule({ env: e, key, taskId: "simple", queue: "simple", everyMs: 60_000, payloadJson: payload({ n: 1 }) });
    const live = await runInDurableObject(raw(ns, scheduleDOName(e, key)), async (_i, state) => state.storage.getAlarm());
    expect(live).not.toBeNull();
    expect(live!).toBeGreaterThan(Date.now());
    await s().deleteSchedule();
  });

  it("is set again, once, by an instance that did not arm the one storage holds", { timeout: 60_000 }, async () => {
    // Local workerd goes on reporting a persisted alarm after a restart and
    // never fires it. A new instance cannot tell that one from a live one, so
    // the first time it would keep a pending alarm it sets it instead.
    const ns = env.RUNMILL;
    const e = fresh("restartq");
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 60_000 });
    await reset(raw(ns, name));
    const later = (n: number, delay: number) =>
      alarmWrites(raw(ns, name), async () => {
        await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n }), delay });
      });
    expect(await later(2, 120_000)).toBe(1);
    // Now it is one this instance armed, and it is kept.
    expect(await later(3, 180_000)).toBe(0);
  });

  it("leaves a live alarm set sooner as it is, without writing it again", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("liveq"));
    const name = touchQueue(queueDOName(e, "simple"), ns);
    const q = () => stubIn<QueueStub>(ns, name);
    await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }), delay: 60_000 });
    // A dead time is reported only while no alarm is live, so it changes nothing here.
    setDeadAlarm(e, Date.now() - 134_000);
    const writes = await alarmWrites(raw(ns, name), async () => {
      await q().enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 2 }), delay: 120_000 });
    });
    expect(writes).toBe(0);
  });
});

describe("a lean schedule's tick times", () => {
  it("are one row, and read back after a reset as the next tick and the last", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = fresh("ticks");
    const key = "simple::every";
    type Stub = {
      configureSchedule(a: unknown): Promise<unknown>;
      scheduleState(): Promise<{ nextTick?: number; lastTick?: number; active: boolean }>;
      advanceClock(ms: number): Promise<void>;
      deleteSchedule(): Promise<boolean>;
    };
    const s = () => stubIn<Stub>(ns, scheduleDOName(e, key));
    await s().configureSchedule({ env: e, key, taskId: "simple", queue: "simple", everyMs: 60_000, payloadJson: payload({ n: 1 }) });
    const before = await s().scheduleState();
    await s().advanceClock(61_000);
    const ticked = await s().scheduleState();
    expect(ticked.lastTick).toBe(before.nextTick);
    expect(ticked.nextTick).toBe(before.nextTick! + 60_000);
    const rows = await runInDurableObject(raw(ns, scheduleDOName(e, key)), async (_i, state) =>
      state.storage.sql
        .exec(`SELECT key FROM _rm_meta WHERE key IN ('next_tick', 'last_tick', 'sched_ticks') ORDER BY key`)
        .toArray()
        .map((r) => r.key)
    );
    const lean = rows.includes("sched_ticks");
    expect(rows).toEqual(lean ? ["sched_ticks"] : ["last_tick", "next_tick"]);
    await reset(raw(ns, scheduleDOName(e, key)));
    const after = await waitFor(() => s().scheduleState(), () => true);
    expect([after.nextTick, after.lastTick]).toEqual([ticked.nextTick, ticked.lastTick]);
    // The alarm is still set for the next tick.
    const alarm = await runInDurableObject(raw(ns, scheduleDOName(e, key)), async (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    await s().deleteSchedule();
  });
});

describe("an empty call to an object that holds nothing", () => {
  it("makes no storage: enqueueMany with no items, appendBatchMembers with no members", async () => {
    const ns = env.RUNMILL;
    const e = fresh("empty");
    const tables = (name: string) =>
      runInDurableObject(raw(ns, name), async (_i, state) =>
        state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'`).toArray().length
      );
    const queue = queueDOName(e, "simple");
    type Stub = Record<string, (a: unknown) => Promise<unknown>>;
    expect(await stubIn<Stub>(ns, queue).enqueueMany!({ env: e, queue: "simple", items: [] })).toEqual({ runIds: [] });
    expect(await tables(queue)).toBe(0);
    const batchId = "batch_empty1";
    const batch = batchDOName(e, batchId as never);
    expect(await stubIn<Stub>(ns, batch).appendBatchMembers!({ env: e, batchId, start: 0, members: [] })).toEqual({
      appended: 0,
    });
    expect(await tables(batch)).toBe(0);
    // A shard that exists still answers an empty call, as before.
    const { runId } = (await stubIn<Stub>(ns, queue).enqueue!({
      env: e, queue: "simple", taskId: "simple", payload: payload({ n: 1 }),
    })) as { runId: RunId };
    await settled(ns, e, runId);
    expect(await stubIn<Stub>(ns, queue).enqueueMany!({ env: e, queue: "simple", items: [] })).toEqual({ runIds: [] });
  });
});
