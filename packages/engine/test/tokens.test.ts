/**
 * Token objects hold a completion that arrives before any run parks on the
 * token. The buffered result is single use, the first completion wins, and it
 * expires after the buffer window.
 *
 * The environment's waitpoint directory lists those tokens while they are
 * open. It is written best effort from the two points a token becomes one:
 * a run parking on it, and `wait.createToken` minting it.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseDOName,
  parseDuration,
  runDOName,
  tokenDirDOName,
  tokenDOName,
  WAITPOINT_DIRECTORY_CAP,
  type RunSnapshot,
  type RunId,
  type WaitpointRow,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
  registerToken(args: {
    env: string;
    key: string;
    runId: RunId;
    waitKey?: string;
    createdAt?: number;
  }): Promise<{ buffered?: string }>;
  advanceClock(ms: number): Promise<void>;
}

interface DirectoryStub {
  registerWaitpoint(args: {
    env: string;
    tokenId: string;
    runId?: RunId;
    taskId?: string;
    createdAt: number;
    timeoutAt?: number;
    state?: "outstanding" | "buffered";
  }): Promise<void>;
  unregisterWaitpoint(args: { env: string; tokenId: string }): Promise<void>;
  listWaitpoints(args: { env: string; limit?: number }): Promise<WaitpointRow[]>;
  getWaitpoint(args: { env: string; tokenId: string }): Promise<WaitpointRow | undefined>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `tokens${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;

const tokenDir = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));

const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

const dir = () => stub<DirectoryStub>(tokenDirDOName(testEnv));

const listTokens = (limit?: number) => dir().listWaitpoints({ env: testEnv, limit });

/**
 * Start a run of `gate-echo` directly on its object. Without a queue the whole
 * pass, including a resume from a buffered completion, finishes before `start`
 * resolves.
 */
const startGate = (runId: RunId, key: string): Promise<RunSnapshot> =>
  runStub(runId).start({
    env: testEnv,
    runId,
    taskId: "gate-echo",
    payload: superjson.stringify({ token: key }),
  });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  tokenDir(key).completeTokenById({ env: testEnv, key, resultJson: superjson.stringify(payload) });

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

describe("waitpoint token directory", () => {
  it("buffers a completion that arrives before any run waits", async () => {
    const key = "early-approval";
    expect(await complete(key, { note: "first" })).toBe(true);

    const snap = await startGate("run_run-early", key);
    expect(snap.status).toBe("completed");
    expect(output(snap)).toEqual({ token: key, decision: { note: "first" } });
  });

  it("delivers a buffered completion to one run only", async () => {
    const key = "single-use";
    expect(await complete(key, { note: "only" })).toBe(true);

    const first = await startGate("run_run-consumer", key);
    expect(first.status).toBe("completed");

    // The second run parks: a token carries one result.
    const second = await startGate("run_run-latecomer", key);
    expect(second.status).toBe("waiting");
  });

  it("keeps a second completion that arrives while one is kept, and hands out the oldest", async () => {
    const key = "double-complete";
    expect(await complete(key, { note: "first" })).toBe(true);
    expect(await complete(key, { note: "second" })).toBe(true);

    const snap = await startGate("run_run-first-wins", key);
    expect(output(snap)).toEqual({ token: key, decision: { note: "first" } });
    // The id is used now, and the second arrived before this run was
    // created, so it is not this run's.
    // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    const next = await startGate("run_run-second", key);
    expect(next.status).toBe("waiting");
  });

  it("treats a buffered completion past the buffer window as absent", async () => {
    const key = "stale-approval";
    expect(await complete(key, { note: "stale" })).toBe(true);
    await tokenDir(key).advanceClock(parseDuration("30 days") + 1000);

    const parked = await startGate("run_run-stale", key);
    expect(parked.status).toBe("waiting"); // the expired result did not resume it

    // Registration removed the expired row, so a fresh completion reaches the
    // waiting run instead of buffering behind it.
    expect(await complete(key, { note: "fresh" })).toBe(true);
    expect(output(await waitFor(() => runStub("run_run-stale").getState(), settled))).toEqual({
      token: key,
      decision: { note: "fresh" },
    });
  });

  it("holds a completion of a token a run already consumed for a run created before it", async () => {
    const key = "consumed";
    const parked = await startGate("run_run-consumed", key);
    expect(parked.status).toBe("waiting");

    expect(await complete(key, { note: "one" })).toBe(true);
    // The run keeps the result it resumed with. The second completion may be
    // meant for a run on the id that exists and has not parked yet, such as
    // a replay, so it is held rather than refused.
    const before = Date.now() - 1;
    expect(await complete(key, { note: "two" })).toBe(true);
    expect(output(await waitFor(() => runStub("run_run-consumed").getState(), settled))).toEqual({
      token: key,
      decision: { note: "one" },
    });
    // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    // A run created after it, on an id runs have used, waits for its own.
    expect((await startGate("run_run-consumed-next", key)).status).toBe("waiting");
    // A run created before it takes it when its registration lands.
    expect(
      await tokenDir(key).registerToken({
        env: testEnv,
        key,
        runId: "run_run-consumed-replay" as RunId,
        waitKey: "k",
        createdAt: before,
      })
    ).toEqual({ buffered: superjson.stringify({ note: "two" }) });
  });
});

