/**
 * The lane records of a queue shard (storage v30): the triggers that keep
 * `queue_lane` in step with `queue_item`. A module of their own because
 * both the ladder (`schema.ts`, rung 30) and the lean layout (`layout.ts`)
 * create them, and the layout must not import the ladder: rungs import
 * `ifTable` from the layout.
 */

/** The lane record key of a concurrency key column or value. See v30. */
export const LANE_OF = (col: string) => `(CASE WHEN ${col} IS NULL THEN '' ELSE '.' || ${col} END)`;

/** An item waiting that spends no rate token; `queue_item_resumable`'s predicate. */
export const RESUMABLE = (row: string) =>
  `${row}state = 'pending' AND ${row}started = 1 AND ${row}metered IS NULL`;

/** The lowest score among a lane's waiting items, resumable ones only when asked. */
const HEAD_OF = (key: string, resumable: boolean) =>
  `(SELECT MIN(score) FROM queue_item WHERE ${resumable ? RESUMABLE("") : "state = 'pending'"}
      AND concurrency_key IS ${key})`;

/**
 * Bring one lane's record in line after an item of it changed: add `delta` to
 * its executing count, and read again whichever head the change can have
 * moved (`head` when a waiting item came or went, `rhead` when a resumable
 * one did), each a seek on `queue_item_lane` or `queue_item_resumable`. A
 * record left with nothing executing and nothing waiting is deleted rather
 * than written first, and one whose values do not change is not written.
 */
const LANE_SYNC = (key: string, delta: string, head: string, rhead: string) => `
  DELETE FROM queue_lane
   WHERE (${delta}) <= 0 AND lane = ${LANE_OF(key)} AND executing + (${delta}) = 0
     AND CASE WHEN ${head} THEN ${HEAD_OF(key, false)} IS NULL ELSE head IS NULL END;
  INSERT INTO queue_lane (lane, executing, head, rhead)
  SELECT ${LANE_OF(key)}, ${delta},
         CASE WHEN ${head} THEN ${HEAD_OF(key, false)} END,
         CASE WHEN ${rhead} THEN ${HEAD_OF(key, true)} END
   WHERE (${delta}) > 0 OR (${head} AND ${HEAD_OF(key, false)} IS NOT NULL)
      OR EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${LANE_OF(key)})
  ON CONFLICT (lane) DO UPDATE SET
    executing = executing + excluded.executing,
    head = CASE WHEN ${head} THEN excluded.head ELSE head END,
    rhead = CASE WHEN ${rhead} THEN excluded.rhead ELSE rhead END
  WHERE excluded.executing <> 0
     OR (${head} AND head IS NOT excluded.head)
     OR (${rhead} AND rhead IS NOT excluded.rhead);`;

/**
 * The triggers of storage v30. Every change to an item's existence, state,
 * score, lane, or to the two columns that make it resumable, reaches the
 * lane record in the same statement. Exported for the tests that rebuild it.
 */
export const LANE_TRIGGERS = [
  // A new item only lowers its lane's heads or adds to its count, so it needs
  // no read: the common enqueue behind an earlier item writes nothing here.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_insert AFTER INSERT ON queue_item
     WHEN NEW.state IN ('pending', 'executing')
   BEGIN
     INSERT INTO queue_lane (lane, executing, head, rhead)
     VALUES (${LANE_OF("NEW.concurrency_key")}, NEW.state = 'executing',
             CASE WHEN NEW.state = 'pending' THEN NEW.score END,
             CASE WHEN ${RESUMABLE("NEW.")} THEN NEW.score END)
     ON CONFLICT (lane) DO UPDATE SET
       executing = executing + excluded.executing,
       head = CASE WHEN head IS NULL OR excluded.head < head THEN COALESCE(excluded.head, head) ELSE head END,
       rhead = CASE WHEN rhead IS NULL OR excluded.rhead < rhead THEN COALESCE(excluded.rhead, rhead) ELSE rhead END
     WHERE excluded.executing <> 0
        OR (excluded.head IS NOT NULL AND (head IS NULL OR excluded.head < head))
        OR (excluded.rhead IS NOT NULL AND (rhead IS NULL OR excluded.rhead < rhead));
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_delete AFTER DELETE ON queue_item
     WHEN OLD.state IN ('pending', 'executing')
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_update
     AFTER UPDATE OF state, score, concurrency_key, started, metered ON queue_item
     WHEN (OLD.state IN ('pending', 'executing') OR NEW.state IN ('pending', 'executing'))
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
  // An item moved to another lane leaves the old one as well. Nothing in the
  // engine moves an item between lanes; this keeps the records right if
  // something ever does.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_move AFTER UPDATE OF concurrency_key ON queue_item
     WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NEW.concurrency_key
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
];

