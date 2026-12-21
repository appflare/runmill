/**
 * `step.do(id, { once: true }, fn)`: an attempt whose pass is cut off while
 * the callback runs is not run again. The start is stored before the
 * callback, so the pass after the cut finds an attempt with no outcome and
 * fails the step with `StepOutcomeUnknown`. A failure the callback reported
 * is stored as usual and retried. The cut is a reset of the run object, as
 * in `run-store-resets.test.ts`; an app pass is cut by breaking its stream.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  queueDOName,
  runDOName,
  type AppManifest,
  type MemoEntry,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { appControl, appCounters, appHold, appRegistry, resetHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  resume(): Promise<unknown>;
  getState(): Promise<RunSnapshot>;
  getTrace(): Promise<RunTrace>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `steponce${++uniq}`;
});

const object = (name: string, ns = env.RUNMILL) => ns.get(ns.idFromName(name));
const runStub = (runId: RunId, ns = env.RUNMILL) => object(runDOName(testEnv, runId), ns) as unknown as RunStub;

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
    const v = await settled(read).catch(() => undefined as T);
    if (v !== undefined && ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function reset(name: string): Promise<void> {
  await runInDurableObject(object(name), async (_i, state) => {
    try {
      state.abort("reset inside a once step");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/** Start a `once-points` run and wait for it to settle, resetting it once if it stops in the step. */
async function onceRun(payload: { failFirst?: boolean; holdOn?: number; uncaught?: boolean; hold: boolean }) {
  const runId: RunId = `run_step-once-${uniq}`;
  const key = `${testEnv}:${runId}`;
  let reached!: () => void;
  const there = new Promise<void>((r) => (reached = r));
  if (payload.hold) resetHold.holds.set(key, { at: "in once step", reached });
  const { hold: _hold, ...rest } = payload;
  void runStub(runId)
    .start({ env: testEnv, runId, taskId: "once-points", payload: superjson.stringify({ key, ...rest }) })
    .catch(() => {});
  let held: RunSnapshot | undefined;
  if (payload.hold) {
    await there;
    held = await runStub(runId).getState();
    await reset(runDOName(testEnv, runId));
    await settled(() => runStub(runId).resume());
  }
  const done = await until(
    () => runStub(runId).getState(),
    (s) => s.status === "completed" || s.status === "failed",
    "the run never settled"
  );
  return { done, held, ran: resetHold.bodies.get(`${key}:charge`), trace: await settled(() => runStub(runId).getTrace()) };
}

const charge = (s: RunSnapshot): MemoEntry | undefined => s.steps.find((e) => e.id === "charge");

describe("a once step", () => {
  it("cut off in its callback fails with StepOutcomeUnknown on the next pass, having run once", async () => {
    const { done, held, ran, trace } = await onceRun({ hold: true });
    // The start was stored before the callback ran.
    expect(held!.steps.map((e) => [e.id, e.status, e.attempts, typeof e.startedAt])).toEqual([
      ["charge", "pending", 1, "number"],
    ]);
    expect(ran).toBe(1);
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe("unknown:charge:1");
    const step = charge(done)!;
    expect([step.status, step.attempts, step.error?.name, step.startedAt]).toEqual([
      "failed",
      1,
      "StepOutcomeUnknown",
      held!.steps[0]!.startedAt,
    ]);
    // The trace shows the attempt failed, from the start that was stored.
    const spans = trace.spans.filter((s) => s.kind === "step" && s.name === "charge");
    expect(spans.map((s) => [s.status, s.error?.name, s.startedAt])).toEqual([
      ["failed", "StepOutcomeUnknown", held!.steps[0]!.startedAt],
    ]);
  });

  it("left uncaught fails the run without a body retry", async () => {
    const { done, ran } = await onceRun({ hold: true, uncaught: true });
    expect(ran).toBe(1);
    expect(done.status).toBe("failed");
    expect(done.error?.name).toBe("StepOutcomeUnknown");
    expect(done.runAttempts).toBe(0);
  });

  it("whose callback threw is retried, and runs again", async () => {
    const { done, ran } = await onceRun({ hold: false, failFirst: true });
    expect(ran).toBe(2);
    expect(superjson.parse(done.output!)).toBe("charged:2");
    const step = charge(done)!;
    expect([step.status, step.attempts, step.startedAt]).toEqual(["completed", 2, undefined]);
  });

  it("cut off on its retry fails with the attempt that was cut off", async () => {
    const { done, ran } = await onceRun({ hold: true, failFirst: true, holdOn: 2 });
    expect(ran).toBe(2);
    expect(superjson.parse(done.output!)).toBe("unknown:charge:2");
    expect(charge(done)!.error?.name).toBe("StepOutcomeUnknown");
  });

  it("that completes stores one record, with no start left on it", async () => {
    const { done, ran } = await onceRun({ hold: false });
    expect(ran).toBe(1);
    expect(superjson.parse(done.output!)).toBe("charged:1");
    expect(charge(done)).toMatchObject({ status: "completed", attempts: 1 });
    expect(charge(done)!.startedAt).toBeUndefined();
  });
});

