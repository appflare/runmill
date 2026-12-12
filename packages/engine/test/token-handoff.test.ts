/**
 * Handing a buffered token completion to the run that parks on the token.
 *
 * A completion that arrives before any run waits is buffered on the token
 * object, and the run that parks later is handed it in the reply to its
 * registration. That reply can be lost after the call landed. The token object
 * used to remove the buffered row as it answered, so a lost reply lost the
 * completion for good: the run parked without it and every later registration
 * was answered with nothing. A registration that never landed had the
 * opposite problem: the token object never learned of the run, a completion
 * buffered behind it, and nothing made the run register again.
 *
 * The token object now keeps the row after handing it over and remembers
 * which run took it for which wait, so the same wait can be handed it again;
 * and a run whose registration failed comes back on a short backoff to
 * register again.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  runDOName,
  setChaosInjector,
  setLegacyLayout,
  tokenDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  dropAlarm(): Promise<boolean>;
  resume(): Promise<void>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
  registerToken(args: {
    env: string;
    key: string;
    runId: RunId;
    waitKey?: string;
  }): Promise<{ buffered?: string }>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `handoff${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const tokenObj = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

const start = (runId: RunId, taskId: string, key: string): Promise<RunSnapshot> =>
  runStub(runId).start({ env: testEnv, runId, taskId, payload: superjson.stringify({ token: key }) });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  tokenObj(key).completeTokenById({ env: testEnv, key, resultJson: superjson.stringify(payload) });

const register = (key: string, runId: RunId, waitKey?: string) =>
  tokenObj(key).registerToken({ env: testEnv, key, runId, waitKey });

const output = (s: RunSnapshot) => (s.output === undefined ? undefined : superjson.parse(s.output));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    const value = await fn();
    last = value;
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const settled = (s: RunSnapshot) => s.status !== "waiting" && s.status !== "running";

/**
 * The run the token object last registered, read from its storage. An object
 * nothing has reached yet has no tables at all.
 */
const tokenRun = (key: string) =>
  runInDurableObject(tokenObj(key) as unknown as DurableObjectStub, async (_i, state) => {
    const tables = state.storage.sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_rm_meta'`)
      .toArray();
    if (tables.length === 0) return undefined;
    const row = state.storage.sql
      .exec(`SELECT value FROM _rm_meta WHERE key = 'token_run'`)
      .toArray()[0];
    return row === undefined ? undefined : String(row.value);
  });

/** Arm faults on the run's calls to `registerToken` only. */
const breakRegistration = (mode: "before" | "after" | "after-retry", maxFaults: number) =>
  setChaosInjector(testEnv, {
    seed: 1,
    rate: 1,
    methods: ["registerToken"],
    modes: [mode],
    maxFaults,
  });

describe("a buffered completion whose hand-off reply is lost", () => {
  it("still completes the run with it", { timeout: 60_000 }, async () => {
    const key = "lost-reply";
    expect(await complete(key, { note: "first" })).toBe(true);
    // The registration lands, takes the buffered result, and its reply is
    // replaced with an error the run does not retry inside the call.
    breakRegistration("after", 1);
    const runId = "run_lost-reply" as RunId;
    const parked = await start(runId, "gate-echo", key);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual(["registerToken:after"]);
    expect(parked.status).toBe("waiting");

    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "first" } });
  });

  it("hands the same result to a retried registration", { timeout: 60_000 }, async () => {
    const key = "retried-reply";
    expect(await complete(key, { note: "first" })).toBe(true);
    // The call lands, then fails as a reset, so the run's own retry sends the
    // registration a second time.
    breakRegistration("after-retry", 1);
    const runId = "run_retried-reply" as RunId;
    await start(runId, "gate-echo", key);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual([
      "registerToken:after-retry",
    ]);

    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "first" } });
  });

  it("delivers the taken result, not a later completion", { timeout: 60_000 }, async () => {
    const key = "first-wins";
    expect(await complete(key, { note: "first" })).toBe(true);
    breakRegistration("after", 1);
    const runId = "run_first-wins" as RunId;
    expect((await start(runId, "gate-echo", key)).status).toBe("waiting");
    // Hold back the run's own retry, so the second completion is what reaches
    // the run first.
    await runStub(runId).dropAlarm();

    // The second completion is kept for a later run, not handed to this one.
    expect(await complete(key, { note: "second" })).toBe(true);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "first" } });
  });
});

describe("a registration that never lands", () => {
  it("registers again and takes a completion buffered meanwhile", { timeout: 60_000 }, async () => {
    const key = "never-landed";
    // Every attempt of the first pass fails before reaching the token object.
    breakRegistration("before", 3);
    const runId = "run_never-landed" as RunId;
    expect((await start(runId, "gate-echo", key)).status).toBe("waiting");
    expect(chaosFaults(testEnv)).toHaveLength(3);
    // Hold the retry back so the completion is sure to arrive first: the
    // wait has no timeout, so the alarm taken away here is the retry. On a
    // machine slow enough that the retry already ran, the run is registered
    // and the completion reaches it directly, which the end of the test
    // accepts as well.
    const held = await runStub(runId).dropAlarm();
    if (held) {
      // The token object does not know the run, so this completion buffers.
      expect(await tokenRun(key)).toBeUndefined();
    }
    expect(await complete(key, { note: "meanwhile" })).toBe(true);
    // The retry comes due: the wake its alarm would have made.
    if (held) await runStub(runId).resume();

    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "meanwhile" } });
  });
});

