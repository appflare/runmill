/**
 * Retiring a code-defined schedule that the code no longer defines (#12):
 * a reconcile deactivates it, leaves dynamic and app schedules alone,
 * follows the same-version rule as configuring one, never rejects over it,
 * and does nothing while no code has registered its schedules. A schedule
 * added back is active again. The test engine's reconcile does the same.
 *
 * Most tests pass the schedule set explicitly (`reconcileScheduleSet`), as a
 * deploy whose code holds just those schedules would, because the fixtures'
 * `createRunmill` registers schedules of its own for the whole file.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alertDOName,
  retryDOCall,
  scheduleDOName,
  setTestEnvOverride,
  type ScheduleState,
} from "@runmill/engine";
import { reconcileSchedules, schedule, schedules } from "../src/index";
import { registerApp, removeApp } from "../src/apps";
import { createRunmillHandler } from "../src/handler";
import { reconcileScheduleSet } from "../src/schedule";
import { createTestEngine } from "../src/test/index";
import { sendDigest } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

interface ScheduleStub {
  advanceClock(ms: number): Promise<void>;
  scheduleState(): Promise<ScheduleState>;
}

/** A fresh environment per test, because a reconcile looks at every schedule in its environment. */
const freshEnv = () => `retire-${crypto.randomUUID().slice(0, 8)}`;
const varsFor = (name: string): Record<string, unknown> => ({
  ...(env as unknown as Record<string, unknown>),
  RUNMILL_ENV: name,
});
const stub = (envName: string, key: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub;
const state = (envName: string, key: string) => retryDOCall(() => stub(envName, key).scheduleState());
const advance = (envName: string, key: string, ms: number) => retryDOCall(() => stub(envName, key).advanceClock(ms));
/** The schedule objects of `envName` run Worker version `id`, as during a gradual deployment. */
const objectsRun = (envName: string, id: string | undefined) =>
  setTestEnvOverride(
    envName,
    id === undefined ? undefined : { ...varsFor(envName), CF_VERSION_METADATA: { id, tag: "", timestamp: "2026-12-01T00:00:00.000Z" } }
  );

const retired = schedule({ id: "retire-me", every: "15m", run: () => "tick" });
const kept = schedule({ id: "retire-kept", every: "15m", run: () => "tick" });
const switchedOff = schedule({ id: "retire-off", every: "15m", enabled: () => false, run: () => "tick" });

/** What each test logged; captured so a test can read it. */
const logs: Record<"log" | "warn" | "error", unknown[][]> = { log: [], warn: [], error: [] };
const originals = { log: console.log, warn: console.warn, error: console.error };
beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) {
    logs[level] = [];
    console[level] = (...args: unknown[]) => void logs[level].push(args);
  }
});
afterEach(() => void Object.assign(console, originals));

