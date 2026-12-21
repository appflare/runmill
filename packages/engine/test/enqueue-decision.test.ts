/**
 * The enqueue decision against the admission it stands in for.
 *
 * A queue shard starts a run as it is stored when the dispatch that follows
 * the enqueue would start it anyway (`#startsAtOnce`, `#allStartAtOnce`).
 * Here two shards are given the same random state: lanes with runs executing
 * and items waiting, a concurrency limit, a rate window part spent, a pause,
 * a `pending-version` check coming due, items come due since the last pass
 * that nothing has admitted yet, a full lane whose record says it is empty
 * on an instance that owes the lane check, and a call chain at its limit or
 * not.
 * Both then take the same enqueue (one item, or several in one
 * `enqueueMany`), across concurrency keys, delays and priorities. One shard
 * decides as the engine does; on the other the decision is turned off
 * (`setDirectStartOff`), so every item is stored waiting and the dispatch
 * admits what it admits, as before. The two must end with the same items
 * executing and waiting, the same tokens spent, and lane records in step.
 *
 * Every start and resume is failed by chaos, so no run moves an item on.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { queueDOName, setChaosInjector, type RunId } from "../src/index";
import { laneKey } from "../src/do/admission";
import { setDirectStartOff } from "../src/test-hooks";
import { expectQueueLanesInStep } from "./lanes";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LOST: DurableObjectNamespace;
  }
}

/** `DISPATCH_CHAIN_MAX` in `runmill.ts`: a pass this deep starts nothing. */
const CHAIN_MAX = 8;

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

type Stub = Record<string, (a?: unknown) => Promise<unknown>>;

interface Case {
  concurrency: number;
  rate?: { max: number; per: number };
  spent: number;
  paused: boolean;
  pvDue: boolean;
  chain: number;
  /** Rows already on the shard: `[run id, lane, state, score offset]`. */
  rows: Array<[string, string | null, "executing" | "pending", number]>;
  /** The call: one item, or several in one `enqueueMany`. */
  items: Array<{ runId: string; concurrencyKey?: string; delay?: number; priority?: number }>;
  many: boolean;
  /**
   * Items come due since the last pass, which nothing has admitted yet (a
   * delayed run whose alarm has not fired): they are ahead of the new items
   * for a lane's slots and the rate budget.
   */
  late: Array<[string, string | null]>;
  /**
   * A lane whose record says none of its runs execute, with the shard's lane
   * check due: an instance that comes up owes the check, and the check puts
   * the record right before anything is admitted from it.
   */
  drift?: string | null;
}

