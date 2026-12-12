/**
 * The two shapes of a queue shard's storage, and everything that differs
 * between them, in one place.
 *
 * A shard the migration ladder built (formats 1 to 31, the *full* layout)
 * keeps its tables and indexes as they are: converting `queue_item` on a
 * shard holding hundreds of thousands of items would not fit in one call.
 * A shard created lean (see `layout.ts`) is shaped for the rows one run
 * writes. The engine reads and writes both through the same statements; the
 * few places where they cannot be the same read their difference from here:
 *
 * - The last tie-break of admission order. A full shard's `queue_item` has a
 *   rowid, which is arrival order; a lean one is keyed without rowid and
 *   records arrival order in `seq` (see `nextSeq`).
 * - Which lanes have a record. A full shard's triggers keep one for every
 *   lane with anything waiting or executing; a lean shard's skip a lane
 *   with only one item executing (`LEAN_RECORD_FLOOR`). Below the floor a
 *   lane's executing count is read from `queue_item_executing`, at most
 *   `recordFloor - 1` rows (see `laneExecuting`).
 * - Where an item's idempotency key is found again by run id. A full shard
 *   looks it up through `idem_run`; a lean one has no such index and keeps
 *   the key on the item (`idem_key`).
 */
import { LEAN_RECORD_FLOOR } from "./lanes";

export interface QueueShape {
  lean: boolean;
  /** The column that orders equal scores by arrival. */
  tie: "rowid" | "seq";
  /**
   * Executing items at or above which a lane with nothing waiting has a
   * record. Below it a lane may have none.
   */
  recordFloor: number;
  /** Whether an item keeps its idempotency key (`idem_key`) and `idem` has no `idem_run`. */
  idemOnItem: boolean;
}

export const FULL_QUEUE: QueueShape = { lean: false, tie: "rowid", recordFloor: 1, idemOnItem: false };
export const LEAN_QUEUE: QueueShape = { lean: true, tie: "seq", recordFloor: LEAN_RECORD_FLOOR, idemOnItem: true };

export function queueShapeOf(layout: "full" | "lean"): QueueShape {
  return layout === "lean" ? LEAN_QUEUE : FULL_QUEUE;
}

/**
 * `seq` values are the clock in 1/1024 ms steps, so a new instance starts
 * above what an earlier one handed out as long as the clock moved on, as
 * the scores themselves assume.
 */
const SEQ_PER_MS = 1024;

/**
 * Arrival order for a new item on a lean shard. Above every `seq` this
 * instance handed out, above the clock, and above every waiting item with
 * the same score: the last is the only order admission can see between
 * two items (equal scores, never dispatched), so it holds across instances
 * whatever their clocks say. One seek on `queue_item_due`.
 */
export function nextSeq(sql: SqlStorage, last: number, score: number, now: number): number {
  const tied = sql
    .exec(
      `SELECT MAX(seq) AS s FROM queue_item INDEXED BY queue_item_due WHERE state = 'pending' AND score = ?`,
      score
    )
    .toArray()[0]?.s;
  const after = tied === null || tied === undefined ? 0 : Number(tied) + 1;
  return Math.max(last + 1, now * SEQ_PER_MS, after);
}
