/**
 * Delivering one completion to many waiters.
 *
 * The token object used to offer a completion to every registered run in one
 * `Promise.allSettled`, inside the completing call: thousands of waiters were
 * thousands of calls in one invocation, past the 1,000 a Free invocation may
 * make, and a reset in the middle lost the completion for every run not yet
 * reached, unless the caller retried. An offer that threw was thrown to the
 * caller, and the run it failed for was offered nothing more.
 *
 * Now the completion is recorded as being delivered before the first offer,
 * the first wave goes out in the call, and the alarm makes the rest in bounded
 * waves. These tests reset the object mid-delivery with nobody retrying, fail
 * one run's offers, register a run while a delivery is out, and check that a
 * run whose wait ends without the token removes the row it left there.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  hashStepId,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  advanceClock(ms: number): Promise<void>;
}

interface TokenStub {
  registerToken(args: {
    env: string;
    key: string;
    runId: RunId;
    waitKey?: string;
    createdAt?: number;
  }): Promise<{ buffered?: string }>;
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `tokdeliver${++uniq}`;
});
afterEach(() => setChaosInjector(testEnv, undefined));

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const tokenObj = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
const tokenDO = (key: string) => tokenObj(key) as unknown as DurableObjectStub;

const start = (runId: RunId, key: string, taskId = "gate-echo", extra: object = {}) =>
  runStub(runId).start({
    env: testEnv,
    runId,
    taskId,
    payload: superjson.stringify({ token: key, ...extra }),
  });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  tokenObj(key).completeTokenById({ env: testEnv, key, resultJson: superjson.stringify(payload) });

/**
 * Register a run created at `createdAt` (by default before anything in the
 * test), as a replay whose registration lands late does: on an id runs have
 * used, a held completion goes only to a run created before it arrived.
 */
const registerEarly = (key: string, runId: string, createdAt = 0) =>
  tokenObj(key).registerToken({ env: testEnv, key, runId: runId as RunId, waitKey: "k", createdAt });

const output = (s: RunSnapshot) => (s.output === undefined ? undefined : superjson.parse(s.output));
const settled = (s: RunSnapshot) => s.status !== "waiting" && s.status !== "running";

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The run ids with a waiter row on `key`'s token object. */
const waiterRows = (key: string): Promise<string[]> =>
  runInDurableObject(tokenDO(key), async (_i, state) =>
    state.storage.sql
      .exec(`SELECT key FROM _rm_meta WHERE key >= 'token_waiter:' AND key < 'token_waiter;' ORDER BY key`)
      .toArray()
      .map((r) => String(r.key).slice("token_waiter:".length))
  );

/**
 * Add `n` waiter rows for runs that do not exist, sorting before the real
 * ones, and answer every offer to them with nothing (chaos `unreached`), after
 * `delayMs` when given, so a delivery has more than one wave without that many
 * run objects.
 */
async function seedFakes(key: string, n: number, delayMs?: number): Promise<string[]> {
  const ids = Array.from({ length: n }, (_, i) => `run_a${String(i).padStart(4, "0")}`);
  // A registration adopts the object; the rest are written as rows.
  await tokenObj(key).registerToken({ env: testEnv, key, runId: ids[0] as RunId, waitKey: "k" });
  await runInDurableObject(tokenDO(key), async (_i, state) => {
    for (const [i, id] of ids.entries()) {
      if (i === 0) continue;
      state.storage.sql.exec(
        `INSERT INTO _rm_meta (key, value) VALUES (?, ?)`,
        `token_waiter:${id}`,
        JSON.stringify({ seq: 1000 + i })
      );
    }
  });
  setChaosInjector(testEnv, {
    seed: 1,
    rate: 1,
    methods: ["completeWaitpoint"],
    targets: ids.map((id) => runDOName(testEnv, id as RunId)),
    modes: ["unreached"],
    delayMs,
  });
  return ids;
}

/**
 * Whether a delivery is in progress on `key`'s token object: its state row,
 * `token_used`, holds one, and `1` when there is none.
 */
const delivering = (key: string): Promise<boolean> =>
  runInDurableObject(tokenDO(key), async (_i, state) =>
    state.storage.sql.exec(`SELECT 1 FROM _rm_meta WHERE key = 'token_used' AND value <> '1'`).toArray().length > 0
  );

