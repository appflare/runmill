/**
 * The default lane's executing count, which a queue shard's instance keeps
 * in memory (see `#defaultExecuting` in `runmill.ts`): it follows every write
 * that moves an item into or out of `executing` (starts, waits, parks,
 * resumes, finishes), and a count that drifted anyway is found by the
 * recount and put right, so the lane is held to its limit by what storage
 * holds.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { queueDOName, type QueueStats, type RunId } from "../src/index";
import { setCoupledWriteInjector, setDefaultLaneRecount } from "../src/test-hooks";
import { meterHolds } from "./fixtures/worker";

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
  enqueueMany(args: { env: string; queue: string; items: Array<Record<string, unknown>> }): Promise<{ runIds: RunId[] }>;
  destroySelf(): Promise<{ destroyed: boolean }>;
  configureQueue(args: unknown): Promise<void>;
  stats(): Promise<QueueStats>;
}

const ns = () => env.RUNMILL_METER;
let uniq = 0;
const prefix = Math.random().toString(36).slice(2, 7);
const DRIFT = /default lane's executing count disagreed/;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (pred(v)) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function shard(queue: string, concurrency: number, recount = true) {
  const e = `dl${prefix}${++uniq}`;
  const name = queueDOName(e, queue);
  const q = ns().get(ns().idFromName(name)) as unknown as QueueStub;
  await q.configureQueue({ env: e, queue, config: { concurrency } });
  if (recount) {
    setDefaultLaneRecount(e, true);
    onTestFinished(() => setDefaultLaneRecount(e, false));
  }
  return { e, q, name };
}

const drifts = (errors: { mock: { calls: unknown[][] } }) =>
  errors.mock.calls.filter((c) => c.some((a) => typeof a === "string" && DRIFT.test(a)));

/** The shard's items by state and lane, read from storage. */
async function items(name: string): Promise<Record<string, number>> {
  return runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
    const out: Record<string, number> = {};
    for (const r of state.storage.sql
      .exec(`SELECT state, COALESCE(concurrency_key, '') AS k, COUNT(*) AS n FROM queue_item GROUP BY 1, 2`)
      .toArray()) {
      out[`${String(r.state)}${r.k === "" ? "" : `:${String(r.k)}`}`] = Number(r.n);
    }
    return out;
  });
}

/** Wait until `n` runs hold their slot behind `gate`. */
async function held(gate: string, n: number): Promise<void> {
  await waitFor(
    async () => meterHolds.get(gate)?.length ?? 0,
    (k) => k >= n
  );
}

function open(gate: string): void {
  for (const resolve of meterHolds.get(gate) ?? []) resolve();
  meterHolds.delete(gate);
}

const hold = (gate: string) => ({ taskId: "meter-busy", payload: superjson.stringify({ hold: gate }) });

afterEach(() => {
  vi.restoreAllMocks();
  setCoupledWriteInjector(undefined);
});

