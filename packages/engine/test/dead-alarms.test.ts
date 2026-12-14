/**
 * An alarm storage reports that will never fire.
 *
 * An alarm whose handler threw through all the platform's retries goes on
 * being reported at its old time, and never fires again (pinned workerd:
 * six retries over about 140 s, then `getAlarm()` keeps the spent time). An
 * object that skips `setAlarm` because an alarm is "already set sooner" then
 * loses everything it arms after: a run's wake, a token's delivery backstop,
 * the alert hub's expiry and retries. `setDeadAlarm` makes storage report
 * such a time to the objects of one environment until each sets an alarm.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";
import { alertDOName, queueDOName, runDOName, setChaosInjector, tokenDOName, type RunId } from "../src/index";
import { setAlarmFault, setDeadAlarm } from "../src/test-hooks";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

let uniq = 0;
const fresh = (tag: string) => `dead${Date.now()}${++uniq}${tag}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = (ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name));

type Stub = Record<string, (a?: unknown) => Promise<unknown>>;
const stub = (ns: DurableObjectNamespace, name: string) => raw(ns, name) as unknown as Stub;

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read().catch(() => undefined);
    if (v !== undefined && done(v)) return v;
    if (Date.now() > deadline) throw new Error(`${what}; last: ${JSON.stringify(v)}`);
    await sleep(40);
  }
}

async function reset(ns: DurableObjectNamespace, name: string): Promise<void> {
  await runInDurableObject(raw(ns, name), async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/** A run of `approval`, parked on token `tok-1`. */
async function parkedRun(ns: DurableObjectNamespace, e: string): Promise<RunId> {
  const { runId } = (await stub(ns, queueDOName(e, "dead")).enqueue!({
    env: e,
    queue: "dead",
    taskId: "approval",
    payload: superjson.stringify(null),
  })) as { runId: RunId };
  await until(
    () => stub(ns, runDOName(e, runId)).getState!() as Promise<{ status: string }>,
    (s) => s.status === "waiting",
    10_000,
    "the run never parked"
  );
  return runId;
}

const statusOf = (ns: DurableObjectNamespace, e: string, runId: RunId) =>
  stub(ns, runDOName(e, runId)).getState!() as Promise<{ status: string }>;
const approve = (ns: DurableObjectNamespace, e: string) =>
  stub(ns, tokenDOName(e, "tok-1")).completeTokenById!({
    env: e,
    key: "tok-1",
    resultJson: superjson.stringify({ ok: true, by: "test" }),
  });

describe("an alarm storage reports that will never fire", () => {
  let deadEnv = "";
  afterEach(() => {
    setDeadAlarm(deadEnv, undefined);
    setChaosInjector(deadEnv, undefined);
  });

  it("does not keep a run waiting for good: a token completed after its alarm died wakes it", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("run"));
    const runId = await parkedRun(ns, e);
    // The run's alarm dies: none is live, and storage reports one 134 s gone.
    await runInDurableObject(raw(ns, runDOName(e, runId)), async (_i, state) => state.storage.deleteAlarm());
    setDeadAlarm(e, Date.now() - 134_000);
    expect(await approve(ns, e)).toBe(true);
    await until(() => statusOf(ns, e, runId), (s) => s.status === "completed", 15_000, "the run never woke");
  });

  it("does not lose a token's delivery backstop: a delivery its object reset in the middle of goes on", { timeout: 60_000 }, async () => {
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("token"));
    const runId = await parkedRun(ns, e);
    const token = tokenDOName(e, "tok-1");
    setDeadAlarm(e, Date.now() - 134_000);
    // The offer to the run is held, and the token object resets meanwhile:
    // only the backstop the delivery armed first can carry it on.
    setChaosInjector(e, {
      seed: 1,
      rate: 1,
      methods: ["completeWaitpoint"],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    const call = approve(ns, e).catch(() => "reset");
    await sleep(300);
    await reset(ns, token);
    await call;
    await until(() => statusOf(ns, e, runId), (s) => s.status === "completed", 20_000, "the delivery never went on");
  });

  it("does not stop the alert hub arming its alarm for an occurrence it remembers", { timeout: 30_000 }, async () => {
    // No alert rules here, so routing the event arms nothing of its own.
    const ns = env.RUNMILL;
    const e = (deadEnv = fresh("alert"));
    const hub = alertDOName(e);
    setDeadAlarm(e, Date.now() - 134_000);
    await stub(ns, hub).notifyAlert!({
      env: e,
      event: {
        type: "run.failed",
        taskId: "simple",
        runId: "run_deadalert",
        error: { name: "Error", message: "boom" },
        at: Date.now(),
      },
    });
    // The occurrence is remembered until it expires, and only the alarm
    // expires it.
    const live = await runInDurableObject(raw(ns, hub), async (_i, state) => state.storage.getAlarm());
    expect(live).not.toBeNull();
  });
});