async function abort(key: string): Promise<void> {
  await runInDurableObject(tokenDO(key), async (_i, state) => {
    state.abort("reset mid-delivery");
  }).catch(() => undefined);
}

describe("a delivery larger than one wave", () => {
  it("reaches every waiter when the object resets after the first wave and nobody retries", async () => {
    const key = "wide-reset";
    const real = ["run_z1", "run_z2", "run_z3"] as RunId[];
    for (const id of real) expect((await start(id, key)).status).toBe("waiting");
    await seedFakes(key, 120);

    // The first wave (50 of the fakes) goes out in the call; the real runs
    // sort last, so none of them is reached before the reset.
    expect(await complete(key, { note: "go" })).toBe(true);
    await abort(key);

    for (const id of real) {
      const done = await waitFor(() => runStub(id).getState(), settled);
      expect(done.status, id).toBe("completed");
      expect(output(done), id).toEqual({ token: key, decision: { note: "go" } });
    }
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });

  it("carries on from the alarm when the call itself is cut off mid-wave", async () => {
    const key = "wide-cut";
    const real = ["run_z1", "run_z2"] as RunId[];
    for (const id of real) expect((await start(id, key)).status).toBe("waiting");
    // Every offer to a fake is held back, so the first wave is still out
    // when the object resets: the caller sees a failure, and here it does
    // not retry.
    await seedFakes(key, 60, 1_500);
    const call = complete(key, { note: "cut" }).then(
      () => "answered",
      () => "failed"
    );
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n >= 50, 5_000);
    await new Promise((r) => setTimeout(r, 100));
    await abort(key);
    expect(await call).toBe("failed");

    for (const id of real) {
      const done = await waitFor(() => runStub(id).getState(), settled);
      expect(done.status, id).toBe("completed");
      expect(output(done), id).toEqual({ token: key, decision: { note: "cut" } });
    }
  });

  it("holds a completion nobody took when the object resets mid-delivery and nobody retries", async () => {
    const key = "wide-held";
    // Every registered run is gone, and the offers to them are slow.
    await seedFakes(key, 60, 1_500);
    const call = complete(key, { note: "keep me" }).then(
      () => "answered",
      () => "failed"
    );
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n >= 50, 5_000);
    await abort(key);
    expect(await call).toBe("failed");
    // The completion still ends held, for a run created before it.
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
    await waitFor(() => delivering(key), (out) => !out);
    expect(await registerEarly(key, "run_next-held")).toEqual({
      buffered: superjson.stringify({ note: "keep me" }),
    });
  });

  it("hands the completion to a run that registers while the delivery is out", async () => {
    const key = "wide-late";
    await seedFakes(key, 120, 300);
    expect(await complete(key, { note: "late" })).toBe(true);
    // The first wave is done and the alarm's is out. A run that parks now
    // sorts first, behind the cursor.
    expect(await delivering(key)).toBe(true);
    const late = "run_0late" as RunId;
    expect((await start(late, key)).status).toBe("waiting");
    expect(await delivering(key)).toBe(true);
    const done = await waitFor(() => runStub(late).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "late" } });
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });

  it("refuses a different completion while one is being delivered, and takes its own retry", async () => {
    const key = "wide-second";
    await seedFakes(key, 120, 300);
    expect(await complete(key, { note: "first" })).toBe(true);
    expect(await delivering(key)).toBe(true);
    expect(await complete(key, { note: "second" })).toBe(false);
    expect(await complete(key, { note: "first" })).toBe(true);
    expect(await delivering(key)).toBe(true);
    // Nobody took it, so it ends held.
    await waitFor(() => delivering(key), (out) => !out);
    expect(await registerEarly(key, "run_next")).toEqual({ buffered: superjson.stringify({ note: "first" }) });
  });
});

