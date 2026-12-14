/**
 * What delivering one completion to N registered waiters costs the token
 * object: run calls per invocation, rows read and written, wall time, and
 * whether it finishes. The waiters are rows only, and every offer is answered
 * by the chaos `unreached` mode without reaching a run, so 10,000 of them cost
 * no run objects. Every offer is answered with nothing, so the completion ends
 * up held, which is the most work the delivery can do per waiter.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";
import { chaosMethodCounts, runDOName, setChaosInjector, tokenDOName, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface TokenStub {
  registerToken(args: { env: string; key: string; runId: RunId; waitKey: string }): Promise<{ buffered?: string }>;
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
afterEach(() => setChaosInjector(testEnv, undefined));

const tokenStub = (key: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(tokenDOName(testEnv, key))) as unknown as TokenStub;

type Cost = { calls: number; read: number; written: number; ms: number };

/** Wrap the object's `sql.exec` so every cursor's row counts can be summed. */
async function watch(stub: DurableObjectStub, fn: () => Promise<unknown>): Promise<Omit<Cost, "calls">> {
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql as any;
    if (!sql.__orig) {
      sql.__orig = sql.exec;
      sql.exec = function (...args: unknown[]) {
        const cursor = sql.__orig.apply(sql, args);
        sql.__cursors.push(cursor);
        return cursor;
      };
    }
    sql.__cursors = [];
  });
  const t0 = Date.now();
  await fn();
  const ms = Date.now() - t0;
  return runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql as any;
    let read = 0;
    let written = 0;
    for (const c of sql.__cursors) {
      read += c.rowsRead;
      written += c.rowsWritten;
    }
    sql.__cursors = [];
    return { read, written, ms };
  });
}

const offers = () => chaosMethodCounts(testEnv)["run.completeWaitpoint"] ?? 0;

async function waitersLeft(stub: DurableObjectStub): Promise<number> {
  return runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    return Number(
      exec
        .call(sql, `SELECT COUNT(*) AS n FROM _rm_meta WHERE key >= 'token_waiter:' AND key < 'token_waiter;'`)
        .toArray()[0].n
    );
  });
}

async function held(stub: DurableObjectStub): Promise<boolean> {
  return runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    return (
      exec.call(sql, `SELECT 1 FROM _rm_meta WHERE key >= 'token_kept:' AND key < 'token_kept;'`).toArray().length > 0
    );
  });
}

async function measure(n: number): Promise<{ call: Cost; alarms: Cost[]; finished: boolean; answer: boolean }> {
  testEnv = `tokmeasure${++uniq}`;
  const key = `fan-${n}`;
  const token = tokenStub(key);
  const stub = token as unknown as DurableObjectStub;
  // Adopt the object with one real registration, then add the rest as rows.
  await token.registerToken({ env: testEnv, key, runId: "run_w000000" as RunId, waitKey: "k" });
  await runInDurableObject(stub, async (_i, state) => {
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      for (let i = 1; i < n; i++) {
        sql.exec(
          `INSERT INTO _rm_meta (key, value) VALUES (?, ?)`,
          `token_waiter:run_w${String(i).padStart(6, "0")}`,
          JSON.stringify({ seq: i + 1, w: "k" })
        );
      }
      sql.exec(`INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('token_waiter_seq', ?)`, String(n));
      if (n === 0) sql.exec(`DELETE FROM _rm_meta WHERE key = 'token_waiter:run_w000000'`);
    });
  });
  expect(await waitersLeft(stub)).toBe(n);
  // The harness runs each alarm itself, one invocation at a time, so the
  // object's own alarms are recorded instead of set.
  await runInDurableObject(stub, async (_i, state) => {
    const storage = state.storage as any;
    storage.__alarm = null;
    storage.setAlarm = async (at: number) => {
      storage.__alarm = at;
    };
    storage.deleteAlarm = async () => {
      storage.__alarm = null;
    };
    storage.getAlarm = async () => storage.__alarm;
  });
  const alarmSet = () =>
    runInDurableObject(stub, async (_i, state) => (state.storage as any).__alarm as number | null);
  setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["completeWaitpoint"], modes: ["unreached"] });

  let answer = false;
  const before = offers();
  const callCost = await watch(stub, async () => {
    answer = await token.completeTokenById({ env: testEnv, key, resultJson: superjson.stringify({ n }) });
  });
  const call: Cost = { calls: offers() - before, ...callCost };
  const alarms: Cost[] = [];
  for (let i = 0; i < 200 && ((await waitersLeft(stub)) > 0 || !(await held(stub))); i++) {
    if ((await alarmSet()) === null) break;
    const start = offers();
    const cost = await watch(stub, () =>
      runInDurableObject(stub, async (instance, state) => {
        (state.storage as any).__alarm = null;
        await (instance as any).alarm();
      })
    );
    alarms.push({ calls: offers() - start, ...cost });
  }
  const finished = (await waitersLeft(stub)) === 0 && (await held(stub));
  return { call, alarms, finished, answer };
}

describe("delivery cost by number of waiters", () => {
  for (const n of [0, 1, 100, 2_000, 10_000]) {
    it(`${n} waiters`, { timeout: 300_000 }, async () => {
      const r = await measure(n);
      const alarmCalls = r.alarms.map((a) => a.calls);
      const sum = (f: (c: Cost) => number) => f(r.call) + r.alarms.reduce((s, a) => s + f(a), 0);
      console.log(
        `[measure] waiters=${n} answer=${r.answer} finished=${r.finished} ` +
          `call: offers=${r.call.calls} read=${r.call.read} written=${r.call.written} ms=${r.call.ms} | ` +
          `alarms=${r.alarms.length} maxOffersPerAlarm=${Math.max(0, ...alarmCalls)} | ` +
          `total offers=${sum((c) => c.calls)} read=${sum((c) => c.read)} written=${sum((c) => c.written)} ` +
          `ms=${sum((c) => c.ms)}`
      );
      expect(r.finished).toBe(true);
      expect(sum((c) => c.calls)).toBe(n);
      // No invocation makes more than its share of offers.
      expect(r.call.calls).toBeLessThanOrEqual(50);
      for (const calls of alarmCalls) expect(calls).toBeLessThanOrEqual(400);
    });
  }
});

describe("delivery cost to one run that takes it", () => {
  it("1 waiting run", async () => {
    testEnv = `tokmeasure${++uniq}`;
    const key = "taken-1";
    const token = tokenStub(key);
    const stub = token as unknown as DurableObjectStub;
    const runId = "run_taker" as RunId;
    const run = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(testEnv, runId))) as unknown as {
      start(o: { env: string; runId: RunId; taskId: string; payload: string }): Promise<{ status: string }>;
      getState(): Promise<{ status: string }>;
    };
    expect(
      (await run.start({ env: testEnv, runId, taskId: "gate-echo", payload: superjson.stringify({ token: key }) }))
        .status
    ).toBe("waiting");
    let answer = false;
    const cost = await watch(stub, async () => {
      answer = await token.completeTokenById({ env: testEnv, key, resultJson: superjson.stringify({ n: 1 }) });
    });
    console.log(`[measure] taken waiters=1 answer=${answer} read=${cost.read} written=${cost.written} ms=${cost.ms}`);
    expect(answer).toBe(true);
    expect(await waitersLeft(stub)).toBe(0);
    expect(await held(stub)).toBe(false);
  });
});