/**
 * How many items of one lane are executing, counted up to `cap` through
 * `queue_item_executing`: at most `cap` rows read, however many execute.
 */
export const EXECUTING_UP_TO = (key: string, cap: number) =>
  `(SELECT COUNT(*) FROM (SELECT 1 FROM queue_item INDEXED BY queue_item_executing
      WHERE state = 'executing' AND concurrency_key IS ${key} LIMIT ${cap}))`;

/**
 * Executing items at or above which a lean shard keeps a lane's record when
 * the lane has no waiting item. See `LEAN_LANE_TRIGGERS`.
 */
export const LEAN_RECORD_FLOOR = 2;

/**
 * Bring one lane's record in line on a lean shard. Same inputs as
 * `LANE_SYNC`; the record is deleted when the lane is left with fewer than
 * `LEAN_RECORD_FLOOR` executing and nothing waiting, updated when it still
 * holds something and a value moved, and created when a lane without one
 * now needs one. A lane without a record has at most one item executing, so
 * creating one counts its executing items with a read of at most two rows,
 * and a change that leaves a lane without a record writes nothing.
 */
const LEAN_SYNC = (key: string, delta: string, head: string, rhead: string) => {
  const lane = LANE_OF(key);
  const h = HEAD_OF(key, false);
  const rh = HEAD_OF(key, true);
  return `
  DELETE FROM queue_lane
   WHERE lane = ${lane} AND executing + (${delta}) < ${LEAN_RECORD_FLOOR}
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
  SELECT ${lane}, ${EXECUTING_UP_TO(key, LEAN_RECORD_FLOOR)}, ${h}, ${rh}
   WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${lane})
     AND (${h} IS NOT NULL OR ${EXECUTING_UP_TO(key, LEAN_RECORD_FLOOR)} >= ${LEAN_RECORD_FLOOR});`;
};

/**
 * The lane triggers of a lean queue shard (see `layout.ts`). They keep the
 * same records as `LANE_TRIGGERS` for every lane with a waiting item or with
 * `LEAN_RECORD_FLOOR` or more executing, and none for a lane that only has
 * one item executing: the usual lane of a quiet queue, whose runs then start
 * and finish without writing a record. `laneExecuting` counts such a lane's
 * one item through `queue_item_executing`.
 *
 * A record's executing count is still kept by adding and subtracting, so it
 * is exact whenever the record exists; the heads are read again when a
 * change can have moved them, as before.
 */
export const LEAN_LANE_TRIGGERS = [
  // A new item lowers its lane's heads or adds to its count. With a record
  // that is a write only when something moves; without one, a record is made
  // only for a waiting item or a second executing one.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_insert AFTER INSERT ON queue_item
     WHEN NEW.state IN ('pending', 'executing')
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
     SELECT ${LANE_OF("NEW.concurrency_key")}, ${EXECUTING_UP_TO("NEW.concurrency_key", LEAN_RECORD_FLOOR)},
            CASE WHEN NEW.state = 'pending' THEN NEW.score END,
            CASE WHEN ${RESUMABLE("NEW.")} THEN NEW.score END
      WHERE NOT EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${LANE_OF("NEW.concurrency_key")})
        AND (NEW.state = 'pending'
             OR ${EXECUTING_UP_TO("NEW.concurrency_key", LEAN_RECORD_FLOOR)} >= ${LEAN_RECORD_FLOOR});
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_delete AFTER DELETE ON queue_item
     WHEN OLD.state IN ('pending', 'executing')
   BEGIN
     ${LEAN_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_update
     AFTER UPDATE OF state, score, concurrency_key, started, metered ON queue_item
     WHEN (OLD.state IN ('pending', 'executing') OR NEW.state IN ('pending', 'executing'))
      AND (OLD.state IS NOT NEW.state OR OLD.score IS NOT NEW.score
           OR OLD.concurrency_key IS NOT NEW.concurrency_key
           OR OLD.started IS NOT NEW.started OR OLD.metered IS NOT NEW.metered)
   BEGIN
     ${LEAN_SYNC(
       "NEW.concurrency_key",
       "(NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)",
       "(OLD.state = 'pending' OR NEW.state = 'pending')",
       `((${RESUMABLE("OLD.")}) OR (${RESUMABLE("NEW.")}))`
     )}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_move AFTER UPDATE OF concurrency_key ON queue_item
     WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NEW.concurrency_key
   BEGIN
     ${LEAN_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
];