describe("waitpoint directory names", () => {
  it("keeps the directory out of the token key space", () => {
    // A user may name a token anything, including the words the directory
    // uses, so the two roles must parse apart rather than share a prefix.
    expect(parseDOName(tokenDirDOName("prod"))).toEqual({
      env: "prod",
      role: "tokendir",
      key: "hub",
    });
    expect(parseDOName(tokenDOName("prod", "hub"))).toEqual({
      env: "prod",
      role: "token",
      key: "hub",
    });
    expect(parseDOName(tokenDOName("prod", "directory"))).toEqual({
      env: "prod",
      role: "token",
      key: "directory",
    });
    expect(tokenDOName("prod", "dir:hub")).not.toBe(tokenDirDOName("prod"));
  });
});

describe("waitpoint directory", () => {
  it("lists a token from the moment a run parks on it until it completes", async () => {
    const key = "listed-approval";
    const parked = await startGate("run_run-listed", key);
    expect(parked.status).toBe("waiting");

    const [row] = await listTokens();
    expect(row).toMatchObject({
      tokenId: key,
      runId: "run_run-listed",
      taskId: "gate-echo",
      state: "outstanding",
    });
    // Nothing parks with a timeout here, so the wait has no expiry.
    expect(row!.timeoutAt).toBeUndefined();
    expect(row!.createdAt).toBeGreaterThan(0);

    expect(await complete(key, { note: "done" })).toBe(true);
    expect(await listTokens()).toEqual([]);
  });

  it("reads one token's row and reports an unknown id as absent", async () => {
    const key = "read-me";
    await startGate("run_run-read", key);
    expect(await dir().getWaitpoint({ env: testEnv, tokenId: key })).toMatchObject({
      tokenId: key,
      state: "outstanding",
    });
    expect(await dir().getWaitpoint({ env: testEnv, tokenId: "never-seen" })).toBeUndefined();
  });

  it("lists a completion that arrived first as buffered, then drops it on delivery", async () => {
    const key = "buffered-listing";
    expect(await complete(key, { note: "early" })).toBe(true);

    const [buffered] = await listTokens();
    expect(buffered).toMatchObject({ tokenId: key, state: "buffered" });
    // Nothing has parked on the id, so the row names no run.
    expect(buffered!.runId).toBeUndefined();

    // The run consumes the held completion as it parks, which closes the token
    // in the same pass rather than listing it as outstanding.
    const snap = await startGate("run_run-buffered-listing", key);
    expect(snap.status).toBe("completed");
    expect(await listTokens()).toEqual([]);
  });

  it("registers a token minted outside a run and gains the run that parks on it", async () => {
    const key = "minted-first";
    // This is the shape `wait.createToken` writes before any run exists.
    await dir().registerWaitpoint({ env: testEnv, tokenId: key, createdAt: Date.now() });
    expect(await listTokens()).toMatchObject([{ tokenId: key, state: "outstanding" }]);

    await startGate("run_run-minted", key);
    expect(await listTokens()).toMatchObject([
      { tokenId: key, runId: "run_run-minted", taskId: "gate-echo" },
    ]);
  });

  it("sweeps a token whose wait timed out", async () => {
    const key = "expiring";
    const runId: RunId = "run_run-expiring";
    await runStub(runId).start({
      env: testEnv,
      runId,
      taskId: "gate-timeout",
      payload: superjson.stringify({ token: key, timeout: "1h" }),
    });
    const [row] = await listTokens();
    expect(row).toMatchObject({ tokenId: key, state: "outstanding" });
    expect(row!.timeoutAt).toBeGreaterThan(Date.now());

    // Nobody tells the directory that a wait ran out: the run discovers it on
    // its own alarm, and the row leaves on the next read past its timeout.
    await dir().advanceClock(parseDuration("2h"));
    expect(await listTokens()).toEqual([]);
  });

  it("lists a completion a canceled run refused as buffered", async () => {
    const key = "canceled-approval";
    const runId: RunId = "run_run-canceled-token";
    await startGate(runId, key);
    await runStub(runId).cancel();
    expect(await listTokens()).toMatchObject([{ tokenId: key, state: "outstanding" }]);

    // Nothing can resume a canceled run, so the completion is held for the
    // next run to park on the id, a replay for one, and listed that way.
    expect(await complete(key, { note: "too late" })).toBe(true);
    expect(await listTokens()).toMatchObject([{ tokenId: key, state: "buffered" }]);
    expect((await runStub(runId).getState()).status).toBe("canceled");
  });

  it("keeps the newest rows when registrations pass the cap", async () => {
    const overflow = 5;
    const now = Date.now();
    for (let i = 0; i < WAITPOINT_DIRECTORY_CAP + overflow; i++) {
      await dir().registerWaitpoint({
        env: testEnv,
        // Zero padded so the id order matches the creation order.
        tokenId: `bulk-${String(i).padStart(5, "0")}`,
        createdAt: now + i,
      });
    }
    const rows = await listTokens(WAITPOINT_DIRECTORY_CAP);
    expect(rows).toHaveLength(WAITPOINT_DIRECTORY_CAP);
    expect(rows[0]!.tokenId).toBe(`bulk-${String(WAITPOINT_DIRECTORY_CAP + overflow - 1).padStart(5, "0")}`);
    // The oldest registrations dropped, newest first ordering intact.
    expect(rows[rows.length - 1]!.tokenId).toBe(`bulk-${String(overflow).padStart(5, "0")}`);
    expect(await dir().getWaitpoint({ env: testEnv, tokenId: "bulk-00000" })).toBeUndefined();
  });

  it("parks and completes normally when every directory write fails", async () => {
    // Adopting the directory object under another environment's name makes
    // every later call from this environment throw an identity mismatch, which
    // is the failure a run must survive without noticing.
    await dir().registerWaitpoint({
      env: `${testEnv}-intruder`,
      tokenId: "poison",
      createdAt: Date.now(),
    });
    await expect(listTokens()).rejects.toThrow(/identity mismatch/);

    const key = "unlisted-but-working";
    const parked = await startGate("run_run-unlisted", key);
    expect(parked.status).toBe("waiting");
    expect(await complete(key, { note: "still works" })).toBe(true);
    expect(output(await waitFor(() => runStub("run_run-unlisted").getState(), settled))).toEqual({
      token: key,
      decision: { note: "still works" },
    });
  });
});
