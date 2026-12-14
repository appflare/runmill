/**
 * The queue's watchdog over parked runs.
 *
 * A run that suspends on a timed wait parks its queue item and depends on one
 * thing to come back: its own alarm. Every other state a queue item can be in
 * has a second path behind it. `pending` is swept by admission and `executing`
 * by the lease watchdog, and a schedule that misses its tick is revived by the
 * alert hub. `parked` had nothing, which made the run's alarm a single point of
 * failure for work that is otherwise perfectly intact on disk.
 *
 * Losing that alarm is not exotic. Local `wrangler dev` does not re-schedule
 * persisted alarms across a restart, so every run mid-sleep at that moment is
 * stranded while its storage stays valid: it still says `waiting`, and nothing
 * is coming. `dropAlarm` reproduces exactly that, and only that, which is why
 * these tests use it instead of `advanceClock` (which deletes the alarm and
 * then runs the work, the opposite of losing it).
 *
 * Two shapes matter and they fail differently. A `wait.for` sleeper reads as
 * `waiting` forever. A run inside a step retry backoff is worse: it reads as
 * `running` with its lease already released, so it is invisible to the lease
 * watchdog by construction, not by accident.
 *
 * The third test is the one that keeps the fix honest. A watchdog that re-kicks
 * everything parked would pass the first two and be useless: a legitimately
 * parked long wait must be left alone until its time.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseDuration,
  queueDOName,
  runDOName,
  PARKED_GRACE_MS,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters } from "./fixtures/worker";
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  advanceClock(ms: number): Promise<void>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  advanceClock(ms: number): Promise<void>;
  dropAlarm(): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `park${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

function queue(name: string) {
  const s = () => stub<QueueStub>(queueDOName(testEnv, name));
  return {
    enqueue: (taskId: string, payload: unknown = null) =>
      s().enqueue({
        env: testEnv,
        queue: name,
        taskId,
        payload: superjson.stringify(payload),
      }),
    stats: () => s().stats(),
    advanceClock: (ms: number) => s().advanceClock(ms),
  };
}

/**
 * Every call gets a fresh stub, because a Durable Object reset invalidates the
 * old one. The polling loop absorbs a lost attempt on its own.
 */
async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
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
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

const SLEEP_MS = parseDuration("2 days");

/**
 * Strand a parked run the way a lost alarm does: take the alarm away, then move
 * the run's own clock past the moment it was waiting for. The order matters.
 * `advanceClock` re-enters the wake path only when an alarm was pending, so
 * dropping it first is what leaves the run genuinely stuck rather than merely
 * late, and the assertion after this call is what proves it.
 */
async function strand(runId: RunId, byMs: number): Promise<void> {
  expect(await runStub(runId).dropAlarm()).toBe(true);
  await runStub(runId).advanceClock(byMs);
}

describe("parked queue items", () => {
  it("recovers a sleeper whose run alarm was lost", async () => {
    const q = queue("solo");
    const { runId } = await q.enqueue("drip");
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    // The item is parked, which is the state with no sweep behind it. The
    // run reports `waiting` before its release reaches the queue, so this
    // waits for the release to land.
    await waitFor(() => q.stats(), (s) => s.parked === 1);

    await strand(runId, SLEEP_MS + 1_000);
    // Nothing recovers it on its own: its alarm is gone, and reading the run
    // does not resume it. This is the stranded state, asserted rather than
    // assumed, so the recovery below cannot be an accident of timing.
    expect((await runStub(runId).getState()).status).toBe("waiting");

    // The queue is the only object left holding the fact that this run was due
    // back. Its dispatch alarm is what notices.
    await q.advanceClock(SLEEP_MS + PARKED_GRACE_MS + 1_000);

    const done = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("AB");
    await waitFor(() => q.stats(), (s) => s.pending + s.executing + s.parked === 0);
  });

  it("recovers a step-retry backoff, which the lease watchdog cannot see", async () => {
    const q = queue("solo");
    const before = counters["retry-probe.attempts"] ?? 0;
    const { runId } = await q.enqueue("retry-probe");

    // A backoff parks the item while the run still reports `running`: the
    // attempt is open, only the step is waiting. That combination is precisely
    // what the lease watchdog cannot reach, because the lease is already gone.
    await waitFor(() => q.stats(), (s) => s.parked === 1);
    const parked = await runStub(runId).getState();
    expect(parked.status).toBe("running");
    expect((await q.stats()).executing).toBe(0);

    const backoff = parseDuration("30m");
    await strand(runId, backoff + 1_000);
    expect((await runStub(runId).getState()).status).toBe("running");

    await q.advanceClock(backoff + PARKED_GRACE_MS + 1_000);

    const done = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("recovered");
    // The step ran a second time rather than the run restarting from scratch.
    expect((counters["retry-probe.attempts"] ?? 0) - before).toBe(2);
  });

  it("re-kicks a run whose latest pass was abandoned with one pass, not two", async () => {
    // The re-kick sends `start` and then `resume`. A start that finds the
    // run's latest pass abandoned runs a pass itself, and a resume straight
    // after it would run a second, skipping whatever the first parked on.
    const q = queue("solo");
    const { runId } = await q.enqueue("many-passes");
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    await waitFor(() => q.stats(), (s) => s.parked === 1);
    const passOf = () =>
      runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) =>
        Number(readRun(state)!.pass)
      );
    const parkedAt = await passOf();

    await strand(runId, 61_000);
    // The wake that was due opened a pass and its object reset under it.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      editRun(state, (run) => {
        run.pass += 1;
        run.passLog = { ...run.passLog, pass: run.pass };
      });
    });
    // The reset itself, in a call of its own so the write above is kept.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      try {
        state.abort("reset under the wake's pass");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    await q.advanceClock(61_000 + PARKED_GRACE_MS + 1_000);

    // One pass for the abandoned one, which parks on the next sleep.
    await waitFor(passOf, (p) => p >= parkedAt + 2);
    await waitFor(() => q.stats(), (s) => s.parked === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(await passOf()).toBe(parkedAt + 2);
    expect((await runStub(runId).getState()).status).toBe("waiting");
  });

  it("leaves a legitimately parked wait alone until its time", async () => {
    const q = queue("solo");
    const before = counters["parked-probe.body"] ?? 0;
    const { runId } = await q.enqueue("parked-probe");
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    // The release lands after the run reports `waiting`. Moving the queue's
    // clock before it does would find the item still executing and its lease
    // long expired.
    await waitFor(() => q.stats(), (s) => s.parked === 1);
    // One body entry, the pass that parked.
    expect((counters["parked-probe.body"] ?? 0) - before).toBe(1);

    // Well into the wait and well past the grace period on its own, but nowhere
    // near the resume time. A watchdog that swept on age rather than on the
    // recorded resume time would fire here.
    await q.advanceClock(parseDuration("1 day"));
    await q.advanceClock(PARKED_GRACE_MS * 5);

    expect((await runStub(runId).getState()).status).toBe("waiting");
    expect((await q.stats()).parked).toBe(1);
    // The proof: the body was never re-entered, so nothing woke this run. A
    // false re-kick would have replayed the pass and parked again, which looks
    // identical from the status alone.
    expect((counters["parked-probe.body"] ?? 0) - before).toBe(1);

    // And it still recovers once it is genuinely overdue.
    await strand(runId, SLEEP_MS + 1_000);
    await q.advanceClock(SLEEP_MS + PARKED_GRACE_MS + 1_000);
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "completed");
    expect((counters["parked-probe.body"] ?? 0) - before).toBe(2);
  });
});
