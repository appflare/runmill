/**
 * Queue admission reads: which waiting items a queue shard admits on one
 * dispatch, and when it next has to look.
 *
 * The rules are the queue's, unchanged: every lane holds up to the queue's
 * concurrency limit; admission gives every lane one item per round, so a deep
 * backlog in one lane cannot starve another; lanes are visited in order of
 * their oldest due item and items inside a lane in score order; and with a
 * rate limit, a fresh item needs a token from the queue-wide window while an
 * item whose run has run a pass does not, so fresh items past the budget are
 * passed over for the rest of the round.
 *
 * What changed is what the rules cost. Admission used to read every due item
 * on every dispatch and the next wake every waiting item, so a queue with a
 * backlog paid for all of it on each enqueue and each finish, whether or not
 * anything could start. "Is anything due" and the next wake are a seek each on
 * `queue_item_due` (keyed lanes) and on the default lane's part of
 * `queue_item_lane`, and a dispatch with nothing due reads no lane at all.
 *
 * When something is due, admission reads the lanes that can take something,
 * not every lane with a waiting item. Each keyed lane (one with a concurrency
 * key) that holds a waiting item has a record in `queue_lane`: its executing
 * count and the lowest score among its waiting items, and among the ones that
 * spend no rate token. Triggers on `queue_item` keep it in step inside the
 * statement that changes an item. The default lane, of the items with no
 * key, has no record: it is one lane, so admission reads its head with a
 * seek, and its executing count is kept by the shard's instance in memory
 * (see `countDefaultExecuting`), rather than pay for a record rewritten on
 * almost every change of an item. The records are indexed by executing count
 * and then head, so for each executing count below the limit the lanes with a
 * due item are one range: lanes at their limit are never read, however many
 * there are, and the limit is not stored, so changing it needs nothing
 * rebuilt. The cost of finding the lanes is two rows per distinct executing
 * count below the limit, plus a row per lane found; every lane found admits
 * an item unless the rate budget runs out first, and with a rate budget only
 * the lanes that can still be reached before it runs out are read (see
 * `admitDue`). Past that, a lane with room reads at most as many items as it
 * has room for, and a spent rate budget reads only the items that need no
 * token. The item reads go through three partial indexes, `queue_item_due`,
 * `queue_item_lane` and `queue_item_resumable`; a keyed lane's executing
 * count through `queue_item_executing`.
 *
 * While an app's breaker is open (see `breaker.ts`), a lane's read passes
 * over the waiting items of the tasks it holds, where they stand, and reads
 * at most `BREAKER_SKIP_ROWS` of them past what it takes. They spend no rate
 * token and take no room, so the lane's other items go ahead of them. A lane
 * whose read admitted nothing for that reason is remembered (`HeldLanes`)
 * and not read again until something could change that, so an outage costs
 * a dispatch a row per lane record, not a read of every held lane. With a
 * rate budget, the lanes are walked in order of their record's head until
 * as many lanes with something admissible have been found as the budget and
 * no lane not yet read could come before them (see `admitDue`). With no
 * breaker open the reads are the ones above, row for row.
 *
 * Among equal scores a never-dispatched item comes first, then earlier
 * leases, then earlier arrivals (`seq`). The lane indexes carry those columns
 * after `score`, and every read here orders by `ADMISSION_ORDER`.
 */
import type { RunId } from "../id";
import { LANE_RECORD_FLOOR } from "./lanes";
import { scaledMs } from "../test-hooks";
import { BREAKER_SKIP_ROWS, type AdmissionGate } from "./breaker";

/**
 * Concurrency lane of a queue item. Every distinct concurrency key is its own
 * lane with the queue's full concurrency budget, and `undefined` is the lane
 * shared by runs triggered without a key.
 */
export type Lane = string | undefined;

/** Read a stored concurrency key, mapping SQL NULL to the default lane. */
export function laneOf(value: unknown): Lane {
  return value === null || value === undefined ? undefined : String(value);
}

/**
 * Waiting items as admission reads them: the partial index that holds them
 * and the predicate that index is built on, repeated word for word so SQLite
 * can prove the index covers the query. `PENDING_ITEMS` is every item waiting
 * for a slot; `RESUMABLE_ITEMS` the ones whose run has run a pass and spend no
 * rate token (fresh items are the rest).
 */
export const PENDING_ITEMS = ["queue_item_lane", "state = 'pending'"] as const;
/**
 * Keyed waiting items by score alone, for the questions that span lanes; the
 * default lane's are the entries of `PENDING_ITEMS` with no key, which
 * `DEFAULT_LANE` names.
 */
const DUE_ITEMS = ["queue_item_due", "state = 'pending' AND concurrency_key IS NOT NULL"] as const;
const DEFAULT_LANE = "concurrency_key IS NULL";
const RESUMABLE_ITEMS = [
  "queue_item_resumable",
  "state = 'pending' AND started = 1 AND metered IS NULL",
] as const;

/**
 * Admission order inside a lane. See the module comment for the tie-break;
 * `seq` is arrival order (see `nextSeq`).
 */
const ADMISSION_ORDER = `score, dispatch_ack, leased_at, seq`;

/**
 * The key of a lane's record in `queue_lane`: the concurrency key behind a
 * one-character prefix, and the empty string for the default lane, because a
 * primary key cannot be NULL. The lane triggers (`lanes.ts`) spell the same.
 */
export function laneKey(lane: Lane): string {
  return lane === undefined ? "" : `.${lane}`;
}

function laneOfKey(key: unknown): Lane {
  const k = String(key);
  return k === "" ? undefined : k.slice(1);
}

/**
 * Executing items in one keyed lane, counted as far as `limit` (a lane at
 * `limit` reads as `limit`, whatever it holds past it). It comes from the
 * lane's record, one row; a lane without a record has fewer than
 * `LANE_RECORD_FLOOR` executing, one or none, counted through
 * `queue_item_executing` in at most two rows. The default lane has no record
 * and is not counted here: its count is the shard's own (see
 * `#defaultExecuting` in `runmill.ts`), handed to `admitDue`.
 */
export function laneExecuting(sql: SqlStorage, lane: string, limit: number): number {
  const row = sql.exec(`SELECT executing FROM queue_lane WHERE lane = ?`, laneKey(lane)).toArray()[0];
  if (row !== undefined) return Math.min(Number(row.executing), limit);
  return Math.min(keyedExecutingUpTo(sql, lane, LANE_RECORD_FLOOR), limit);
}

