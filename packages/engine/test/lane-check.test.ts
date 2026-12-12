/**
 * The queue shard's check of its lane records, a bounded share at a time.
 *
 * The check reads the lanes in key order from a stored cursor and stops at a
 * row budget, so a dispatch pays for a share however many lanes the shard
 * holds. These hold it to that budget, to finding every planted fault across
 * the steps it takes, including where lane keys sort differently in SQLite
 * and in JavaScript, and to staying out of the way of the shard: a check that
 * throws leaves dispatch working, a lane held back by a wrong record is found
 * without other traffic, and a correction raises an `engine.fault` alert.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { checkLaneRange, LANE_CHECK_ROWS, type LaneFix } from "../src/do/admission";
import {
  bootstrapMeta,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  queueDOName,
  runDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { setLaneCheckFault } from "../src/test-hooks";
import { FULL_QUEUE } from "../src/do/queue-shape";
import { alertDeliveries } from "./fixtures/worker";
import { expectLanesInStep, expectQueueLanesInStep, recomputeLanes, storedLanes } from "./lanes";

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    delay?: number;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
}

let uniq = 0;
const payload = (v: unknown) => superjson.stringify(v);
const HOUR = 3_600_000;

afterEach(() => {
  vi.restoreAllMocks();
});

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      last = v;
      if (pred(v)) return v;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, metered, dispatch_ack, leased_at)
  VALUES (?, 't', 'null', ?, ?, ?, 0, ?, ?, 1, 0)`;

/**
 * Fill a fresh object's queue with `keys` lanes of random depth, through the
 * triggers, so the records start right.
 */
function fill(sql: SqlStorage, keys: Array<string | null>, seed: number): void {
  const rand = rng(seed);
  let n = 0;
  for (const key of keys) {
    const running = Math.floor(rand() * 3);
    for (let i = 0; i < running; i++) sql.exec(ITEM, `run_${seed}_${n++}`, 0, "executing", 1, key, null);
    const waiting = Math.floor(rand() * 4);
    for (let i = 0; i < waiting; i++) {
      const started = rand() < 0.5 ? 1 : 0;
      sql.exec(ITEM, `run_${seed}_${n++}`, Math.floor(rand() * 1000), "pending", started, key, started && rand() < 0.3 ? 1 : null);
    }
    // A lane with nothing in it still gets a parked item now and then, which
    // gives it no record.
    if (running === 0 && waiting === 0) sql.exec(ITEM, `run_${seed}_${n++}`, 0, "parked", 1, key, null);
  }
}

/** Run the check over the whole shard a share at a time; the shares' rows and fixes. */
function sweep(sql: SqlStorage, budget: number): { shares: number[]; fixed: LaneFix[] } {
  const shares: number[] = [];
  const fixed: LaneFix[] = [];
  let after: string | undefined;
  do {
    const r = checkLaneRange(sql, after, budget, FULL_QUEUE);
    shares.push(r.rowsRead);
    fixed.push(...r.fixed);
    after = r.next;
  } while (after !== undefined);
  return { shares, fixed };
}

const fresh = (name: string) => {
  const ns = env.RUNMILL;
  return ns.get(ns.idFromName(name));
};