function randomCase(seed: number): Case {
  const rand = rng(seed * 2654435761);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const lanes = [null, "a", "b"].slice(0, 1 + Math.floor(rand() * 3));
  const concurrency = 1 + Math.floor(rand() * 3);
  const rows: Case["rows"] = [];
  let n = 0;
  for (const lane of lanes) {
    const running = Math.floor(rand() * (concurrency + 1));
    for (let i = 0; i < running; i++) rows.push([`run_pre${seed}x${n++}`, lane, "executing", -5_000]);
    // Waiting items: some due, most not.
    const waiting = rand() < 0.5 ? 0 : Math.floor(rand() * 3);
    for (let i = 0; i < waiting; i++) rows.push([`run_pre${seed}x${n++}`, lane, "pending", rand() < 0.3 ? -5_000 : 120_000]);
  }
  // A check coming due puts parked runs back in the default lane, so the
  // new items go there too, where the two compete for its slots.
  const pvDue = rand() < 0.2;
  const rated = rand() < 0.35;
  const rate = rated ? { max: 1 + Math.floor(rand() * 4), per: 600_000 } : undefined;
  const many = rand() < 0.5;
  const count = many ? 2 + Math.floor(rand() * 3) : 1;
  const items = Array.from({ length: count }, (_, i) => {
    const lane = pvDue ? null : pick([...lanes, "c"]);
    return {
      runId: `run_new${seed}x${i}`,
      ...(lane === null ? {} : { concurrencyKey: lane }),
      ...(rand() < 0.2 ? { delay: 60_000 } : {}),
      // Priorities well apart from the clock's step between two admissions.
      ...(rand() < 0.3 ? { priority: pick([30_000, 60_000, 120_000]) } : {}),
    };
  });
  const shared = {
    concurrency,
    rate,
    spent: rate ? Math.floor(rand() * (rate.max + 1)) : 0,
    paused: rand() < 0.12,
    pvDue,
    chain: rand() < 0.1 ? CHAIN_MAX : Math.floor(rand() * 3),
    rows,
    items,
    many,
  };
  // Drawn from a second stream, so the cases above stay what they were.
  const more = rng(seed * 40503 + 17);
  const used = [...new Set(items.map((i) => i.concurrencyKey ?? null))];
  const late: Case["late"] =
    more() < 0.35
      ? Array.from({ length: 1 + Math.floor(more() * 2) }, (_, i) => [`run_late${seed}x${i}`, used[Math.floor(more() * used.length)]!])
      : [];
  // A keyed lane the new items use that is full: a record saying it is
  // empty is the one that would let them start where the dispatch starts
  // none. The default lane has no record to drift (its count is the shard's
  // own, see `default-lane-count.test.ts`).
  const full = used.filter(
    (lane) => lane !== null && rows.filter(([, l, st]) => l === lane && st === "executing").length >= concurrency
  );
  const drift = full.length > 0 && more() < 0.4 ? full[Math.floor(more() * full.length)]! : undefined;
  return { ...shared, late, ...(drift === undefined ? {} : { drift }) };
}