describe("an alarm handler that fails", () => {
  afterEach(() => setAlarmFault(undefined));

  // The platform retries a handler that throws six times, about 140 s in all,
  // then gives up on that alarm. A handler that sets an alarm and throws gets
  // no retries; the alarm it set fires instead (pinned workerd).
  const fail = async (e: string, runId: RunId, retryCount: number) => {
    const name = runDOName(e, runId);
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => state.storage.deleteAlarm());
    setAlarmFault(e);
    const thrown = await runInDurableObject(raw(env.RUNMILL, name), async (instance) =>
      (instance as unknown as { alarm(info: AlarmInvocationInfo): Promise<void> })
        .alarm({ retryCount, isRetry: retryCount > 0, scheduledTime: Date.now() })
        .then(() => false, () => true)
    );
    setAlarmFault(undefined);
    const at = await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => state.storage.getAlarm());
    return { thrown, at, inS: at === null ? undefined : Math.round((at - Date.now()) / 1000) };
  };

  it("leaves a later alarm armed when the platform's last retry fails, and returns", { timeout: 30_000 }, async () => {
    const e = fresh("lasttry");
    const runId = await parkedRun(env.RUNMILL, e);
    const { thrown, at } = await fail(e, runId, 6);
    // With the alarm in place the handler returns: one set by a handler that
    // returns is sure to fire.
    expect(thrown).toBe(false);
    expect(at).not.toBeNull();
    expect(at! - Date.now()).toBeGreaterThan(30_000);
    expect(at! - Date.now()).toBeLessThanOrEqual(60_000);
    // The run still wakes when its token is completed.
    expect(await approve(env.RUNMILL, e)).toBe(true);
    await until(() => statusOf(env.RUNMILL, e, runId), (s) => s.status === "completed", 15_000, "the run never woke");
  });

  it("sets nothing on an earlier failure, which the platform retries itself", { timeout: 30_000 }, async () => {
    const e = fresh("earlytry");
    const runId = await parkedRun(env.RUNMILL, e);
    expect(await fail(e, runId, 2)).toMatchObject({ thrown: true, at: null });
  });

  it("puts the alarm back twice as far each time in a row, across a new instance", { timeout: 30_000 }, async () => {
    // An idle object is evicted long before the alarm put back fires, so a
    // count held in memory would start at a minute every time.
    const e = fresh("backoff");
    const runId = await parkedRun(env.RUNMILL, e);
    const name = runDOName(e, runId);
    expect((await fail(e, runId, 6)).inS).toBe(60);
    await reset(env.RUNMILL, name);
    expect((await fail(e, runId, 6)).inS).toBe(120);
    await reset(env.RUNMILL, name);
    expect((await fail(e, runId, 6)).inS).toBe(240);
  });

  it("starts at a minute again once an alarm put back has long since gone through", { timeout: 30_000 }, async () => {
    const e = fresh("newrow");
    const runId = await parkedRun(env.RUNMILL, e);
    const name = runDOName(e, runId);
    expect((await fail(e, runId, 6)).inS).toBe(60);
    expect((await fail(e, runId, 6)).inS).toBe(120);
    // The last give-up was an hour ago: its alarm, due two minutes after
    // it, went through, and this failure is a new one.
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      const last = (await state.storage.get<{ n: number; at: number }>("runmill:alarm_give_up"))!;
      expect(last.n).toBe(2);
      await state.storage.put("runmill:alarm_give_up", { n: last.n, at: Date.now() - 3_600_000 });
    });
    expect((await fail(e, runId, 6)).inS).toBe(60);
  });
});