describe("who a taken completion belongs to", () => {
  it("is not handed to a second wait of the same run on the same id", { timeout: 60_000 }, async () => {
    const key = "twice";
    expect(await complete(key, { note: "one" })).toBe(true);
    const runId = "run_twice" as RunId;
    const parked = await start(runId, "gate-twice", key);
    // The first wait took the buffered result; the second waits for its own.
    expect(parked.status).toBe("waiting");
    expect(parked.steps.filter((s) => s.kind === "token").map((s) => s.status)).toEqual([
      "completed",
      "pending",
    ]);

    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toEqual([{ note: "one" }, { note: "two" }]);
  });

  it("goes to the wait it was taken for, not a later one", { timeout: 60_000 }, async () => {
    const key = "twice-unregistered";
    expect(await complete(key, { note: "one" })).toBe(true);
    const runId = "run_twice-unregistered" as RunId;
    const parked = await start(runId, "gate-twice", key);
    const [firstWait] = parked.steps.filter((s) => s.kind === "token");
    // Put the token object back where it is when the second wait's
    // registration never landed: it still keeps the first wait's result,
    // marked as taken by it.
    await runInDurableObject(tokenObj(key) as unknown as DurableObjectStub, async (_i, state) => {
      const at = Date.now();
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO _rm_meta (key, value) VALUES (?, ?)`,
        `token_kept:${String(at).padStart(16, "0")}`,
        `${JSON.stringify({ at, by: { runId, waitKey: firstWait!.key } })}\n${superjson.stringify({ note: "one" })}`
      );
    });

    // The first wait already has its result, so this one is the second's.
    expect(await complete(key, { note: "two" })).toBe(true);
    const done = await waitFor(() => runStub(runId).getState(), settled);
    expect(output(done)).toEqual([{ note: "one" }, { note: "two" }]);
  });

  it("is still found where older code held it", async () => {
    // An object an older engine built holds its one completion in
    // `token_result`, and who took it in `token_taken`.
    setLegacyLayout(testEnv, true);
    const key = "held-before";
    const a = "run_held-before-a" as RunId;
    const b = "run_held-before-b" as RunId;
    expect(await register(key, b, "$token:held-before#0")).toEqual({});
    await runInDurableObject(tokenObj(key) as unknown as DurableObjectStub, async (_i, state) => {
      const at = Date.now();
      state.storage.sql.exec(
        `INSERT INTO token_result (key, result, completed_at, expires_at) VALUES (?, ?, ?, ?)`,
        key,
        superjson.stringify({ note: "held" }),
        at,
        at + 86_400_000
      );
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('token_taken', ?)`,
        JSON.stringify({ runId: a, waitKey: "$token:held-before#0" })
      );
    });
    // The run that took it is handed it again; nobody else is.
    expect(await register(key, b, "$token:held-before#1")).toEqual({});
    // Moved over on that call, it has an alarm for its expiry.
    expect(
      await runInDurableObject(tokenObj(key) as unknown as DurableObjectStub, (_i, state) => state.storage.getAlarm())
    ).not.toBeNull();
    expect(await register(key, a, "$token:held-before#0")).toEqual({
      buffered: superjson.stringify({ note: "held" }),
    });
    setLegacyLayout(testEnv, undefined);
  });

  it("is not handed to another run reusing the id", async () => {
    const key = "reused";
    expect(await complete(key, { note: "one" })).toBe(true);
    const a = "run_reused-a" as RunId;
    const b = "run_reused-b" as RunId;

    expect(await register(key, a, "$token:reused#0")).toEqual({
      buffered: superjson.stringify({ note: "one" }),
    });
    // Another run, whatever wait it names, finds the token spent.
    expect(await register(key, b, "$token:reused#0")).toEqual({});
    expect(await register(key, b)).toEqual({});
    // The run that took it can still be handed it: its reply may be the one
    // that was lost.
    expect(await register(key, a, "$token:reused#0")).toEqual({
      buffered: superjson.stringify({ note: "one" }),
    });
    // A different wait of that run is past the one it took the result for.
    expect(await register(key, a, "$token:reused#1")).toEqual({});
    expect(await register(key, a, "$token:reused#0")).toEqual({});
  });

  it("leaves with the first registration of a run that names no wait", async () => {
    const key = "old-shape";
    expect(await complete(key, { note: "one" })).toBe(true);
    const a = "run_old-shape" as RunId;

    expect(await register(key, a)).toEqual({ buffered: superjson.stringify({ note: "one" }) });
    expect(await register(key, a)).toEqual({});
    expect(await register(key, a, "$token:old-shape#0")).toEqual({});
  });
});
