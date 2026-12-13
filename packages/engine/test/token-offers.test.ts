/**
 * How a token object's offers end, and who a held completion is for.
 *
 * Each finding here was a real failure of the delivery code:
 *
 * - A run took a completion, and the token object reset (or lost the reply)
 *   before it recorded that. The offer went out again, the run answered that
 *   it was not waiting, and the completion was held as well, so the next run
 *   to park on the id resumed with it at once.
 * - A held completion whose taker had been wiped made every later completion
 *   throw, because the hand-back to the taker threw.
 * - A waiter row for a wiped run kept the delivery open for about sixteen
 *   minutes: a second completion was refused, and a run waiting on the id
 *   twice was handed the first result twice after a reset.
 * - A waiter whose offers failed ten times was dropped, and missed a
 *   completion its caller had been told was accepted.
 * - A duplicate completion on an id that had been used was held and handed to
 *   the next unrelated run that parked there.
 * - That held duplicate then refused the next completion on the id, and the
 *   run it was for, created before it but not yet parked, waited forever.
 *
 * Wiped runs here are real: `destroy()` is what retention does to a run.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { passHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  destroy(): Promise<unknown>;
  completeWaitpoint(tokenId: string, resultJson: string, opts?: { delivery?: string }): Promise<boolean | string>;
}

interface RunOfferApi {
  completeWaitpoint(tokenId: string, resultJson: string, opts?: { delivery?: string }): Promise<boolean | string>;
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
  testEnv = `tokoffer${++uniq}`;
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
});
afterEach(() => setChaosInjector(testEnv, undefined));

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const tokenObj = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
const tokenDO = (key: string) => tokenObj(key) as unknown as DurableObjectStub;

const start = (runId: RunId, key: string, taskId = "gate-echo") =>
  runStub(runId).start({ env: testEnv, runId, taskId, payload: superjson.stringify({ token: key }) });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  tokenObj(key).completeTokenById({ env: testEnv, key, resultJson: superjson.stringify(payload) });

const output = (s: RunSnapshot) => (s.output === undefined ? undefined : superjson.parse(s.output));
const settled = (s: RunSnapshot) => s.status !== "waiting" && s.status !== "running";

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const sql = <T>(key: string, fn: (s: SqlStorage) => T): Promise<T> =>
  runInDurableObject(tokenDO(key), async (_i, state) => fn(state.storage.sql));

const waiterRows = (key: string) =>
  sql(key, (s) =>
    s
      .exec(`SELECT key FROM _rm_meta WHERE key >= 'token_waiter:' AND key < 'token_waiter;' ORDER BY key`)
      .toArray()
      .map((r) => String(r.key).slice("token_waiter:".length))
  );
// The delivery in progress is on the state row, `token_used`, which holds
// `1` when there is none.
const delivering = (key: string) =>
  sql(key, (s) => s.exec(`SELECT 1 FROM _rm_meta WHERE key = 'token_used' AND value <> '1'`).toArray().length > 0);
// Completions the token object keeps for a run that registers later.
const heldCount = (key: string) =>
  sql(key, (s) => s.exec(`SELECT key FROM _rm_meta WHERE key >= 'token_kept:' AND key < 'token_kept;'`).toArray().length);

/** Make every owed row's retry due now, as its ladder would in time. */
const owedDueNow = (key: string) =>
  sql(key, (s) =>
    s.exec(
      `UPDATE _rm_meta SET value = json_set(value, '$.due', 0)
        WHERE key >= 'token_waiter:' AND key < 'token_waiter;' AND value LIKE '%"owe"%'`
    )
  );

async function abort(key: string): Promise<void> {
  await runInDurableObject(tokenDO(key), async (_i, state) => {
    state.abort("reset");
  }).catch(() => undefined);
}

describe("an offer the run took", () => {
  it("is not held as well when the token object resets during the run's resumed pass", async () => {
    const key = "taken-reset";
    const a = "run_taken-reset" as RunId;
    let reached!: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    passHold.holdPass = 2;
    passHold.reached = () => reached();
    passHold.release = new Promise<void>((r) => (open = r));

    expect((await start(a, key, "gate-hold")).status).toBe("waiting");
    const call = complete(key, { note: "one" }).then(
      (v) => v,
      () => "failed"
    );
    // The run took the completion and its resumed pass is inside the body.
    await atHold;
    await abort(key);
    await call;
    open();
    expect((await waitFor(() => runStub(a).getState(), settled)).status).toBe("completed");
    // Whatever the token object makes of it after the reset, it must not end
    // holding the completion the run consumed.
    await runDurableObjectAlarm(tokenDO(key));
    await waitFor(() => delivering(key), (d) => !d);
    expect(await heldCount(key)).toBe(0);
    const next = await start("run_taken-reset-next" as RunId, key);
    expect(next.status).toBe("waiting");
  });

  it("is not held as well when the offer's reply is lost", async () => {
    const key = "taken-lost";
    const a = "run_taken-lost" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, a)],
      modes: ["after"],
      maxFaults: 1,
    });
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(chaosFaults(testEnv)).toHaveLength(1);
    const done = await waitFor(() => runStub(a).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "one" } });
    // The offer is made again and answered: the run already took it.
    await waitFor(
      async () => (await heldCount(key)) + (await waiterRows(key)).length + ((await delivering(key)) ? 1 : 0),
      (n) => n === 0
    );
    const next = await start("run_taken-lost-next" as RunId, key);
    expect(next.status).toBe("waiting");
  });
});

