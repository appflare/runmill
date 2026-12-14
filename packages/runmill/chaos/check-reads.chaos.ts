/**
 * A read the hard checks depend on that keeps failing fails the episode.
 *
 * The child checks used to catch a listing that threw and report it as a soft
 * loss, and the queue checks skipped a shard whose stats or lane records could
 * not be read. A broken read path then looked like a clean pass: no child was
 * checked for duplicates, no shard for a leak. Each read is now tried a few
 * times, and one still failing is a hard `check-read-failed`.
 */
import type { RunId } from "@runmill/engine";
import { describe, expect, it } from "vitest";
import { createTestEngine, type TestEngine } from "../src/test";
import { checkInvariants } from "./invariants";
import { newModel, recordRun } from "./model";
import { cxChain } from "./worker";

/**
 * The engine as the checker sees it, with every object whose name `broken`
 * matches refusing every call, and refusing to be entered: through the SDK's
 * bindings, the checker's own namespace, or both.
 */
function breaking(
  engine: TestEngine,
  broken: (name: string) => boolean,
  where: { sdk: boolean; direct: boolean; calls?: boolean }
): TestEngine {
  const names = new Map<string, string>();
  const wrap = (ns: DurableObjectNamespace): DurableObjectNamespace =>
    new Proxy(ns, {
      get(target, prop) {
        if (prop === "idFromName") {
          return (name: string) => {
            const id = target.idFromName(name);
            names.set(id.toString(), name);
            return id;
          };
        }
        if (prop === "get") {
          return (id: DurableObjectId) => {
            const stub = target.get(id);
            const name = names.get(id.toString());
            if (name === undefined || !broken(name)) return stub;
            // Calls still go through when only entering it is refused.
            return new Proxy(
              {},
              {
                get: (_t, method) =>
                  where.calls === false
                    ? (...args: unknown[]) => (stub as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[method]!(...args)
                    : () => Promise.reject(new Error(`${name} is down`)),
              }
            );
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  const bindings = Object.fromEntries(
    Object.entries(engine.bindings).map(([key, value]) => [
      key,
      key === "RUNMILL" && where.sdk ? wrap(value as DurableObjectNamespace) : value,
    ])
  );
  return Object.create(engine, {
    bindings: { get: () => bindings },
    namespace: { get: () => (where.direct ? wrap(engine.namespace) : engine.namespace) },
  }) as TestEngine;
}

describe("a read the hard checks depend on", () => {
  it("that keeps failing is a hard violation, not a skipped check", { timeout: 120_000 }, async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(cxChain, { hops: 1 });
    await run.result({ timeoutMs: 60_000 });
    const model = newModel({ seed: 1, rate: 0, envName: engine.envName, internalEnv: engine.internalEnv });
    recordRun(model, { runId: run.runId as RunId, taskId: "cx-chain", queue: "cx-main", tags: [], canceled: false });

    const listingDown = await checkInvariants(
      breaking(engine, (name) => name.includes(":index:"), { sdk: true, direct: true }),
      model
    );
    expect(listingDown.hard.map((v) => v.invariant)).toContain("check-read-failed");

    const shardsDown = await checkInvariants(
      breaking(engine, (name) => name.startsWith(`${engine.internalEnv}:queue:cx-main`), { sdk: false, direct: true }),
      model
    );
    const failed = (r: typeof shardsDown) =>
      r.hard.filter((v) => v.invariant === "check-read-failed").map((v) => v.message);
    expect(failed(shardsDown).some((m) => m.includes("stats of"))).toBe(true);

    const lanesDown = await checkInvariants(
      breaking(engine, (name) => name.startsWith(`${engine.internalEnv}:queue:cx-main`), {
        sdk: false,
        direct: true,
        calls: false,
      }),
      model
    );
    expect(failed(lanesDown).some((m) => m.includes("lane records of"))).toBe(true);

    // Nothing down: no such violation.
    const clean = await checkInvariants(engine, model);
    expect(clean.hard.map((v) => v.invariant)).not.toContain("check-read-failed");
  });
});
