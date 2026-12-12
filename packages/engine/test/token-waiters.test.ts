/**
 * More than one run waiting on one token id.
 *
 * Token ids are stable, so several runs can wait on the same one: a replay of
 * a run parked on a token parks on the same id, and a task that names its
 * tokens after an entity parks on the same id every time it runs. The token
 * object used to remember a single run, the last to register, so:
 *
 * - With two runs parked at once, a completion went only to the later one and
 *   the earlier one waited forever. The chaos campaign found this at rate 0
 *   (seed 3407 with the dynamic schedule actions weighted): a `cx-gate` run
 *   bulk-replayed twice, three runs parked on its token, and only the last
 *   replay resumed.
 * - With the remembered run already past its wait, a completion meant for a
 *   later run that had not registered yet went to the earlier run, was
 *   refused, and was thrown away, so the later run waited forever too.
 *
 * Now every run that registers is remembered until a completion reaches it,
 * a completion goes to every one still waiting, and a completion that none of
 * them takes is held for a run created before it that has not parked yet.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  runDOName,
  setChaosInjector,
  tokenDirDOName,
  tokenDOName,
  type RunId,
  type RunSnapshot,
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
    createdAt?: number;
  }): Promise<{ buffered?: string }>;
}

interface DirectoryStub {
  getWaitpoint(args: { env: string; tokenId: string }): Promise<WaitpointRow | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `waiters${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const listed = (key: string) =>
  stub<DirectoryStub>(tokenDirDOName(testEnv)).getWaitpoint({ env: testEnv, tokenId: key });

const startGate = (runId: RunId, key: string): Promise<RunSnapshot> =>
  runStub(runId).start({
    env: testEnv,
    runId,
    taskId: "gate-echo",
    payload: superjson.stringify({ token: key }),
  });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  stub<TokenStub>(tokenDOName(testEnv, key)).completeTokenById({
    env: testEnv,
    key,
    resultJson: superjson.stringify(payload),
  });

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

describe("runs parked on one token at the same time", () => {
  it("all resume from one completion", { timeout: 60_000 }, async () => {
    const key = "shared-gate";
    // The original and two replays of it, in the order the campaign made them.
    const ids = ["run_shared-original", "run_shared-replay-1", "run_shared-replay-2"] as RunId[];
    for (const id of ids) expect((await startGate(id, key)).status).toBe("waiting");

    expect(await complete(key, { note: "go" })).toBe(true);

    for (const id of ids) {
      const done = await waitFor(() => runStub(id).getState(), settled);
      expect(done.status, id).toBe("completed");
      expect(output(done), id).toEqual({ token: key, decision: { note: "go" } });
    }
    expect(await listed(key)).toBeUndefined();
  });
});

describe("a completion the registered run no longer needs", () => {
  it("reaches a later run whose registration had not landed yet", { timeout: 60_000 }, async () => {
    const key = "reused-gate";
    const first = "run_reused-first" as RunId;
    const later = "run_reused-later" as RunId;
    expect((await startGate(first, key)).status).toBe("waiting");
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(output(await waitFor(() => runStub(first).getState(), settled))).toEqual({
      token: key,
      decision: { note: "one" },
    });

    // The later run parks on the same id, but every attempt of its
    // registration fails before it reaches the token object, and its retry is
    // held back, so the completion meant for it arrives first.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["registerToken"],
      modes: ["before"],
      maxFaults: 3,
    });
    expect((await startGate(later, key)).status).toBe("waiting");
    expect(chaosFaults(testEnv)).toHaveLength(3);
    setChaosInjector(testEnv, undefined);
    const held = await runStub(later).dropAlarm();

    // The token object still names the first run, which is past its wait.
    // The completion is held rather than refused.
    expect(await complete(key, { note: "two" })).toBe(true);
    if (held) await runStub(later).resume();

    const done = await waitFor(() => runStub(later).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "two" } });
    // The first run keeps the result it had.
    expect(output(await runStub(first).getState())).toEqual({ token: key, decision: { note: "one" } });
  });

  it("is held when the registered run was canceled", { timeout: 60_000 }, async () => {
    const key = "canceled-gate";
    const canceled = "run_gate-canceled" as RunId;
    expect((await startGate(canceled, key)).status).toBe("waiting");
    await runStub(canceled).cancel();

    expect(await complete(key, { note: "after cancel" })).toBe(true);
    expect(await listed(key)).toMatchObject({ tokenId: key, state: "buffered" });
    expect((await runStub(canceled).getState()).status).toBe("canceled");

    // A replay of the canceled run made after the completion waits for its
    // own: the id has been used, and the completion came before it.
    // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
    await new Promise((r) => setTimeout(r, 150));
    const replay = await startGate("run_gate-canceled-replay" as RunId, key);
    expect(replay.status).toBe("waiting");
    expect(await complete(key, { note: "for the replay" })).toBe(true);
    const done = await waitFor(() => runStub("run_gate-canceled-replay" as RunId).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "for the replay" } });
  });

});

describe("completions kept on an id that has been used", () => {
  const tokenOf = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
  const register = (key: string, runId: string, createdAt: number) =>
    tokenOf(key).registerToken({ env: testEnv, key, runId: runId as RunId, waitKey: `$token:${key}#0`, createdAt });
  // More than the allowance for clocks that disagree (`TOKEN_CLOCK_SKEW_MS`).
  const tick = () => new Promise((r) => setTimeout(r, 150));
  const enc = (note: string) => ({ buffered: superjson.stringify({ note }) });

  /**
   * Use the id: a run registers and leaves, so the id counts as used and
   * nobody waits on it. The run object does not exist, so an offer to it
   * finds no run and its row goes.
   */
  async function used(key: string): Promise<void> {
    expect(await register(key, "run_gone", Date.now())).toEqual({});
  }

  /** A run is created: its creation time, a moment after everything before. */
  async function created(): Promise<number> {
    await tick();
    const at = Date.now();
    await tick();
    return at;
  }

  it("hands a run its own completion over a duplicate that arrived before the run", async () => {
    const key = "dup-then-own";
    await used(key);
    // A duplicate of a completion the id had before (a webhook retry).
    expect(await complete(key, { note: "one" })).toBe(true);
    const b = await created();
    // B's own completion, before B parks: accepted, not refused.
    expect(await complete(key, { note: "two" })).toBe(true);
    expect(await register(key, "run_b", b)).toEqual(enc("two"));
  });

  it("hands a run its own completion over a duplicate that arrived after it", async () => {
    const key = "own-then-dup";
    await used(key);
    const b = await created();
    expect(await complete(key, { note: "two" })).toBe(true);
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(await register(key, "run_b", b)).toEqual(enc("two"));
    // The duplicate is not handed to a run created after it arrived.
    const c = await created();
    expect(await register(key, "run_c", c)).toEqual({});
  });

  it("hands a repeated completion to the run that was there first", async () => {
    const key = "own-twice";
    await used(key);
    const b = await created();
    expect(await complete(key, { note: "two" })).toBe(true);
    const c = await created();
    // B's completion delivered again, after C was created.
    expect(await complete(key, { note: "two" })).toBe(true);
    expect(await register(key, "run_b", b)).toEqual(enc("two"));
    // C takes the repeat: it arrived after C was created, and nothing tells
    // it from C's own early completion (see the tokens page).
    expect(await register(key, "run_c", c)).toEqual(enc("two"));
  });

  it("answers true at the cap for a completion still owed to a waiting run", async () => {
    const key = "kept-cap-owed";
    await used(key);
    for (let i = 0; i < 10; i++) expect(await complete(key, { note: `n${i}` })).toBe(true);
    // A run waits, created after all ten, and its offer fails in transport:
    // it is owed the completion and retried.
    const x = "run_cap-owed";
    expect(await register(key, x, await created())).toEqual({});
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, x as RunId)],
      modes: ["before"],
      maxFaults: 1,
    });
    expect(await complete(key, { note: "for x" })).toBe(true);
  });

  it("hands a retried registration the completion it took, whatever arrived in between", async () => {
    const key = "retry-after-handback";
    await used(key);
    const b = await created();
    expect(await complete(key, { note: "two" })).toBe(true);
    // B takes it, and the reply carrying it is lost.
    expect(await register(key, "run_b", b)).toEqual(enc("two"));
    const c = await created();
    // C's own early completion arrives. The kept one is offered back to B,
    // which answers without taking it: it is still registering.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      targets: [runDOName(testEnv, "run_b" as RunId)],
      modes: ["unreached"],
      maxFaults: 1,
    });
    expect(await complete(key, { note: "three" })).toBe(true);
    setChaosInjector(testEnv, undefined);
    // B's registration of the same wait is retried, and gets what it took.
    expect(await register(key, "run_b", b)).toEqual(enc("two"));
    expect(await register(key, "run_c", c)).toEqual(enc("three"));
  });

  it("hands a run a completion that arrived in the millisecond it was created, or just before by another clock", async () => {
    const arrival = async (key: string) =>
      runInDurableObject(
        env.RUNMILL.get(env.RUNMILL.idFromName(tokenDOName(testEnv, key))) as unknown as DurableObjectStub,
        async (_i, state) =>
          state.storage.sql
            .exec(`SELECT value FROM _rm_meta WHERE key >= 'token_kept:' AND key < 'token_kept;'`)
            .toArray()
            .map((r) => (JSON.parse(String(r.value).split("\n")[0]!) as { at: number }).at)
      );
    const tie = "kept-tie";
    await used(tie);
    expect(await complete(tie, { note: "mine" })).toBe(true);
    const [at] = await arrival(tie);
    // Created in the same millisecond the completion arrived.
    expect(await register(tie, "run_tie", at!)).toEqual(enc("mine"));

    const skew = "kept-skew";
    await used(skew);
    expect(await complete(skew, { note: "mine" })).toBe(true);
    const [skewAt] = await arrival(skew);
    // The queue's clock a little ahead of the token object's.
    expect(await register(skew, "run_skew", skewAt! + 50)).toEqual(enc("mine"));
    // Not one created well after it arrived.
    const late = "kept-late";
    await used(late);
    expect(await complete(late, { note: "not yours" })).toBe(true);
    const [lateAt] = await arrival(late);
    expect(await register(late, "run_late", lateAt! + 1_000)).toEqual({});
  });

  it("refuses a completion beyond the ten it keeps", async () => {
    const key = "kept-cap";
    await used(key);
    for (let i = 0; i < 10; i++) expect(await complete(key, { note: `n${i}` })).toBe(true);
    expect(await complete(key, { note: "n10" })).toBe(false);
  });
});
