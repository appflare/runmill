/**
 * What a bulk action guarantees about the calls it makes for its targets: how
 * many it has out at once, and what an abort, a failed target or a reset of
 * the action's object in the middle of a tick leaves behind.
 *
 * Every target reaches exactly one recorded outcome, and a replay target makes
 * one run however often a reset makes the action act on it again.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bulkDOName,
  chaosFaults,
  chaosMethodCounts,
  chaosPeakInFlight,
  isOverloadedDOError,
  isRetryableDOError,
  newBulkId,
  BULK_ACT_MAX,
  BULK_GIVE_UP_MS,
  BULK_RETRY_WAIT_MAX_MS,
  BULK_RETRY_WAIT_MIN_MS,
  BULK_TICK_MS,
  newRunId,
  queryRunsPage,
  queueDOName,
  runDOName,
  setChaosInjector,
  setCoupledWriteInjector,
  type BulkId,
  type BulkKind,
  type BulkMemberPage,
  type BulkRecord,
  type ChaosConfig,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { defineRunmill } from "../src/do/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_BULK: DurableObjectNamespace;
    RUNMILL_BULK_WIDE: DurableObjectNamespace;
  }
}

interface BulkStub {
  createBulk(args: { env: string; bulkId: BulkId; kind: BulkKind; runIds?: RunId[] }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  bulkMembers(args: { env: string; bulkId: BulkId; limit?: number }): Promise<BulkMemberPage>;
  kickBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  abortBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  confirmBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bkc${Date.now() % 1_000_000}x${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
  setCoupledWriteInjector(undefined);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stub = <T>(ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as unknown as T;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await sleep(25);
  }
}

/** Start runs of `simple` and wait until every one has completed. */
async function finishedRuns(ns: DurableObjectNamespace, n: number): Promise<RunId[]> {
  const ids: RunId[] = [];
  for (let i = 0; i < n; i++) {
    const q = stub<{ enqueue(a: unknown): Promise<{ runId: RunId }> }>(ns, queueDOName(testEnv, "simple"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: i }),
    });
    ids.push(runId);
  }
  for (const runId of ids) {
    await waitFor(
      () => stub<{ getState(): Promise<RunSnapshot> }>(ns, runDOName(testEnv, runId)).getState(),
      (s) => s.status === "completed"
    );
  }
  return ids;
}

async function startBulk(ns: DurableObjectNamespace, kind: BulkKind, runIds: RunId[]): Promise<BulkId> {
  const bulkId = newBulkId();
  await stub<BulkStub>(ns, bulkDOName(testEnv, bulkId)).createBulk({ env: testEnv, bulkId, kind, runIds });
  return bulkId;
}

const bulkOf = (ns: DurableObjectNamespace, bulkId: BulkId) => stub<BulkStub>(ns, bulkDOName(testEnv, bulkId));

const membersOf = async (ns: DurableObjectNamespace, bulkId: BulkId) =>
  (await bulkOf(ns, bulkId).bulkMembers({ env: testEnv, bulkId, limit: 1_000 })).members;

/** Drive the action's ticks by hand until it has finished, as its alarm would. */
const driven = (ns: DurableObjectNamespace, bulkId: BulkId) =>
  waitFor(
    () => bulkOf(ns, bulkId).kickBulk({ env: testEnv, bulkId }),
    (r) => r !== undefined && (r.status === "completed" || r.status === "aborted")
  ) as Promise<BulkRecord>;

function arm(config: Omit<ChaosConfig, "seed">): void {
  setChaosInjector(testEnv, { seed: 1, ...config });
}