describe("the lane record check, a share at a time", () => {
  it("finds nothing on records the triggers kept, across many steps and odd keys", async () => {
    const outcome = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      // A step reads 64 lanes from each source. 63 plain keys put the step's
      // end on U+FFFF, which SQLite sorts before U+1F600 and JavaScript after.
      const keys: Array<string | null> = [null, ""];
      for (let i = 0; i < 62; i++) keys.push(`a${String(i).padStart(3, "0")}`);
      keys.push("￿", "\u{1F600}", "", "é", "Z", "tenant-ü");
      for (let i = 0; i < 400; i++) keys.push(`k${String(i).padStart(4, "0")}`);
      fill(sql, keys, 1);
      // Every lane in the first step has its record, so the end is set by it.
      sql.exec(`UPDATE queue_item SET state = 'pending', score = 5 WHERE concurrency_key IN ('￿', '\u{1F600}')`);
      expectLanesInStep(sql, "before the check");
      return { one: sweep(sql, 1), all: sweep(sql, LANE_CHECK_ROWS) };
    });
    expect(outcome.one.fixed).toEqual([]);
    expect(outcome.all.fixed).toEqual([]);
    expect(outcome.one.shares.length).toBeGreaterThan(6);
  });

  it("ends a step where SQLite does when a key past U+FFFF is involved", async () => {
    const outcome = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      // The first step reads 64 records, ending at U+FFFF, and 64 lanes with
      // executing items, ending at U+1F600 because a000 has none. SQLite puts
      // U+FFFF first, so the step ends there; JavaScript's `<` puts U+1F600
      // first, and a step ending there would take its record for missing.
      let n = 0;
      sql.exec(ITEM, `run_p${n++}`, 1, "pending", 0, "a000", null);
      for (let i = 1; i < 63; i++) sql.exec(ITEM, `run_e${n++}`, 0, "executing", 1, `a${String(i).padStart(3, "0")}`, null);
      sql.exec(ITEM, `run_e${n++}`, 0, "executing", 1, "\uFFFF", null);
      sql.exec(ITEM, `run_e${n++}`, 0, "executing", 1, "\u{1F600}", null);
      expectLanesInStep(sql, "before the check");
      return sweep(sql, 1);
    });
    expect(outcome.fixed).toEqual([]);
    expect(outcome.shares.length).toBeGreaterThan(2);
  });

  it("puts right every fault planted across the shard, a step at a time", async () => {
    for (const seed of [2, 3, 4, 5]) {
      const outcome = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
        const sql = state.storage.sql;
        ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
        const rand = rng(seed);
        const keys: Array<string | null> = [null];
        for (let i = 0; i < 300; i++) keys.push(rand() < 0.1 ? `\u{1F600}${i}` : `t${Math.floor(rand() * 1e6)}`);
        fill(sql, [...new Set(keys)], seed);
        const records = storedLanes(sql).map((r) => r.lane);
        let planted = 0;
        for (const lane of records) {
          const r = rand();
          if (r < 0.05) sql.exec(`UPDATE queue_lane SET executing = executing + 1 WHERE lane = ?`, lane);
          else if (r < 0.1) sql.exec(`UPDATE queue_lane SET head = NULL, rhead = NULL WHERE lane = ? AND head IS NOT NULL`, lane);
          else if (r < 0.2) sql.exec(`DELETE FROM queue_lane WHERE lane = ?`, lane);
          else continue;
          planted++;
        }
        // Whole runs of missing records, so one source runs ahead of the others.
        sql.exec(`DELETE FROM queue_lane WHERE lane > '.t5' AND lane < '.t6'`);
        for (let i = 0; i < 20; i++) {
          sql.exec(`INSERT OR IGNORE INTO queue_lane (lane, executing, head, rhead) VALUES (?, 1, NULL, NULL)`, `.ghost${i}`);
        }
        const wrong = (() => {
          const want = new Map(recomputeLanes(sql).map((r) => [r.lane, JSON.stringify(r)]));
          const held = new Map(storedLanes(sql).map((r) => [r.lane, JSON.stringify(r)]));
          let n = 0;
          for (const k of new Set([...want.keys(), ...held.keys()])) if (want.get(k) !== held.get(k)) n++;
          return n;
        })();
        const result = sweep(sql, seed % 2 === 0 ? 1 : 200);
        return { planted, wrong, fixed: result.fixed.length, stored: storedLanes(sql), expected: recomputeLanes(sql) };
      });
      expect(outcome.planted).toBeGreaterThan(10);
      expect(outcome.fixed).toBe(outcome.wrong);
      expect(outcome.stored).toEqual(outcome.expected);
    }
  });

  it("reads a bounded share per call, however many lanes the shard holds", async () => {
    const outcome = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      const keys: string[] = [];
      for (let i = 0; i < 5_000; i++) keys.push(`lane${String(i).padStart(5, "0")}`);
      state.storage.transactionSync(() => fill(sql, keys, 9));
      return sweep(sql, LANE_CHECK_ROWS);
    });
    // A share stops at the first step past the budget, and a step is at most
    // 64 lanes from each source at a handful of rows each.
    expect(Math.max(...outcome.shares)).toBeLessThan(LANE_CHECK_ROWS + 64 * 12);
    expect(outcome.shares.length).toBeGreaterThan(10);
    expect(outcome.fixed).toEqual([]);
  });
});

