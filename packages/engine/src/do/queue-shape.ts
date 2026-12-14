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
 * the same score that was never dispatched: `seq` is the only order
 * admission can see between such an item and the new one (an item
 * dispatched before sorts after both on its lease, see `ADMISSION_ORDER`),
 * so it holds across instances whatever their clocks say. A seek on
 * `queue_item_due` for the keyed lanes and one on the default lane's part
 * of `queue_item_lane`, where those items sit together at the end of the
 * score's entries.
 */
export function nextSeq(sql: SqlStorage, last: number, score: number, now: number): number {
  const row = sql
    .exec(
      `SELECT
         (SELECT MAX(seq) FROM queue_item INDEXED BY queue_item_due
            WHERE state = 'pending' AND concurrency_key IS NOT NULL AND score = ?1) AS keyed,
         (SELECT MAX(seq) FROM queue_item INDEXED BY queue_item_lane
            WHERE state = 'pending' AND concurrency_key IS NULL AND score = ?1
              AND dispatch_ack = 0 AND leased_at IS NULL) AS plain`,
      score
    )
    .toArray()[0];
  const tied = [row?.keyed, row?.plain].filter((v) => v !== null && v !== undefined).map(Number);
  const after = tied.length === 0 ? 0 : Math.max(...tied) + 1;
  return Math.max(last + 1, now * SEQ_PER_MS, after);
}
