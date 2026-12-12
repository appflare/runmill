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
  queueDOName,
  runDOName,
  setChaosInjector,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { slotHold } from "./fixtures/worker";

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

