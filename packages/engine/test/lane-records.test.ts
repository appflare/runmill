/**
 * The lane records on a live queue shard: they stay in step
 * with the items through real enqueues, admissions and finishes across many
 * keys, and a record that drifts anyway is put right by the shard's own check,
 * which lets the lane it was holding back run again.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueDOName, runDOName, type QueueStats, type RunId, type RunSnapshot } from "../src/index";
import { expectQueueLanesInStep, storedLanes } from "./lanes";
import { slotHold } from "./fixtures/worker";

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    delay?: number;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

let uniq = 0;
const ns = () => env.RUNMILL;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      last = v;
      if (pred(v)) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("lane records on a live queue shard", () => {
  it("stay in step with the items while many keys run through a one-slot queue", async () => {
    const e = `lr${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = stub<QueueStub>(name);
    for (let i = 0; i < 36; i++) {
      await q.enqueue({
        env: e,
        queue: "solo",
        taskId: "lane",
        payload: payload({ tag: `t${i}`, ms: 5 }),
        concurrencyKey: i % 3 === 0 ? undefined : `tenant-${i % 12}`,
      });
      if (i % 6 === 5) await expectQueueLanesInStep(name);
    }
    await waitFor(
      () => q.stats(),
      (s) => s.pending + s.executing + s.parked === 0
    );
    await expectQueueLanesInStep(name);
    const left = await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) =>
      storedLanes(state.storage.sql)
    );
    expect(left).toEqual([]);
  });

  it("keep none for the default lane, with runs waiting behind a full slot", async () => {
    const e = `lr${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = stub<QueueStub>(name);
    slotHold.release = undefined;
    await q.enqueue({ env: e, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => slotHold.release, (r) => r !== undefined);
    const ids: RunId[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await q.enqueue({ env: e, queue: "solo", taskId: "simple", payload: payload({ n: i }) })).runId);
    }
    const records = () =>
      runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => storedLanes(state.storage.sql));
    expect(await q.stats()).toMatchObject({ executing: 1, pending: 3 });
    expect(await records()).toEqual([]);
    slotHold.release!();
    // The backlog drains through the one slot, counted from the items.
    await waitFor(() => q.stats(), (s) => s.executing === 0 && s.pending === 0);
    for (const runId of ids) {
      const snap = await stub<{ getState(): Promise<RunSnapshot> }>(runDOName(e, runId)).getState();
      expect(snap.status).toBe("completed");
    }
    expect(await records()).toEqual([]);
  });

  it("run no check on a shard whose work is all on the default lane", async () => {
    // The check reads keyed lanes only, and each share writes its schedule,
    // so a shard with nothing keyed never pays for one.
    const e = `lr${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = stub<QueueStub>(name);
    for (let i = 0; i < 3; i++) {
      await q.enqueue({ env: e, queue: "solo", taskId: "simple", payload: payload({ n: i }), delay: 3_600_000 });
    }
    const scheduled = () =>
      runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'lane_check_at'`).toArray()
      );
    expect(await scheduled()).toEqual([]);
    // A keyed item makes the next dispatch run one.
    await q.enqueue({ env: e, queue: "solo", taskId: "simple", payload: payload({ n: 9 }), delay: 3_600_000, concurrencyKey: "k" });
    expect((await scheduled()).length).toBe(1);
  });

  it("set no alarm for now on a shard whose default lane is full with work due", async () => {
    // Something due and nothing admitted wakes the shard for the lane
    // check; a shard with no keyed work runs none, and waking it for one
    // would wake it at once, for good.
    const e = `lr${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = stub<QueueStub>(name);
    slotHold.release = undefined;
    await q.enqueue({ env: e, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => slotHold.release, (r) => r !== undefined);
    for (let i = 0; i < 2; i++) await q.enqueue({ env: e, queue: "solo", taskId: "simple", payload: payload({ n: i }) });
    // The fixture's lease is a second long, so the shard wakes once a lease
    // for its watchdog; it must not wake sooner than that, time after time.
    const read = () =>
      runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
        const lease = state.storage.sql
          .exec(`SELECT leased_at, dispatch_ack FROM queue_item WHERE state = 'executing'`)
          .toArray()[0]!;
        return { alarm: await state.storage.getAlarm(), leased: Number(lease.leased_at), acked: Number(lease.dispatch_ack) };
      });
    await waitFor(read, (r) => r.acked === 1);
    for (let i = 0; i < 4; i++) {
      const r = await read();
      expect(r.alarm, JSON.stringify(r)).not.toBeNull();
      expect(r.alarm!, JSON.stringify(r)).toBeGreaterThanOrEqual(r.leased + 900);
      await new Promise((res) => setTimeout(res, 250));
    }
    slotHold.release!();
    await waitFor(() => q.stats(), (s) => s.executing === 0 && s.pending === 0);
  });

  it("puts right a record that drifted, and the lane it held back runs", async () => {
    const warnings: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    const e = `lr${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = stub<QueueStub>(name);
    const hour = 3_600_000;
    // Waiting an hour, so nothing starts it yet. This first dispatch also
    // runs the shard's first check, which finds nothing.
    const { runId } = await q.enqueue({
      env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "held" }), delay: hour, concurrencyKey: "held",
    });
    // A record that says the lane is full when nothing runs in it, and the
    // item made due. The triggers carry the bad count along.
    await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(`UPDATE queue_lane SET executing = executing + 1 WHERE lane = '.held'`);
      sql.exec(`UPDATE queue_item SET score = 0 WHERE run_id = ?`, runId);
    });
    await q.enqueue({
      env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "other" }), delay: hour, concurrencyKey: "other",
    });
    // Held back: due, with nothing executing in its lane.
    expect(await q.stats()).toMatchObject({ executing: 0, duePending: 1 });

    // Bring the next check forward, and drop the instance so it reads that.
    await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
      state.storage.sql.exec(`UPDATE _rm_meta SET value = '0' WHERE key = 'lane_check_at'`);
    });
    await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
      try {
        state.abort("next check");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    // A stub from before the reset stays broken, so each try takes a new one.
    await waitFor(
      () =>
        stub<QueueStub>(name).enqueue({
          env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "late" }), delay: hour, concurrencyKey: "late",
        }),
      () => true
    );
    const done = await waitFor(
      () => stub<{ getState(): Promise<RunSnapshot> }>(runDOName(e, runId)).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("held");
    expect(warnings.some((w) => w.includes("lane record(s) disagreed") && w.includes('"held"'))).toBe(true);
    await expectQueueLanesInStep(name);
  });
});
