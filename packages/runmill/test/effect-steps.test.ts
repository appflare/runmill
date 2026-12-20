/**
 * `runmill/effect` steps through the real engine: typed failures restored
 * on the live pass and on replay, aborts, what an uncaught failure of the
 * body becomes, and which values survive storage.
 */
import { describe, expect, it } from "vitest";
import { runs } from "../src/index";
import { createTestEngine } from "../src/test";
import { fx, fxAbort, fxCharge, fxExit, fxFailThenPark, fxFailValues, fxValues } from "./fixtures/effect";

const fresh = () => crypto.randomUUID().slice(0, 8);

describe("runmill/effect steps", () => {
  it("restores a typed failure structurally, the same on the live pass and on replay", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxCharge.handle, { key, mode: "structural" });
    await engine.settle(); // spans the retry backoff, then parks on the sleep
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(`${key}:attempts`)).toHaveLength(2);
    const restored = {
      tag: "CardDeclined",
      last4: "4242",
      at: 5,
      instance: false,
      message: "",
    };
    // The live pass gets the round-tripped value too, not the original.
    expect(fx.of(key)).toEqual([restored, restored]);
    expect(run.step("charge").status).toBe("failed");
    // The failure travels on the step's stored error: no companion step.
    expect(() => run.step("charge (failure)")).toThrow();
  });

  it("restores a typed failure through its error schema, as an instance", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxCharge.handle, { key, mode: "schema" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    const restored = { tag: "CardDeclinedS", last4: "4242", instance: true, message: "" };
    expect(fx.of(key)).toEqual([restored, restored]);
  });

  it("gives a step that exhausted its retries on a defect back as StepFailed", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxCharge.handle, { key, mode: "defect" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    const failed = {
      tag: "StepFailed",
      stepId: "charge",
      attempts: 2,
      error: { name: "Error", message: "card reader on fire" },
    };
    expect(fx.of(key)).toEqual([failed, failed]);
  });

  it("gives a step the engine failed by injection back as StepFailed", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    engine.failStep("charge", { times: 5, error: new Error("injected") });
    const run = await engine.trigger(fxCharge.handle, { key, mode: "injected" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(`${key}:attempts`)).toHaveLength(0);
    const failed = { tag: "StepFailed", stepId: "charge", attempts: 2, error: { name: "Error", message: "injected" } };
    expect(fx.of(key)).toEqual([failed, failed]);
  });

  it("fails the run without a body retry on an uncaught exhausted step", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxCharge.handle, { key, mode: "uncaught" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("StepError");
    expect(snap!.runAttempts).toBe(0);
    expect(fx.of(`${key}:attempts`)).toHaveLength(2);
  });

  it("aborts the run from a step, with no retries", async () => {
    const engine = await createTestEngine();
    for (const mode of ["step", "step-die"] as const) {
      const key = fresh();
      const run = await engine.trigger(fxAbort.handle, { key, mode });
      await engine.settle();
      const snap = await run.refresh();
      expect(snap!.status).toBe("failed");
      expect(snap!.error?.name).toBe("AbortRunError");
      expect(snap!.runAttempts).toBe(0);
      expect(fx.of(`${key}:attempts`)).toHaveLength(1);
      expect(run.step("validate").status).toBe("failed");
    }
  });

  it("aborts the run from the body", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxAbort.handle, { key: fresh(), mode: "body" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("AbortRunError");
    expect(snap!.error?.message).toBe("bad body");
    expect(snap!.runAttempts).toBe(0);
  });

  it("fails a step with AbortRun on replay too", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxAbort.handle, { key, mode: "caught" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("bad input");
    expect(fx.of(key)).toEqual(["bad input", "bad input"]);
    expect(fx.of(`${key}:attempts`)).toHaveLength(1);
  });

  it("retries a body's typed failure under the task budget, named after its tag", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxExit.handle, { key, mode: "typed" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("Oops");
    expect(snap!.runAttempts).toBe(2);
    expect(fx.of(key)).toHaveLength(2);
  });

  it("fails the run with WaitpointTimeoutError on an uncaught token timeout", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxExit.handle, { key, mode: "timeout" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("WaitpointTimeoutError");
    expect(snap!.runAttempts).toBe(0);
  });

  it("throws a defect as it is, and an interrupted body as an error", async () => {
    const engine = await createTestEngine();
    const defect = await engine.trigger(fxExit.handle, { key: fresh(), mode: "defect" });
    const interrupted = await engine.trigger(fxExit.handle, { key: fresh(), mode: "interrupt" });
    await engine.settle();
    const d = await defect.refresh();
    expect(d!.error?.name).toBe("RangeError");
    expect(d!.runAttempts).toBe(2);
    const i = await interrupted.refresh();
    expect(i!.status).toBe("failed");
    expect(i!.error?.message).toContain("interrupted");
  });

  it("keeps Option, DateTime, Chunk, Schema.Class and branded values with a schema", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxValues.handle, { key, mode: "schema" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("ok");
    const seen = { opt: 3, dt: Date.UTC(2026, 0, 2), chunk: [1, 2], cls: true, brand: "o-1" };
    expect(fx.of(key)).toEqual([seen, seen]);
    expect(run.step("opt").output).toEqual({ _tag: "Some", value: 3 });
  });

  it("keeps plain data, Date, Map, Set, bigint and branded strings without a schema", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxValues.handle, { key, mode: "plain" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("ok");
    const seen = { d: true, m: true, s: true, b: "o-2" };
    expect(fx.of(key)).toEqual([seen, seen]);
  });

  it("fails the run when an effect of unknown success yields a value its schema does not encode", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxValues.handle, { key: fresh(), mode: "unknown" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain("does not encode with its schema");
  });

  it("fails the run naming the step and constructor of a value SuperJSON would mangle", async () => {
    const engine = await createTestEngine();
    const cases = [
      ["option", /Some|Option/],
      ["datetime", /DateTime|Utc/],
      ["chunk", /Chunk/],
      ["data", /Point/],
      ["class", /Order/],
    ] as const;
    for (const [mode, what] of cases) {
      const run = await engine.trigger(fxValues.handle, { key: fresh(), mode });
      await engine.settle();
      const snap = await run.refresh();
      expect(snap!.status, mode).toBe("failed");
      expect(snap!.error?.name, mode).toBe("EngineError");
      expect(snap!.error?.message, mode).toContain(`step "bare-${mode}"`);
      expect(snap!.error?.message, mode).toMatch(what);
      expect(snap!.error?.message, mode).toContain("schema");
      expect(snap!.runAttempts, mode).toBe(0);
    }
  });

  it("restores a failure from the stored step error alone, on a pass that saw nothing of it", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxFailThenPark.handle, { key });
    await engine.settle();
    // The pass that saw the failure parked before the body looked at it.
    expect(fx.of(key)).toEqual([]);
    // The failure record stays in the memo: readers see name and message only.
    const snap = await run.refresh();
    const charge = snap!.steps.find((s) => s.id === "charge");
    expect(charge?.error?.message).toBeDefined();
    expect(JSON.stringify(snap!.steps)).not.toContain('"detail"');
    const trace = await runs.trace(run.runId as never, { env: engine.bindings });
    expect(trace!.spans.some((s) => s.status === "failed" && s.error !== undefined)).toBe(true);
    expect(JSON.stringify(trace)).not.toContain('"detail"');
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(key)).toEqual([{ instance: true, last4: "4242" }]);
    expect(run.step("charge").status).toBe("failed");
    expect(() => run.step("charge (failure)")).toThrow();
  });

  it("gives back primitives, arrays and schema values as themselves", async () => {
    const cases = [
      ["string-schema", "boom"],
      ["string", "boom"],
      ["number", 42],
      ["array", ["a", 1]],
      ["option-schema", { option: "x" }],
      // Over the detail limit: kept as StepFailed, with a warning.
      ["huge", { tag: "StepFailed", name: "Oops" }],
    ] as const;
    for (const [mode, expected] of cases) {
      const engine = await createTestEngine();
      const key = fresh();
      const run = await engine.trigger(fxFailValues.handle, { key, mode });
      await engine.settle();
      await engine.advance("1 minute");
      await engine.settle();
      expect(await run.result(), mode).toBe("done");
      expect(fx.of(key), mode).toEqual([expected]);
    }
  });

  it("fails the run on a failure it cannot restore without a schema, naming the error option", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxFailValues.handle, { key: fresh(), mode: "option" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain('step "fail" failed with');
    expect(snap!.error?.message).toContain("`error` option");
  });
});
