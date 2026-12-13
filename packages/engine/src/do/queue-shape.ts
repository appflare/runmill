/**
 * What a queue shard keeps on an item beyond its columns' plain values:
 *
 * - The last tie-break of admission order. `queue_item` is keyed without
 *   rowid and records arrival order in `seq` (see `nextSeq`).
 * - Where an item's idempotency keys are found again by run id: on the item
 *   (`idem_key`, see `itemKeys`), since `idem` has no index by run id.
 */

/**
 * The keys an item holds, from its `idem_key`. Nearly always one key, or
 * none, kept as it is. A later enqueue of the same run id with a key the item
 * does not hold binds that key to the run as well, and the item then keeps a
 * JSON list of its keys in the order they were bound. A stored key starts
 * with `task:`, `child:` or `sched:`, never `[`, so the two cannot be
 * confused.
 */
export function itemKeys(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.startsWith("[") ? (JSON.parse(raw) as string[]) : [raw];
}

/** `idem_key` for an item holding `keys` (see `itemKeys`). */
export function itemKeysText(keys: readonly string[]): string | null {
  return keys.length === 0 ? null : keys.length === 1 ? keys[0]! : JSON.stringify(keys);
}

/**
 * `seq` values are the clock in 1/1024 ms steps, so a new instance starts
 * above what an earlier one handed out as long as the clock moved on, as
 * the scores themselves assume.
 */
const SEQ_PER_MS = 1024;

/**
 * Arrival order for a new item. Above every `seq` this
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
