/**
 * Admission reads only the lanes and items it can admit (storage v26), and
 * finds the lanes from their records (storage v30). These tests hold it to
 * the admission it replaced: the same random queue states, admitted once by
 * the old algorithm on a v25 store (one ordered read of every due item, then
 * the lane rounds) and once by `admitDue` on the same rows, must produce the
 * same items in the same order. The same goes for the next wake and the
 * "anything due" check the rate wake uses.
 *
 * The first test builds the lane records with the v30 rung over rows that are
 * already there. The second keeps them with the triggers through every kind
 * of change a queue shard makes, checks them against the items after each
 * one, and admits again between changes, with the concurrency limit moving
 * under lanes that are full or over it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admitDue, laneExecuting, laneOf, repairLanes, waitingWake, type Lane } from "../src/do/admission";
import { createLeanLayout } from "../src/do/layout";
import { FULL_QUEUE, LEAN_QUEUE } from "../src/do/queue-shape";
import { bootstrapMeta, DO_MIGRATIONS, ENGINE_FORMAT_VERSION, ensureFormat, type RunId } from "../src/index";
import { expectLanesInStep, recomputeAllLanes, recomputeLanes, storedLanes } from "./lanes";

let seq = 0;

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

/** The admission a queue shard made before v26, verbatim apart from its inputs. */
function legacyAdmitDue(
  sql: SqlStorage,
  now: number,
  limit: number,
  budget: number,
  executingIn: Map<Lane, number>,
  /**
   * How equal scores are ordered. The old read on a full shard took them as
   * its index gave them; a lean shard's rows are given the same order
   * (`dispatch_ack`, `leased_at`, then arrival) explicitly.
   */
  tie = ""
): Array<{ runId: RunId; fresh: boolean }> {
  const executing = new Map(executingIn);
  const waiting = new Map<Lane, Array<{ runId: RunId; fresh: boolean }>>();
  for (const raw of sql
    .exec(
      `SELECT run_id, concurrency_key, started, metered FROM queue_item
         WHERE state = 'pending' AND score <= ?${budget === 0 ? " AND started = 1 AND metered IS NULL" : ""}
       ORDER BY score ASC${tie}`,
      now
    )
    .toArray()) {
    const r = raw as Record<string, unknown>;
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

const V26_INDEXES = [
  "index_run_updated",
  "index_run_expiry",
  "idem_run",
  "idem_expiry",
  "queue_item_lane",
  "queue_item_resumable",
  "queue_item_due",
];

interface Case {
  now: number;
  limit: number;
  budget: number;
  executing: Map<Lane, number>;
}

const MANY_LANES: Lane[] = [undefined, ...Array.from({ length: 40 }, (_, i) => `k${i}`)];

/** Fill `queue_item` with a random queue state and return the admission inputs. */
function randomState(sql: SqlStorage, seed: number): Case {
  // A lean shard records arrival in `seq`, where a full one has the rowid.
  const lean = sql.exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'seq'`).toArray().length > 0;
  let arrival = 0;
  const withSeq = (insert: string) =>
    lean ? insert.replace(/\)\s+VALUES \(/, ", seq) VALUES (").replace(/\)$/, ", ?)") : insert;
  const seqArg = () => (lean ? [++arrival * 1024] : []);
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
        withSeq(`INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at)
           VALUES (?, 't', 'null', ?, 'executing', 1, ?, ?, 1, ?)`),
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
      withSeq(`INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, metered, dispatch_ack, leased_at)
         VALUES (?, ?, 'null', ?, ?, ?, ?, ?, ?, ?, ?)`),
      `run_${Math.floor(rand() * 1e9).toString(36)}s${seed}i${i}`,
      pick(["t0", "t1", "t2"]),
      now - 8 + Math.floor(rand() * 12),
      state,
      started,
      now - 20,
      pick(lanes) ?? null,
      metered,
      // Equal scores are ordered by these two in the old read's index, so
      // they vary independently of anything else, including combinations a
      // live queue would not produce.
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

/** Remove the v30 records and triggers, so a seed starts from a v29 store. */
function dropLaneRecords(sql: SqlStorage): void {
  for (const name of ["queue_lane_insert", "queue_lane_delete", "queue_lane_update", "queue_lane_move"]) {
    sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
  sql.exec(`DROP TABLE IF EXISTS queue_lane`);
}

describe("the shape a shard's admission reads", () => {
  it("is required: a call without it would read a lean shard as a full one", () => {
    // Type checks only: a lean shard read as full counts no executing items
    // for a lane without a record, and the slots it reports are wrong.
    const calls = (sql: SqlStorage) => [
      // @ts-expect-error the shard's shape is required
      () => laneExecuting(sql, null),
      // @ts-expect-error the shard's shape is required
      () => admitDue(sql, 0, { limit: 1, budget: 1 }),
      // @ts-expect-error the shard's shape is required
      () => repairLanes(sql),
    ];
    expect(calls).toBeTypeOf("function");
  });
});

describe("admission against the admission it replaced", () => {
  it("admits the same items in the same order, and wakes at the same time", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-diff-${++seq}`));
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const meta = bootstrapMeta(sql);
      ensureFormat(meta, sql, DO_MIGRATIONS, 25);
      const rung26 = DO_MIGRATIONS.find((m) => m.to === 26)!;
      const rung30 = DO_MIGRATIONS.find((m) => m.to === 30)!;
      let admittedTotal = 0;
      let cases = 0;
      // Cases where nothing is due, which admission answers from one seek
      // without walking the lanes.
      let noneDue = 0;
      for (let seed = 1; seed <= 600; seed++) {
        // The old read runs on the old schema, so its plan (and with it the
        // order of equal scores) is the one a v25 shard used.
        for (const index of V26_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
        dropLaneRecords(sql);
        const c = randomState(sql, seed);
        const before = legacyAdmitDue(sql, c.now, c.limit, c.budget, c.executing);
        const legacyNext = sql
          .exec(`SELECT MIN(score) AS s FROM queue_item WHERE state = 'pending' AND score > ?`, c.now)
          .toArray()[0]!.s;
        const legacyDue = Number(
          sql
            .exec(`SELECT COUNT(*) AS n FROM queue_item WHERE state = 'pending' AND score <= ?`, c.now)
            .toArray()[0]!.n
        );
        rung26.up(sql);
        // The rung builds the records of the rows already there.
        rung30.up(sql);
        const label = `seed ${seed}`;
        expectLanesInStep(sql, label);
        const after = admitDue(sql, c.now, { limit: c.limit, budget: c.budget }, FULL_QUEUE);
        const wake = waitingWake(sql, c.now);
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          const rows = sql
            .exec(
              `SELECT rowid, run_id, concurrency_key AS k, score, state, started, metered FROM queue_item ORDER BY state, score, rowid`
            )
            .toArray();
          return { label, before, after, c: { ...c, executing: [...c.executing] }, rows };
        }
        if (wake.nextScore !== (legacyNext === null ? undefined : Number(legacyNext))) {
          return { label, legacyNext, wake };
        }
        if (wake.anyDue !== legacyDue > 0) return { label, legacyDue, wake };
        admittedTotal += before.length;
        if (legacyDue === 0) noneDue++;
        cases++;
      }
      return { cases, admittedTotal, noneDue };
    });
    expect(outcome).toMatchObject({ cases: 600 });
    // The cases exercised admission, not just empty queues.
    expect((outcome as { admittedTotal: number }).admittedTotal).toBeGreaterThan(400);
    expect((outcome as { noneDue: number }).noneDue).toBeGreaterThan(0);
  });
});

