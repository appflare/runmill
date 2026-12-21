/**
 * `Runmill.step(id, effect, { once: true })` through the real engine: an
 * attempt cut off while its effect runs fails with `StepOutcomeUnknown` on
 * the next pass instead of running again, as does one past its `timeout`;
 * an attempt that failed is retried as usual.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runDOName } from "@runmill/engine";
import { createTestEngine } from "../src/test";
import { fx, fxOnce, onceHold } from "./fixtures/effect";

const fresh = () => crypto.randomUUID().slice(0, 8);

describe("runmill/effect once steps", () => {
  it("fails a step cut off in its effect with StepOutcomeUnknown on the next pass, having run once", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const reached = new Promise<void>((r) => (onceHold.reached = r));
    const run = await engine.trigger(fxOnce.handle, { key, mode: "hold" });
    await reached;
    onceHold.reached = undefined;
    const object = engine.namespace.get(engine.namespace.idFromName(runDOName(engine.internalEnv, run.runId as never)));
    await runInDurableObject(object, async (_i, state) => {
      try {
        state.abort("reset inside a once step");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    // The pass after the reset, which the lease watchdog would start later.
    await (engine.namespace.get(engine.namespace.idFromName(runDOName(engine.internalEnv, run.runId as never))) as unknown as {
      resume(): Promise<unknown>;
    }).resume();
    await engine.settle();
    expect(await run.result()).toBe("unknown:refund:1");
    expect(fx.of(`${key}:attempts`)).toEqual([1]);
    expect(run.step("refund").status).toBe("failed");
    expect(run.step("refund").error?.name).toBe("StepOutcomeUnknown");
  });

  it("retries an attempt that failed, which runs the effect again", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxOnce.handle, { key, mode: "fail-first" });
    await engine.settle();
    expect(await run.result()).toBe("refunded:2");
    expect(fx.of(`${key}:attempts`)).toEqual([1, 2]);
  });

  it("fails an attempt past its timeout with StepOutcomeUnknown, and does not retry it", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxOnce.handle, { key, mode: "timeout" });
    await engine.settle();
    expect(await run.result()).toBe("unknown:refund:1");
    expect(fx.of(`${key}:attempts`)).toEqual([1]);
  });
});