/** The shard's items by run id, and the tokens its window holds. */
async function outcome(stub: DurableObjectStub) {
  return runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    const items = Object.fromEntries(
      sql
        .exec(`SELECT run_id, state FROM queue_item ORDER BY run_id`)
        .toArray()
        .map((r) => [String(r.run_id), String(r.state)])
    );
    const raw = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'rate_admits'`).toArray()[0]?.value;
    return { items, tokens: raw === undefined ? 0 : (JSON.parse(String(raw)) as number[]).length };
  });
}

/**
 * Abort the shard's instance. A shard that has just logged can be aborted
 * before its log line reached the runner; unpatched, vitest-pool-workers then
 * waited for that send forever after the file (issue #24, and the pool patch
 * in `patches/`).
 */
async function reset(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

async function play(c: Case, e: string, off: boolean) {
  const ns = env.RUNMILL_LOST;
  const queue = "decide";
  const name = queueDOName(e, queue);
  let stub = ns.get(ns.idFromName(name));
  let q = stub as unknown as Stub;
  setChaosInjector(e, { seed: 7, rate: 1, methods: ["start", "resume"], modes: ["before"], maxFaults: 1_000_000 });
  setDirectStartOff(e, off);
  try {
    await q.configureQueue!({ env: e, queue, config: { concurrency: c.concurrency, ...(c.rate ? { rateLimit: c.rate } : {}) } });
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      let seq = 0;
      for (const [runId, lane, st, offset] of c.rows) {
        sql.exec(
          `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at, dispatch_lease, seq)
             VALUES (?, 'simple', 'null', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          runId,
          now + offset,
          st,
          st === "executing" ? 1 : 0,
          now - 10_000,
          lane,
          st === "executing" ? 1 : 0,
          st === "executing" ? now : null,
          st === "executing" ? now : null,
          ++seq * 1024
        );
      }
    });
    // A pass first, as any shard that has taken work has had: it runs the
    // lane check a new instance owes, and admits what is due already.
    await q.enqueueMany!({ env: e, queue, items: [] });
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      const set = (key: string, value: string) =>
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
      if (c.rate) set("rate_admits", JSON.stringify(Array.from({ length: c.spent }, (_, i) => now - 1_000 - i)));
      if (c.pvDue) {
        // Runs parked until their task is served, which it is now: the check
        // puts them back in line, due, ahead of anything enqueued after.
        [`run_pv${c.items[0]!.runId}a`, `run_pv${c.items[0]!.runId}b`]
          .slice(0, 1 + (c.items.length % 2))
          .forEach((runId, i) =>
            sql.exec(
              `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, pending_version, dispatch_ack, seq)
                 VALUES (?, 'simple', 'null', ?, 'parked', 1, ?, NULL, 1, 1, ?)`,
              runId,
              now - 60_000,
              now - 60_000,
              1e9 + i * 1024
            )
          );
        set("pv_check_at", String(now - 1));
      }
      c.late.forEach(([runId, lane], i) =>
        sql.exec(
          `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, seq)
             VALUES (?, 'simple', 'null', ?, 'pending', 0, ?, ?, 0, ?)`,
          runId,
          now - 2_000,
          now - 62_000,
          lane,
          2e9 + i * 1024
        )
      );
      if (c.drift !== undefined) {
        sql.exec(
          `INSERT INTO queue_lane (lane, executing, head, rhead) VALUES (?, 0, NULL, NULL)
             ON CONFLICT(lane) DO UPDATE SET executing = 0`,
          laneKey(c.drift ?? undefined)
        );
        set("lane_check_at", "0");
      }
    });
    // An instance that comes up reads the check's time from storage.
    if (c.drift !== undefined) {
      await reset(stub);
      // A reset invalidates the stub as well.
      stub = ns.get(ns.idFromName(name));
      q = stub as unknown as Stub;
    }
    if (c.paused) await q.pauseQueue!();
    const items = c.items.map((item) => ({ taskId: "simple", payload: "null", ...item }));
    if (c.many) await q.enqueueMany!({ env: e, queue, items, chain: c.chain });
    else await q.enqueue!({ env: e, queue, ...items[0]!, runId: items[0]!.runId as RunId, chain: c.chain });
    const out = await outcome(stub);
    await expectQueueLanesInStep(name, ns);
    return out;
  } finally {
    try {
      // Every case opens two shards; left with their rows, a few hundred of
      // them ran the test process out of SQLite memory late in a full run.
      await runInDurableObject(stub, async (_i, state) => {
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
        await state.storage.sync();
      });
      // The instance outlives its storage, and a dispatch it still had going
      // went on once chaos was off: it started runs for real, whose finish then
      // found the shard empty and was retried, a few minutes apart, forever,
      // into every later file. Reset it while chaos still fails every start.
      await reset(stub);
    } finally {
      // Disarmed even when the cleanup above throws, so a failed case cannot
      // leave starts failing, or the decision off, for its environment.
      setDirectStartOff(e, false);
      setChaosInjector(e, undefined);
    }
  }
}

describe("the enqueue decision", () => {
  it("starts exactly the runs the dispatch would have, with the same tokens spent", { timeout: 300_000 }, async () => {
    const seen = { cases: 0, started: 0, waited: 0, startedTogether: 0, late: 0, drift: 0 };
    for (let seed = 1; seed <= 120; seed++) {
      const c = randomCase(seed);
      const direct = await play(c, `decide-a${seed}`, false);
      const before = await play(c, `decide-b${seed}`, true);
      expect(direct, `seed ${seed}: ${JSON.stringify(c)}`).toEqual(before);
      const fresh = c.items.map((i) => direct.items[i.runId]);
      if (fresh.every((s) => s === "executing")) {
        seen.started++;
        if (c.many) seen.startedTogether++;
      } else seen.waited++;
      if (c.late.length > 0) seen.late++;
      if (c.drift !== undefined) seen.drift++;
      seen.cases++;
    }
    console.log(`enqueue decision cases: ${JSON.stringify(seen)}`);
    // The cases reached both answers, for one item and for several.
    expect(seen.cases).toBe(120);
    expect(seen.started).toBeGreaterThan(20);
    expect(seen.startedTogether).toBeGreaterThan(5);
    expect(seen.waited).toBeGreaterThan(20);
  });
});