describe("an offer made again", () => {
  it("wakes a run whose first offer committed and whose alarm was lost", async () => {
    const key = "again-no-alarm";
    const a = "run_again-no-alarm" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    const result = superjson.stringify({ note: "one" });
    // The run took the first offer, and the alarm that runs its pass is gone.
    await runInDurableObject(runStub(a) as unknown as DurableObjectStub, async (instance, state) => {
      const run = instance as unknown as RunOfferApi;
      expect(typeof (await run.completeWaitpoint(key, result, { delivery: "d1" }))).toBe("string");
      await state.storage.deleteAlarm();
    });
    expect((await runStub(a).getState()).status).toBe("waiting");

    // The token object never heard, and offers it again.
    expect(typeof (await runStub(a).completeWaitpoint(key, result, { delivery: "d1" }))).toBe("string");
    const done = await waitFor(() => runStub(a).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "one" } });
  });
});

describe("a wiped run", () => {
  it("that took a held completion does not make later completions throw", async () => {
    const key = "wiped-taker";
    const a = "run_wiped-taker" as RunId;
    const b = "run_wiped-taker-b" as RunId;
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(output(await start(a, key))).toEqual({ token: key, decision: { note: "one" } });
    expect((await start(b, key)).status).toBe("waiting");
    await runStub(a).destroy();

    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(b).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "two" } });
  });

  it("with a waiter row does not keep the delivery open", async () => {
    const key = "wiped-waiter";
    const a = "run_wiped-waiter-a" as RunId;
    const b = "run_wiped-waiter-b" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    expect((await start(b, key)).status).toBe("waiting");
    await runStub(a).destroy();

    expect(await complete(key, { note: "one" })).toBe(true);
    const done = await waitFor(() => runStub(b).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "one" } });
    await waitFor(() => delivering(key), (d) => !d, 3_000);
    expect(await waiterRows(key)).toEqual([]);
  });

  it("with a waiter row does not hand a run waiting twice the same result twice", async () => {
    const key = "wiped-twice";
    const a = "run_wiped-twice-a" as RunId;
    const c = "run_wiped-twice-c" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    await runStub(a).destroy();
    expect((await start(c, key, "gate-twice")).status).toBe("waiting");

    expect(await complete(key, { note: "one" })).toBe(true);
    // The first wait took it and the run is parked on the second.
    await waitFor(
      () => runStub(c).getState(),
      (s) => s.steps.filter((st) => st.kind === "token").map((st) => st.status).join() === "completed,pending"
    );
    await waitFor(() => waiterRows(key), (rows) => rows.includes(c));
    await abort(key);
    await runDurableObjectAlarm(tokenDO(key));

    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(c).getState(), settled);
    expect(output(done)).toEqual([{ note: "one" }, { note: "two" }]);
  });
});

describe("an offer that keeps failing", () => {
  it("is never given up on", async () => {
    const key = "keeps-failing";
    const a = "run_keeps-failing" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, a)],
      modes: ["before"],
      maxFaults: 12,
    });
    expect(await complete(key, { note: "eventually" })).toBe(true);
    // Each alarm is a retry, the row made due at once rather than on its ladder.
    for (let i = 0; i < 20 && chaosFaults(testEnv).length < 12; i++) {
      await owedDueNow(key);
      await runDurableObjectAlarm(tokenDO(key));
    }
    expect(chaosFaults(testEnv)).toHaveLength(12);
    await owedDueNow(key);
    await runDurableObjectAlarm(tokenDO(key));
    const done = await waitFor(() => runStub(a).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "eventually" } });
  });
});