describe("admission on a lean queue shard against the admission it replaced", () => {
  it("admits the same items in the same order from the same rows, ties broken by arrival", async () => {
    const ns = env.RUNMILL;
    // The old admission on a v25 store, rows read back in arrival order.
    const legacy = await runInDurableObject(ns.get(ns.idFromName(`admission-lean-old-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, 25);
      const out = [];
      for (let seed = 1; seed <= 600; seed++) {
        const c = randomState(sql, seed);
        const before = legacyAdmitDue(sql, c.now, c.limit, c.budget, c.executing);
        const next = sql
          .exec(`SELECT MIN(score) AS s FROM queue_item WHERE state = 'pending' AND score > ?`, c.now)
          .toArray()[0]!.s;
        const rows = sql
          .exec(
            `SELECT run_id, task_id, score, state, started, enqueued_at, concurrency_key, metered, dispatch_ack, leased_at
               FROM queue_item ORDER BY rowid`
          )
          .toArray();
        out.push({ c: { now: c.now, limit: c.limit, budget: c.budget }, before, next, rows });
      }
      return out;
    });
    // The same rows on a lean shard, which breaks ties by `seq` (arrival)
    // instead of the rowid, keeps lane records only from the floor up, and
    // counts a lane below it from its executing items.
    const outcome = await runInDurableObject(ns.get(ns.idFromName(`admission-lean-new-${++seq}`)), async (_i, state) => {
      const sql = state.storage.sql;
      createLeanLayout(sql, "queue");
      let admitted = 0;
      for (const [i, { c, before, next, rows }] of legacy.entries()) {
        const label = `seed ${i + 1}`;
        sql.exec(`DELETE FROM queue_item`);
        sql.exec(`DELETE FROM queue_lane`);
        for (const [n, r] of rows.entries()) {
          const cols = Object.keys(r);
          sql.exec(
            `INSERT INTO queue_item (${cols.join(", ")}, payload, seq) VALUES (${cols.map(() => "?").join(", ")}, 'null', ?)`,
            ...cols.map((k) => r[k]!),
            (n + 1) * 1024
          );
        }
        expectLanesInStep(sql, label);
        const budget = c.budget === null ? Number.POSITIVE_INFINITY : c.budget;
        const after = admitDue(sql, c.now, { limit: c.limit, budget }, LEAN_QUEUE);
        if (JSON.stringify(after) !== JSON.stringify(before)) return { label, before, after, c };
        const wake = waitingWake(sql, c.now);
        if (wake.nextScore !== (next === null ? undefined : Number(next))) return { label, next, wake };
        admitted += after.length;
      }
      return { cases: legacy.length, admitted };
    });
    expect(outcome).toMatchObject({ cases: 600 });
    expect((outcome as { admitted: number }).admitted).toBeGreaterThan(400);
  });
});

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
  enqueue: `INSERT OR IGNORE INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key)
              VALUES (?, ?, 'null', ?, 'pending', 0, ?, ?)`,
  enqueueLean: `INSERT OR IGNORE INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, seq)
              VALUES (?, ?, 'null', ?, 'pending', 0, ?, ?, ?)`,
  renew: `UPDATE queue_item SET leased_at = ?, dispatch_ack = 1 WHERE run_id = ? AND state = 'executing'`,
  rekick: `UPDATE queue_item SET leased_at = ?, dispatch_lease = ?, token_at = NULL, dispatch_ack = 0 WHERE run_id = ?`,
} as const;

describe("lane records kept by the triggers", () => {
  for (const layout of ["full", "lean"] as const) {
  it(`agree with the items after every change, and admission still matches the old one (${layout} shard)`, async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-steps-${layout}-${++seq}`));
    const lean = layout === "lean";
    const shape = lean ? LEAN_QUEUE : FULL_QUEUE;
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      if (lean) createLeanLayout(sql, "queue");
      else ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      const rung26 = DO_MIGRATIONS.find((m) => m.to === 26)!;
      // Arrival order for the items the walk enqueues on a lean shard.
      let arrival = 1e9;
      const seen = { admitted: 0, steps: 0, fullLanes: 0, overLimit: 0, manyLanes: 0, moves: 0 };
      for (let seed = 1; seed <= 200; seed++) {
        const rand = rng(seed * 7919);
        const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
        // Inserted with the triggers live, so the records are built one
        // insert at a time rather than by the rung.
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
          const executing = new Map<Lane, number>();
          let before: Array<{ runId: RunId; fresh: boolean }>;
          if (lean) {
            // A lean shard keeps no record below its floor: the old read
            // counted every lane's executing items, as the recount does.
            for (const r of recomputeAllLanes(sql)) executing.set(r.lane === "" ? undefined : r.lane.slice(1), r.executing);
            before = legacyAdmitDue(sql, now, limit, budget, executing, ", dispatch_ack, leased_at, seq");
          } else {
            // The old read on the old plan; see the first test.
            for (const index of V26_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
            for (const r of records) executing.set(r.lane === "" ? undefined : r.lane.slice(1), r.executing);
            before = legacyAdmitDue(sql, now, limit, budget, executing);
            rung26.up(sql);
          }
          const after = admitDue(sql, now, { limit, budget }, shape);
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
                const recount = recomputeLanes(sql).find((r) => r.lane === (lane === undefined ? "" : `.${lane}`));
                const counted = recomputeAllLanes(sql).find((r) => r.lane === (lane === undefined ? "" : `.${lane}`));
                expect(laneExecuting(sql, lane, shape), label).toBe((lean ? counted : recount)?.executing ?? 0);
                sql.exec(MOVES.setState, laneExecuting(sql, lane, shape) < limit ? "executing" : "pending", item.run_id);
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
                if (lean) sql.exec(MOVES.enqueueLean, ...args, ++arrival * 1024);
                else sql.exec(MOVES.enqueue, ...args);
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
        const check = repairLanes(sql, shape);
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
  }

  it("finds and corrects records that disagree with the items", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-repair-${++seq}`));
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      randomState(sql, 44);
      const clean = repairLanes(sql, FULL_QUEUE).fixed.length;
      const lanes = storedLanes(sql);
      // A count too high, a head lost, a record missing, and one for a lane
      // that holds nothing.
      sql.exec(`UPDATE queue_lane SET executing = executing + 3 WHERE lane = ?`, lanes[0]!.lane);
      sql.exec(`UPDATE queue_lane SET head = NULL, rhead = NULL WHERE lane = ?`, lanes[1]!.lane);
      sql.exec(`DELETE FROM queue_lane WHERE lane = ?`, lanes[2]!.lane);
      sql.exec(`INSERT INTO queue_lane (lane, executing, head, rhead) VALUES ('.ghost', 1, NULL, NULL)`);
      const { fixed, rowsRead } = repairLanes(sql, FULL_QUEUE);
      return { clean, fixed: fixed.length, rowsRead, stored: storedLanes(sql), expected: recomputeLanes(sql) };
    });
    expect(outcome.clean).toBe(0);
    expect(outcome.fixed).toBe(4);
    expect(outcome.rowsRead).toBeGreaterThan(0);
    expect(outcome.stored).toEqual(outcome.expected);
  });
});