describe("a schedule removed from the code", () => {
  it("stops ticking at the next reconcile, and runs again once added back", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired, kept] });
    expect((await state(name, retired.id)).active).toBe(true);

    const result = await reconcileScheduleSet(vars, { handles: [kept] });
    expect(result).toMatchObject({ refused: [], failed: [] });
    const after = await state(name, retired.id);
    expect(after.active).toBe(false);
    expect(after.nextTick).toBeUndefined();
    expect(after.removedAt).toBeTypeOf("number");
    // Its specification is kept: it was deactivated, not deleted.
    expect(after.everyMs).toBe(15 * 60_000);
    expect((await state(name, kept.id)).active).toBe(true);

    await advance(name, retired.id, 31 * 60_000);
    expect((await state(name, retired.id)).lastTick).toBeUndefined();

    await reconcileScheduleSet(vars, { handles: [retired, kept] });
    const back = await state(name, retired.id);
    expect(back.active).toBe(true);
    expect(back.removedAt).toBeUndefined();
  });

  it("is retired by the public reconcileSchedules, which registers the fixtures' schedules", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired] });
    const result = await reconcileSchedules(vars);
    expect(result.applied.length).toBeGreaterThan(0);
    expect(result.failed).toEqual([]);
    expect((await state(name, retired.id)).active).toBe(false);
  });

  it("keeps a schedule the code still defines with enabled: () => false, without marking it removed", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [switchedOff, kept] });
    await reconcileScheduleSet(vars, { handles: [switchedOff, kept] });
    const off = await state(name, switchedOff.id);
    expect(off.active).toBe(false);
    expect(off.removedAt).toBeUndefined();
    expect(off.everyMs).toBe(15 * 60_000);
    expect(logs.log).toEqual([]);
  });

  it("leaves dynamic schedules alone", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await schedules.create(sendDigest, { id: "kept", every: "1h", payload: { userId: "u" }, env: vars });
    await reconcileScheduleSet(vars, { handles: [] });
    const dynamic = await schedules.get(sendDigest, { id: "kept", env: vars });
    expect(dynamic?.active).toBe(true);
  });

  it("leaves a schedule that a registered app declares alone, until the app is removed", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await registerApp(vars, {
      version: 1,
      app: "retire-app",
      url: "https://retire-app.local/api/runmill",
      queues: {},
      tasks: [
        { id: "app-beat", kind: "schedule", queue: "app-beat", hasSchema: false, schedule: { everyMs: 900_000 } },
      ],
    });
    expect((await state(name, "app-beat")).active).toBe(true);
    await reconcileScheduleSet(vars, { handles: [] });
    expect((await state(name, "app-beat")).active).toBe(true);

    await removeApp(vars, "retire-app");
    await reconcileScheduleSet(vars, { handles: [] });
    expect((await state(name, "app-beat")).active).toBe(false);
  });

  it("is retired when an app serves its id only as a plain task", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired] });
    await registerApp(vars, {
      version: 1,
      app: "retire-task-app",
      url: "https://retire-task-app.local/api/runmill",
      queues: {},
      tasks: [{ id: retired.id, kind: "task", queue: retired.id, hasSchema: false }],
    });
    await reconcileScheduleSet(vars, { handles: [] });
    expect((await state(name, retired.id)).active).toBe(false);
  });

  it("is refused by code on another Worker version than its object runs, and retired by its own", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    try {
      // v2 has the schedule; its object moved to v2.
      objectsRun(name, "v2");
      await reconcileScheduleSet(vars, { handles: [retired], version: "v2" });
      // An isolate still on v1, whose code lacks it, changes nothing, and does not reject.
      const old = await reconcileScheduleSet(vars, { handles: [], version: "v1" });
      expect(old.refused).toEqual([{ refused: true, key: retired.id, runs: "v2" }]);
      expect(old.failed).toEqual([]);
      expect((await state(name, retired.id)).active).toBe(true);

      // A rollback: the objects run v1 again, and v1's code retires what only v2 defined.
      objectsRun(name, "v1");
      const rolledBack = await reconcileScheduleSet(vars, { handles: [], version: "v1" });
      expect(rolledBack.refused).toEqual([]);
      expect((await state(name, retired.id)).active).toBe(false);
    } finally {
      objectsRun(name, undefined);
    }
  });

  it("reports a hub that cannot be read without rejecting the reconcile", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired] });
    const hubId = env.RUNMILL.idFromName(alertDOName(name));
    const broken = new Proxy(
      {},
      { get: () => async () => { throw new Error("hub down"); } }
    );
    const ns = {
      idFromName: (n: string) => env.RUNMILL.idFromName(n),
      get: (id: DurableObjectId) => (id.equals(hubId) ? broken : env.RUNMILL.get(id)),
    };
    const result = await reconcileScheduleSet({ ...vars, RUNMILL: ns }, { handles: [kept] });
    expect(result.applied).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.key).toBeUndefined();
    expect(String(result.failed[0]!.error)).toContain("hub down");
    expect(logs.error).toHaveLength(1);
    expect((await state(name, retired.id)).active).toBe(true);
    expect((await state(name, kept.id)).active).toBe(true);
  });

  it("reports a schedule that cannot be deactivated, and still deactivates the others", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired, kept] });
    const stuckId = env.RUNMILL.idFromName(scheduleDOName(name, retired.id));
    const ns = {
      idFromName: (n: string) => env.RUNMILL.idFromName(n),
      get: (id: DurableObjectId) =>
        id.equals(stuckId)
          ? { retireSchedule: async () => { throw new Error("schedule down"); } }
          : env.RUNMILL.get(id),
    };
    const result = await reconcileScheduleSet({ ...vars, RUNMILL: ns }, { handles: [] });
    expect(result.failed.map((f) => f.key)).toEqual([retired.id]);
    expect((await state(name, retired.id)).active).toBe(true);
    expect((await state(name, kept.id)).active).toBe(false);
  });

  it("is retired by the test engine's reconcile too", async () => {
    const engine = await createTestEngine();
    await reconcileScheduleSet(varsFor(engine.internalEnv), { handles: [retired] });
    expect((await state(engine.internalEnv, retired.id)).active).toBe(true);
    await engine.reconcileSchedules();
    expect((await state(engine.internalEnv, retired.id)).active).toBe(false);
  });
});

describe("the dashboard's schedules API", () => {
  const handler = createRunmillHandler();
  const list = async (vars: Record<string, unknown>, query = "") => {
    const res = await handler(
      new Request(`https://app/admin/runmill/api/schedules${query}`, {
        headers: { Authorization: "Bearer rm_test_key" },
      }),
      { ...vars, RUNMILL_API_KEY: "rm_test_key" }
    );
    expect(res?.status).toBe(200);
    return (await res!.json()) as { schedules: Array<{ key: string }>; removed?: Array<Record<string, unknown>> };
  };

  it("lists a schedule removed from the code with removedAt, until the code defines it again", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired, kept] });
    expect((await list(vars)).removed).toEqual([]);

    await reconcileScheduleSet(vars, { handles: [kept] });
    const { removedAt } = await state(name, retired.id);
    const body = await list(vars);
    expect(body.removed).toEqual([
      {
        kind: "code",
        id: retired.id,
        key: retired.id,
        taskId: retired.id,
        every: "15m",
        everyMs: 15 * 60_000,
        active: false,
        removedAt,
      },
    ]);
    expect(body.schedules.map((s) => s.key)).not.toContain(retired.id);
    // A task filter applies to it; later pages and dynamic-only listings leave it out.
    expect((await list(vars, `?task=${kept.id}`)).removed).toEqual([]);
    expect((await list(vars, "?kind=dynamic")).removed).toBeUndefined();

    await reconcileScheduleSet(vars, { handles: [retired, kept] });
    expect((await list(vars)).removed).toEqual([]);
  });
});

describe("a reconcile before createRunmill registered any schedule", () => {
  it("applies nothing and retires nothing, and says so", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await reconcileScheduleSet(vars, { handles: [retired] });
    // A module instance no createRunmill has run in, as before a lazy engine loads.
    vi.resetModules();
    const fresh = await import("../src/schedule");
    const result = await fresh.reconcileSchedules(vars);
    expect(result).toEqual({ applied: [], refused: [], failed: [] });
    expect((await state(name, retired.id)).active).toBe(true);
    expect(logs.warn.flat().join(" ")).toContain("before createRunmill registered the schedules");
  });
});