describe("the token object's state row", () => {
  it("finishes a delivery an engine before this one began in two rows", async () => {
    const key = "legacy-rows";
    const runId = "run_legacy1" as RunId;
    expect((await start(runId, key)).status).toBe("waiting");
    // What that engine left when it was cut off before its first offer: the
    // delivery and its result in rows of their own, and the id marked used.
    await runInDurableObject(tokenDO(key), async (_i, state) => {
      const sql = state.storage.sql;
      const put = (k: string, v: string) =>
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, v);
      put("token_delivery", JSON.stringify({ id: "legacy-delivery", at: Date.now(), cursor: "token_waiter:", accepted: false }));
      put("token_delivery_result", superjson.stringify({ note: "old" }));
      put("token_used", "1");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await delivering(key)).toBe(false);
    expect(await runDurableObjectAlarm(tokenDO(key))).toBe(true);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "old" } });
    const rows = await runInDurableObject(tokenDO(key), async (_i, state) =>
      state.storage.sql
        .exec(`SELECT key, value FROM _rm_meta WHERE key LIKE 'token_%' ORDER BY key`)
        .toArray()
        .map((r) => [r.key, r.value])
    );
    expect(rows).toEqual([["token_used", "1"]]);
  });

  it("keeps the id used once its only waiter row goes without a delivery", async () => {
    const key = "used-after-unregister";
    const token = tokenObj(key) as unknown as TokenStub & {
      unregisterToken(a: { env: string; key: string; runId: RunId; waitKey: string }): Promise<void>;
    };
    // A run registers and its wait ends without the token: no row of it is left.
    await token.registerToken({ env: testEnv, key, runId: "run_first" as RunId, waitKey: "k" });
    await token.unregisterToken({ env: testEnv, key, runId: "run_first" as RunId, waitKey: "k" });
    expect(await waiterRows(key)).toEqual([]);
    // A completion nobody waits for is kept. A run created after it arrived
    // does not take it on an id a run has used.
    expect(await complete(key, { note: "for someone else" })).toBe(true);
    expect(
      await token.registerToken({ env: testEnv, key, runId: "run_later" as RunId, waitKey: "k", createdAt: Date.now() + 60_000 })
    ).toEqual({});
  });
});

describe("an offer that fails", () => {
  it("is made again from the alarm, and the run resumes", async () => {
    const key = "flaky-run";
    const ok = "run_ok" as RunId;
    const flaky = "run_flaky" as RunId;
    expect((await start(ok, key)).status).toBe("waiting");
    expect((await start(flaky, key)).status).toBe("waiting");
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, flaky)],
      modes: ["before"],
      maxFaults: 2,
    });

    expect(await complete(key, { note: "eventually" })).toBe(true);
    for (const id of [ok, flaky]) {
      const done = await waitFor(() => runStub(id).getState(), settled);
      expect(done.status, id).toBe("completed");
      expect(output(done), id).toEqual({ token: key, decision: { note: "eventually" } });
    }
    expect(chaosFaults(testEnv)).toHaveLength(2);
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });
});

describe("a wait that ends without the token", () => {
  it("removes the waiter row when the wait times out", async () => {
    const key = "timed-out";
    const runId = "run_timeout" as RunId;
    expect((await start(runId, key, "gate-timeout", { timeout: "1h" })).status).toBe("waiting");
    expect(await waiterRows(key)).toEqual([runId]);
    await runStub(runId).advanceClock(2 * 3_600_000);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toBe("timed-out");
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });

  it("removes the waiter row when the run is canceled", async () => {
    const key = "canceled-wait";
    const runId = "run_canceled" as RunId;
    expect((await start(runId, key)).status).toBe("waiting");
    expect(await waiterRows(key)).toEqual([runId]);
    await runStub(runId).cancel();
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
    // Nobody waits now, so a completion is held, for a run created before it.
    expect(await complete(key, { note: "held" })).toBe(true);
    expect(await registerEarly(key, "run_after-cancel")).toEqual({ buffered: superjson.stringify({ note: "held" }) });
  });

  it("keeps the row of a later wait on the same token", async () => {
    const key = "twice";
    const runId = "run_twice" as RunId;
    expect((await start(runId, key, "gate-twice")).status).toBe("waiting");
    expect(await complete(key, { note: "one" })).toBe(true);
    // The first wait completed and the run parked on the second.
    await waitFor(() => waiterRows(key), (rows) => rows.length === 1);
    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toEqual([{ note: "one" }, { note: "two" }]);
  });
});

