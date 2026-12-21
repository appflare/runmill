/**
 * Admission reads only the lanes and items it can admit, and finds the lanes
 * from their records. These tests hold it to a reference implementation of
 * the queue's rules: on the same random queue states, one ordered read of
 * every due item followed by the lane rounds (`referenceAdmit`) and
 * `admitDue` must produce the same items in the same order. The same goes
 * for the next wake and the "anything due" check the rate wake uses.
 *
 * The second test keeps the lane records with the triggers through every
 * kind of change a queue shard makes, checks them against the items after
 * each one, and admits again between changes, with the concurrency limit
 * moving under lanes that are full or over it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  admitDue,
  countDefaultExecuting,
  HeldLanes,
  laneExecuting,
  laneOf,
  repairLanes,
  waitingWake,
  type Lane,
} from "../src/do/admission";
import { type AdmissionGate, AppBreakers, BREAKER_STEPS_MS } from "../src/do/breaker";
import { createLayout } from "../src/do/layout";
import type { RunId } from "../src/index";
import { expectLanesInStep, recomputeAllLanes, recomputeLanes, storedLanes } from "./lanes";

let seq = 0;

/** A gate that holds every item of `tasks` for app `a`, with no probe due. */
function holding(tasks: ReadonlySet<string>): AdmissionGate {
  return {
    offering: false,
    offers: () => false,
    settle: () => new Set(),
    ask: (taskId) => (tasks.has(taskId) ? { app: "a", nominee: false } : undefined),
  };
}

/** A seeded generator, so a failure names a case that can be replayed. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

/**
 * The queue's admission rules, written out plainly: every due item read in
 * admission order (score, then `dispatch_ack`, `leased_at` and arrival), then
 * lane rounds of one item each, a fresh item spending a rate token. It reads
 * every due item, which `admitDue` does not.
 */
function referenceAdmit(
  sql: SqlStorage,
  now: number,
  limit: number,
  budget: number,
  executingIn: Map<Lane, number>,
  heldTasks: ReadonlySet<string> = new Set()
): Array<{ runId: RunId; fresh: boolean }> {
  const executing = new Map(executingIn);
  const waiting = new Map<Lane, Array<{ runId: RunId; fresh: boolean }>>();
  for (const raw of sql
    .exec(
      `SELECT run_id, task_id, concurrency_key, started, metered FROM queue_item
         WHERE state = 'pending' AND score <= ?${budget === 0 ? " AND started = 1 AND metered IS NULL" : ""}
       ORDER BY score ASC, dispatch_ack, leased_at, seq`,
      now
    )
    .toArray()) {
    const r = raw as Record<string, unknown>;
    // An item a breaker holds is passed over where it stands.
    if (heldTasks.has(String(r.task_id))) continue;
    const lane = laneOf(r.concurrency_key);
    let items = waiting.get(lane);
    if (!items) waiting.set(lane, (items = []));
    items.push({ runId: String(r.run_id) as RunId, fresh: !r.started || Number(r.metered) === 1 });
  }
  const admitted: Array<{ runId: RunId; fresh: boolean }> = [];
  let spent = 0;
  const taken = new Map<Lane, number>();
  for (;;) {
    let progressed = false;
    for (const [lane, items] of waiting) {
      let at = taken.get(lane) ?? 0;
      while (at < items.length && items[at]!.fresh && spent >= budget) at++;
      taken.set(lane, at);
      if (at >= items.length) continue;
      const running = executing.get(lane) ?? 0;
      if (running >= limit) continue;
      const item = items[at]!;
      admitted.push(item);
      if (item.fresh) spent++;
      taken.set(lane, at + 1);
      executing.set(lane, running + 1);
      progressed = true;
    }
    if (!progressed) return admitted;
  }
}

interface Case {
  now: number;
  limit: number;
  budget: number;
  executing: Map<Lane, number>;
}

const MANY_LANES: Lane[] = [undefined, ...Array.from({ length: 40 }, (_, i) => `k${i}`)];