/** Reset the action's object, cutting off a tick in flight. */
async function reset(ns: DurableObjectNamespace, bulkId: BulkId): Promise<void> {
  const object = ns.get(ns.idFromName(bulkDOName(testEnv, bulkId)));
  await runInDurableObject(object, async (_i, state) => {
    try {
      state.abort("reset mid-tick");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/**
 * Make the action's next statement that starts with `prefix` throw a storage
 * fault, once. The engine keeps the object's `sql` handle, so the statement
 * is replaced on that handle.
 */
async function faultOnce(ns: DurableObjectNamespace, bulkId: BulkId, prefix: string): Promise<void> {
  const object = ns.get(ns.idFromName(bulkDOName(testEnv, bulkId)));
  await runInDurableObject(object, async (_instance, state) => {
    const sql = state.storage.sql as unknown as Record<string, unknown>;
    const exec = (sql.exec as (...a: unknown[]) => unknown).bind(sql);
    let thrown = false;
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        if (!thrown && query.startsWith(prefix)) {
          thrown = true;
          throw new Error("out of memory: SQLITE_NOMEM");
        }
        return exec(query, ...bindings);
      },
    });
  });
}

/**
 * Milliseconds until the action's alarm, or -1 when none is set, measured in
 * the object as it reads the alarm: the reply can take long enough on a
 * loaded machine for an alarm due soon to be due by the time it lands.
 */
async function alarmIn(ns: DurableObjectNamespace, bulkId: BulkId): Promise<number> {
  const object = ns.get(ns.idFromName(bulkDOName(testEnv, bulkId)));
  return runInDurableObject(object, async (_instance, state) => {
    const at = await state.storage.getAlarm();
    return at === null ? -1 : at - Date.now();
  });
}

/** Runs of `simple` this test's environment has listed. */
async function simpleRuns(ns: DurableObjectNamespace): Promise<RunId[]> {
  const now = Date.now();
  const page = await queryRunsPage(ns, {
    env: testEnv,
    since: now - 600_000,
    until: now + 60_000,
    taskId: "simple",
    limit: 1_000,
  });
  return page.runs.map((row) => row.runId);
}

/** Count members by state, which is what the record's counters cache. */
function histogram(members: Array<{ state: string }>): Record<string, number> {
  const counts: Record<string, number> = { pending: 0, done: 0, skipped: 0, failed: 0 };
  for (const m of members) counts[m.state] = (counts[m.state] ?? 0) + 1;
  return counts;
}

/** Run ids nothing started: a cancel plants a record on each and is done. */
const unstarted = (n: number) => Array.from({ length: n }, () => newRunId());

describe("bulk targets acted on at once", () => {
  it("refuses a bound that is not a whole number of at least 1", () => {
    for (const actConcurrency of [0, -1, 2.5, Number.NaN]) {
      expect(() => defineRunmill({}, { bulk: { actConcurrency } })).toThrowError(
        /bulk\.actConcurrency must be a whole number of at least 1/
      );
    }
    expect(() => defineRunmill({}, { bulk: { actConcurrency: 1 } })).not.toThrow();
  });

  it("refuses a chunk that could take a tick past its subrequests", () => {
    expect(() => defineRunmill({}, { bulk: { actChunk: BULK_ACT_MAX + 1 } })).toThrowError(
      new RegExp(`bulk\\.actChunk must be at most ${BULK_ACT_MAX} .*1,000 calls to internal services`)
    );
    expect(() => defineRunmill({}, { bulk: { actChunk: BULK_ACT_MAX } })).not.toThrow();
    // A bound above the chunk acts like the chunk, so it needs no ceiling.
    expect(() => defineRunmill({}, { bulk: { actConcurrency: 1_000 } })).not.toThrow();
  });

  it("takes no new target once a tick has run for its allotted time", { timeout: 90_000 }, async () => {
    // Each cancel takes three seconds. The tick sends four, then four more
    // at three seconds, and at six it is past its five and takes no more:
    // eight of the twelve are done when it ends, and the next tick does the
    // rest.
    expect(BULK_TICK_MS).toBe(5_000);
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 3_000, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(12));
    const record = (await bulkOf(wide, bulkId).kickBulk({ env: testEnv, bulkId }))!;
    expect(record.done).toBe(8);
    expect(record.status).toBe("acting");
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(8);
    expect((await driven(wide, bulkId)).done).toBe(12);
  });

  it("has as many targets out as the bound allows and never more", { timeout: 90_000 }, async () => {
    // Every cancel is held for a while before it reaches its run, so the
    // calls the action has out pile up to whatever it allows. This namespace
    // allows four out of a twelve-target tick.
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 300, roles: ["run"], methods: ["cancel"] });
    const record = await driven(wide, await startBulk(wide, "cancel", unstarted(12)));
    expect(record.done).toBe(12);
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(12);
    expect(chaosPeakInFlight(testEnv)["run.cancel"]).toBe(4);
  });

  it("allows sixteen at once by default", { timeout: 90_000 }, async () => {
    const ns = env.RUNMILL;
    arm({ rate: 1, modes: ["delay"], delayMs: 300, roles: ["run"], methods: ["cancel"] });
    const record = await driven(ns, await startBulk(ns, "cancel", unstarted(40)));
    expect(record.done).toBe(40);
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(40);
    expect(chaosPeakInFlight(testEnv)["run.cancel"]).toBe(16);
  });

  it("records a target whose call fails as failed and acts on the rest", { timeout: 90_000 }, async () => {
    // The first two targets' calls fail with an error the engine does not
    // retry. Their workers record them failed and go on, so the ten behind
    // them are all reached.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(12);
    arm({
      rate: 1,
      modes: ["timeout"],
      delayMs: 10,
      targets: [runDOName(testEnv, ids[0]!), runDOName(testEnv, ids[1]!)],
      methods: ["cancel"],
    });
    const bulkId = await startBulk(wide, "cancel", ids);
    const record = await driven(wide, bulkId);
    expect(record.status).toBe("completed");
    expect(record.failed).toBe(2);
    expect(record.done).toBe(10);
    const members = await membersOf(wide, bulkId);
    expect(members.slice(0, 2).map((m) => m.state)).toEqual(["failed", "failed"]);
    for (const m of members.slice(0, 2)) expect(m.error?.message).toBeTruthy();
    expect(members.slice(2).every((m) => m.state === "done")).toBe(true);
  });

  it("waits instead of failing targets while their calls fail transiently", { timeout: 90_000 }, async () => {
    // Every cancel is refused with an error the engine retries. The first
    // tick sends its four, each through its three attempts, records nothing,
    // and waits a second; the record names the target it is waiting on.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(40);
    arm({ rate: 1, modes: ["before"], roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", ids);
    await waitFor(
      async () => chaosMethodCounts(testEnv)["run.cancel"] ?? 0,
      (n) => n >= 12
    );
    await sleep(2_500);
    const record = (await bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.status).toBe("acting");
    expect([record.done, record.skipped, record.failed]).toEqual([0, 0, 0]);
    expect(record.retrying).toMatchObject({ runId: ids[0] });
    expect(record.retrying!.error.message).toBeTruthy();
    // Two or three ticks at most in two and a half seconds, four targets each,
    // three attempts a target.
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBeLessThanOrEqual(36);
    // The action waits on its alarm. A tick spends that alarm and sets the
    // next when it has tried its targets, so a read while one runs finds
    // none (issue #24): the read waits for the tick to finish.
    expect(await waitFor(() => alarmIn(wide, bulkId), (ms) => ms > 0, 5_000)).toBeGreaterThan(0);
    // An abort finishes the action, which then waits on nothing.
    await bulkOf(wide, bulkId).abortBulk({ env: testEnv, bulkId });
    const aborted = await driven(wide, bulkId);
    expect(aborted.status).toBe("aborted");
    expect(aborted.retrying).toBeUndefined();
  });

  it("waits on an overloaded callee, without sending it the call again at once", { timeout: 90_000 }, async () => {
    // Every cancel is refused as an overloaded object refuses it: an error
    // that says overloaded and not retryable. That is the callee's trouble,
    // not the targets' outcome, and Cloudflare advises against an immediate
    // retry: each of the four calls out is sent once, and the action backs off.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(12);
    arm({ rate: 1, modes: ["overloaded"], roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", ids);
    // Creating the action arms its alarm for now, and that alarm's tick is
    // the one read here. A kick joins a tick in flight, but one that lands
    // after the alarm's tick has finished is a second tick, four more calls
    // (issue #24). The next tick is a second away.
    const record = (await waitFor(
      () => bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId }),
      (r) => r?.retrying !== undefined,
      5_000
    ))!;
    expect([record.done, record.skipped, record.failed]).toEqual([0, 0, 0]);
    expect(record.retrying).toMatchObject({ runId: ids[0] });
    expect(record.retrying!.error.message).toContain("overloaded");
    expect(await waitFor(() => alarmIn(wide, bulkId), (ms) => ms > 0, 5_000)).toBeGreaterThan(0);
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(4);
    await bulkOf(wide, bulkId).abortBulk({ env: testEnv, bulkId });
    // Every other caller of retryDOCall sees such an error as it always has:
    // not one to retry, so it throws at once.
    const overload = Object.assign(new Error("Durable Object is overloaded."), { overloaded: true });
    expect(isOverloadedDOError(overload)).toBe(true);
    expect(isRetryableDOError(overload)).toBe(false);
  });

  it("gives up on a target only once it has itself been failing for four minutes", { timeout: 90_000 }, async () => {
    // One target's object refuses every call with an error the engine
    // retries; the other eleven answer. Kicks are attempts now and do not
    // move the give-up; only time does, which the test moves by hand.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(12);
    const broken = runDOName(testEnv, ids[0]!);
    arm({ rate: 1, modes: ["before"], targets: [broken], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", ids);
    const bulk = bulkOf(wide, bulkId);
    let record = (await bulk.kickBulk({ env: testEnv, bulkId }))!;
    const since = record.retrying!.since;
    expect(record.retrying!.runId).toBe(ids[0]);
    expect(await alarmIn(wide, bulkId)).toBeLessThanOrEqual(BULK_RETRY_WAIT_MIN_MS);
    // Twenty kicks with no time passing are twenty attempts, and give nothing up.
    for (let i = 0; i < 20; i++) record = (await bulk.kickBulk({ env: testEnv, bulkId }))!;
    expect(record.failed).toBe(0);
    expect(record.done).toBe(11);
    expect(record.retrying!.since).toBe(since);
    // The wait is the time the target has been blocking.
    await bulk.advanceClock(30_000);
    const wait = await alarmIn(wide, bulkId);
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThan(45_000);
    // A confirm during the wait leaves it alone.
    await bulk.confirmBulk({ env: testEnv, bulkId });
    expect(await alarmIn(wide, bulkId)).toBeGreaterThan(25_000);
    await bulk.advanceClock(BULK_GIVE_UP_MS - 30_000 - 20_000);
    expect(await alarmIn(wide, bulkId)).toBeLessThanOrEqual(BULK_RETRY_WAIT_MAX_MS);
    expect(await alarmIn(wide, bulkId)).toBeGreaterThan(BULK_RETRY_WAIT_MAX_MS - 5_000);
    record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.failed).toBe(0);
    // Past four minutes, its next failure is its outcome.
    await bulk.advanceClock(20_000);
    record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.status).toBe("completed");
    expect([record.done, record.failed]).toEqual([11, 1]);
    expect(record.retrying).toBeUndefined();
    const [first] = await membersOf(wide, bulkId);
    expect(first!.state).toBe("failed");
    expect(first!.error?.message).toBeTruthy();
  });

  it("starts the clock again when a different target is the one failing", { timeout: 90_000 }, async () => {
    // The first target fails for over three minutes and then answers; the
    // next pending one starts failing in the same tick. It has been failing
    // for no time at all, so it is waited on, not given up on with the
    // first's time.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(96);
    arm({ rate: 1, modes: ["before"], targets: [runDOName(testEnv, ids[0]!)], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", ids);
    const bulk = bulkOf(wide, bulkId);
    await bulk.kickBulk({ env: testEnv, bulkId });
    await bulk.advanceClock(200_000);
    let record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.retrying!.runId).toBe(ids[0]);
    const members = (await bulk.bulkMembers({ env: testEnv, bulkId, limit: 100 })).members;
    const second = members.find((m) => m.ordinal > 0 && m.state === "pending")!.runId;
    arm({ rate: 1, modes: ["before"], targets: [runDOName(testEnv, second)], methods: ["cancel"] });
    await bulk.advanceClock(50_000);
    record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.failed).toBe(0);
    expect(record.retrying!.runId).toBe(second);
    const since = record.retrying!.since;
    // And it keeps its own clock on the next attempt.
    await bulk.advanceClock(1_000);
    record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.failed).toBe(0);
    expect(record.retrying!.since).toBe(since);
    expect(await alarmIn(wide, bulkId)).toBeLessThanOrEqual(5_000);
    // Once it answers, the action is waiting on nothing.
    setChaosInjector(testEnv, undefined);
    await bulk.advanceClock(1_000);
    record = (await bulk.bulkRecord({ env: testEnv, bulkId }))!;
    expect(record.status).toBe("acting");
    expect(record.retrying).toBeUndefined();
    await bulk.abortBulk({ env: testEnv, bulkId });
  });

  it("starts no target once an abort lands, and finishes the ones already out", { timeout: 90_000 }, async () => {
    // Each cancel is held long enough for the abort to land while the first
    // four are out. Those four finish and keep their outcome; the other eight
    // are never called, and the settle records them aborted.
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 1_500, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(12));
    await waitFor(
      async () => chaosMethodCounts(testEnv)["run.cancel"] ?? 0,
      (n) => n >= 4
    );
    await bulkOf(wide, bulkId).abortBulk({ env: testEnv, bulkId });
    const record = await waitFor(
      () => bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId }),
      (r) => r !== undefined && r.status === "aborted"
    );
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(4);
    expect(record!.done).toBe(4);
    expect(record!.skipped).toBe(8);
    expect(record!.failed).toBe(0);
    const members = await membersOf(wide, bulkId);
    expect(members.filter((m) => m.reason === "aborted")).toHaveLength(8);
    expect(members.filter((m) => m.state === "done")).toHaveLength(4);
  });

  it("settles an aborted action only once the targets already out have answered", { timeout: 90_000 }, async () => {
    // The abort lands while four cancels are out, and a confirm follows it at
    // once. Neither settles the action under the tick: the settle that sweeps
    // the rest as aborted is the tick's own, once its calls have answered, so
    // the four keep the outcome their calls reached.
    const warn = vi.spyOn(console, "warn");
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 1_500, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(12));
    await waitFor(
      async () => chaosMethodCounts(testEnv)["run.cancel"] ?? 0,
      (n) => n >= 4
    );
    await bulkOf(wide, bulkId).abortBulk({ env: testEnv, bulkId });
    // A confirm of an acting action answers at once and settles nothing.
    const confirmed = (await bulkOf(wide, bulkId).confirmBulk({ env: testEnv, bulkId }))!;
    expect(confirmed.status).toBe("acting");
    expect(confirmed.skipped).toBe(0);
    const record = await driven(wide, bulkId);
    expect(record.status).toBe("aborted");
    expect([record.done, record.skipped, record.failed]).toEqual([4, 8, 0]);
    const members = await membersOf(wide, bulkId);
    expect(members.filter((m) => m.state === "done")).toHaveLength(4);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("counter drift"))).toBe(false);
    warn.mockRestore();
  });

  it("stops every worker when its own storage throws, and throws out of the tick", { timeout: 90_000 }, async () => {
    // The first read of the abort flag after the first round of calls is
    // out meets a storage fault. That worker stops; so must the other three,
    // once their calls answer, and the tick must throw so the platform
    // retries it. The retried tick acts on the eight targets nobody took.
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 1_500, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(12));
    await waitFor(
      async () => chaosMethodCounts(testEnv)["run.cancel"] ?? 0,
      (n) => n >= 4
    );
    await faultOnce(wide, bulkId, "SELECT aborting FROM bulk_meta");
    // The kick joins the tick in flight, so it answers with that tick's throw.
    const joined = await bulkOf(wide, bulkId)
      .kickBulk({ env: testEnv, bulkId })
      .then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.message : String(err))
      );
    expect(joined).toContain("SQLITE_NOMEM");
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(4);

    const record = await driven(wide, bulkId);
    expect(record.done).toBe(12);
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(12);
    expect(chaosPeakInFlight(testEnv)["run.cancel"]).toBe(4);
  });

  it("recounts at the next tick when a tick could not add up what it wrote", { timeout: 90_000 }, async () => {
    // Four ticks of twelve. The second tick writes its twelve outcomes and
    // then fails to add them to the counters, and throws. The counters lag
    // the members until the next tick, which recounts them, rather than
    // until the action completes.
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 600, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(48));
    const kick = () =>
      bulkOf(wide, bulkId)
        .kickBulk({ env: testEnv, bulkId })
        .then(
          (r) => r!,
          (err: unknown) => (err instanceof Error ? err.message : String(err))
        );
    const first = await kick();
    expect(first).toMatchObject({ status: "acting", done: 12 });
    await faultOnce(wide, bulkId, "UPDATE bulk_meta SET done = done +");
    expect(await kick()).toContain("SQLITE_NOMEM");
    const lagging = (await bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId }))!;
    expect(lagging.done).toBe(12);
    expect((await membersOf(wide, bulkId)).filter((m) => m.state === "done")).toHaveLength(24);
    const third = await kick();
    expect(third).toMatchObject({ status: "acting", done: 36 });
    expect((await driven(wide, bulkId)).done).toBe(48);
  });

  it("recounts on the first tick after a reset cut off a tick's add", { timeout: 90_000 }, async () => {
    // The first target's cancel answers at once and the rest take a while,
    // so its outcome is written while three calls are still out. A reset
    // then loses the tick before it adds up what it wrote. The counters lag
    // the members, never lead them, and the new instance's first tick
    // recounts them.
    const wide = env.RUNMILL_BULK_WIDE;
    const ids = unstarted(24);
    arm({
      rate: 1,
      modes: ["delay"],
      delayMs: 1_500,
      targets: ids.slice(1).map((id) => runDOName(testEnv, id)),
      methods: ["cancel"],
    });
    const bulkId = await startBulk(wide, "cancel", ids);
    await waitFor(
      () => membersOf(wide, bulkId),
      (members) => members[0]!.state === "done"
    );
    await reset(wide, bulkId);
    const behind = (await bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId }))!;
    expect(behind.done).toBe(0);
    // The new instance's first tick acts on twelve more and recounts, so it
    // counts the one the reset left uncounted.
    const next = (await bulkOf(wide, bulkId).kickBulk({ env: testEnv, bulkId }))!;
    expect(next).toMatchObject({ status: "acting", done: 13 });
    expect((await driven(wide, bulkId)).done).toBe(24);
  });

  it("leaves a member another write decided while its call was out, and counts nothing for it", { timeout: 90_000 }, async () => {
    // While the first target's cancel is out, its member is decided by
    // another write, which counts it. The cancel's outcome then finds the
    // member no longer pending: it must not overwrite it, and must not be
    // counted, or the counters would run ahead of the members.
    const warn = vi.spyOn(console, "warn");
    const wide = env.RUNMILL_BULK_WIDE;
    arm({ rate: 1, modes: ["delay"], delayMs: 1_500, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(12));
    await waitFor(
      async () => chaosMethodCounts(testEnv)["run.cancel"] ?? 0,
      (n) => n >= 4
    );
    const object = wide.get(wide.idFromName(bulkDOName(testEnv, bulkId)));
    await runInDurableObject(object, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE bulk_member SET state = 'skipped', outcome = 'skipped', reason = 'aborted' WHERE ordinal = 0`
      );
      state.storage.sql.exec(`UPDATE bulk_meta SET skipped = skipped + 1`);
    });
    const record = await driven(wide, bulkId);
    expect([record.done, record.skipped, record.failed]).toEqual([11, 1, 0]);
    const [first] = await membersOf(wide, bulkId);
    expect(first).toMatchObject({ state: "skipped", reason: "aborted" });
    expect(chaosMethodCounts(testEnv)["run.cancel"]).toBe(12);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("counter drift"))).toBe(false);
    warn.mockRestore();
  });

  it("recounts before it completes, on an instance that had counted already", { timeout: 90_000 }, async () => {
    // Two ticks of twelve on one instance. The first settle recounts; the
    // last outcome of the second tick is written and its count dropped. Only
    // the recount the action makes before it completes can put that right.
    const wide = env.RUNMILL_BULK_WIDE;
    let dropped = 0;
    setCoupledWriteInjector(({ env: e, site, ordinal }) => {
      if (e === testEnv && site === "bulk-outcome" && ordinal === 23 && dropped === 0) {
        dropped++;
        return "skip";
      }
      return undefined;
    });
    const bulkId = await startBulk(wide, "cancel", unstarted(24));
    const record = await driven(wide, bulkId);
    expect(dropped).toBe(1);
    expect(record.status).toBe("completed");
    expect(record.done).toBe(24);
  });

  it("keeps its counters equal to its members as outcomes arrive out of order", { timeout: 90_000 }, async () => {
    // Each call is either held a while and answered, or answered at once with
    // an error the engine does not retry, by the dice, so targets finish done
    // or failed in no particular order. The record is read throughout: its counts only ever
    // grow, and at the end they are the members' own.
    const wide = env.RUNMILL_BULK_WIDE;
    // The counts each tick adds are right on their own: the recount every
    // settle makes from the members never has to repair them.
    const warn = vi.spyOn(console, "warn");
    arm({ rate: 1, modes: ["delay", "after"], delayMs: 200, roles: ["run"], methods: ["cancel"] });
    const bulkId = await startBulk(wide, "cancel", unstarted(36));
    const seen: number[] = [];
    let record: BulkRecord | undefined;
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; ) {
      record = await bulkOf(wide, bulkId).bulkRecord({ env: testEnv, bulkId });
      seen.push(record!.done + record!.skipped + record!.failed);
      expect(record!.done + record!.skipped + record!.failed).toBeLessThanOrEqual(record!.matched);
      if (record!.status === "completed") break;
      await sleep(20);
    }
    expect(record!.status).toBe("completed");
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]!);
    const repairs = warn.mock.calls.filter((args) => String(args[0]).includes(`bulk ${bulkId}: counter drift`));
    warn.mockRestore();
    expect(repairs).toEqual([]);

    const members = await membersOf(wide, bulkId);
    const counts = histogram(members);
    expect(counts.pending).toBe(0);
    expect(record!.matched).toBe(36);
    expect([record!.done, record!.skipped, record!.failed]).toEqual([counts.done, counts.skipped, counts.failed]);
    // The dice did make both outcomes, and they landed out of ordinal order.
    expect(counts.done).toBeGreaterThan(0);
    expect(counts.failed).toBeGreaterThan(0);
    const order = [...members].sort((a, b) => a.updatedAt - b.updatedAt || a.ordinal - b.ordinal);
    expect(order.map((m) => m.ordinal)).not.toEqual(members.map((m) => m.ordinal));
  });
});

describe("a reset of a bulk action mid-tick", () => {
  it("makes one replay of a target whose enqueue landed before the reset", { timeout: 90_000 }, async () => {
    // This namespace acts on two targets a tick. The first target's enqueue
    // lands on the queue and its reply is held, so the replay exists while
    // the member is still pending; the reset then cuts the tick off there,
    // and the next tick acts on the target again.
    const ns = env.RUNMILL_BULK;
    const sources = await finishedRuns(ns, 2);
    arm({ rate: 1, modes: ["delay-after"], delayMs: 3_000, roles: ["queue"], methods: ["enqueue"] });
    const bulkId = await startBulk(ns, "replay", sources);
    await waitFor(
      async () => chaosMethodCounts(testEnv)["queue.enqueue"] ?? 0,
      (n) => n >= 1
    );
    // The enqueue runs on the queue at once; give it time to land there.
    await sleep(500);
    setChaosInjector(testEnv, undefined);
    await reset(ns, bulkId);

    const record = await driven(ns, bulkId);
    expect(record.status).toBe("completed");
    expect(record.done).toBe(2);
    const members = await membersOf(ns, bulkId);
    expect(members.map((m) => m.state)).toEqual(["done", "done"]);
    const created = members.map((m) => m.createdRunId!);
    expect(new Set(created).size).toBe(2);

    // Every replay the action made has run and been listed by now. A minted id
    // made the target acted on twice a second run, listed beside these.
    for (const runId of created) {
      await waitFor(
        () => stub<{ getState(): Promise<RunSnapshot> }>(ns, runDOName(testEnv, runId)).getState(),
        (s) => s.status === "completed"
      );
    }
    await waitFor(() => simpleRuns(ns), (ids) => ids.length >= 4);
    await sleep(1_500);
    expect((await simpleRuns(ns)).sort()).toEqual([...sources, ...created].sort());
  });

  it("leaves one outcome per target and one replay per target with several in flight", { timeout: 90_000 }, async () => {
    // Four replays are out at once and every enqueue has landed with its
    // reply held when the reset comes. The next tick acts on all four again.
    const wide = env.RUNMILL_BULK_WIDE;
    const sources = await finishedRuns(wide, 12);
    arm({ rate: 1, modes: ["delay-after"], delayMs: 3_000, roles: ["queue"], methods: ["enqueue"] });
    const bulkId = await startBulk(wide, "replay", sources);
    await waitFor(
      async () => chaosMethodCounts(testEnv)["queue.enqueue"] ?? 0,
      (n) => n >= 4
    );
    await sleep(500);
    expect(chaosPeakInFlight(testEnv)["queue.enqueue"]).toBe(4);
    setChaosInjector(testEnv, undefined);
    await reset(wide, bulkId);

    const record = await driven(wide, bulkId);
    expect(record.status).toBe("completed");
    expect([record.matched, record.done, record.skipped, record.failed]).toEqual([12, 12, 0, 0]);
    const members = await membersOf(wide, bulkId);
    expect(histogram(members)).toEqual({ pending: 0, done: 12, skipped: 0, failed: 0 });
    const created = members.map((m) => m.createdRunId!);
    expect(new Set(created).size).toBe(12);
    for (const runId of created) {
      await waitFor(
        () => stub<{ getState(): Promise<RunSnapshot> }>(wide, runDOName(testEnv, runId)).getState(),
        (s) => s.status === "completed"
      );
    }
    await waitFor(() => simpleRuns(wide), (ids) => ids.length >= 24);
    await sleep(1_500);
    expect((await simpleRuns(wide)).sort()).toEqual([...sources, ...created].sort());
  });
});
