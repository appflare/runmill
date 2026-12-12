/**
 * The lane records of storage v30 (and of the lean queue layout), recomputed from `queue_item` in plain
 * JavaScript, for tests that hold the triggers to them. Deliberately shares
 * nothing with the engine's own check (`repairLanes`) or the rung's backfill.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

export interface LaneRow {
  lane: string;
  executing: number;
  head: number | null;
  rhead: number | null;
}

/**
 * What `queue_lane` should hold for the items in `queue_item`, by lane key.
 *
 * A lean shard (its items carry `seq`) keeps a record only for a lane with an
 * item waiting or with at least two executing (`LEAN_RECORD_FLOOR`); a lane
 * with one executing item and nothing waiting is counted from the items.
 */
export function recomputeLanes(sql: SqlStorage): LaneRow[] {
  const lean = sql
    .exec(`SELECT 1 FROM pragma_table_info('queue_item') WHERE name = 'seq'`)
    .toArray().length > 0;
  const all = recomputeAllLanes(sql);
  return lean ? all.filter((r) => r.head !== null || r.executing >= 2) : all;
}

export function recomputeAllLanes(sql: SqlStorage): LaneRow[] {
  const lanes = new Map<string, LaneRow>();
  for (const r of sql
    .exec(`SELECT concurrency_key AS k, state, score, started, metered FROM queue_item`)
    .toArray()) {
    if (r.state !== "pending" && r.state !== "executing") continue;
    const lane = r.k === null ? "" : `.${String(r.k)}`;
    let row = lanes.get(lane);
    if (!row) lanes.set(lane, (row = { lane, executing: 0, head: null, rhead: null }));
    const score = Number(r.score);
    if (r.state === "executing") row.executing++;
    else {
      if (row.head === null || score < row.head) row.head = score;
      if (Number(r.started) === 1 && r.metered === null && (row.rhead === null || score < row.rhead)) {
        row.rhead = score;
      }
    }
  }
  return [...lanes.values()].sort((a, b) => (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0));
}

/** The records `queue_lane` holds, in the same shape and order. */
export function storedLanes(sql: SqlStorage): LaneRow[] {
  return sql
    .exec(`SELECT lane, executing, head, rhead FROM queue_lane`)
    .toArray()
    .map((r) => ({
      lane: String(r.lane),
      executing: Number(r.executing),
      head: r.head === null ? null : Number(r.head),
      rhead: r.rhead === null ? null : Number(r.rhead),
    }))
    .sort((a, b) => (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0));
}

/** Assert that the lane records agree with the items, naming `label` if not. */
export function expectLanesInStep(sql: SqlStorage, label = ""): void {
  expect(storedLanes(sql), `lane records ${label}`).toEqual(recomputeLanes(sql));
}

/**
 * The same check on a queue shard by name, from outside it. A shard that never
 * stored anything has no records to check.
 */
export async function expectQueueLanesInStep(
  name: string,
  ns: DurableObjectNamespace = (env as unknown as { RUNMILL: DurableObjectNamespace }).RUNMILL
): Promise<void> {
  const result = await runInDurableObject(ns.get(ns.idFromName(name)), async (_i, state) => {
    const sql = state.storage.sql;
    const has = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_lane'`).toArray();
    if (has.length === 0) return undefined;
    return { stored: storedLanes(sql), expected: recomputeLanes(sql) };
  });
  if (result) expect(result.stored, `lane records of ${name}`).toEqual(result.expected);
}

const touched = new Map<string, DurableObjectNamespace | undefined>();

/**
 * Note a queue shard a test used, for `expectTouchedQueuesInStep`, with the
 * namespace it lives in when that is not `RUNMILL`.
 */
export function touchQueue(name: string, ns?: DurableObjectNamespace): string {
  touched.set(name, ns);
  return name;
}

/**
 * Check the lane records of every queue shard noted since the last call. Meant
 * for `afterEach`: whatever a test did to its queues, their records agree
 * with their items when it ends.
 */
export async function expectTouchedQueuesInStep(): Promise<void> {
  const names = [...touched];
  touched.clear();
  for (const [name, ns] of names) await expectQueueLanesInStep(name, ns);
}
