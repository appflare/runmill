/**
 * The namespace lookup every SDK call makes: the env binding when there is
 * one, else the class the Worker exports, as `ctx.exports` holds it in a
 * `cf` project that binds nothing. This workerd predates `exports` on
 * `cloudflare:workers`, so the Worker's exports are stood in for by a reader
 * that hands back the pool's own namespace under the class name; the engine's
 * side of the fallback runs under cf dev in the end-to-end test.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { runs } from "../src/index";
import { createRunmill } from "../src/runmill";
import { configureSdk, sdkConfig } from "../src/config";
import { registerWorkerExports, runmillNamespace } from "../src/env";
import { sendReceipt } from "./fixtures/worker";

const pool = env as unknown as Record<string, unknown>;
const restore = registerWorkerExports(undefined);
registerWorkerExports(restore);
const saved = sdkConfig();
afterEach(() => {
  registerWorkerExports(restore);
  configureSdk(saved);
});

describe("finding the Runmill namespace", () => {
  it("takes the env binding when there is one, whatever the exports hold", () => {
    registerWorkerExports(() => ({ Runmill: "not this one" }));
    expect(runmillNamespace(pool)).toBe(pool.RUNMILL);
  });

  it("falls back to the exported Runmill class when env binds none", async () => {
    const { RUNMILL, ...unbound } = pool;
    registerWorkerExports(() => ({ Runmill: RUNMILL }));
    expect(runmillNamespace(unbound)).toBe(RUNMILL);

    const vars = { ...unbound, RUNMILL_ENV: `exports-${crypto.randomUUID().slice(0, 8)}` };
    const run = await sendReceipt.trigger({ orderId: "x-1", to: "a@example.com" }, { env: vars });
    // The run object answers through the same namespace. Its row reaches the
    // index after the trigger returns, and the first row of a new index object
    // waits for the object to join the index directory, so it is waited for.
    const deadline = Date.now() + 10_000;
    let listed: string[] = [];
    while (!listed.includes(run.runId) && Date.now() < deadline) {
      listed = (await runs.list({ env: vars, since: "1h" })).runs.map((r) => r.runId);
      if (!listed.includes(run.runId)) await new Promise((r) => setTimeout(r, 20));
    }
    expect(listed).toContain(run.runId);
  });

  it("names both ways to fix it when neither is there", async () => {
    const { RUNMILL: _bound, ...unbound } = pool;
    registerWorkerExports(() => ({}));
    expect(runmillNamespace(unbound)).toBeUndefined();
    await expect(runs.list({ env: unbound })).rejects.toThrow(
      /no "RUNMILL" binding and ctx\.exports has no "Runmill" namespace\. Under cf, declare the class in cloudflare\.config\.ts's worker\.exports through runmill\/cf.*2025-11-17.*under Wrangler, bind the class as RUNMILL.*Under Alchemy, yield\* runmill\.durableObject/
    );
  });

  it("does not take an exported class without storage for a namespace", async () => {
    // What ctx.exports holds for a class exported from the entry but not
    // declared with storage: a DurableObjectClass, truthy, with no idFromName.
    const { RUNMILL: _bound, ...unbound } = pool;
    class Runmill {}
    registerWorkerExports(() => ({ Runmill }));
    expect(runmillNamespace(unbound)).toBeUndefined();
    await expect(runs.list({ env: unbound })).rejects.toThrow(/missing DO namespace.*Under cf, declare the class/);
  });

  it("does not fall back to the default export for a binding named without a class", async () => {
    const { RUNMILL, ...unbound } = pool;
    registerWorkerExports(() => ({ Runmill: RUNMILL }));
    // A second Runmill class with its own binding and no className.
    createRunmill({ tasks: [], binding: "OTHER" });
    expect(sdkConfig().className).toBeUndefined();
    expect(runmillNamespace(unbound)).toBeUndefined();
    await expect(runs.list({ env: unbound })).rejects.toThrow(/no "OTHER" binding\. Under cf, pass className/);
  });
});
