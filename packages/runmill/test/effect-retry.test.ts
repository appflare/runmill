/**
 * How failures are retried, through the real engine: `retry.onError` and
 * `NonRetryableError` on a core task, `while`, `until` and `delay` on an
 * Effect step and task, the error classes as Effect defects, and an
 * uncaught `ChildRunFailed`.
 */
import { describe, expect, it } from "vitest";
import { createTestEngine, type TestEngine, type TestRun } from "../src/test";
import { fx } from "./fixtures/effect";
import { coreNonRetryable, fxNonRetryable } from "./fixtures/effect-retry";

const fresh = () => crypto.randomUUID().slice(0, 8);

/**
 * How long after now step `id`'s retry is due, once the run has stored one.
 * Read without `settle`, which would move the clock to it.
 */
async function retryDueIn(engine: TestEngine, run: TestRun, id: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const entry = (await run.refresh())?.steps.find((e) => e.id === id);
    if (entry?.status === "pending" && entry.resumeAt !== undefined) return entry.resumeAt - engine.now();
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`step "${id}" stored no retry`);
}

const HOUR = 3_600_000;

describe("core retry.onError and NonRetryableError", () => {
  it("fails a step at once; the body catches it, and a replay gets the same failure", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(coreNonRetryable, { key, mode: "step-caught" });
    await engine.settle(); // parks on the sleep after catching
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("StepError: card declined");
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
    expect(fx.of(`${key}:passes`)).toHaveLength(2);
    expect(fx.of(key)).toEqual(["StepError: card declined", "StepError: card declined"]);
    expect(run.step("charge")).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("fails the run without a body retry when the step's failure is uncaught", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(coreNonRetryable, { key, mode: "step-uncaught" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("StepError");
    expect(snap!.runAttempts).toBe(0);
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
  });

  it("fails a step at once on a NonRetryableError, which the body catches", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(coreNonRetryable, { key, mode: "class" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("StepError: card declined");
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
    expect(run.step("charge")).toMatchObject({
      status: "failed",
      attempts: 1,
      error: { name: "NonRetryableError", message: "card declined" },
    });
  });

  it("fails the run at once on a body failure it refuses", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(coreNonRetryable, { key, mode: "body" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error).toMatchObject({ name: "Permanent", message: "bad input" });
    expect(snap!.runAttempts).toBe(1);
    expect(fx.of(`${key}:passes`)).toHaveLength(1);
  });
});

describe("runmill/effect retry while, until and delay", () => {
  it("ends a step at once on a typed failure `while` refuses; the body catches it, on replay too", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "step-caught" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
    expect(fx.of(`${key}:passes`)).toHaveLength(2);
    const caught = { tag: "CardDeclined", last4: "4242" };
    expect(fx.of(key)).toEqual([caught, caught]);
  });

  it("retries a failure `until` allows and stops at the first it refuses", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "step-until" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(`${key}:attempts`)).toHaveLength(2);
    expect(fx.of(key).at(-1)).toEqual({ tag: "CardDeclined", last4: "4242" });
  });

  it("fails the run without a body retry when the refused step failure is uncaught", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "step-uncaught" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("StepError");
    expect(snap!.runAttempts).toBe(0);
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
  });

  it("never judges a step by the task's `while`", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "step-inherits" });
    await engine.settle();
    expect(await run.result()).toBe("flaky");
    // The task's budget of 3, though the task's `while` refuses `Oops`.
    expect(fx.of(`${key}:attempts`)).toHaveLength(3);
  });

  it("fails the run at once on a body failure the task's `while` refuses", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "body" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("Oops");
    expect(snap!.runAttempts).toBe(1);
    expect(fx.of(`${key}:passes`)).toHaveLength(1);
  });

  it("retries a body failure the task's `while` allows", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "body-retried" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("CardDeclined");
    expect(snap!.runAttempts).toBe(3);
    expect(fx.of(`${key}:passes`)).toHaveLength(3);
  });

  it("fails the run at once on an uncaught ChildRunFailed", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "child" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("ChildRunFailed");
    expect(snap!.runAttempts).toBe(1);
    // The pass that parked on the child, and the one that read its failure.
    expect(fx.of(`${key}:passes`)).toHaveLength(2);
  });

  it("retries a typed failure after the delay `delay` gives", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "step-delay" });
    const dueIn = await retryDueIn(engine, run, "charge");
    expect(dueIn).toBeGreaterThan(HOUR - 10_000);
    expect(dueIn).toBeLessThanOrEqual(HOUR);
    await engine.settle();
    expect(await run.result()).toBe("slow");
    expect(fx.of(`${key}:attempts`)).toHaveLength(2);
  });

  it("ends a step at once on a NonRetryableError defect, as StepFailed", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "die-non-retryable" });
    await engine.settle();
    expect(await run.result()).toEqual({ attempts: 1, error: { name: "NonRetryableError", message: "gone" } });
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
  });

  it("retries a RetryAfterError defect after its delay, under the budget", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "die-retry-after" });
    const dueIn = await retryDueIn(engine, run, "charge");
    expect(dueIn).toBeGreaterThan(HOUR - 10_000);
    expect(dueIn).toBeLessThanOrEqual(HOUR);
    await engine.settle();
    expect(await run.result()).toEqual({ attempts: 2, error: { name: "RetryAfterError", message: "rate limited" } });
    expect(fx.of(`${key}:attempts`)).toHaveLength(2);
  });

  it("ends a step at once on a NonRetryableError wrapped by Effect.tryPromise", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "try-promise-non-retryable" });
    await engine.settle();
    expect(await run.result()).toBe("caught");
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
  });

  it("fails the run at once on a NonRetryableError defect of the body", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxNonRetryable.handle, { key, mode: "body-die" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error).toMatchObject({ name: "NonRetryableError", message: "bad input" });
    expect(snap!.runAttempts).toBe(1);
    expect(fx.of(`${key}:passes`)).toHaveLength(1);
  });
});
