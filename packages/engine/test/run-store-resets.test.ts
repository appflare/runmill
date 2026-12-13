/**
 * A reset at each point where the run store dropped or merged a write.
 *
 * From format 32 a run object writes less: nothing when a step starts, one
 * row when it ends (its result and its span together), one write to open a
 * pass (count, leases, attempt and code), one to settle (status, attempt end,
 * duty list), one when its duties are done (the empty list and retention),
 * and the live-tail counter only while someone listens. A pass that opens
 * after one a reset cut off records that one in its opening write, and
 * writes each step's start as it goes. Each test here stops
 * the object at one of those points, resets it, and checks the run carries
 * on and reads as it should: nothing it had made durable is lost, and
 * nothing it had not is shown as if it were.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  indexDOName,
  queueDOName,
  shardOf,
  type IndexRow,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { deployedShape, resetHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  resume(): Promise<unknown>;
  advanceClock(ms: number): Promise<void>;
  getState(): Promise<RunSnapshot>;
  getTrace(): Promise<RunTrace>;
  cancel(): Promise<unknown>;
  completeWaitpoint(tokenId: string, resultJson: string, opts?: { delivery?: string }): Promise<boolean | string>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `storereset${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const object = (name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name));
const runStub = (runId: RunId) => object(runDOName(testEnv, runId)) as unknown as RunStub;

/** Retry a call that may land on an instance a reset just dropped. */
async function settled<T>(call: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 40; i++) {
    try {
      return await call();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw last;
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await settled(read);
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Reset the object: its instance goes, and every call after it gets a new one. */
async function reset(name: string): Promise<void> {
  await runInDurableObject(object(name), async (_i, state) => {
    try {
      state.abort("reset at a run store write");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/**
 * Start a `reset-points` run that stops at `point`, run `during` while it is
 * stopped there, reset the object, and resume the run to its end.
 */
async function resetAt<T>(point: string, during: (stub: RunStub) => Promise<T>) {
  const runId: RunId = `run_store-reset-${uniq}`;
  const key = `${testEnv}:${runId}`;
  let reached!: () => void;
  const there = new Promise<void>((r) => (reached = r));
  resetHold.holds.set(key, { at: point, reached });
  const stub = runStub(runId);
  // The start does not return: its pass stops at the point for good.
  void stub
    .start({ env: testEnv, runId, taskId: "reset-points", payload: superjson.stringify({ key }) })
    .catch(() => {});
  await there;
  const seen = await during(stub);
  await reset(runDOName(testEnv, runId));
  await settled(() => runStub(runId).resume());
  const done = await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
  return { runId, key, seen, done, trace: await settled(() => runStub(runId).getTrace()) };
}

const stubEnqueue = (taskId: string) =>
  (object(queueDOName(testEnv, "solo")) as unknown as QueueStub).enqueue({
    env: testEnv,
    queue: "solo",
    taskId,
    payload: superjson.stringify({ key: `${testEnv}:none` }),
  });

const stepSpans = (trace: RunTrace, name: string) => trace.spans.filter((s) => s.kind === "step" && s.name === name);

/** The passes the trace shows cut off, as `[pass, status, parent]`. */
const cutPasses = (trace: RunTrace) =>
  trace.spans.filter((s) => s.kind === "interrupted").map((s) => [s.meta?.pass, s.status, s.parentId]);

describe("a reset at a run store write", () => {
  it("after a pass opened, keeps the attempt that pass opened", async () => {
    const { seen, done } = await resetAt("pass open", async (stub) => {
      const state = await stub.getState();
      expect(state.status).toBe("running");
      expect(state.attempts?.map((a) => [a.attempt, a.endedAt])).toEqual([[1, undefined]]);
      return state;
    });
    // The pass after the reset is the same body attempt: it keeps the start
    // the opening wrote, and ends it.
    expect(done.attempts?.length).toBe(1);
    expect(done.attempts?.[0]?.startedAt).toBe(seen.attempts?.[0]?.startedAt);
    expect(done.attempts?.[0]?.endedAt).toBeDefined();
    expect(done.startedAt).toBe(seen.startedAt);
    expect(superjson.parse(done.output!)).toBe(3);
    // The pass the reset cut off, found by the pass after it.
    expect(done.interrupted?.map((p) => [p.pass, p.attempt])).toEqual([[1, 1]]);
  });

  it("after the row was stored with its first pass open, runs that pass on a repeat of the start", async () => {
    // A new run is stored with its first pass open, in one write, and its
    // first index write goes out alongside the body. A reset before the body
    // writes anything leaves that pass abandoned. The start again, which is
    // what a caller retrying the start its reset failed sends, runs it: no
    // resume is needed, and the lease watchdog is not waited for.
    const runId: RunId = `run_store-reset-${uniq}`;
    const key = `${testEnv}:${runId}`;
    let reached!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    resetHold.holds.set(key, { at: "pass open", reached });
    const start = () =>
      runStub(runId).start({ env: testEnv, runId, taskId: "reset-points", payload: superjson.stringify({ key }) });
    void start().catch(() => {});
    await there;
    const held = await runStub(runId).getState();
    expect(held.attempts?.map((a) => [a.attempt, a.endedAt])).toEqual([[1, undefined]]);
    await reset(runDOName(testEnv, runId));
    await settled(start);
    const done = await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
    expect(superjson.parse(done.output!)).toBe(3);
    expect(resetHold.bodies.get(`${key}:one`)).toBe(1);
    expect(resetHold.bodies.get(`${key}:two`)).toBe(1);
    // The pass the reset cut off, in the same body attempt as the one after it.
    expect(done.attempts?.length).toBe(1);
    expect(done.interrupted?.map((p) => [p.pass, p.attempt])).toEqual([[1, 1]]);
  });

  it("inside a step, shows the step running while its pass lives, and the pass it cut off after", async () => {
    const { key, trace, done } = await resetAt("in step one", async (stub) => {
      // Nothing about the running step is stored, so the live pass is what
      // shows it.
      const live = await stub.getTrace();
      expect(stepSpans(live, "one").map((s) => s.status)).toEqual(["running"]);
      expect((await stub.getState()).steps).toEqual([]);
    });
    // The execution that died with the instance left no span of its own;
    // the pass it died in shows as cut off, from its start to the pass
    // that found it, and the step once, run to its end by that pass.
    expect(cutPasses(trace)).toEqual([[1, "failed", "attempt:1"]]);
    const cut = trace.spans.find((s) => s.kind === "interrupted")!;
    // What is known, not a guess at why.
    expect(cut.error).toEqual({ name: "PassInterrupted", message: "the pass ended without settling" });
    expect(done.interrupted).toEqual([{ pass: 1, attempt: 1, startedAt: cut.startedAt, foundAt: cut.endedAt }]);
    expect(stepSpans(trace, "one").map((s) => [s.status, s.attempt, s.meta?.pass])).toEqual([["completed", 1, 2]]);
    expect(cut.startedAt).toBeLessThanOrEqual(stepSpans(trace, "one")[0]!.startedAt);
    expect(stepSpans(trace, "two").map((s) => s.status)).toEqual(["completed"]);
    expect(resetHold.bodies.get(`${key}:one`)).toBe(2);
  });

  it("inside a step that cuts off the pass after it too, names the step that pass was in", async () => {
    const runId: RunId = `run_store-reset-${uniq}`;
    const key = `${testEnv}:${runId}`;
    const name = runDOName(testEnv, runId);
    const holdIn = () => {
      let reached!: () => void;
      const there = new Promise<void>((r) => (reached = r));
      resetHold.holds.set(key, { at: "in step one", reached });
      return there;
    };
    let there = holdIn();
    void runStub(runId)
      .start({ env: testEnv, runId, taskId: "reset-points", payload: superjson.stringify({ key }) })
      .catch(() => {});
    await there;
    await reset(name);
    // Before any pass finds it, a read shows the pass the reset cut off.
    expect((await settled(() => runStub(runId).getState())).interrupted?.map((p) => p.pass)).toEqual([1]);
    // The pass after a cut one writes each step's start, so when it is cut
    // off as well, the step it was in stays in the trace, as running.
    there = holdIn();
    void settled(() => runStub(runId).resume()).catch(() => {});
    await there;
    await reset(name);
    const between = await settled(() => runStub(runId).getTrace());
    // Pass 2 is over too, which a read can tell before a pass writes it down.
    expect(cutPasses(between)).toEqual([
      [1, "failed", "attempt:1"],
      [2, "failed", "attempt:1"],
    ]);
    expect(stepSpans(between, "one").map((s) => [s.status, s.meta?.pass])).toEqual([["running", 2]]);
    await settled(() => runStub(runId).resume());
    await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
    const trace = await settled(() => runStub(runId).getTrace());
    expect(cutPasses(trace)).toEqual([
      [1, "failed", "attempt:1"],
      [2, "failed", "attempt:1"],
    ]);
    // The execution the second pass started is the one the third finished.
    expect(stepSpans(trace, "one").map((s) => [s.status, s.meta?.pass])).toEqual([["completed", 2]]);
    expect(resetHold.bodies.get(`${key}:one`)).toBe(3);
  });

  it("inside a step, keeps the pass it cut off, found once, when the run is canceled before another opens", async () => {
    const runId: RunId = `run_store-reset-${uniq}`;
    const key = `${testEnv}:${runId}`;
    let reached!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    resetHold.holds.set(key, { at: "in step one", reached });
    void runStub(runId)
      .start({ env: testEnv, runId, taskId: "reset-points", payload: superjson.stringify({ key }) })
      .catch(() => {});
    await there;
    await reset(runDOName(testEnv, runId));
    const first = (await settled(() => runStub(runId).getState())).interrupted;
    expect(first?.map((p) => p.pass)).toEqual([1]);
    await runStub(runId).advanceClock(5_000);
    // Read again later, it was still found when it was first found.
    expect((await settled(() => runStub(runId).getState())).interrupted).toEqual(first);
    await settled(() => runStub(runId).cancel());
    const canceled = await settled(() => runStub(runId).getState());
    expect(canceled.status).toBe("canceled");
    expect(canceled.interrupted).toEqual(first);
    expect(cutPasses(await settled(() => runStub(runId).getTrace()))).toEqual([[1, "failed", "attempt:1"]]);
  });

  it("reports the trace truncated once it keeps fewer cut-off passes than were found", async () => {
    const runId: RunId = `run_store-reset-${uniq}`;
    const key = `${testEnv}:${runId}`;
    const name = runDOName(testEnv, runId);
    let reached!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    resetHold.holds.set(key, { at: "in step one", reached });
    void runStub(runId)
      .start({ env: testEnv, runId, taskId: "reset-points", payload: superjson.stringify({ key }) })
      .catch(() => {});
    await there;
    // Ten passes already found cut off, and an eleventh the reset ends.
    const cut = Array.from({ length: 10 }, (_, i) => ({ pass: i + 1, attempt: 1, at: 1_000 + i, found: 1_001 + i }));
    await runInDurableObject(object(name), async (_i, state) => {
      state.storage.sql.exec(`UPDATE run SET pass = 11, pass_log = ?`, JSON.stringify({ pass: 11, at: 2_000, cut }));
    });
    await reset(name);
    const trace = await settled(() => runStub(runId).getTrace());
    expect(cutPasses(trace).map(([pass]) => pass)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // The span of a step a dropped pass started could name that pass.
    expect(trace.truncated).toBe(true);
  });

  it("fails a read once a write went around the run object's SQL handle", async () => {
    const { runId } = await stubEnqueue("reset-points");
    await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
    // The settle's duties write the row once more as they land, and that write
    // drops the copy. A run started at enqueue can read as completed before
    // they do, so wait for them, then read once to hold the row again.
    await until(
      () =>
        runInDurableObject(object(runDOName(testEnv, runId)), async (_i, state) =>
          String(state.storage.sql.exec(`SELECT duties FROM run`).one().duties)
        ),
      (duties) => (JSON.parse(duties) as { p: string[] }).p.length === 0,
      "the duties never drained"
    );
    await runStub(runId).getState();
    // The instance holds the run row now; this write does not tell it so.
    await runInDurableObject(object(runDOName(testEnv, runId)), async (_i, state) => {
      state.storage.sql.exec(`UPDATE run SET tags = '["raw"]'`);
    });
    await expect(runStub(runId).getState()).rejects.toThrow(/run row cache is stale/);
    await reset(runDOName(testEnv, runId));
    expect((await settled(() => runStub(runId).getState())).tags).toEqual(["raw"]);
  });

  it("shows no pass as cut off on a run whose passes all settled", async () => {
    const { runId } = await stubEnqueue("reset-points");
    const done = await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
    expect(done.interrupted).toBeUndefined();
    expect(cutPasses(await runStub(runId).getTrace())).toEqual([]);
    // The settle records the pass it closes as the integer it is.
    const end = await runInDurableObject(object(runDOName(testEnv, runId)), async (_i, state) =>
      state.storage.sql.exec(`SELECT json_extract(pass_log, '$.end') AS n, typeof(json_extract(pass_log, '$.end')) AS t FROM run`).one()
    );
    expect(end).toEqual({ n: 1, t: "integer" });
  });

  it("after a step ended, keeps its result and its span, and never runs it again", async () => {
    const { key, seen, trace } = await resetAt("after step one", async (stub) => {
      const spans = stepSpans(await stub.getTrace(), "one");
      expect(spans.map((s) => s.status)).toEqual(["completed"]);
      return spans[0]!;
    });
    // The result and the span were one write; the reset kept both.
    expect(stepSpans(trace, "one")).toEqual([seen]);
    expect(resetHold.bodies.get(`${key}:one`)).toBe(1);
    expect(resetHold.bodies.get(`${key}:two`)).toBe(1);
    expect(cutPasses(trace)).toEqual([[1, "failed", "attempt:1"]]);
  });

  describe("on a settled run's duties", () => {
    /**
     * Run a queued run to its end with the queue's `finish` held for a
     * while, and reset the run object while the duty pass waits on it. The
     * settle already committed the status, the attempt's end and the duty
     * list; the pass had landed the index write and written nothing since.
     */
    async function resetMidDuties() {
      setChaosInjector(testEnv, { seed: 1, rate: 1, roles: ["queue"], methods: ["finish"], modes: ["delay"], delayMs: 1_500, maxFaults: 1 });
      const queue = object(queueDOName(testEnv, "solo")) as unknown as QueueStub;
      const { runId } = await queue.enqueue({ env: testEnv, queue: "solo", taskId: "simple", payload: superjson.stringify({ n: 3 }) });
      await until(async () => chaosFaults(testEnv).length, (n) => n >= 1, "the finish was never held");
      const settledState = await settled(() => runStub(runId).getState());
      expect(settledState.status).toBe("completed");
      await reset(runDOName(testEnv, runId));
      return { runId, settledState };
    }
    const rowOf = (runId: RunId) =>
      runInDurableObject(object(runDOName(testEnv, runId)), async (_i, state) => {
        const row = state.storage.sql.exec(`SELECT duties, prune_at FROM run`).one();
        return {
          duties: JSON.parse(String(row.duties)) as { p: string[]; a: number },
          pruneAt: row.prune_at === null ? undefined : Number(row.prune_at),
          alarm: await state.storage.getAlarm(),
        };
      });

    it("drives them again from the list the settle wrote, and arms retention once they land", async () => {
      const { runId, settledState } = await resetMidDuties();
      // The run's retry alarm, armed before the duties, brings the pass back.
      const after = await until(() => rowOf(runId), (r) => r.duties.p.length === 0, "the duties never drained");
      expect(after.pruneAt).toBeDefined();
      expect(after.alarm).toBe(after.pruneAt);
      // The attempt's end went with the status, so the reset did not reopen it.
      const state = await settled(() => runStub(runId).getState());
      expect(state.attempts).toEqual(settledState.attempts);
      expect(state.attempts?.[0]?.endedAt).toBeDefined();
      expect(state.finishedAt).toBe(settledState.finishedAt);
    });

    it("releases the queue slot the run held", async () => {
      const { runId } = await resetMidDuties();
      await until(() => rowOf(runId), (r) => r.duties.p.length === 0, "the duties never drained");
      const item = await runInDurableObject(object(queueDOName(testEnv, "solo")), async (_i, state) =>
        state.storage.sql.exec(`SELECT state FROM queue_item WHERE run_id = ?`, runId).toArray()
      );
      expect(item).toEqual([]);
    });
  });

  it("while it removes the row an older engine left in another index bucket, finishes the removal after", async () => {
    // An engine before format 32 kept a run's row in the bucket of its last
    // update. This one writes to the bucket the run was created in, records
    // that the write landed (`landed`), then deletes the row in the other
    // bucket; the delete is held, and the object reset under it.
    const runId: RunId = `run_bucket-${uniq}`;
    const key = `${testEnv}:${runId}`;
    deployedShape.set(key, "v1");
    const name = runDOName(testEnv, runId);
    const parked = await runStub(runId).start({ env: testEnv, runId, taskId: "drift-shape", payload: superjson.stringify({ key }) });
    expect(parked.status).toBe("waiting");
    const indexState = () =>
      runInDurableObject(object(name), async (_i, state) =>
        JSON.parse(String(state.storage.sql.exec(`SELECT index_state FROM run`).one().index_state)) as {
          at: string;
          old?: string[];
          landed?: string;
        }
      );
    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const bucket = Math.floor(parked.createdAt / DEFAULT_INDEX_BUCKET_MS);
    const home = indexDOName(testEnv, bucket, shard);
    expect((await indexState()).at).toBe(home);
    type IndexStub = {
      upsertIndexRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
      indexQuery(a: { env: string; key: string; since: number; until: number; limit: number }): Promise<IndexRow[]>;
    };
    const window = { since: bucket * DEFAULT_INDEX_BUCKET_MS, until: (bucket + 1) * DEFAULT_INDEX_BUCKET_MS, limit: 10 };
    const [row] = await (object(home) as unknown as IndexStub).indexQuery({ env: testEnv, key: `${bucket}:${shard}`, ...window });
    expect(row?.runId).toBe(runId);
    // As the older engine left it: the row in a later bucket only, and that
    // bucket on the run.
    const legacy = indexDOName(testEnv, bucket + 1, shard);
    await (object(legacy) as unknown as IndexStub).upsertIndexRun({ env: testEnv, key: `${bucket + 1}:${shard}`, row: row! });
    await runInDurableObject(object(home), async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM index_run WHERE run_id = ?`, runId);
    });
    await runInDurableObject(object(name), async (_i, state) => {
      state.storage.sql.exec(`UPDATE run SET index_state = ?`, JSON.stringify({ at: legacy }));
    });
    // A new instance reads the run from storage, as after an upgrade.
    await reset(name);

    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      roles: ["index"],
      methods: ["deleteIndexRun"],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    void runStub(runId).advanceClock(2 * 3_600_000).catch(() => {});
    await until(async () => chaosFaults(testEnv).length, (n) => n >= 1, "the old row's delete was never held");
    const moving = await settled(indexState);
    expect(moving.at).toBe(home);
    expect(moving.old).toEqual([legacy]);
    expect(moving.landed).toBe(home);
    await reset(name);

    // The duty pass comes back on its retry alarm, writes the current row
    // again, and deletes the old one.
    const after = await until(indexState, (s) => (s.old ?? []).length === 0, "the old bucket was never cleared");
    expect(after.at).toBe(home);
    expect((await settled(() => runStub(runId).getState())).status).toBe("completed");
    const rowIn = (index: string) =>
      runInDurableObject(object(index), async (_i, state) =>
        state.storage.sql.exec(`SELECT status FROM index_run WHERE run_id = ?`, runId).toArray()
      );
    expect(await rowIn(legacy)).toEqual([]);
    expect(await rowIn(home)).toEqual([{ status: "completed" }]);
  });

  it("after a token completed a wait, keeps the delivery it took and asks the token for nothing more", async () => {
    const runId: RunId = `run_token-${uniq}`;
    const name = runDOName(testEnv, runId);
    expect((await runStub(runId).start({ env: testEnv, runId, taskId: "approval", payload: superjson.stringify(null) })).status).toBe("waiting");
    // Hold the run's own pass back: the completion's write is the point.
    setChaosInjector(testEnv, { seed: 1, rate: 1, roles: ["run"], methods: ["completeWaitpoint"], modes: ["delay-after"], delayMs: 1_000, maxFaults: 1 });
    const token = object(tokenDOName(testEnv, "tok-1")) as unknown as {
      completeTokenById(a: { env: string; key: string; resultJson: string }): Promise<boolean>;
    };
    void token.completeTokenById({ env: testEnv, key: "tok-1", resultJson: superjson.stringify({ ok: true, by: "reset" }) }).catch(() => {});
    await until(async () => chaosFaults(testEnv).length, (n) => n >= 1, "the completion was never made");
    const memo = () =>
      runInDurableObject(object(name), async (_i, state) =>
        state.storage.sql.exec(`SELECT key, status, took, token_reg, span FROM memo WHERE kind = 'token'`).one()
      );
    // The result, the delivery taken, the registration's end and the end of
    // the wait's span: one write.
    const written = await memo();
    expect(written.status).toBe("completed");
    expect(written.took).not.toBeNull();
    expect(written.token_reg).toBeNull();
    expect(JSON.parse(String(written.span))).toMatchObject({ status: "completed", ended_at: expect.any(Number) });
    await reset(name);
    const done = await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
    expect(superjson.parse(done.output!)).toBe("approved by reset");
    // The pass that resumed the run found the wait settled and its span
    // closed, and wrote nothing to the row.
    expect(await settled(memo)).toEqual(written);
    const trace = await settled(() => runStub(runId).getTrace());
    const wait = trace.spans.filter((sp) => sp.kind === "wait");
    expect(wait.map((sp) => [sp.status, sp.endedAt])).toEqual([["completed", JSON.parse(String(written.span)).ended_at]]);
    // A retry of the same delivery is answered as taken, by the wait that took it.
    expect(
      await settled(() => runStub(runId).completeWaitpoint("tok-1", superjson.stringify({ ok: false }), { delivery: String(written.took) }))
    ).toBe(written.key);
  });

  describe("on the live-tail counter", () => {
    /** Open a run's live tail and collect what it sends. */
    async function tail(stub: RunStub) {
      const res = await stub.fetch("https://runmill/stream", { headers: { Upgrade: "websocket" } });
      expect(res.status).toBe(101);
      const ws = res.webSocket!;
      ws.accept();
      const seqs: number[] = [];
      ws.addEventListener("message", (evt) => {
        seqs.push((JSON.parse(String((evt as MessageEvent).data)) as { seq: number }).seq);
      });
      await until(async () => seqs.length, (n) => n >= 1, "no snapshot");
      return { ws, seqs };
    }

    it("numbers a new subscriber's events on from its snapshot, though nobody was listening before the reset", async () => {
      const runId: RunId = `run_tail-${uniq}`;
      const stub = runStub(runId);
      // A sleep and a wake, with no subscriber: events counted in memory only.
      expect((await stub.start({ env: testEnv, runId, taskId: "approval", payload: superjson.stringify(null) })).status).toBe("waiting");
      await reset(runDOName(testEnv, runId));
      const { ws, seqs } = await tail(runStub(runId));
      const snapshot = seqs[0]!;
      await settled(() => runStub(runId).completeWaitpoint("tok-1", superjson.stringify({ ok: true, by: "reset" })));
      await until(async () => seqs.length, (n) => n >= 2, "no event after the snapshot");
      for (const seq of seqs.slice(1)) expect(seq).toBeGreaterThan(snapshot);
      ws.close();
    });

    it("never gives a reconnect after a reset the number an earlier snapshot of another state had", async () => {
      const runId: RunId = `run_tail-${uniq}`;
      const stub = runStub(runId);
      expect((await stub.start({ env: testEnv, runId, taskId: "approval", payload: superjson.stringify(null) })).status).toBe("waiting");
      // A subscriber sees the run waiting, and leaves.
      const first = await tail(stub);
      const seen = Math.max(...first.seqs);
      first.ws.close();
      await until(
        () => runInDurableObject(object(runDOName(testEnv, runId)), async (_i, state) => state.getWebSockets().length),
        (n) => n === 0,
        "the subscriber never left"
      );
      // The run completes with nobody listening, and the object resets.
      await settled(() => runStub(runId).completeWaitpoint("tok-1", superjson.stringify({ ok: true, by: "reset" })));
      await until(() => runStub(runId).getState(), (s) => s.status === "completed", "the run never finished");
      await reset(runDOName(testEnv, runId));
      // The snapshot a reconnect gets shows the completed run: a client that
      // drops what it has seen by number must not take it for the old one.
      const second = await tail(runStub(runId));
      expect(second.seqs[0]).toBeGreaterThan(seen);
      second.ws.close();
    });

    it("never numbers an event at or below one a subscriber was sent before the reset", async () => {
      const runId: RunId = `run_tail-${uniq}`;
      const stub = runStub(runId);
      expect((await stub.start({ env: testEnv, runId, taskId: "approval", payload: superjson.stringify(null) })).status).toBe("waiting");
      // The run's start and park were counted with nobody listening; the
      // snapshot carries that count, and connecting stores it.
      const first = await tail(stub);
      const seen = Math.max(...first.seqs);
      expect(seen).toBeGreaterThan(0);
      await reset(runDOName(testEnv, runId));
      const second = await tail(runStub(runId));
      expect(second.seqs[0]).toBeGreaterThanOrEqual(seen);
      await settled(() => runStub(runId).completeWaitpoint("tok-1", superjson.stringify({ ok: true, by: "reset" })));
      await until(async () => second.seqs.length, (n) => n >= 2, "no event after the snapshot");
      expect(second.seqs[1]).toBeGreaterThan(seen);
      first.ws.close();
      second.ws.close();
    });
  });
});
