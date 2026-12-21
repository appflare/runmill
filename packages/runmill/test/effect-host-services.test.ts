/**
 * Services a host gives every pass of an Effect task, through the real
 * engine: what runmill/alchemy's `engine()` uses to give Alchemy's
 * `WorkerEnvironment` to task bodies (#59). The test-cli suite covers
 * `engine()` itself; this one covers the executor's side.
 */
import { describe, expect, it } from "vitest";
import { createTestEngine } from "../src/test";
import { fx, fxHostEnv, fxHostEnvOwn } from "./fixtures/effect";

describe("host services on every pass", () => {
  it("reach the body and its steps, as the pass's own env, on every pass", async () => {
    const engine = await createTestEngine({ env: { HOST_SECRET: "from-env" } });
    const key = crypto.randomUUID().slice(0, 8);
    const run = await engine.trigger(fxHostEnv.handle, { key });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    // The second pass is after the sleep, and sees it too.
    expect(await run.result()).toBe("from-env");
    expect(fx.of(key)[0]).toEqual({ body: "from-env", inStep: "from-env", sameAsRunEnv: true });
  });

  it("give way to the same service from the task's layer", async () => {
    const engine = await createTestEngine({ env: { HOST_SECRET: "from-env" } });
    const run = await engine.trigger(fxHostEnvOwn.handle);
    await engine.settle();
    expect(await run.result()).toBe("own");
  });
});