describe("an owed offer's retry", () => {
  it("is not put off by later completions on the id", async () => {
    const key = "owed-busy";
    const a = "run_owed-busy" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, a)],
      modes: ["before"],
      maxFaults: 1,
    });
    expect(await complete(key, { note: "one" })).toBe(true);
    const due = () => runInDurableObject(tokenDO(key), (_i, state) => state.storage.getAlarm());
    const first = await due();
    expect(first).not.toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    await complete(key, { note: "two" });
    expect(await due()).toBe(first);
  });

  it("is not made before its own backoff when the alarm fires early", async () => {
    const key = "owed-early";
    const a = "run_owed-early" as RunId;
    // The run is never reached: every offer to it fails as a reset.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, a)],
      modes: ["before"],
      maxFaults: 100,
    });
    await tokenObj(key).registerToken({ env: testEnv, key, runId: a, waitKey: "k" });
    expect(await complete(key, { note: "one" })).toBe(true);
    const offers = () => chaosFaults(testEnv).length;
    // The row has climbed its ladder: its next retry is an hour out.
    await sql(key, (s) =>
      s.exec(
        `UPDATE _rm_meta SET value = json_set(value, '$.due', ?)
          WHERE key >= 'token_waiter:' AND key < 'token_waiter;' AND value LIKE '%"owe"%'`,
        Date.now() + 3_600_000
      )
    );
    const before = offers();
    // An alarm that fires now (another completion's backstop, say) is early
    // for the row.
    await runInDurableObject(tokenDO(key), (_i, state) => state.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(tokenDO(key))).toBe(true);
    expect(offers()).toBe(before);
    // Once its time has come, it is retried.
    await owedDueNow(key);
    expect(await runDurableObjectAlarm(tokenDO(key))).toBe(true);
    expect(offers()).toBe(before + 1);
  });

  it("offers the oldest owed rows first", { timeout: 60_000 }, async () => {
    const key = "owed-order";
    // One object to hold the rows. Offers to runs that were never created
    // are answered "no such run", and their rows go.
    await tokenObj(key).registerToken({ env: testEnv, key, runId: "run_owed-order-seed" as RunId, waitKey: "k" });
    const rows = 401;
    await sql(key, (s) => {
      s.exec(`DELETE FROM _rm_meta WHERE key LIKE 'token_waiter:%'`);
      s.exec(`INSERT INTO _rm_meta (key, value) VALUES ('token_owed:d1', ?)`, superjson.stringify({ note: "one" }));
      // Key order puts the oldest owed row last.
      for (let i = 0; i < rows; i++) {
        s.exec(
          `INSERT INTO _rm_meta (key, value) VALUES (?, ?)`,
          `token_waiter:run_owed-order-${String(i).padStart(3, "0")}`,
          JSON.stringify({ w: "k", owe: "d1", since: rows - i })
        );
      }
    });
    await runInDurableObject(tokenDO(key), (_i, state) => state.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(tokenDO(key))).toBe(true);
    // The newest is the one left for the next retry.
    expect(await waiterRows(key)).toEqual(["run_owed-order-000"]);
  });
});

describe("a held completion on an id that has been used", () => {
  it("is not handed to a run created after it", async () => {
    const key = "dup-webhook";
    const a = "run_dup-a" as RunId;
    const b = "run_dup-b" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(output(await waitFor(() => runStub(a).getState(), settled))).toEqual({
      token: key,
      decision: { note: "one" },
    });
    // The caller's webhook fires again with the same body.
    expect(await complete(key, { note: "one" })).toBe(true);

    // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    // A run created after it waits for its own.
    expect((await start(b, key)).status).toBe("waiting");
    // And the held one does not stand in the way of that.
    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(b).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "two" } });
  });

  it("gives way to the next completion before the next run parks", async () => {
    const key = "dup-then-early";
    const a = "run_dup-early-a" as RunId;
    const b = "run_dup-early-b" as RunId;
    expect((await start(a, key)).status).toBe("waiting");
    expect(await complete(key, { note: "one" })).toBe(true);
    await waitFor(() => runStub(a).getState(), settled);
    // The caller's webhook fires again, and the duplicate is held.
    expect(await complete(key, { note: "one" })).toBe(true);

    // The next run exists, and its own completion arrives before it parks.
    // Both steps are further apart than the allowance for clocks that
    // disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    const createdAt = Date.now();
    await new Promise((r) => setTimeout(r, 150));
    expect(await complete(key, { note: "two" })).toBe(true);
    const taken = await tokenObj(key).registerToken({ env: testEnv, key, runId: b, waitKey: "k", createdAt });
    expect(taken).toEqual({ buffered: superjson.stringify({ note: "two" }) });
  });

  it("counts an object written by the published code as used", async () => {
    const key = "legacy-used";
    const ghost = "run_legacy-ghost" as RunId;
    // What the published code left: one `token_run`, nothing else.
    await tokenObj(key).registerToken({ env: testEnv, key, runId: ghost, waitKey: "k" });
    await sql(key, (s) => {
      s.exec(`DELETE FROM _rm_meta WHERE key LIKE 'token_%'`);
      s.exec(`INSERT INTO _rm_meta (key, value) VALUES ('token_run', ?)`, ghost);
    });
    expect(await complete(key, { note: "one" })).toBe(true);
    // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    const next = "run_legacy-next" as RunId;
    expect((await start(next, key)).status).toBe("waiting");
    await waitFor(() => delivering(key), (d) => !d, 3_000);
    expect((await runStub(next).getState()).status).toBe("waiting");
  });
});
