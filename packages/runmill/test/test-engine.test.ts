/**
 * Virtual time, step failure injection, waitpoint completion, task gating,
 * and schedule ticks in `createTestEngine`.
 */
import { describe, expect, it } from "vitest";
import { createTestEngine } from "../src/test";
import { TaskDisabledError } from "../src/index";
import { expense, heartbeat, onboardingDrip, prodOnly, sendReceipt, ticks } from "./fixtures/worker";
import { unhandledRejectionsDuring } from "./fixtures/unhandled";

describe("createTestEngine", () => {
  it("settles work before and after a timed wait", async () => {
    const engine = await createTestEngine();

    const run = await engine.trigger(onboardingDrip, { userId: "u1" });
    await engine.settle();
    expect(run.step("welcome-email").status).toBe("completed");
    expect(run.step("welcome-email").output).toBe("welcome:u1");
    expect(run.status).toBe("waiting"); // parked on wait.for("2 days")

    await engine.advance("2 days");
    await engine.settle();
    expect(run.step("nudge-email").status).toBe("completed");
    expect(run.status).toBe("completed");
    expect(await run.result()).toEqual({ done: true });
  });

  it("failStep injects failures; settle spans the retry backoffs", async () => {
    const engine = await createTestEngine();
    engine.failStep("welcome-email", { times: 2, error: new Error("smtp down") });

    const run = await engine.trigger(onboardingDrip, { userId: "u2" });
    await engine.settle(); // includes two exponential backoffs, virtually

    expect(run.step("welcome-email").attempts).toBe(3);
    expect(run.step("welcome-email").status).toBe("completed");
  });

  it("completes waitpoints by stable id", async () => {
    const engine = await createTestEngine();

    const run = await engine.trigger(expense, { key: "expense-e1", amount: 500 });
    await engine.settle();
    expect(run.status).toBe("waiting");

    await engine.completeWaitpoint("expense-e1", { approved: false, by: "boss" });
    await engine.settle();
    expect(run.status).toBe("completed");
    expect(await run.result()).toBe("rejected");
  });

  it("hands an early completion on a used id to a run created after virtual time moved", async () => {
    const engine = await createTestEngine();
    const first = await engine.trigger(expense, { key: "expense-reused", amount: 1 });
    await engine.settle();
    await engine.completeWaitpoint("expense-reused", { approved: true, by: "a" });
    await engine.settle();
    expect(first.status).toBe("completed");

    await engine.advance("1h");
    const next = await engine.trigger(expense, { key: "expense-reused", amount: 2 }, { delay: "10m" });
    // Its own completion, before it parks.
    await engine.completeWaitpoint("expense-reused", { approved: true, by: "b" });
    await engine.advance("10m");
    await engine.settle();
    expect(next.status).toBe("completed");
    expect(await next.result()).toBe("approved by b");
  });

  it("reports a delayed run as queued until it starts, with no unhandled rejection", async () => {
    const engine = await createTestEngine();
    const rejections = await unhandledRejectionsDuring(async () => {
      const run = await engine.trigger(sendReceipt, { orderId: "delayed-1", to: "a@b.c" }, { delay: "30m" });
      await engine.settle();
      expect(run.status).toBe("queued");

      await engine.advance("30m");
      await engine.settle();
      expect(run.status).toBe("completed");
      expect(await run.result()).toEqual({ sent: true, to: "a@b.c" });
    });
    expect(rejections).toEqual([]);
  });

  it("honors enabled predicates under env name \"test\"", async () => {
    const engine = await createTestEngine();
    await expect(engine.trigger(prodOnly, undefined as void)).rejects.toBeInstanceOf(
      TaskDisabledError
    );
  });

  it("tick() fires a schedule once, explicitly", async () => {
    const engine = await createTestEngine();
    const before = ticks.length;

    const run = await engine.tick(heartbeat);
    await engine.settle();

    expect(run.status).toBe("completed");
    expect(ticks.length).toBe(before + 1);
  });

  it("advance() drives reconciled schedule recurrences", async () => {
    const engine = await createTestEngine();
    await engine.reconcileSchedules(); // heartbeat arms by default (no predicate)
    const before = ticks.length;

    await engine.advance("16m"); // heartbeat is every 15m
    await engine.settle();

    expect(ticks.length).toBe(before + 1);
  });
});