/** Fill `queue_item` with a random queue state and return the admission inputs. */
function randomState(sql: SqlStorage, seed: number): Case {
  // Arrival order, as `nextSeq` hands it out.
  let arrival = 0;
  const seqArg = () => [++arrival * 1024];
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const now = 1_000_000;
  // Mostly a few lanes; one case in four many shallow ones, a key per tenant.
  const lanes: Lane[] =
    seed % 4 === 0
      ? MANY_LANES.slice(0, 10 + Math.floor(rand() * 31))
      : [undefined, "a", "b", "c", "tenant-9", "z"].slice(0, 1 + Math.floor(rand() * 6));
  const limit = 1 + Math.floor(rand() * 6);
  const budget = pick([Number.POSITIVE_INFINITY, 0, 1, 2, 3, 5, 8]);
  const executing = new Map<Lane, number>();
  sql.exec(`DELETE FROM queue_item`);
  let n = 0;
  for (const lane of lanes) {
    const running = rand() < 0.2 ? limit : Math.floor(rand() * limit);
    if (running > 0) executing.set(lane, running);
    for (let i = 0; i < running; i++) {
      sql.exec(
        `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at, seq)
           VALUES (?, 't', 'null', ?, 'executing', 1, ?, ?, 1, ?, ?)`,
        `run_x${seed}e${n++}`,
        now - 10,
        now - 10,
        lane ?? null,
        now,
        ...seqArg()
      );
    }
  }
  // Scores drawn from a narrow range so ties are common, around `now` so some
  // items are due and some are not, inserted in random order with run ids
  // that do not sort the way they were inserted.
  const count = Math.floor(rand() * (seed % 4 === 0 ? 120 : 60));
  for (let i = 0; i < count; i++) {
    const started = rand() < 0.35 ? 1 : 0;
    const metered = started === 1 && rand() < 0.3 ? 1 : null;
    const state = rand() < 0.92 ? "pending" : pick(["parked", "executing"]);
    sql.exec(
      `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, metered, dispatch_ack, leased_at, seq)
         VALUES (?, ?, 'null', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `run_${Math.floor(rand() * 1e9).toString(36)}s${seed}i${i}`,
      pick(["t0", "t1", "t2"]),
      now - 8 + Math.floor(rand() * 12),
      state,
      started,
      now - 20,
      pick(lanes) ?? null,
      metered,
      // Equal scores are ordered by these two, so they vary independently
      // of anything else, including combinations a live queue would not
      // produce.
      rand() < 0.7 ? started : 1 - started,
      state === "executing" ? now : rand() < 0.5 ? null : now - Math.floor(rand() * 4),
      ...seqArg()
    );
  }
  // Executing items above were drawn into lanes at random too; count them
  // all, the way the queue does before it admits.
  executing.clear();
  for (const r of sql
    .exec(`SELECT concurrency_key AS k, COUNT(*) AS n FROM queue_item WHERE state = 'executing' GROUP BY k`)
    .toArray()) {
    executing.set(laneOf(r.k), Number(r.n));
  }
  return { now, limit, budget, executing };
}

describe("admission against the reference implementation", () => {
  it("admits the same items in the same order, and wakes at the same time, ties broken by arrival", async () => {
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-diff-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      let admitted = 0;
      let cases = 0;
      // Cases where nothing is due, which admission answers from one seek
      // without walking the lanes.
      let noneDue = 0;
      for (let seed = 1; seed <= 600; seed++) {
        const label = `seed ${seed}`;
        const c = randomState(sql, seed);
        expectLanesInStep(sql, label);
        // The reference counts every lane's executing items; a shard keeps
        // no record for a lane below its floor.
        const before = referenceAdmit(sql, c.now, c.limit, c.budget, c.executing);
        const next = sql
          .exec(`SELECT MIN(score) AS s FROM queue_item WHERE state = 'pending' AND score > ?`, c.now)
          .toArray()[0]!.s;
        const due = Number(
          sql.exec(`SELECT COUNT(*) AS n FROM queue_item WHERE state = 'pending' AND score <= ?`, c.now).toArray()[0]!.n
        );
        const after = admitDue(sql, c.now, { limit: c.limit, budget: c.budget, defaultExecuting: () => countDefaultExecuting(sql) });
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          return { label, before, after, c: { ...c, executing: [...c.executing] } };
        }
        const wake = waitingWake(sql, c.now);
        if (wake.nextScore !== (next === null ? undefined : Number(next))) return { label, next, wake };
        if (wake.anyDue !== due > 0) return { label, due, wake };
        admitted += after.length;
        if (due === 0) noneDue++;
        cases++;
      }
      return { cases, admitted, noneDue };
    });
    expect(outcome).toMatchObject({ cases: 600 });
    // The cases exercised admission, not just empty queues.
    expect((outcome as { admitted: number }).admitted).toBeGreaterThan(400);
    expect((outcome as { noneDue: number }).noneDue).toBeGreaterThan(0);
  });
});

describe("admission with a breaker holding some tasks", () => {
  it("admits what the reference admits with those tasks' items left out, and again from the lanes it learned hold nothing", async () => {
    // Review B2: with a rate budget, the lanes read used to be the first by
    // record head, which held items fill. Review B3: lanes that admit
    // nothing are remembered (`HeldLanes`) and skipped on the next pass.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-gate-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const seen = { cases: 0, admitted: 0, remembered: 0, budgeted: 0 };
      for (let seed = 1; seed <= 600; seed++) {
        const c = randomState(sql, seed);
        const heldTasks = new Set(seed % 3 === 0 ? ["t0", "t1"] : ["t1"]);
        // Half the cases put the held items first in their lanes, as an
        // outage does (the held runs are the oldest), so they fill the lanes
        // a read by record head would take.
        if (seed % 2 === 0) {
          for (const t of heldTasks) sql.exec(`UPDATE queue_item SET score = score - 50 WHERE task_id = ?`, t);
        }
        const gate = holding(heldTasks);
        const expected = referenceAdmit(sql, c.now, c.limit, c.budget, c.executing, heldTasks);
        const held = new HeldLanes();
        const args = { limit: c.limit, budget: c.budget, defaultExecuting: () => countDefaultExecuting(sql), gate, held };
        const first = admitDue(sql, c.now, args);
        if (JSON.stringify(first) !== JSON.stringify(expected)) {
          return { label: `seed ${seed} first`, expected, first, c: { ...c, executing: [...c.executing] } };
        }
        if (held.size > 0) seen.remembered++;
        // Nothing changed, so skipping the lanes it remembered admits the same.
        const second = admitDue(sql, c.now, args);
        if (JSON.stringify(second) !== JSON.stringify(expected)) {
          return { label: `seed ${seed} second`, expected, second, c: { ...c, executing: [...c.executing] } };
        }
        if (Number.isFinite(c.budget) && c.budget > 0) seen.budgeted++;
        seen.admitted += first.length;
        seen.cases++;
      }
      return seen;
    });
    expect(outcome).toMatchObject({ cases: 600 });
    expect((outcome as { admitted: number }).admitted).toBeGreaterThan(200);
    expect((outcome as { remembered: number }).remembered).toBeGreaterThan(50);
    expect((outcome as { budgeted: number }).budgeted).toBeGreaterThan(100);
  });

  it("reads a row per lane record, not every held lane, once it knows which lanes hold nothing", async () => {
    // Review B3: every held keyed lane stayed roomy with a due head, so each
    // dispatch read each of them, up to `room + 256` rows apiece.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-held-cost-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const now = 1_000_000;
      const lanes = 500;
      let s = 0;
      for (let i = 0; i < lanes; i++) {
        for (let j = 0; j < 3; j++) {
          sql.exec(
            `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, seq)
               VALUES (?, 'dead', 'null', ?, 'pending', 0, ?, ?, 0, ?)`,
            `run_h${i}_${j}`,
            now - 100 + j,
            now - 100,
            `k${i}`,
            ++s * 1024
          );
        }
      }
      const gate = holding(new Set(["dead"]));
      const held = new HeldLanes();
      const measure = () => {
        let rows = 0;
        let statements = 0;
        const exec = sql.exec.bind(sql);
        const counting = new Proxy(sql, {
          get(target, prop) {
            if (prop !== "exec") return Reflect.get(target, prop);
            return (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...(bindings as SqlStorageValue[]));
              const out = cursor.toArray();
              rows += cursor.rowsRead;
              statements++;
              return { toArray: () => out, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten } as never;
            };
          },
        });
        const admitted = admitDue(counting, now, { limit: 2, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0, gate, held });
        return { admitted: admitted.length, rows, statements };
      };
      const cold = measure();
      const warm = measure();
      return { cold, warm, remembered: held.size };
    });
    expect(outcome.remembered).toBe(500);
    expect(outcome.cold.admitted).toBe(0);
    expect(outcome.warm.admitted).toBe(0);
    // Cold: a read of each lane. Warm: the lane records, and no lane read.
    expect(outcome.cold.statements).toBeGreaterThan(500);
    expect(outcome.warm.statements).toBeLessThan(10);
    expect(outcome.warm.rows).toBeLessThan(outcome.cold.rows / 2);
  });
  it("gives a due probe to the first held item across the lanes it reads, then to the next past it", async () => {
    // Review round 3: the probe went to the first held item asked, which is
    // the first lane read, not the first in line, so a rotation could skip
    // a lane's items and come back to the same run.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-nominee-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const now = 1_000_000;
      // Lane `ka` is read first (its head, a live item, is oldest), but its
      // held item stands behind lane `kb`'s.
      put(sql, "live", "live", 100, "ka", 1);
      put(sql, "h500", "dead", 500, "ka", 2);
      put(sql, "h200", "dead", 200, "kb", 3);
      const b = new AppBreakers();
      b.failed("a", "dead", "x1", 0);
      b.failed("a", "dead", "x2", 10);
      const args = { limit: 2, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0 };
      const first = admitDue(sql, now, { ...args, gate: b.gate(10 + BREAKER_STEPS_MS[0])! }).map((r) => r.runId);
      b.admitted([{ runId: "h200", taskId: "dead", score: 200, seq: 3 }], 10 + BREAKER_STEPS_MS[0]);
      b.failed("a", "dead", "h200", 20 + BREAKER_STEPS_MS[0]);
      const nextAt = 20 + BREAKER_STEPS_MS[0] + BREAKER_STEPS_MS[1];
      const second = admitDue(sql, now, { ...args, gate: b.gate(nextAt)! }).map((r) => r.runId);
      return { first, second };
    });
    expect(outcome.first).toEqual(["live", "h200"]);
    expect(outcome.second).toEqual(["live", "h500"]);
  });

  it("skips the lanes of an app whose probe is not due while another app's is", async () => {
    // Review round 3: one app's due probe turned skipping off for the
    // whole shard, so every other app's held lanes were read again.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-offers-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const now = 1_000_000;
      let s = 0;
      for (let i = 0; i < 50; i++) put(sql, `db${i}`, "db", 100 + i, `b${i}`, ++s);
      put(sql, "da0", "da", 50, "a0", ++s);
      const b = new AppBreakers();
      b.failed("A", "da", "x1", 0);
      b.failed("A", "da", "x2", 10);
      b.failed("B", "db", "y1", 10_000);
      b.failed("B", "db", "y2", 10_010);
      const held = new HeldLanes();
      const args = { limit: 2, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0, held };
      const cold = admitDue(sql, now, { ...args, gate: b.gate(100)! });
      const remembered = held.size;
      // A's probe is due, B's is not.
      const at = 10 + BREAKER_STEPS_MS[0];
      const gate = b.gate(at)!;
      expect(gate.offers("A")).toBe(true);
      expect(gate.offers("B")).toBe(false);
      const { out, statements } = counted(sql, (q) => admitDue(q, now, { ...args, gate }));
      return { cold: cold.length, remembered, probe: out.map((r) => r.runId), statements };
    });
    expect(outcome).toMatchObject({ cold: 0, remembered: 51, probe: ["da0"] });
    // B's fifty lanes stay skipped: the records, A's lane, and its re-read.
    expect(outcome.statements).toBeLessThan(10);
  });

  it("reads a lane remembered as held by mistake within one probe step, and admits what it can", async () => {
    // The safety net `HeldLanes` states: no lane is skipped while a probe of
    // one of its apps is due, and each open breaker's comes due once a step.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-net-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const now = 1_000_000;
      put(sql, "dead1", "dead", 100, "k", 1);
      put(sql, "live", "live", 200, "k", 2);
      const b = new AppBreakers();
      b.failed("a", "dead", "x1", 0);
      b.failed("a", "dead", "x2", 10);
      // The probe is out and fails at `failedAt`: the next is a step away.
      const failedAt = 20 + BREAKER_STEPS_MS[0];
      b.admitted([{ runId: "x1", taskId: "dead", score: 0, seq: 0 }], 10 + BREAKER_STEPS_MS[0]);
      b.failed("a", "dead", "x1", failedAt);
      const held = new HeldLanes();
      held.useLimit(2);
      // Wrong: `live` is admissible, but a write forgot to forget the lane.
      held.note("k", 0, ["a"]);
      const args = { limit: 2, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0, held };
      const meanwhile = admitDue(sql, now, { ...args, gate: b.gate(failedAt + 1)! }).map((r) => r.runId);
      const wake = b.nextWake(failedAt + 1, 60_000)!;
      const then = admitDue(sql, now, { ...args, gate: b.gate(wake)! }).map((r) => r.runId);
      return { meanwhile, wake: wake - failedAt, then };
    });
    expect(outcome.meanwhile).toEqual([]);
    expect(outcome.wake).toBeLessThanOrEqual(BREAKER_STEPS_MS[1]);
    expect(outcome.then).toContain("live");
  });

  it("reads a lane again once held items deleted from it bring a live one within reach", async () => {
    // Review round 3: a delete never forgot the lane, so a live item more
    // than 256 held items deep stayed skipped after they were canceled.
    const ns = env.RUNMILL;
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-delete-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      const now = 1_000_000;
      for (let i = 0; i < 300; i++) put(sql, `dead${i}`, "dead", 100 + i, "k", i + 1);
      put(sql, "live", "live", 1_000, "k", 301);
      const held = new HeldLanes();
      const args = { limit: 1, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0, gate: holding(new Set(["dead"])), held };
      const before = admitDue(sql, now, args).map((r) => r.runId);
      sql.exec(`DELETE FROM queue_item WHERE task_id = 'dead' AND score < 200`);
      const stale = admitDue(sql, now, args).map((r) => r.runId);
      held.drop("k");
      const after = admitDue(sql, now, args).map((r) => r.runId);
      return { before, stale, after };
    });
    expect(outcome).toEqual({ before: [], stale: [], after: ["live"] });
  });
});

/** A waiting item of `taskId` in lane `lane`, never dispatched. */
function put(sql: SqlStorage, runId: string, taskId: string, score: number, lane: string | undefined, s: number): void {
  sql.exec(
    `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, seq)
       VALUES (?, ?, 'null', ?, 'pending', 0, ?, ?, 0, ?)`,
    runId,
    taskId,
    score,
    score,
    lane ?? null,
    s
  );
}

/** Run `fn` on a view of `sql` that counts the statements it runs. */
function counted<T>(sql: SqlStorage, fn: (sql: SqlStorage) => T): { out: T; statements: number } {
  let statements = 0;
  const exec = sql.exec.bind(sql);
  const view = new Proxy(sql, {
    get(target, prop) {
      if (prop !== "exec") return Reflect.get(target, prop);
      return (query: string, ...bindings: SqlStorageValue[]) => {
        statements++;
        return exec(query, ...bindings);
      };
    },
  });
  return { out: fn(view), statements };
}

/** The engine's own statements for each change an item goes through. */
const MOVES = {
  dispatch: `UPDATE queue_item SET state = 'executing', started = 1, leased_at = ?, dispatch_lease = ?,
               resume_at = NULL, token_at = ?, dispatch_ack = 0 WHERE run_id = ?`,
  park: `UPDATE queue_item SET state = 'parked', resume_at = ?, pending_version = ?, dispatch_ack = 1,
           parked_at = ?, token_at = NULL, metered = ? WHERE run_id = ?`,
  setState: `UPDATE queue_item SET state = ?, resume_at = NULL, pending_version = NULL, dispatch_ack = 1
               WHERE run_id = ?`,
  requeue: `UPDATE queue_item SET state = 'pending', pending_version = NULL, resume_at = NULL, metered = 1
              WHERE pending_version = 1 AND state = 'parked' AND task_id IN (?)`,
  remove: `DELETE FROM queue_item WHERE run_id = ?`,
  bulkCancel: `DELETE FROM queue_item WHERE task_id = ? AND state != 'executing'`,
  enqueue: `INSERT OR IGNORE INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, seq)
              VALUES (?, ?, 'null', ?, 'pending', 0, ?, ?, ?)`,
  renew: `UPDATE queue_item SET leased_at = ?, dispatch_ack = 1 WHERE run_id = ? AND state = 'executing'`,
  rekick: `UPDATE queue_item SET leased_at = ?, dispatch_lease = ?, token_at = NULL, dispatch_ack = 0 WHERE run_id = ?`,
} as const;

describe("lane records kept by the triggers", () => {
  it("agree with the items after every change, and admission still matches the reference", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-steps-${++seq}`));
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      // Arrival order for the items the walk enqueues.
      let arrival = 1e9;
      const seen = { admitted: 0, steps: 0, fullLanes: 0, overLimit: 0, manyLanes: 0, moves: 0 };
      for (let seed = 1; seed <= 200; seed++) {
        const rand = rng(seed * 7919);
        const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
        // Inserted with the triggers live, so the records are built one
        // insert at a time.
        const c = randomState(sql, seed);
        expectLanesInStep(sql, `seed ${seed} after seeding`);
        if (recomputeLanes(sql).length > 6) seen.manyLanes++;
        let { now, limit } = c;
        let n = 0;
        const items = (where: string) =>
          sql
            .exec(`SELECT run_id, concurrency_key AS k FROM queue_item WHERE ${where} ORDER BY run_id`)
            .toArray();
        for (let step = 0; step < 6; step++) {
          const label = `seed ${seed} step ${step}`;
          // A deploy can change the limit under lanes that are full, or
          // above it, which the records do not store.
          if (rand() < 0.4) limit = 1 + Math.floor(rand() * 6);
          const budget = pick([Number.POSITIVE_INFINITY, 0, 1, 2, 3, 5, 8]);
          const records = storedLanes(sql);
          if (records.some((r) => r.executing === limit && r.head !== null)) seen.fullLanes++;
          if (records.some((r) => r.executing > limit)) seen.overLimit++;
          // A shard keeps no record below its floor: the reference counts
          // every lane's executing items, as the recount does.
          const executing = new Map<Lane, number>();
          for (const r of recomputeAllLanes(sql)) executing.set(r.lane === "" ? undefined : r.lane.slice(1), r.executing);
          const before = referenceAdmit(sql, now, limit, budget, executing);
          const after = admitDue(sql, now, { limit, budget, defaultExecuting: () => countDefaultExecuting(sql) });
          if (JSON.stringify(after) !== JSON.stringify(before)) {
            return { label, before, after, limit, budget, records };
          }
          seen.admitted += after.length;
          seen.steps++;
          // Start what was admitted, the way a dispatch does.
          for (const { runId, fresh } of after) {
            sql.exec(MOVES.dispatch, now, now, fresh ? now : null, runId);
          }
          expectLanesInStep(sql, `${label} after dispatch`);
          // Then a handful of the other changes, each checked on its own.
          for (let k = 0; k < 8; k++) {
            const executingItems = items(`state = 'executing'`);
            const parked = items(`state = 'parked'`);
            const pending = items(`state = 'pending'`);
            const move = pick([
              "finish", "park", "parkPending", "acquire", "requeue", "cancel", "bulkCancel",
              "enqueue", "enqueueAgain", "renew", "rekick", "moveLane", "rescore", "flip",
            ] as const);
            switch (move) {
              case "finish":
                if (executingItems.length) sql.exec(MOVES.remove, pick(executingItems).run_id);
                break;
              case "park":
              case "parkPending": {
                if (!executingItems.length) break;
                const pv = move === "parkPending";
                sql.exec(MOVES.park, pv ? null : now + 5, pv ? 1 : null, now, pv ? 1 : null, pick(executingItems).run_id);
                break;
              }
              case "acquire": {
                if (!parked.length) break;
                const item = pick(parked);
                // `acquire` asks the lane's record, then moves the item.
                const lane = laneOf(item.k);
                const counted = recomputeAllLanes(sql).find((r) => r.lane === (lane === undefined ? "" : `.${lane}`));
                const running = () =>
                  lane === undefined ? Math.min(countDefaultExecuting(sql), limit) : laneExecuting(sql, lane, limit);
                expect(running(), label).toBe(Math.min(counted?.executing ?? 0, limit));
                sql.exec(MOVES.setState, running() < limit ? "executing" : "pending", item.run_id);
                break;
              }
              case "requeue":
                sql.exec(MOVES.requeue, pick(["t0", "t1", "t2"]));
                break;
              case "cancel":
                if (pending.length) sql.exec(MOVES.remove, pick(pending).run_id);
                break;
              case "bulkCancel":
                if (rand() < 0.3) sql.exec(MOVES.bulkCancel, pick(["t0", "t1", "t2"]));
                break;
              case "enqueue":
              case "enqueueAgain": {
                const runId =
                  move === "enqueueAgain" && pending.length ? String(pick(pending).run_id) : `run_n${seed}s${step}n${n++}`;
                const lanes = rand() < 0.5 ? MANY_LANES : [undefined, "a", "b", "new-lane"];
                const args = [runId, pick(["t0", "t1", "t2"]), now - 3 + Math.floor(rand() * 8), now, pick(lanes) ?? null];
                sql.exec(MOVES.enqueue, ...args, ++arrival * 1024);
                break;
              }
              case "renew":
                if (executingItems.length) sql.exec(MOVES.renew, now, pick(executingItems).run_id);
                break;
              case "rekick":
                if (executingItems.length) sql.exec(MOVES.rekick, now, now, pick(executingItems).run_id);
                break;
              case "moveLane": {
                // Nothing in the engine does this; the records follow anyway.
                const all = [...executingItems, ...pending];
                if (!all.length) break;
                sql.exec(`UPDATE queue_item SET concurrency_key = ? WHERE run_id = ?`, pick(["a", null, "k3"]), pick(all).run_id);
                seen.moves++;
                break;
              }
              case "flip":
                // Nor this: a waiting item that becomes resumable or stops
                // being so without changing state.
                if (pending.length) {
                  sql.exec(
                    `UPDATE queue_item SET started = ?, metered = ? WHERE run_id = ?`,
                    rand() < 0.7 ? 1 : 0,
                    rand() < 0.5 ? 1 : null,
                    pick(pending).run_id
                  );
                }
                break;
              case "rescore":
                if (pending.length) {
                  sql.exec(`UPDATE queue_item SET score = ? WHERE run_id = ?`, now - 10 + Math.floor(rand() * 20), pick(pending).run_id);
                }
                break;
            }
            expectLanesInStep(sql, `${label} after ${move}`);
          }
          now += Math.floor(rand() * 4);
        }
        // The engine's own check finds nothing to correct.
        const check = repairLanes(sql);
        if (check.fixed.length > 0) return { label: `seed ${seed} check`, fixed: check.fixed };
      }
      sql.exec(`DELETE FROM queue_item`);
      return { ...seen, left: storedLanes(sql).length };
    });
    expect(outcome).toMatchObject({ steps: 1200, left: 0 });
    const seen = outcome as { admitted: number; fullLanes: number; overLimit: number; manyLanes: number; moves: number };
    expect(seen.admitted).toBeGreaterThan(400);
    expect(seen.fullLanes).toBeGreaterThan(50);
    expect(seen.overLimit).toBeGreaterThan(20);
    expect(seen.manyLanes).toBeGreaterThan(20);
    expect(seen.moves).toBeGreaterThan(0);
  });

  it("finds and corrects records that disagree with the items", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-repair-${++seq}`));
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      randomState(sql, 44);
      const clean = repairLanes(sql).fixed.length;
      const lanes = storedLanes(sql);
      // A count too high, a head lost, a record missing, and one for a lane
      // that holds nothing.
      sql.exec(`UPDATE queue_lane SET executing = executing + 3 WHERE lane = ?`, lanes[0]!.lane);
      sql.exec(`UPDATE queue_lane SET head = NULL, rhead = NULL WHERE lane = ?`, lanes[1]!.lane);
      sql.exec(`DELETE FROM queue_lane WHERE lane = ?`, lanes[2]!.lane);
      sql.exec(`INSERT INTO queue_lane (lane, executing, head, rhead) VALUES ('.ghost', 1, NULL, NULL)`);
      const { fixed, rowsRead } = repairLanes(sql);
      return { clean, fixed: fixed.length, rowsRead, stored: storedLanes(sql), expected: recomputeLanes(sql) };
    });
    expect(outcome.clean).toBe(0);
    expect(outcome.fixed).toBe(4);
    expect(outcome.rowsRead).toBeGreaterThan(0);
    expect(outcome.stored).toEqual(outcome.expected);
  });

  it("offers the default lane once, whatever a record for it says", async () => {
    // Nothing writes a record for the default lane; one left in storage
    // must not make admission take its items twice.
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-default-record-${++seq}`));
    const admitted = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      createLayout(sql, "queue");
      for (const [runId, score] of [["run_p1", 10], ["run_p2", 20]] as const) {
        sql.exec(
          `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, dispatch_ack, seq)
             VALUES (?, 'simple', 'null', ?, 'pending', 0, 0, 0, ?)`,
          runId,
          score,
          score
        );
      }
      sql.exec(`INSERT INTO queue_lane (lane, executing, head, rhead) VALUES ('', 0, 10, NULL)`);
      return admitDue(sql, 100, { limit: 5, budget: Number.POSITIVE_INFINITY, defaultExecuting: () => 0 });
    });
    expect(admitted.map((a) => a.runId)).toEqual(["run_p1", "run_p2"]);
  });
});