describe("the first check after storage v30 builds the records", () => {
  it("is a full interval out on a shard that holds items, and unset on one that holds none", async () => {
    const outcome = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
      const sql = state.storage.sql;
      const meta = bootstrapMeta(sql);
      ensureFormat(meta, sql, DO_MIGRATIONS, 29);
      sql.exec(`INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at)
                VALUES ('run_a', 't', 'null', 0, 'pending', 0, 0)`);
      const before = Date.now();
      ensureFormat(meta, sql, DO_MIGRATIONS, 30);
      const at = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'lane_check_at'`).toArray()[0]?.value;
      return { before, at: at === undefined ? undefined : Number(at) };
    });
    expect(outcome.at).toBeGreaterThanOrEqual(outcome.before + 5 * 60_000);
    const empty = await runInDurableObject(fresh(`lane-check-${++uniq}`), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, ENGINE_FORMAT_VERSION);
      return sql.exec(`SELECT value FROM _rm_meta WHERE key = 'lane_check_at'`).toArray().length;
    });
    expect(empty).toBe(0);
  });
});

/** Bring a shard's next check to now, and drop its instance so it reads that. */
async function checkDueNow(stub: DurableObjectStub, at = 0): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec(
      `INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('lane_check_at', ?)`,
      String(at)
    );
  });
  await runInDurableObject(stub, async (_i, state) => {
    try {
      state.abort("next check");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

describe("the lane record check on a live queue shard", () => {
  it("finds a lane held back by its record without any other traffic", async () => {
    const e = `lc${++uniq}`;
    const name = queueDOName(e, "solo");
    const q = () => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as QueueStub;
    const { runId } = await q().enqueue({
      env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "held" }), delay: HOUR, concurrencyKey: "held",
    });
    // A record that says the lane is full when nothing runs in it, and the
    // item made due.
    await runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(name)), async (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(`UPDATE queue_lane SET executing = executing + 1 WHERE lane = '.held'`);
      sql.exec(`UPDATE queue_item SET score = 0 WHERE run_id = ?`, runId);
    });
    // The next check is two seconds off. One dispatch sees the due item go
    // nowhere and arms the shard's alarm for that check; after it nothing
    // else reaches the shard.
    await checkDueNow(env.RUNMILL.get(env.RUNMILL.idFromName(name)), Date.now() + 2_000);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    await waitFor(
      () => q().enqueue({ env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "other" }), delay: HOUR, concurrencyKey: "other" }),
      () => true
    );
    const done = await waitFor(
      () => (env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(e, runId))) as unknown as { getState(): Promise<RunSnapshot> }).getState(),
      (s) => s.status === "completed",
      15_000
    );
    expect(superjson.parse(done.output!)).toBe("held");
    expect(errors.some((w) => w.includes("lane record(s) disagreed") && w.includes('"held"'))).toBe(true);
    await expectQueueLanesInStep(name);
  });

  it("keeps dispatching when the check throws, and tries it again an interval later", async () => {
    const e = `lc${++uniq}`;
    const name = queueDOName(e, "solo");
    const stub = () => env.RUNMILL.get(env.RUNMILL.idFromName(name));
    const q = () => stub() as unknown as QueueStub;
    await q().enqueue({ env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "first" }), delay: HOUR });
    // From here the check throws, as a storage fault inside it would. (It
    // once dropped an index only the check read; on a lean shard admission
    // and the lane triggers read every index the check does.)
    setLaneCheckFault(e);
    onTestFinished(() => setLaneCheckFault(undefined));
    await checkDueNow(stub());
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A stub from before the reset stays broken; this read reaches the new
    // instance without dispatching.
    await waitFor(() => (stub() as unknown as { stats(): Promise<unknown> }).stats(), () => true);
    const before = Date.now();
    // The first dispatch after the reset runs the check, which throws. The
    // enqueue still goes through, once, and its run is dispatched.
    const { runId } = await q().enqueue({ env: e, queue: "solo", taskId: "lane", payload: payload({ tag: "goes" }) });
    const done = await waitFor(
      () => (env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(e, runId))) as unknown as { getState(): Promise<RunSnapshot> }).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("goes");
    const next = await runInDurableObject(stub(), async (_i, state) =>
      Number(state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'lane_check_at'`).toArray()[0]!.value)
    );
    expect(next).toBeGreaterThan(before + 4 * 60_000);
  });

  it("raises an engine.fault alert for a record it corrects", async () => {
    const ns = env.RUNMILL_ALERT;
    const e = `lca${++uniq}`;
    const name = queueDOName(e, "lane");
    const stub = () => ns.get(ns.idFromName(name));
    const q = () => stub() as unknown as QueueStub;
    await q().enqueue({ env: e, queue: "lane", taskId: "lane", payload: payload({ tag: "a" }), delay: HOUR, concurrencyKey: "a" });
    await runInDurableObject(stub(), async (_i, state) => {
      state.storage.sql.exec(`UPDATE queue_lane SET executing = executing + 2 WHERE lane = '.a'`);
    });
    await checkDueNow(stub());
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seen = alertDeliveries.length;
    await waitFor(
      () => q().enqueue({ env: e, queue: "lane", taskId: "lane", payload: payload({ tag: "b" }), delay: HOUR, concurrencyKey: "b" }),
      () => true
    );
    const delivered = await waitFor(
      async () => alertDeliveries.slice(seen).filter((d) => d.delivery.env === e),
      (ds) => ds.length > 0
    );
    expect(delivered[0]!.delivery.event).toMatchObject({ type: "engine.fault", kind: "queue.lane-record", queue: "lane" });
    expect((delivered[0]!.delivery.event as { detail: string }).detail).toContain('"a"');
  });
});

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
  }
}