describe("a once step in an app pass", () => {
  /** Register the fake app and start `taskId` in it. */
  async function appRun(taskId: string, key: string, payload: Record<string, unknown> = {}, residentMs = 0): Promise<RunId> {
    appControl.mode = "normal";
    appControl.deadlineOnce = undefined;
    appControl.deadlineAlways = false;
    appControl.residentMs = residentMs;
    appControl.calls = [];
    appControl.ns = env.RUNMILL_APPS;
    const manifest: AppManifest = {
      version: 1,
      app: "bots",
      url: "https://bots.test/api/runmill",
      deploymentId: "dpl_test",
      tasks: Object.keys(appRegistry).map((id) => ({ id, kind: "task" as const, queue: id, hasSchema: false })),
      queues: {},
    };
    await (
      object(appsDOName(testEnv), env.RUNMILL_APPS) as unknown as {
        registerApp(args: { env: string; manifest: AppManifest }): Promise<unknown>;
      }
    ).registerApp({ env: testEnv, manifest });
    const { runId } = await (
      object(queueDOName(testEnv, taskId), env.RUNMILL_APPS) as unknown as {
        enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
      }
    ).enqueue({ env: testEnv, queue: taskId, taskId, payload: superjson.stringify({ key, ...payload }) });
    return runId;
  }

  it("stores its start in the engine before the callback runs, and a cut pass fails it", async () => {
    let reached!: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    appHold.reached = () => reached();
    const key = `${testEnv}:app`;
    const runId = await appRun("app-once", key);
    await atHold;
    appHold.reached = undefined;
    // The callback is running, and the engine already holds its start: the
    // app sent it by `commitStart` and waited for the answer.
    const held = await runStub(runId, env.RUNMILL_APPS).getState();
    expect(held.steps.map((e) => [e.id, e.status, typeof e.startedAt])).toEqual([["charge", "pending", "number"]]);
    // The same pass on a second runner, starting the same attempt: refused,
    // so that runner does not run the callback. The first runner's start,
    // sent again as the route's retry sends it, is answered as taken.
    const begin = appControl.calls[0]!;
    const stub = runStub(runId, env.RUNMILL_APPS) as unknown as {
      passStartStep(args: { pass: number; ticket: string; entry: MemoEntry }): Promise<void>;
    };
    const stored = held.steps[0]!;
    expect(stored.startId).toMatch(/^[0-9a-f-]{36}$/);
    // Another runner handed the same pass can compute the same start time
    // (an app's clock is `begin.now` plus its own elapsed time). Its start
    // carries its own id, so it is not taken for a resend.
    await expect(
      stub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry: { ...stored, startId: crypto.randomUUID() } })
    ).rejects.toThrow(/step start refused/);
    await expect(
      stub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry: { ...stored, startId: undefined } })
    ).rejects.toThrow(/step start refused/);
    await expect(
      stub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry: { ...stored, startedAt: stored.startedAt! + 1 } })
    ).rejects.toThrow(/step start refused/);
    await expect(
      stub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry: { ...stored, attempts: 2, startedAt: stored.startedAt! + 1 } })
    ).rejects.toThrow(/step start refused/);
    await stub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry: stored });
    appControl.cut!();
    const done = await until(
      () => runStub(runId, env.RUNMILL_APPS).getState(),
      (s) => s.status === "completed" || s.status === "failed",
      "the app run never settled",
      30_000
    );
    expect(superjson.parse(done.output!)).toBe("unknown:charge:1");
    expect(appCounters[`app-once.${key}`]).toBe(1);
    expect(appControl.calls.length).toBe(2);
    expect(charge(done)!.error?.name).toBe("StepOutcomeUnknown");
  });

  it("whose start the engine did not answer spends no attempt, and runs on the next pass", async () => {
    const key = `${testEnv}:quick`;
    appControl.startFailOnce = true;
    const runId = await appRun("app-once-quick", key);
    const done = await until(
      () => runStub(runId, env.RUNMILL_APPS).getState(),
      (s) => s.status === "completed" || s.status === "failed",
      "the app run never settled",
      30_000
    );
    // One attempt is allowed: the start that failed was not one.
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe("charged:1");
    expect(appCounters[`app-once-quick.${key}`]).toBe(1);
    expect(appControl.calls.length).toBe(2);
    expect(charge(done)).toMatchObject({ status: "completed", attempts: 1 });
  });

  it("refuses a start at a key the run holds for something other than a step", async () => {
    // `app-2fa` stays resident on a token wait, so its pass ticket is live.
    const token = `${testEnv}-code`;
    const runId = await appRun("app-2fa", `${testEnv}:2fa`, { token }, 5_000);
    const held = await until(
      () => runStub(runId, env.RUNMILL_APPS).getState(),
      (s) => s.steps.some((e) => e.kind !== "step" && e.status === "pending") && s.session?.state === "attached",
      "the app run never reached its wait"
    );
    const wait = held.steps.find((e) => e.kind !== "step")!;
    const begin = appControl.calls[0]!;
    const stub = runStub(runId, env.RUNMILL_APPS) as unknown as {
      passStartStep(args: { pass: number; ticket: string; entry: MemoEntry }): Promise<void>;
    };
    // Looks like the next attempt of a pending entry with no start, but the
    // entry is a wait: taking it would overwrite the wait with a step.
    await expect(
      stub.passStartStep({
        pass: begin.pass,
        ticket: begin.ticket,
        entry: { ...wait, kind: "step", attempts: wait.attempts + 1, startedAt: Date.now(), startId: crypto.randomUUID() },
      })
    ).rejects.toThrow(/step start refused/);
    const after = await runStub(runId, env.RUNMILL_APPS).getState();
    expect(after.steps.find((e) => e.key === wait.key)).toMatchObject({ kind: wait.kind, status: "pending" });
  });
});

