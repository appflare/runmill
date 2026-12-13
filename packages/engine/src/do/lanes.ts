/**
 * The lane records of a queue shard: the triggers that keep `queue_lane` in
 * step with `queue_item` (see `queue_item` in `layout.ts`).
 */

/** The lane record key of a concurrency key column or value. See `laneKey`. */
export const LANE_OF = (col: string) => `(CASE WHEN ${col} IS NULL THEN '' ELSE '.' || ${col} END)`;

/** An item waiting that spends no rate token; `queue_item_resumable`'s predicate. */
export const RESUMABLE = (row: string) =>
  `${row}state = 'pending' AND ${row}started = 1 AND ${row}metered IS NULL`;

/** The lowest score among a lane's waiting items, resumable ones only when asked. */
const HEAD_OF = (key: string, resumable: boolean) =>
  `(SELECT MIN(score) FROM queue_item WHERE ${resumable ? RESUMABLE("") : "state = 'pending'"}
      AND concurrency_key IS ${key})`;

/**
 * How many items of one keyed lane are executing, counted up to `cap` through
 * `queue_item_executing`: at most `cap` rows read, however many execute.
 */
export const EXECUTING_UP_TO = (key: string, cap: number) =>
  `(SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing
      WHERE state = 'executing' AND concurrency_key IS NOT NULL AND concurrency_key = ${key} LIMIT ${cap}))`;

/**
 * Executing items at or above which a shard keeps a lane's record when
 * the lane has no waiting item. See `LANE_TRIGGERS`.
 */
export const LANE_RECORD_FLOOR = 2;

/**
 * Bring one lane's record in line after an item of it changed: add `delta` to
 * its executing count, and read again whichever head the change can have
 * moved (`head` when a waiting item came or went, `rhead` when a resumable
 * one did), each a seek on `queue_item_lane` or `queue_item_resumable`. The
 * record is deleted when the lane is left with fewer than
 * `LANE_RECORD_FLOOR` executing and nothing waiting, updated when it still
 * holds something and a value moved, and created when a lane without one
 * now needs one. A lane without a record has at most one item executing, so
 * creating one counts its executing items with a read of at most two rows,
 * and a change that leaves a lane without a record writes nothing.
 */
const LANE_SYNC = (key: string, delta: string, head: string, rhead: string) => {
  const lane = LANE_OF(key);
  const h = HEAD_OF(key, false);
  const rh = HEAD_OF(key, true);
  return `
  DELETE FROM queue_lane
   WHERE lane = ${lane} AND executing + (${delta}) < ${LANE_RECORD_FLOOR}
     AND CASE WHEN ${head} THEN ${h} IS NULL ELSE head IS NULL END;
  UPDATE queue_lane SET
    executing = executing + (${delta}),
    head = CASE WHEN ${head} THEN ${h} ELSE head END,
    rhead = CASE WHEN ${rhead} THEN ${rh} ELSE rhead END
   WHERE lane = ${lane} AND (${delta}) <> 0;
  UPDATE queue_lane SET
    head = CASE WHEN ${head} THEN ${h} ELSE head END,
    rhead = CASE WHEN ${rhead} THEN ${rh} ELSE rhead END
   WHERE lane = ${lane} AND (${delta}) = 0
     AND ((${head} AND head IS NOT ${h}) OR (${rhead} AND rhead IS NOT ${rh}));
  INSERT INTO queue_lane (lane, executing, head, rhead)
  SELECT ${lane}, ${EXECUTING_UP_TO(key, LANE_RECORD_FLOOR)}, ${h}, ${rh}
   WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${lane})
     AND (${h} IS NOT NULL OR ${EXECUTING_UP_TO(key, LANE_RECORD_FLOOR)} >= ${LANE_RECORD_FLOOR});`;
};

/**
 * The lane triggers of a queue shard (see `layout.ts`). They keep a record
 * for every keyed lane (one with a concurrency key) with a waiting item or
 * with `LANE_RECORD_FLOOR` or more executing, and none for a keyed lane that
 * only has one item executing: the usual lane of a quiet queue, whose runs
 * then start and finish without writing a record. `laneExecuting` counts such
 * a lane's one item through `queue_item_executing`.
 *
 * The default lane, of the items with no key, never has a record. There is
 * only one of it, so admission reads it directly rather than find it among
 * records: its head with a seek, and its executing items from the count the
 * shard's instance keeps in memory (see `#defaultExecuting` in `runmill.ts`
 * and `admitDue`). Its record, on a busy queue, was rewritten on nearly
 * every change of an item, about four rows a run.
 *
 * A record's executing count is still kept by adding and subtracting, so it
 * is exact whenever the record exists; the heads are read again when a
 * change can have moved them.
 */
export const LANE_TRIGGERS = [
  // A new item lowers its lane's heads or adds to its count. With a record
  // that is a write only when something moves; without one, a record is made
  // only for a waiting item or a second executing one.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_insert AFTER INSERT ON queue_item
     WHEN NEW.state IN ('pending', 'executing') AND NEW.concurrency_key IS NOT NULL
   BEGIN
     UPDATE queue_lane SET
       executing = executing + (NEW.state = 'executing'),
       head = CASE WHEN NEW.state = 'pending' AND (head IS NULL OR NEW.score < head) THEN NEW.score ELSE head END,
       rhead = CASE WHEN ${RESUMABLE("NEW.")} AND (rhead IS NULL OR NEW.score < rhead) THEN NEW.score ELSE rhead END
      WHERE lane = ${LANE_OF("NEW.concurrency_key")}
        AND (NEW.state = 'executing'
             OR (NEW.state = 'pending' AND (head IS NULL OR NEW.score < head))
             OR (${RESUMABLE("NEW.")} AND (rhead IS NULL OR NEW.score < rhead)));
     INSERT INTO queue_lane (lane, executing, head, rhead)
     SELECT ${LANE_OF("NEW.concurrency_key")}, ${EXECUTING_UP_TO("NEW.concurrency_key", LANE_RECORD_FLOOR)},
            CASE WHEN NEW.state = 'pending' THEN NEW.score END,
            CASE WHEN ${RESUMABLE("NEW.")} THEN NEW.score END
      WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${LANE_OF("NEW.concurrency_key")})
        AND (NEW.state = 'pending'
             OR ${EXECUTING_UP_TO("NEW.concurrency_key", LANE_RECORD_FLOOR)} >= ${LANE_RECORD_FLOOR});
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_delete AFTER DELETE ON queue_item
     WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NULL
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_update
     AFTER UPDATE OF state, score, concurrency_key, started, metered ON queue_item
     WHEN (OLD.state IN ('pending', 'executing') OR NEW.state IN ('pending', 'executing'))
      AND NEW.concurrency_key IS NOT NULL
      AND (OLD.state IS NOT NEW.state OR OLD.score IS NOT NEW.score
           OR OLD.concurrency_key IS NOT NEW.concurrency_key
           OR OLD.started IS NOT NEW.started OR OLD.metered IS NOT NEW.metered)
   BEGIN
     ${LANE_SYNC(
       "NEW.concurrency_key",
       "(NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)",
       "(OLD.state = 'pending' OR NEW.state = 'pending')",
       `((${RESUMABLE("OLD.")}) OR (${RESUMABLE("NEW.")}))`
     )}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_move AFTER UPDATE OF concurrency_key ON queue_item
     WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NULL
      AND OLD.concurrency_key IS NOT NEW.concurrency_key
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
];