describe("the default lane's executing count", () => {
  it("follows starts, parks, resumes, waits and finishes, recounted at every ask", { timeout: 60_000 }, async () => {
    const errors = vi.spyOn(console, "error");
    const { e, q } = await shard("dl-mixed", 2);
    // Two slots and more runs than that: some start as they are enqueued,
    // some wait in line, the sleepers park and take a slot back, and every
    // one finishes. A count that missed any of those moves would disagree
    // with the recount the next time the lane is asked about.
    const runs: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 4; i++) runs.push({ taskId: "meter-sleep", payload: superjson.stringify({ ms: 200 }) });
    for (let i = 0; i < 6; i++) runs.push({ taskId: "meter-busy", payload: superjson.stringify(null) });
    for (let i = 0; i < 2; i++) runs.push({ taskId: "meter-steps", payload: superjson.stringify({ n: 2 }) });
    // Keyed runs beside them: a count that took a keyed lane's moves for the
    // default lane's would disagree too.
    for (const key of ["k1", "k2"]) {
      runs.push({ taskId: "meter-sleep", payload: superjson.stringify({ ms: 200 }), concurrencyKey: key });
      for (let i = 0; i < 3; i++) runs.push({ taskId: "meter-busy", payload: superjson.stringify(null), concurrencyKey: key });
    }
    for (const run of runs) await q.enqueue({ env: e, queue: "dl-mixed", ...run });
    await waitFor(
      () => q.stats(),
      (s) => s.pending + s.executing + s.parked === 0
    );
    const drift = errors.mock.calls.filter((c) => c.some((a) => typeof a === "string" && DRIFT.test(a)));
    expect(drift).toEqual([]);
  });

  it("is recounted and put right when it disagrees with storage, and the lane is held to its limit", async () => {
    const errors = vi.spyOn(console, "error");
    const { e, q, name } = await shard("dl-drift", 1);
    // The first run takes the count (none executing) and starts as it is
    // enqueued, then finishes.
    await q.enqueue({ env: e, queue: "dl-drift", taskId: "meter-busy", payload: superjson.stringify(null) });
    await waitFor(
      () => q.stats(),
      (s) => s.pending + s.executing + s.parked === 0
    );
    // An executing item the instance did not write: storage now holds the
    // lane's one slot, and the instance's count says it is free.
    await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, dispatch_ack, leased_at, seq)
           VALUES ('run_planted', 'meter-busy', 'null', ?, 'executing', 1, ?, 1, ?, 1)`,
        now,
        now,
        now + 86_400_000
      );
    });
    const { runId } = await q.enqueue({ env: e, queue: "dl-drift", taskId: "meter-busy", payload: superjson.stringify(null) });
    const state = await runInDurableObject(ns().get(ns().idFromName(name)), async (_i, s) =>
      String(s.storage.sql.exec(`SELECT state FROM queue_item WHERE run_id = ?`, runId).toArray()[0]?.state)
    );
    expect(state).toBe("pending");
    const drift = errors.mock.calls.filter((c) => c.some((a) => typeof a === "string" && DRIFT.test(a)));
    expect(drift.length).toBe(1);
  });
  it("is forgotten when the transaction that moved it rolls back", { timeout: 60_000 }, async () => {
    const errors = vi.spyOn(console, "error");
    const { e, q, name } = await shard("dl-rollback", 3);
    const gate = `rollback-${e}`;
    // Two items that all start at once are stored in one transaction. The
    // first is stored executing, which moves the count; the second throws
    // as it is stored, and the transaction takes the first back with it.
    setCoupledWriteInjector((args) =>
      args.env === e && args.site === "queue-admit" ? new Error("injected: storing the second item") : undefined
    );
    await expect(
      q.enqueueMany({ env: e, queue: "dl-rollback", items: [hold(gate), { ...hold(gate), idempotencyKey: "second" }] })
    ).rejects.toThrow(/injected/);
    setCoupledWriteInjector(undefined);
    expect(await items(name)).toEqual({});
    // Three slots and three runs: a count still holding the rolled-back
    // item would start two and leave one waiting.
    for (let i = 0; i < 3; i++) await q.enqueue({ env: e, queue: "dl-rollback", ...hold(gate) });
    expect(await items(name)).toEqual({ executing: 3 });
    await held(gate, 3);
    open(gate);
    await waitFor(
      () => q.stats(),
      (s) => s.pending + s.executing + s.parked === 0
    );
    expect(drifts(errors)).toEqual([]);
  });

  it("is forgotten when the shard's storage is cleared", { timeout: 60_000 }, async () => {
    const errors = vi.spyOn(console, "error");
    const { e, q, name } = await shard("dl-destroy", 1);
    const gate = `destroy-${e}`;
    await q.enqueue({ env: e, queue: "dl-destroy", ...hold(gate) });
    await held(gate, 1);
    expect(await items(name)).toEqual({ executing: 1 });
    // The item holding the one slot goes with the storage; a count that
    // kept it would hold the lane shut for the next run.
    expect(await q.destroySelf()).toEqual({ destroyed: true });
    await q.configureQueue({ env: e, queue: "dl-destroy", config: { concurrency: 1 } });
    const gate2 = `${gate}-after`;
    await q.enqueue({ env: e, queue: "dl-destroy", ...hold(gate2) });
    expect(await items(name)).toEqual({ executing: 1 });
    await held(gate2, 1);
    open(gate2);
    open(gate);
    await waitFor(
      () => q.stats(),
      (s) => s.pending + s.executing + s.parked === 0
    );
    expect(drifts(errors)).toEqual([]);
  });

  it("wakes its shard to recount when the lane reads full with work due and nothing else is coming", { timeout: 60_000 }, async () => {
    const errors = vi.spyOn(console, "error");
    // No recount at every ask here: the recount comes on its own pace.
    const { e, q, name } = await shard("dl-wake", 1, false);
    const stub = ns().get(ns().idFromName(name));
    // A run holding the one slot, leased far ahead so its lease sets no
    // wake of its own, and counted by the instance on the first ask.
    await runInDurableObject(stub, async (_i, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, dispatch_ack, leased_at, seq)
           VALUES ('run_planted', 'meter-busy', 'null', ?, 'executing', 1, ?, 1, ?, 1)`,
        now,
        now,
        now + 86_400_000
      );
    });
    const before = Date.now();
    const { runId } = await q.enqueue({ env: e, queue: "dl-wake", taskId: "meter-busy", payload: superjson.stringify(null) });
    // The slot is freed behind the instance's back: its count of one is now
    // too high, and nothing else on the shard will wake it.
    const alarm = await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM queue_item WHERE run_id = 'run_planted'`);
      return state.storage.getAlarm();
    });
    expect(await items(name)).toEqual({ pending: 1 });
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(before + 11_000);
    // Its wake recounts, finds the lane empty, and starts the run. The
    // recount of a lane read full comes after a second.
    await new Promise((r) => setTimeout(r, 1_100));
    await runDurableObjectAlarm(stub);
    // Started by that pass, not by the slower recount 10 s on.
    expect(Date.now() - before).toBeLessThan(9_000);
    expect(await items(name)).not.toEqual({ pending: 1 });
    await waitFor(
      () => runInDurableObject(stub, async (_i, s) => s.storage.sql.exec(`SELECT 1 FROM queue_item WHERE run_id = ?`, runId).toArray().length),
      (n) => n === 0
    );
    expect(drifts(errors).length).toBe(1);
  });
});
