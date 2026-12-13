/**
 * The default lane's executing count, which a queue shard's instance keeps
 * in memory (see `#defaultExecuting` in `runmill.ts`): it follows every write
 * that moves an item into or out of `executing` (starts, waits, parks,
 * resumes, finishes), and a count that drifted anyway is found by the
 * recount and put right, so the lane is held to its limit by what storage
 * holds.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { queueDOName, type QueueStats, type RunId } from "../src/index";
import { setDefaultLaneRecount } from "../src/test-hooks";

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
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

async function shard(queue: string, concurrency: number) {
  const e = `dl${prefix}${++uniq}`;
  const name = queueDOName(e, queue);
  const q = ns().get(ns().idFromName(name)) as unknown as QueueStub;
  await q.configureQueue({ env: e, queue, config: { concurrency } });
  setDefaultLaneRecount(e, true);
  onTestFinished(() => setDefaultLaneRecount(e, false));
  return { e, q, name };
}

afterEach(() => {
  vi.restoreAllMocks();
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
});