describe("a kept completion", () => {
  it("leaves from the alarm once it expires", async () => {
    const key = "held-expiry";
    expect(await complete(key, { note: "nobody" })).toBe(true);
    const held = () =>
      runInDurableObject(tokenDO(key), async (_i, state) =>
        state.storage.sql
          .exec(`SELECT key FROM _rm_meta WHERE key >= 'token_kept:' AND key < 'token_kept;'`)
          .toArray().length
      );
    expect(await held()).toBe(1);
    // Its alarm is set for the expiry, 30 days out. Age the row past it.
    expect(
      await runInDurableObject(tokenDO(key), async (_i, state) => {
        state.storage.sql.exec(
          `UPDATE _rm_meta SET value = '{"at":1}' || substr(value, instr(value, char(10)))
            WHERE key >= 'token_kept:' AND key < 'token_kept;'`
        );
        return state.storage.getAlarm();
      })
    ).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    await runDurableObjectAlarm(tokenDO(key));
    expect(await held()).toBe(0);
  });
});

describe("the waits a run keeps on its record", () => {
  // `regs` holds the run's open waits on directory tokens, which is where a
  // status write looks for rows to undo on the token objects.
  const regsOf = (runId: RunId) =>
    runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => readRun(state)?.regs);
  /** The memo key of the `n`-th wait on token `key`. */
  const waitKey = (key: string, n = 0) => `${hashStepId(`$token:${key}`)}#${n}`;

  it("holds a parked wait, and drops it once the token completed it", async () => {
    const key = "regs-done";
    const runId = "run_regsdone" as RunId;
    expect((await start(runId, key)).status).toBe("waiting");
    expect(await regsOf(runId)).toEqual({ [waitKey(key)]: key });
    expect(await complete(key, { note: "ok" })).toBe(true);
    expect((await waitFor(() => runStub(runId).getState(), settled)).status).toBe("completed");
    expect(await regsOf(runId)).toBeUndefined();
  });

  it("holds only the open wait on a token awaited twice", async () => {
    const key = "regs-twice";
    const runId = "run_regstwice" as RunId;
    expect((await start(runId, key, "gate-twice")).status).toBe("waiting");
    expect(await regsOf(runId)).toEqual({ [waitKey(key, 0)]: key });
    expect(await complete(key, { note: "first" })).toBe(true);
    // The run parks again, on the second wait; the first has ended.
    expect(await waitFor(() => regsOf(runId), (r) => r?.[waitKey(key, 1)] !== undefined)).toEqual({ [waitKey(key, 1)]: key });
  });

  it("drops a wait that timed out, and its row on the token object", async () => {
    const key = "regs-timeout";
    const runId = "run_regstimeout" as RunId;
    expect((await start(runId, key, "gate-timeout", { timeout: "1h" })).status).toBe("waiting");
    expect(await regsOf(runId)).toEqual({ [waitKey(key)]: key });
    await runStub(runId).advanceClock(2 * 3_600_000);
    expect(output(await waitFor(() => runStub(runId).getState(), settled))).toBe("timed-out");
    expect(await regsOf(runId)).toBeUndefined();
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });

  it("drops the open wait of a run canceled, and its row on the token object", async () => {
    const key = "regs-cancel";
    const runId = "run_regscancel" as RunId;
    expect((await start(runId, key)).status).toBe("waiting");
    expect(await waiterRows(key)).toEqual([runId]);
    await runStub(runId).cancel();
    expect(await regsOf(runId)).toBeUndefined();
    await waitFor(() => waiterRows(key), (rows) => rows.length === 0);
  });

  it("holds the wait once across a park again after a registration that was lost", async () => {
    const key = "regs-lost";
    const runId = "run_regslost" as RunId;
    // Every try of the first registration fails; the run parks, and comes
    // back to register again.
    setChaosInjector(testEnv, { seed: 1, rate: 1, roles: ["token"], methods: ["registerToken"], modes: ["before"], maxFaults: 3 });
    expect((await start(runId, key)).status).toBe("waiting");
    expect(chaosFaults(testEnv)).toHaveLength(3);
    expect(await regsOf(runId)).toEqual({ [waitKey(key)]: key });
    // The token object holds nothing until a registration lands.
    await waitFor(() => waiterRows(key).catch(() => []), (rows) => rows.length === 1);
    expect(await regsOf(runId)).toEqual({ [waitKey(key)]: key });
    expect(await complete(key, { note: "after" })).toBe(true);
    expect((await waitFor(() => runStub(runId).getState(), settled)).status).toBe("completed");
    expect(await regsOf(runId)).toBeUndefined();
  });
});