/** A keyed lane's executing items through `queue_item_executing`, counted up to `cap`, at most `cap` rows. */
function keyedExecutingUpTo(sql: SqlStorage, lane: string, cap: number): number {
  const row = sql
    .exec(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM queue_item INDEXED BY ${EXECUTING_ITEMS[0]}
          WHERE ${EXECUTING_ITEMS[1]} AND concurrency_key = ? LIMIT ?)`,
      lane,
      cap
    )
    .toArray()[0];
  return Number(row?.n ?? 0);
}

/**
 * Every executing item of the default lane, counted through the run of
 * `queue_item_lease` that holds them: a row each. A shard's instance counts
 * once, on its first admission, and from then on moves its count itself at
 * each write that moves a default-lane item into or out of `executing`
 * (see `#defaultExecuting` in `runmill.ts`), so admission reads no row for
 * it however many run. The lane check counts again and corrects a count
 * that drifted.
 */
export function countDefaultExecuting(sql: SqlStorage): number {
  const row = sql
    .exec(
      `SELECT COUNT(*) AS n FROM queue_item INDEXED BY queue_item_lease
         WHERE ${LEASES} AND (concurrency_key IS NULL) = 1`
    )
    .toArray()[0];
  return Number(row?.n ?? 0);
}

/** The lane record index and head column for all waiting items, or the resumable ones. */
const LANE_HEADS = {
  all: ["queue_lane_due", "head"],
  resumable: ["queue_lane_resumable", "rhead"],
} as const;

interface RoomyLane {
  lane: Lane;
  executing: number;
  /** The head the lane's record holds: its lowest waiting score (resumable, for a resumable read). */
  head: number;
}

/**
 * Keyed lanes with fewer than `limit` executing and a due waiting item (a due
 * resumable one with `resumable`), from their records.
 *
 * The index orders records by executing count and then head, so the read
 * steps through the executing counts present below the limit, two rows each,
 * and takes each count's due lanes as one range. With `first`, each range
 * stops after that many lanes and the ones tied on head with the last, which
 * holds every lane among the first `first` in admission order: a lane has no
 * more lanes before it overall than inside its own executing count.
 */
function roomyLanes(
  sql: SqlStorage,
  now: number,
  limit: number,
  resumable: boolean,
  first?: number
): RoomyLane[] {
  const [index, head] = resumable ? LANE_HEADS.resumable : LANE_HEADS.all;
  if (first === undefined && limit > 0 && limit <= 4) {
    const vals = Array.from({ length: limit }, (_, i) => i).join(", ");
    const rows = sql
      .exec(
        `SELECT lane, executing, ${head} AS h FROM queue_lane INDEXED BY ${index}
           WHERE ${head} IS NOT NULL AND executing IN (${vals}) AND ${head} <= ? AND lane <> ''`,
        now
      )
      .toArray();
    const out: RoomyLane[] = [];
    for (const r of rows) out.push({ lane: laneOfKey(r.lane), executing: Number(r.executing), head: Number(r.h) });
    return out;
  }
  const counts = sql
    .exec(
      `WITH RECURSIVE part(e) AS (
         SELECT (SELECT executing FROM queue_lane INDEXED BY ${index}
                   WHERE ${head} IS NOT NULL AND executing < ?1 ORDER BY executing LIMIT 1)
         UNION ALL
         SELECT (SELECT executing FROM queue_lane INDEXED BY ${index}
                   WHERE ${head} IS NOT NULL AND executing > part.e AND executing < ?1
                   ORDER BY executing LIMIT 1)
           FROM part WHERE part.e IS NOT NULL
       )
       SELECT e FROM part WHERE e IS NOT NULL`,
      limit
    )
    .toArray()
    .map((r) => Number(r.e));
  const out: RoomyLane[] = [];
  // A record for the default lane (`''`) is never written (see
  // `LANE_TRIGGERS`), and one found would offer its lane a second time.
  const range = `SELECT lane, ${head} AS h FROM queue_lane INDEXED BY ${index}
                  WHERE ${head} IS NOT NULL AND executing = ? AND lane <> ''`;
  for (const executing of counts) {
    let rows =
      first === undefined
        ? sql.exec(`${range} AND ${head} <= ?`, executing, now).toArray()
        : sql.exec(`${range} AND ${head} <= ? ORDER BY ${head} LIMIT ?`, executing, now, first).toArray();
    if (first !== undefined && rows.length === first && first > 0) {
      const last = rows[rows.length - 1]!;
      const seen = new Set(rows.map((r) => String(r.lane)));
      const ties = sql.exec(`${range} AND ${head} = ?`, executing, last.h).toArray();
      rows = rows.concat(ties.filter((r) => !seen.has(String(r.lane))));
    }
    for (const r of rows) out.push({ lane: laneOfKey(r.lane), executing, head: Number(r.h) });
  }
  return out;
}

/**
 * The due head of one lane, the item admission would take from it first, or
 * undefined when it has none. A seek on the lane's index.
 */
function dueHead(
  sql: SqlStorage,
  now: number,
  lane: Lane,
  resumableOnly: boolean
): Position | undefined {
  const [index, waiting] = resumableOnly ? RESUMABLE_ITEMS : PENDING_ITEMS;
  const row = sql
    .exec(
      `SELECT seq, score, dispatch_ack AS ack, leased_at AS leased
         FROM queue_item INDEXED BY ${index}
        WHERE ${waiting} AND concurrency_key IS ? AND score <= ?
        ORDER BY ${ADMISSION_ORDER} LIMIT 1`,
      lane ?? null,
      now
    )
    .toArray()[0];
  return row === undefined ? undefined : position(row);
}

/** Where an item sits in admission order. */
interface Position {
  score: number;
  ack: number;
  /** Lease time; `-Infinity` for none, which sorts first as SQLite's NULL does. */
  leased: number;
  seq: number;
}

function position(r: Record<string, SqlStorageValue>): Position {
  return {
    score: Number(r.score),
    ack: Number(r.ack),
    leased: r.leased === null ? Number.NEGATIVE_INFINITY : Number(r.leased),
    seq: Number(r.seq),
  };
}

function compare(a: Position, b: Position): number {
  return a.score - b.score || a.ack - b.ack || cmp(a.leased, b.leased) || a.seq - b.seq;
}

const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

interface DueItem extends Position {
  runId: RunId;
  fresh: boolean;
  raw: Record<string, SqlStorageValue>;
}

/**
 * One lane's due items in score order, read only as far as admission gets.
 * The lane can take `room` items at most, so that is all one read asks for.
 *
 * Once the rate budget is spent, fresh items are passed over for the rest of
 * the round and only resumable items can go. The walk then continues on the
 * resumable index from the last item it took: every item before that one was
 * taken, so nothing is skipped and nothing fresh is read just to be passed
 * over.
 */
class DueLane {
  #items: DueItem[] | undefined;
  #at = 0;
  #taken = 0;
  #last: DueItem | undefined;
  #resumable: boolean;
  #allHeld = false;
  /** The apps whose breakers held items this lane's reads passed over. */
  #apps: string[] = [];
  /** Items the gate marked as nominees for a due probe (see `AdmissionGate`). */
  #nominees: string[] | undefined;

  constructor(
    private readonly sql: SqlStorage,
    private readonly now: number,
    readonly lane: Lane,
    private readonly room: number,
    resumable: boolean,
    private readonly gate?: AdmissionGate
  ) {
    this.#resumable = resumable;
  }

  peek(): DueItem | undefined {
    this.#items ??= this.#read();
    return this.#items[this.#at];
  }

  take(): void {
    this.#last = this.#items![this.#at];
    this.#at++;
    this.#taken++;
  }

  /**
   * Whether the lane's first read, of every waiting item, found due items
   * and let none of them through the gate: the lane admits nothing until a
   * waiting item of a task not held joins it, it comes due, its room
   * changes, or a held task is let go (see `HeldLanes`).
   */
  get allHeld(): boolean {
    return this.#allHeld;
  }

  /** The apps whose breakers held what the lane's reads passed over. */
  get apps(): readonly string[] {
    return this.#apps;
  }

  /**
   * Read the lane again if one of `chosen` is among its nominees, now that
   * the gate lets it through. Only before anything is taken from it.
   */
  rereadFor(chosen: ReadonlySet<string>): void {
    if (this.#nominees === undefined || !this.#nominees.some((runId) => chosen.has(runId))) return;
    this.#nominees = undefined;
    this.#allHeld = false;
    this.#at = 0;
    this.#items = this.#read();
  }

  resumableOnly(): void {
    if (this.#resumable) return;
    this.#resumable = true;
    if (this.#items === undefined) return;
    this.#items = this.#read(this.#last);
    this.#at = 0;
  }

  #read(after?: DueItem): DueItem[] {
    const want = this.room - this.#taken;
    if (want <= 0) return [];
    const [index, waiting] = this.#resumable ? RESUMABLE_ITEMS : PENDING_ITEMS;
    // Resumable items at or before `after` are among the ones taken, so
    // asking for that many more is enough to find `want` after it. Held
    // items (see `AdmissionGate`) are passed over where they stand, as far
    // as `BREAKER_SKIP_ROWS` of them.
    const skip = this.gate === undefined ? 0 : BREAKER_SKIP_ROWS;
    const rows = this.sql
      .exec(
        `SELECT *
           FROM queue_item INDEXED BY ${index}
           WHERE ${waiting} AND concurrency_key IS ? AND score <= ?${after ? " AND score >= ?" : ""}
           ORDER BY ${ADMISSION_ORDER} LIMIT ?`,
        ...(after
          ? [this.lane ?? null, this.now, after.score, want + this.#taken + skip]
          : [this.lane ?? null, this.now, want + skip])
      )
      .toArray()
      .map((r) => ({
        score: Number(r.score),
        ack: Number(r.dispatch_ack),
        leased: r.leased_at === null ? Number.NEGATIVE_INFINITY : Number(r.leased_at),
        seq: Number(r.seq),
        runId: String(r.run_id) as RunId,
        fresh: !Number(r.started) || Number(r.metered) === 1,
        raw: r,
      }));
    const later = after ? rows.filter((r) => compare(r, after) > 0) : rows;
    if (this.gate === undefined) return later.slice(0, want);
    // In order, and no further than what is taken: the gate lets the first
    // item of a due probe through, and asking about one past that would
    // spend the probe on an item this read does not return.
    const out: DueItem[] = [];
    for (const r of later) {
      if (out.length >= want) break;
      const held = this.gate.ask(String(r.raw.task_id), r);
      if (held === undefined) {
        out.push(r);
        continue;
      }
      if (!this.#apps.includes(held.app)) this.#apps.push(held.app);
      if (held.nominee) (this.#nominees ??= []).push(r.runId);
    }
    if (after === undefined && !this.#resumable && rows.length > 0 && out.length === 0) this.#allHeld = true;
    return out;
  }
}

/**
 * Pick the due waiting items that may start now, in the order they are
 * admitted. `limit` is the per-lane concurrency and `budget` the rate tokens
 * left in the window (`Infinity` without a rate limit). Each keyed lane's
 * executing count comes from its record; the default lane's from
 * `defaultExecuting`, the shard's own count, asked only when the lane has a
 * due head. `fresh` says which admitted items spend a token.
 *
 * Only lanes with room and a due item are read; a lane at its limit admits
 * nothing in any round, so leaving it out changes nothing. A lane with room
 * admits at most that many items, so its walk reads no further. With no
 * token left only items dispatched before can go, so lanes are found, ordered
 * and walked on the resumable items alone, which is what reading every due
 * item and dropping the fresh ones produced.
 *
 * With some tokens left, every lane with a due resumable item admits
 * something, and so does every lane that is reached while a token remains.
 * Lanes are reached in admission order and each one reached spends at most
 * one token in the first round, so once `budget` lanes holding only fresh
 * items have been reached the budget is gone; a lane with only fresh items
 * past that point admits nothing in any round. So the lanes read are the ones
 * with a due resumable item and the first `budget` plus that many lanes in
 * admission order, and leaving the rest out admits the same items in the same
 * order.
 */
export function admitDue(
  sql: SqlStorage,
  now: number,
  args: {
    limit: number;
    budget: number;
    defaultExecuting: () => number;
    keyedEmpty?: boolean;
    onDefaultFullDue?: () => void;
    gate?: AdmissionGate;
    held?: HeldLanes;
  }
): Array<{ runId: RunId; fresh: boolean }> {
  return admitDueWithRows(sql, now, args).map(({ runId, fresh }) => ({ runId, fresh }));
}

export function admitDueWithRows(
  sql: SqlStorage,
  now: number,
  args: {
    limit: number;
    budget: number;
    defaultExecuting: () => number;
    keyedEmpty?: boolean;
    onDefaultFullDue?: () => void;
    /** Items to pass over, of apps whose breaker is open (see `breaker.ts`). */
    gate?: AdmissionGate;
    /**
     * Lanes known to admit nothing under `gate`, skipped and added to. The
     * caller keeps it valid (see `HeldLanes`). A lane is not skipped while
     * the gate offers the probe of an app whose items it holds: one of them
     * may take it.
     */
    held?: HeldLanes;
  }
): Array<{ runId: RunId; fresh: boolean; raw: Record<string, SqlStorageValue> }> {
  const { limit, budget, gate } = args;
  const held = gate === undefined ? undefined : args.held;
  held?.useLimit(limit);
  const skipHeld = held !== undefined && gate !== undefined && held.size > 0;
  const skips = (lane: Lane, executing: number) => skipHeld && held!.skips(lane, executing, gate);
  const noteHeld = (due: DueLane, executing: number) => {
    if (held !== undefined && due.allHeld) held.note(due.lane, executing, due.apps);
  };
  // A due probe goes to the first item that can take it across every lane
  // read, which is known only once they all are (see `AdmissionGate`); the
  // lane that holds it is read again, letting it through.
  const settle = (lanes: Iterable<DueLane>) => {
    if (gate === undefined || !gate.offering) return;
    const chosen = gate.settle();
    if (chosen.size > 0) for (const due of lanes) due.rereadFor(chosen);
  };
  // Fast path when the shard is known to hold no keyed lanes: only the
  // default lane can admit, so check its room first and read its due items
  // directly in one query instead of querying `anyDue` + `roomyLanes` +
  // `dueHead` + `DueLane`.
  if (args.keyedEmpty) {
    const running = Math.min(args.defaultExecuting(), limit);
    const room = limit - running;
    if (room <= 0) {
      if (dueHead(sql, now, undefined, budget === 0) !== undefined) args.onDefaultFullDue?.();
      return [];
    }
    if (skips(undefined, running)) return [];
    const lane = new DueLane(sql, now, undefined, room, budget === 0, gate);
    lane.peek();
    settle([lane]);
    noteHeld(lane, running);
    const admitted: Array<{ runId: RunId; fresh: boolean; raw: Record<string, SqlStorageValue> }> = [];
    let spent = 0;
    for (;;) {
      if (spent >= budget) lane.resumableOnly();
      const item = lane.peek();
      if (item === undefined) return admitted;
      admitted.push({ runId: item.runId, fresh: item.fresh, raw: item.raw });
      if (item.fresh) spent++;
      lane.take();
    }
  }
  // Nothing due, nothing to read: a backlog that is all in the future costs
  // one seek here.
  if (!anyDue(sql, now)) return [];
  let found: RoomyLane[];
  /** With a rate budget and a gate: lanes walked in head order after `found`, as far as they can matter. */
  let walk: { lanes: RoomyLane[]; enough: number } | undefined;
  if (budget === 0) found = roomyLanes(sql, now, limit, true);
  else if (budget === Number.POSITIVE_INFINITY) found = roomyLanes(sql, now, limit, false);
  else {
    const resumable = roomyLanes(sql, now, limit, true);
    const keys = new Set(resumable.map((l) => laneKey(l.lane)));
    if (gate === undefined) {
      found = resumable.concat(
        roomyLanes(sql, now, limit, false, budget + resumable.length).filter((l) => !keys.has(laneKey(l.lane)))
      );
    } else {
      // A lane's record head may be an item the gate holds, so the first
      // lanes by record head are not the first by what they can admit. All
      // of them are found (a row each) and walked below instead.
      found = resumable;
      walk = {
        lanes: roomyLanes(sql, now, limit, false)
          .filter((l) => !keys.has(laneKey(l.lane)) && !skips(l.lane, l.executing))
          .sort((a, b) => a.head - b.head),
        enough: budget + resumable.length,
      };
    }
  }
  // The default lane is one more lane to consider whatever the budget: a lane
  // read that admits nothing changes nothing (see above). Check room first so
  // when there is room we read its DueLane directly without a separate `dueHead`.
  const read = new Map<DueLane, number>();
  const defaultRunning = Math.min(args.defaultExecuting(), limit);
  if (defaultRunning < limit) {
    if (!skips(undefined, defaultRunning)) {
      const due = new DueLane(sql, now, undefined, limit - defaultRunning, budget === 0, gate);
      due.peek();
      read.set(due, defaultRunning);
    }
  } else if (dueHead(sql, now, undefined, budget === 0) !== undefined) {
    args.onDefaultFullDue?.();
  }
  // Read each roomy keyed lane once via DueLane and use its first item as the
  // sort head, eliminating the redundant `dueHead` query per lane.
  const readLane = (l: RoomyLane): Position | undefined => {
    const due = new DueLane(sql, now, l.lane, limit - l.executing, budget === 0, gate);
    read.set(due, l.executing);
    return due.peek();
  };
  for (const l of found) if (!skips(l.lane, l.executing)) readLane(l);
  if (walk !== undefined) {
    // The first `enough` lanes in admission order are the ones that can
    // spend a token (see above). A lane's first admissible item is never
    // before its record's head, so once `enough` lanes have been found and
    // the next record's head is past the latest of the first `enough` found,
    // no lane left could be among them. Ties on score are read.
    const heads: number[] = [];
    for (const l of walk.lanes) {
      if (heads.length >= walk.enough && l.head > heads[walk.enough - 1]!) break;
      const head = readLane(l);
      if (head === undefined) continue;
      let at = heads.length;
      while (at > 0 && heads[at - 1]! > head.score) at--;
      heads.splice(at, 0, head.score);
    }
  }
  // A lane that gets a probe only now has a head at or before the one it
  // had, so the lanes left unread above stay past the first `enough`.
  settle(read.keys());
  const executing = new Map<Lane, number>();
  const candidates: Array<{ due: DueLane; head: Position }> = [];
  for (const [due, running] of read) {
    noteHeld(due, running);
    const head = due.peek();
    if (head === undefined) continue;
    executing.set(due.lane, running);
    candidates.push({ due, head });
  }
  if (candidates.length > 1) {
    candidates.sort((a, b) => compare(a.head, b.head));
  }
  const lanes = candidates.map((c) => c.due);
  const admitted: Array<{ runId: RunId; fresh: boolean; raw: Record<string, SqlStorageValue> }> = [];
  let spent = 0;
  for (;;) {
    let progressed = false;
    for (const lane of lanes) {
      // An item whose run has run a pass, such as a run that resumed into a
      // full lane, repeats work that was admitted once and spends no token.
      // Fresh items past the budget wait for the window; the budget cannot
      // grow inside one round, so they are passed over for good, and the
      // lane's walk goes on through its resumable items.
      if (spent >= budget) lane.resumableOnly();
      const item = lane.peek();
      if (item === undefined) continue;
      const running = executing.get(lane.lane) ?? 0;
      if (running >= limit) continue;
      admitted.push({ runId: item.runId, fresh: item.fresh, raw: item.raw });
      if (item.fresh) spent++;
      lane.take();
      executing.set(lane.lane, running + 1);
      progressed = true;
    }
    if (!progressed) return admitted;
  }
}

/**
 * Lanes whose read admitted nothing because every due item in it is one a
 * breaker holds (or past `BREAKER_SKIP_ROWS` of them), with the executing
 * count the lane had then and the apps whose breakers held those items.
 * `admitDue` skips them, so while an app is held a dispatch reads a row per
 * lane record and the lanes that can admit, not every held lane up to
 * `room + BREAKER_SKIP_ROWS` rows each.
 *
 * Held in a shard's memory, so a reset forgets it and the next dispatch reads
 * every lane once. What it says stays true until one of these, each of which
 * forgets the lane or all of them:
 * - its room moves, and with it how far its read reaches: its executing
 *   count is checked against the record's on every use, and a new
 *   concurrency limit forgets every lane (`useLimit`, which every reader
 *   calls with the limit it reads under);
 * - a waiting item of a task no breaker holds joins it: the shard calls
 *   `drop` where it writes one (an enqueue, a run put back in line) and
 *   `clear` for a bulk move (`pending-version` items put back);
 * - a waiting item leaves it without being admitted (a run canceled or
 *   deleted in line), which can bring an item that was past the read's
 *   reach within it: the shard calls `drop` where it deletes one;
 * - such an item comes due: `refresh` reads the items that came due since
 *   the last look;
 * - a held task is let go (a breaker closes, a task moves app): `refresh`
 *   sees the breakers' `generation` move.
 * An item of a held task joining the lane adds its app (`join`), so the
 * lane is read when that app's probe comes due.
 *
 * Rule, and the safety net behind the list above: a lane is never skipped
 * while a probe of one of its apps is due (`AdmissionGate.offers`). Each
 * open breaker's probe comes due at least once a step (5 min at most, or a
 * lease after a probe went out, when the breaker fails open), and the shard
 * wakes for it. So a lane remembered wrongly, by a write that forgot to
 * forget it, is read again and admits what it can within a step.
 */
export class HeldLanes {
  #lanes = new Map<string, { executing: number; apps: string[] }>();
  #at = Number.NEGATIVE_INFINITY;
  #generation = -1;
  #limit = 0;

  get size(): number {
    return this.#lanes.size;
  }

  /** Whether admission may skip the lane: remembered at this executing count, and none of its apps is offering a probe. */
  skips(lane: Lane, executing: number, gate: AdmissionGate): boolean {
    const at = this.#lanes.get(laneKey(lane));
    return at !== undefined && at.executing === executing && !at.apps.some((app) => gate.offers(app));
  }

  note(lane: Lane, executing: number, apps: readonly string[]): void {
    this.#lanes.set(laneKey(lane), { executing, apps: [...apps] });
  }

  /** An item of a task `app`'s breaker holds joined the lane: read it when that probe is due. */
  join(lane: Lane, app: string): void {
    const at = this.#lanes.size === 0 ? undefined : this.#lanes.get(laneKey(lane));
    if (at !== undefined && !at.apps.includes(app)) at.apps.push(app);
  }

  /** The concurrency limit admission reads under: a new one forgets every lane. */
  useLimit(limit: number): void {
    if (limit === this.#limit) return;
    this.#limit = limit;
    this.#lanes.clear();
  }

  drop(lane: Lane): void {
    if (this.#lanes.size > 0) this.#lanes.delete(laneKey(lane));
  }

  clear(): void {
    this.#lanes.clear();
  }

  /**
   * Bring it up to `now`: forget everything if a held task was let go since
   * the last look (`generation`), forget the lanes where an item of a task
   * not held (`holder` says undefined) came due, and `join` the app of each
   * held one. Reads the items that came due since the last look, each once:
   * a seek on `queue_item_due` and one on the default lane when none did.
   */
  refresh(sql: SqlStorage, now: number, generation: number, holder: (taskId: string) => string | undefined): void {
    if (generation !== this.#generation) {
      this.#generation = generation;
      this.#lanes.clear();
    }
    const since = this.#at;
    this.#at = now;
    if (this.#lanes.size === 0 || !(since < now)) return;
    const rows = sql
      .exec(
        `SELECT concurrency_key, task_id FROM ${KEYED_WAITING} AND score > ?1 AND score <= ?2
         UNION ALL
         SELECT concurrency_key, task_id FROM ${DEFAULT_WAITING} AND score > ?1 AND score <= ?2`,
        since,
        now
      )
      .toArray();
    for (const r of rows) {
      const lane = laneOf(r.concurrency_key);
      const app = holder(String(r.task_id));
      if (app === undefined) this.drop(lane);
      else this.join(lane, app);
    }
  }

  /**
   * Whether every waiting item due at `now` is in a lane admission would
   * skip under `gate`, at the executing count it has: then a run enqueued
   * into any lane competes with nothing admission would take, which is what
   * the enqueue decision asks (see `#allStartAtOnce` in `runmill.ts`). A row
   * per keyed lane with a due head and a seek on the default lane.
   */
  coversDue(
    sql: SqlStorage,
    now: number,
    limit: number,
    defaultExecuting: () => number,
    gate: AdmissionGate
  ): boolean {
    this.useLimit(limit);
    if (this.#lanes.size === 0) return false;
    if (dueHead(sql, now, undefined, false) !== undefined && !this.skips(undefined, defaultExecuting(), gate)) {
      return false;
    }
    for (const r of sql
      .exec(
        `SELECT lane, executing FROM queue_lane INDEXED BY ${LANE_HEADS.all[0]}
           WHERE head IS NOT NULL AND head <= ? AND lane <> ''`,
        now
      )
      .toArray()) {
      if (!this.skips(laneOfKey(r.lane), Number(r.executing), gate)) return false;
    }
    return true;
  }
}

/**
 * The earliest score among waiting items that are not yet due, which is when
 * the queue next has to look, and whether any waiting item is due. Two seeks
 * on `queue_item_due` for the keyed lanes and two on `queue_item_lane` for
 * the default lane, whatever the backlog and however many lanes hold it.
 */
export function waitingWake(
  sql: SqlStorage,
  now: number
): { nextScore: number | undefined; anyDue: boolean } {
  const row = sql
    .exec(
      `SELECT
         (SELECT MIN(score) FROM ${KEYED_WAITING} AND score > ?1) AS next,
         (SELECT MIN(score) FROM ${DEFAULT_WAITING} AND score > ?1) AS next0,
         ${ANY_DUE} AS due`,
      now
    )
    .toArray()[0];
  return {
    nextScore: minOf(row?.next, row?.next0),
    anyDue: row !== undefined && Number(row.due) === 1,
  };
}

/** Whether any waiting item is due: a seek on `queue_item_due` and one on the default lane. */
export function anyDue(sql: SqlStorage, now: number): boolean {
  return Number(sql.exec(`SELECT ${ANY_DUE} AS due`, now).toArray()[0]?.due) === 1;
}

/** Keyed waiting items, and the default lane's, as a `FROM ... WHERE` each. */
const KEYED_WAITING = `queue_item INDEXED BY ${DUE_ITEMS[0]} WHERE ${DUE_ITEMS[1]}`;
const DEFAULT_WAITING = `queue_item INDEXED BY ${PENDING_ITEMS[0]} WHERE ${PENDING_ITEMS[1]} AND ${DEFAULT_LANE}`;
/** Whether a waiting item is due at `?1`: a seek on each. */
const ANY_DUE = `(EXISTS (SELECT 1 FROM ${KEYED_WAITING} AND score <= ?1)
                  OR EXISTS (SELECT 1 FROM ${DEFAULT_WAITING} AND score <= ?1))`;

/** Waiting items, counted through the lane index rather than the table. */
export function countWaiting(sql: SqlStorage): number {
  const [index, waiting] = PENDING_ITEMS;
  const row = sql.exec(`SELECT COUNT(*) AS n FROM queue_item INDEXED BY ${index} WHERE ${waiting}`).toArray()[0]!;
  return Number(row.n);
}

/** Executing items, counted through `queue_item_lease`: a row each. */
export function countExecuting(sql: SqlStorage): number {
  return Number(
    sql.exec(`SELECT COUNT(*) AS n FROM queue_item INDEXED BY queue_item_lease WHERE ${LEASES}`).toArray()[0]!.n
  );
}

/** Parked items, counted through `queue_item_park`: a row each. */
export function countParked(sql: SqlStorage): number {
  return Number(
    sql.exec(`SELECT COUNT(*) AS n FROM queue_item INDEXED BY queue_item_park WHERE state = 'parked'`).toArray()[0]!.n
  );
}

/**
 * Waiting items due at `now`: the keyed ones through `queue_item_due` and
 * the default lane's through its part of `queue_item_lane`, a row each.
 */
export function countDue(sql: SqlStorage, now: number): number {
  const row = sql
    .exec(
      `SELECT (SELECT COUNT(*) FROM ${KEYED_WAITING} AND score <= ?1)
            + (SELECT COUNT(*) FROM ${DEFAULT_WAITING} AND score <= ?1) AS n`,
      now
    )
    .toArray()[0]!;
  return Number(row.n);
}

/** How far `countLanes` counts: past it the figure is a floor. */
export const LANES_COUNTED = 1_000;

/**
 * Distinct lanes holding a waiting or executing item, the default lane one
 * of them, counted as far as `LANES_COUNTED`. The keys of waiting and
 * executing items are walked from one key to the next through
 * `queue_item_lane` and `queue_item_executing`, a seek per lane rather than
 * a row per item; the default lane is a seek on each of its indexes. A
 * parked item belongs to no lane until it asks for its slot back, so a lane
 * whose items are all parked is not counted. So a count reads at most a
 * few rows per lane up to the ceiling, whatever the backlog, and a shard
 * with more lanes reads as `LANES_COUNTED`.
 */
export function countLanes(sql: SqlStorage): number {
  const cap = LANES_COUNTED;
  const walk = (index: string, where: string) =>
    sql
      .exec(
        `WITH RECURSIVE walk(k, i) AS (
           SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${index}
                    WHERE ${where} AND concurrency_key IS NOT NULL ORDER BY concurrency_key LIMIT 1), 1
           UNION ALL
           SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${index}
                    WHERE ${where} AND concurrency_key > walk.k ORDER BY concurrency_key LIMIT 1), i + 1
             FROM walk WHERE walk.k IS NOT NULL AND i < ?
         )
         SELECT k FROM walk WHERE k IS NOT NULL`,
        cap
      )
      .toArray()
      .map((r) => String(r.k));
  const keys = new Set<string>([...walk(PENDING_ITEMS[0], PENDING_ITEMS[1]), ...walk(EXECUTING_ITEMS[0], EXECUTING_ITEMS[1])]);
  const [lane, pending] = PENDING_ITEMS;
  const unkeyed =
    Number(
      sql
        .exec(
          `SELECT EXISTS (SELECT 1 FROM queue_item INDEXED BY ${lane} WHERE ${pending} AND ${DEFAULT_LANE})
               OR EXISTS (SELECT 1 FROM queue_item INDEXED BY queue_item_lease WHERE ${LEASES} AND (concurrency_key IS NULL) = 1) AS d`
        )
        .toArray()[0]!.d
    ) === 1;
  return Math.min(keys.size + (unkeyed ? 1 : 0), cap);
}

/** One lane's record as `queue_lane` holds it. */
export interface LaneRecord {
  executing: number;
  head: number | null;
  rhead: number | null;
}

/**
 * Real time from the end of one pass of the lane record check over a shard
 * to the start of the next. See `#checkLanes`.
 */
export const LANE_CHECK_MS = 5 * 60_000;
/**
 * Rows one dispatch's share of the check reads at most, past which it stops
 * at the end of a step and the next share goes on from there.
 */
export const LANE_CHECK_ROWS = 1_000;
/**
 * Real time per row a share read before the next share is due, and the least
 * time between two shares. A row a millisecond keeps a shard's check to a
 * small fraction of its work however many lanes it holds, and covers 196,000
 * lanes (about a million rows) in under twenty minutes.
 */
export const LANE_CHECK_MS_PER_ROW = 1;
export const LANE_CHECK_STEP_MS = 1_000;

/**
 * How long a shard keeps its count of the default lane's executing items
 * before counting again from storage: `DEFAULT_RECOUNT_MS`, or
 * `DEFAULT_RECOUNT_MS_PER_ITEM` for each item the count holds when that is
 * longer, so the recount reads at most a row every 10 ms. When the lane
 * reads full with work due, the count is checked sooner, after
 * `DEFAULT_STUCK_RECOUNT_MS` or a millisecond an item, whichever is longer:
 * a count too high is what would hold such a lane shut. See
 * `#defaultLaneExecuting` in `runmill.ts`.
 */
export const DEFAULT_RECOUNT_MS = 10_000;
export const DEFAULT_RECOUNT_MS_PER_ITEM = 10;
export const DEFAULT_STUCK_RECOUNT_MS = 1_000;

/** How long a count of the default lane of `n` items stands; see `DEFAULT_RECOUNT_MS`. */
export function defaultRecountMs(n: number, full: boolean): number {
  return scaledMs(
    full ? Math.max(DEFAULT_STUCK_RECOUNT_MS, n) : Math.max(DEFAULT_RECOUNT_MS, DEFAULT_RECOUNT_MS_PER_ITEM * n)
  );
}

/** A lane the check found wrong, with what its record held and what it now holds. */
export interface LaneFix {
  lane: Lane;
  was?: LaneRecord;
  now?: LaneRecord;
}

/**
 * Lanes the check reads per step from each of its three sources. Small, so a
 * step is a few hundred rows; the budget decides how many steps a check takes.
 */
const CHECK_STEP_LANES = 64;

/** Executing items by keyed lane; `queue_item_executing`'s predicate. */
const EXECUTING_ITEMS = ["queue_item_executing", "state = 'executing' AND concurrency_key IS NOT NULL"] as const;

/**
 * `queue_item_lease`'s predicate. The index leads with whether an item is in
 * the default lane, so a read of leases names that column as well, one value
 * or both (`(concurrency_key IS NULL) IN (0, 1)`), and seeks on what follows;
 * without it SQLite would read every executing item.
 */
export const LEASES = `state = 'executing'`;

/**
 * Executing items of one run of `queue_item_lease`: the keyed ones (`0`) or
 * the default lane's (`1`), as a `FROM ... WHERE` for a read to go on from.
 */
export function leaseRun(half: 0 | 1): string {
  return `queue_item INDEXED BY queue_item_lease WHERE ${LEASES} AND (concurrency_key IS NULL) = ${half}`;
}

/**
 * The earliest `leased_at` among executing items matching `where`, a seek
 * on each run of `queue_item_lease` and the smaller kept (SQLite's
 * two-argument `MIN` is NULL when either is).
 */
export function minLease(sql: SqlStorage, where: string, ...bindings: SqlStorageValue[]): number | undefined {
  const row = sql
    .exec(
      `SELECT (SELECT MIN(leased_at) FROM ${leaseRun(0)} AND ${where}) AS k,
              (SELECT MIN(leased_at) FROM ${leaseRun(1)} AND ${where}) AS d`,
      ...bindings
    )
    .toArray()[0];
  return minOf(row?.k, row?.d);
}

/**
 * Consolidated dispatch snapshot: oldest unacked/acked leases, earliest parked
 * resume time, earliest future score, whether anything is due, and `pv_check_at`,
 * all in one SQLite statement instead of 6+ separate queries.
 */
export interface DispatchSnapshot {
  unacked: number | undefined;
  oldest: number | undefined;
  minParked: number | undefined;
  nextScore: number | undefined;
  anyDue: boolean;
  pvCheck: string | undefined;
}

export function dispatchSnapshot(
  sql: SqlStorage,
  now: number,
  nothingDue = false,
  keyedEmpty = false
): DispatchSnapshot {
  const row = sql
    .exec(
      `SELECT
         ${keyedEmpty ? "NULL" : `(SELECT MIN(leased_at) FROM ${leaseRun(0)} AND dispatch_ack = 0 AND leased_at IS NOT NULL)`} AS uk,
         (SELECT MIN(leased_at) FROM ${leaseRun(1)} AND dispatch_ack = 0 AND leased_at IS NOT NULL) AS ud,
         ${keyedEmpty ? "NULL" : `(SELECT MIN(leased_at) FROM ${leaseRun(0)} AND dispatch_ack = 1 AND leased_at IS NOT NULL)`} AS ak,
         (SELECT MIN(leased_at) FROM ${leaseRun(1)} AND dispatch_ack = 1 AND leased_at IS NOT NULL) AS ad,
         (SELECT MIN(resume_at) FROM queue_item INDEXED BY queue_item_park WHERE state = 'parked' AND resume_at IS NOT NULL) AS pk,
         ${keyedEmpty ? "NULL" : `(SELECT MIN(score) FROM ${KEYED_WAITING} AND score > ?1)`} AS nk,
         (SELECT MIN(score) FROM ${DEFAULT_WAITING} AND score > ?1) AS nd,
         ${nothingDue ? "0" : keyedEmpty ? `(EXISTS (SELECT 1 FROM ${DEFAULT_WAITING} AND score <= ?1))` : ANY_DUE} AS due,
         (SELECT value FROM _rm_meta WHERE key = 'pv_check_at') AS pv`,
      now
    )
    .toArray()[0];
  const unacked = minOf(row?.uk, row?.ud);
  const acked = minOf(row?.ak, row?.ad);
  return {
    unacked,
    oldest: minOf(unacked, acked),
    minParked: row?.pk === null || row?.pk === undefined ? undefined : Number(row.pk),
    nextScore: minOf(row?.nk, row?.nd),
    anyDue: row !== undefined && Number(row.due) === 1,
    pvCheck: row?.pv === null || row?.pv === undefined ? undefined : String(row.pv),
  };
}

/** The smallest of two values that are not NULL, or undefined. */
function minOf(a: unknown, b: unknown): number | undefined {
  const ha = a !== null && a !== undefined;
  const hb = b !== null && b !== undefined;
  if (!ha && !hb) return undefined;
  if (!ha) return Number(b);
  if (!hb) return Number(a);
  const na = Number(a);
  const nb = Number(b);
  return na < nb ? na : nb;
}

/**
 * Check the lane records in key order from just past `after` against
 * `queue_item`, correct the ones that disagree, and stop once `budget` rows
 * have been read. `after` is the lane key of the last lane a previous call
 * checked, or undefined to start a new pass with the first keyed lane. Returns
 * where to go on from, or undefined once the pass reached the last lane.
 *
 * The triggers keep the records in step, so this finds nothing unless
 * something wrote around them; it is there so that a record which does
 * drift is put right rather than starving its lane (a count too high) or
 * running it over its limit (too low) for good.
 *
 * Each step reads the next few lanes after the cursor from each of the three
 * places a lane shows up: its record, its executing items (counted through
 * `queue_item_executing`, a lane at a time), and its waiting items (a step per
 * lane through `queue_item_lane`, with a seek for each head). The step covers
 * the lanes up to the nearest end of the three reads, so a lane missing from
 * any one of them is still compared, and nothing past that end is read. That
 * is about five rows per lane plus one per executing item, and a step never
 * reads more than a few lanes' worth, whatever the shard holds. It writes only
 * the records it corrects.
 */
export function checkLaneRange(
  sql: SqlStorage,
  after: string | undefined,
  budget: number
): { next: string | undefined; rowsRead: number; fixed: LaneFix[] } {
  let rowsRead = 0;
  const exec: Exec = (query, ...bindings) => {
    const cursor = sql.exec(query, ...bindings);
    const rows = cursor.toArray();
    rowsRead += cursor.rowsRead;
    return rows;
  };
  const fixed: LaneFix[] = [];
  // The default lane has no record (see `LANE_TRIGGERS`), and admission
  // reads none for it, so the check starts past it.
  let cursor = after ?? "";
  while (rowsRead < budget) {
    const step = laneStep(exec, cursor);
    for (const [key, { held, want }] of step.lanes) repair(sql, key, held, want, fixed);
    if (step.end === undefined) return { next: undefined, rowsRead, fixed };
    cursor = step.end;
  }
  return { next: cursor, rowsRead, fixed };
}

/**
 * Every lane, checked in one go: `checkLaneRange` from the start to the end.
 * For tests and tools; the queue checks a budget at a time.
 */
export function repairLanes(sql: SqlStorage): { fixed: LaneFix[]; rowsRead: number } {
  const fixed: LaneFix[] = [];
  let rowsRead = 0;
  let after: string | undefined;
  do {
    const r = checkLaneRange(sql, after, 10_000);
    fixed.push(...r.fixed);
    rowsRead += r.rowsRead;
    after = r.next;
  } while (after !== undefined);
  return { fixed, rowsRead };
}

/**
 * One step of the check: the keyed lanes just past `after` (a lane key; the
 * empty string is the default lane, which sorts first), what their records
 * hold, and what the items say they should. `end` is the last lane key the
 * step covered, or undefined when no lane lies past it.
 */
function laneStep(
  exec: Exec,
  after: string
): { lanes: Map<string, { held?: LaneRecord; want?: Want }>; end: string | undefined } {
  const n = CHECK_STEP_LANES;
  // Lane keys are the concurrency key behind a '.', so their order is the
  // keys' order; past the default lane every key counts, the empty one too.
  const keyed = after === "";
  const from = keyed ? "" : after.slice(1);
  const past = keyed ? ">=" : ">";
  const records = exec(
    `SELECT lane, executing, head, rhead FROM queue_lane WHERE lane > ? ORDER BY lane LIMIT ?`,
    after,
    n
  );
  const [ei, ew] = EXECUTING_ITEMS;
  const executing = exec(
    `SELECT concurrency_key AS k, COUNT(*) AS n FROM queue_item INDEXED BY ${ei}
      WHERE ${ew} AND concurrency_key ${past} ?
      GROUP BY concurrency_key ORDER BY concurrency_key LIMIT ?`,
    from,
    n
  );
  const [pi, pw] = PENDING_ITEMS;
  const [ri, rw] = RESUMABLE_ITEMS;
  const waiting = exec(
    `WITH RECURSIVE walk(k, i) AS (
       SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${pi}
                WHERE ${pw} AND concurrency_key ${past} ?1 ORDER BY concurrency_key LIMIT 1), 1
       UNION ALL
       SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${pi}
                WHERE ${pw} AND concurrency_key > walk.k ORDER BY concurrency_key LIMIT 1), i + 1
         FROM walk WHERE walk.k IS NOT NULL AND i < ?2
     )
     SELECT k,
            (SELECT MIN(score) FROM queue_item INDEXED BY ${pi} WHERE ${pw} AND concurrency_key = walk.k) AS h,
            (SELECT MIN(score) FROM queue_item INDEXED BY ${ri} WHERE ${rw} AND concurrency_key = walk.k) AS rh
       FROM walk WHERE k IS NOT NULL`,
    from,
    n
  );
  // The step covers up to the nearest end among the reads that were cut off;
  // a read that came back short has nothing further to give.
  const ends = [
    records.length === n ? String(records[n - 1]!.lane) : undefined,
    executing.length === n ? laneKey(String(executing[n - 1]!.k)) : undefined,
    waiting.length === n ? laneKey(String(waiting[n - 1]!.k)) : undefined,
  ].filter((k): k is string => k !== undefined);
  const end = ends.length === 0 ? undefined : ends.reduce((a, b) => (compareKeys(b, a) < 0 ? b : a));
  const within = (key: string) => end === undefined || compareKeys(key, end) <= 0;
  const lanes = new Map<string, { held?: LaneRecord; want?: Want }>();
  const at = (key: string) => {
    let l = lanes.get(key);
    if (!l) lanes.set(key, (l = {}));
    return l;
  };
  const counts = new Map<string, number>();
  for (const r of executing) {
    const key = laneKey(String(r.k));
    if (within(key)) counts.set(key, Number(r.n));
  }
  const heads = new Map<string, [SqlStorageValue, SqlStorageValue]>();
  for (const r of waiting) {
    const key = laneKey(String(r.k));
    if (within(key)) heads.set(key, [r.h ?? null, r.rh ?? null]);
  }
  for (const r of records) {
    const key = String(r.lane);
    if (within(key)) at(key).held = record(r.executing ?? 0, r.head ?? null, r.rhead ?? null);
  }
  for (const key of new Set([...counts.keys(), ...heads.keys(), ...lanes.keys()])) {
    const [h, rh] = heads.get(key) ?? [null, null];
    at(key).want = expected(counts.get(key) ?? 0, h, rh);
  }
  return { lanes, end };
}

/**
 * Lane keys in SQLite's order, which compares their UTF-8 bytes, that is
 * their code points. JavaScript's `<` compares UTF-16 code units, which puts
 * a character past U+FFFF before one in U+E000 to U+FFFF.
 */
function compareKeys(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function record(executing: SqlStorageValue, head: SqlStorageValue, rhead: SqlStorageValue): LaneRecord {
  return {
    executing: Number(executing),
    head: head === null ? null : Number(head),
    rhead: rhead === null ? null : Number(rhead),
  };
}

/**
 * What a lane's record should be: the record, none, or, for a lane with
 * nothing waiting and fewer than `LANE_RECORD_FLOOR` executing, either none
 * or that exact record (`optional`). The triggers keep none for such a lane,
 * and a record it held before its last change is still right.
 */
type Want = LaneRecord | { optional: LaneRecord };

function expected(
  executing: number,
  head: SqlStorageValue,
  rhead: SqlStorageValue
): Want | undefined {
  if (executing === 0 && head === null) return undefined;
  if (head === null && executing < LANE_RECORD_FLOOR) return { optional: record(executing, head, rhead) };
  return record(executing, head, rhead);
}

const sameRecord = (a: LaneRecord, b: LaneRecord) =>
  a.executing === b.executing && a.head === b.head && a.rhead === b.rhead;

/** Put one lane's record right if it disagrees, noting it in `fixed`. */
function repair(
  sql: SqlStorage,
  key: string,
  held: LaneRecord | undefined,
  wanted: Want | undefined,
  fixed: LaneFix[]
): void {
  let want: LaneRecord | undefined;
  if (wanted !== undefined && "optional" in wanted) {
    // Either is right; a record that disagrees goes, as the triggers keep none.
    if (held === undefined || sameRecord(held, wanted.optional)) return;
    want = undefined;
  } else {
    want = wanted;
  }
  if (held === undefined && want === undefined) return;
  if (
    held !== undefined &&
    want !== undefined &&
    held.executing === want.executing &&
    held.head === want.head &&
    held.rhead === want.rhead
  ) {
    return;
  }
  if (want === undefined) sql.exec(`DELETE FROM queue_lane WHERE lane = ?`, key);
  else {
    sql.exec(
      `INSERT INTO queue_lane (lane, executing, head, rhead) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (lane) DO UPDATE SET executing = ?2, head = ?3, rhead = ?4`,
      key,
      want.executing,
      want.head,
      want.rhead
    );
  }
  fixed.push({ lane: laneOfKey(key), was: held, now: want });
}

type Exec = (query: string, ...bindings: unknown[]) => Array<Record<string, SqlStorageValue>>;
