/**
 * Retiring a code-defined schedule that the code no longer defines (#12):
 * a reconcile deactivates it, leaves dynamic schedules alone, never lets an
 * older Worker version retire a schedule a newer one configured, and a
 * schedule added back is active again. The test engine's reconcile does the
 * same.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { retryDOCall, scheduleDOName, type ScheduleState } from "@runmill/engine";
import { reconcileSchedules, schedule, schedules } from "../src/index";
import { registerApp } from "../src/apps";
import { registerSchedules, unregisterSchedules } from "../src/schedule";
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

/**
 * A fresh environment per test, because a reconcile looks at every schedule
 * in its environment. `uploadedAt` stands in for the Worker version's upload
 * time, as `CF_VERSION_METADATA` reports it.
 */
const freshEnv = () => `retire-${crypto.randomUUID().slice(0, 8)}`;
const varsFor = (name: string, uploadedAt?: number) => {
  const vars: Record<string, unknown> = { ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: name };
  if (uploadedAt !== undefined) {
    vars.CF_VERSION_METADATA = {
      id: `v-${uploadedAt}`,
      tag: "",
      timestamp: new Date(uploadedAt).toISOString(),
    };
  }
  return vars;
};
const state = (envName: string, key: string) =>
  retryDOCall(() =>
    (env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub).scheduleState()
  );
const advance = (envName: string, key: string, ms: number) =>
  retryDOCall(() =>
    (env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub).advanceClock(ms)
  );

const retired = schedule({ id: "retire-me", every: "15m", run: () => "tick" });
const added = schedule({ id: "retire-added", every: "15m", run: () => "tick" });

afterEach(() => unregisterSchedules([retired.id, added.id]));

describe("a schedule removed from the code", () => {
  it("stops ticking at the next reconcile, and runs again once added back", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    registerSchedules([retired]);
    await reconcileSchedules(vars);
    expect((await state(name, retired.id)).active).toBe(true);

    unregisterSchedules([retired.id]);
    await reconcileSchedules(vars);
    const after = await state(name, retired.id);
    expect(after.active).toBe(false);
    expect(after.nextTick).toBeUndefined();
    expect(after.removedAt).toBeTypeOf("number");
    // Its specification is kept: it was deactivated, not deleted.
    expect(after.everyMs).toBe(15 * 60_000);

    await advance(name, retired.id, 31 * 60_000);
    expect((await state(name, retired.id)).lastTick).toBeUndefined();

    registerSchedules([retired]);
    await reconcileSchedules(vars);
    const back = await state(name, retired.id);
    expect(back.active).toBe(true);
    expect(back.removedAt).toBeUndefined();
  });

  it("leaves dynamic schedules alone", async () => {
    const name = freshEnv();
    const vars = varsFor(name);
    await schedules.create(sendDigest, { id: "kept", every: "1h", payload: { userId: "u" }, env: vars });
    await reconcileSchedules(vars);
    const dynamic = await schedules.get(sendDigest, { id: "kept", env: vars });
    expect(dynamic?.active).toBe(true);
  });

  it("leaves a schedule that a registered app declares alone", async () => {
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
    await reconcileSchedules(vars);
    expect((await state(name, "app-beat")).active).toBe(true);
  });

  it("is not retired by a Worker version older than the one that configured it", async () => {
    const name = freshEnv();
    const v1 = Date.UTC(2026, 11, 1);
    const v2 = v1 + 86_400_000;
    const v3 = v2 + 86_400_000;
    // v2 adds a schedule while an isolate on v1, which lacks it, still reconciles.
    registerSchedules([added]);
    await reconcileSchedules(varsFor(name, v2));
    unregisterSchedules([added.id]);
    await reconcileSchedules(varsFor(name, v1));
    expect((await state(name, added.id)).active).toBe(true);
    // Nor by a Worker that reports no version at all.
    await reconcileSchedules(varsFor(name));
    expect((await state(name, added.id)).active).toBe(true);

    // The version that configured it, or a newer one, may.
    await reconcileSchedules(varsFor(name, v3));
    expect((await state(name, added.id)).active).toBe(false);
  });

  it("is retired by the same version that last configured it", async () => {
    const name = freshEnv();
    const v1 = Date.UTC(2026, 11, 1);
    registerSchedules([retired]);
    await reconcileSchedules(varsFor(name, v1));
    unregisterSchedules([retired.id]);
    await reconcileSchedules(varsFor(name, v1));
    expect((await state(name, retired.id)).active).toBe(false);
  });

  it("is retired by the test engine's reconcile too", async () => {
    const engine = await createTestEngine();
    registerSchedules([retired]);
    await engine.reconcileSchedules();
    expect((await state(engine.internalEnv, retired.id)).active).toBe(true);
    unregisterSchedules([retired.id]);
    await engine.reconcileSchedules();
    expect((await state(engine.internalEnv, retired.id)).active).toBe(false);
  });
});
