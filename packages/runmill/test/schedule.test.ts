/**
 * Static schedule reconciliation, environment gating, interval ticks, and
 * manual schedule triggers.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { retryDOCall, setTestEnvOverride } from "@runmill/engine";
import { reconcileSchedules, schedule } from "../src/index";
import { reconcileSchedulesOnOwnVersion } from "../src/schedule";
import { heartbeat, nightlyCleanup, spreadTicks, ticks } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

interface ScheduleStub {
  advanceClock(ms: number): Promise<void>;
  scheduleState(): Promise<{ active: boolean; nextTick?: number }>;
}

const testVars = () => env as unknown as Record<string, unknown>;
// The pool occasionally invalidates live objects mid-run ("worker.ts changed");
// a broken stub stays broken, so every call fetches a fresh one and retries.
const scheduleCall = <T>(id: string, fn: (stub: ScheduleStub) => Promise<T>) =>
  retryDOCall(() =>
    fn(
      env.RUNMILL.get(env.RUNMILL.idFromName(`sdktest:schedule:${id}`)) as unknown as ScheduleStub
    )
  );
const scheduleStub = (id: string): ScheduleStub => ({
  advanceClock: (ms) => scheduleCall(id, (s) => s.advanceClock(ms)),
  scheduleState: () => scheduleCall(id, (s) => s.scheduleState()),
});

describe("schedules", () => {
  it("arms by default and applies enabled per environment", async () => {
    const states = await reconcileSchedules(testVars());
    // heartbeat, nightly-cleanup, spread-beat, and fx-schedule from the
    // runmill/effect fixtures.
    expect(states).toHaveLength(4);

    // A schedule without `enabled` is active in any environment.
    const hb = await scheduleStub("heartbeat").scheduleState();
    expect(hb.active).toBe(true);
    expect(hb.nextTick).toBeGreaterThan(Date.now());

    // The production-only schedule stays inactive in "sdktest".
    const nightly = await scheduleStub("nightly-cleanup").scheduleState();
    expect(nightly.active).toBe(false);
  });

  it("an automatic reconcile is refused by schedule objects on another Worker version", async () => {
    const version = (id: string) => ({ id, tag: "", timestamp: "2026-12-01T00:00:00.000Z" });
    // The schedule objects run v2, as during a gradual deployment.
    setTestEnvOverride("sdktest", { ...testVars(), CF_VERSION_METADATA: version("v2") });
    try {
      await expect(
        reconcileSchedulesOnOwnVersion({ ...testVars(), CF_VERSION_METADATA: version("v1") })
      ).rejects.toThrow(/runs on Worker version v2, not v1/);
      const states = await reconcileSchedulesOnOwnVersion({ ...testVars(), CF_VERSION_METADATA: version("v2") });
      expect(states).toHaveLength(4);
    } finally {
      setTestEnvOverride("sdktest", undefined);
    }
  });

  it("fires on schedule with a real Date scheduledAt", async () => {
    await reconcileSchedules(testVars());
    const before = ticks.length;
    await scheduleStub("heartbeat").advanceClock(16 * 60_000);

    const deadline = Date.now() + 20_000;
    while (ticks.length === before) {
      if (Date.now() > deadline) throw new Error("schedule never fired");
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(ticks[ticks.length - 1]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("fires a schedule whose task dispatches through a sharded queue", async () => {
    await reconcileSchedules(testVars());
    const before = spreadTicks.length;
    await scheduleStub("spread-beat").advanceClock(16 * 60_000);

    const deadline = Date.now() + 20_000;
    while (spreadTicks.length === before) {
      if (Date.now() > deadline) throw new Error("sharded schedule never fired");
      await new Promise((r) => setTimeout(r, 15));
    }
  });

  it("a schedule is manually triggerable like any task", async () => {
    const run = await nightlyCleanup.trigger(
      { scheduledAt: new Date() },
      { env: testVars() }
    );
    expect(await run.result()).toBe("cleaned");
  });
});

describe("defining a schedule", () => {
  it("refuses a cron with a year field where it is written, and says to trigger with a delay", () => {
    expect(() => schedule({ id: "once-in-2030", cron: "0 0 9 1 1 * 2030", run: () => undefined })).toThrow(
      /year field.*trigger the task with a `delay`/
    );
  });
});
