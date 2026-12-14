/**
 * Chains a task body makes through the SDK, under the platform's subrequest
 * depth limit as the engine's tests emulate it (`depth.ts` among the engine's
 * test fixtures, refusing past sixteen).
 *
 * A body that triggers its successor calls the queue's `enqueue` from inside
 * its run's pass, and the queue starts the successor from inside that call.
 * The SDK sends the run's count on the trigger whatever env the body passes,
 * so the queue hands a deep chain to its alarm. A body that triggers children
 * in a loop used to be called back by the child's queue to record each child,
 * and every call back charged the parent's next trigger two levels more; the
 * run now records the child from the reply.
 *
 * Under the `newest` and `revert` rules each scenario asserts that no call was
 * refused and no dispatch was rescued. `arrival` is an upper bound nobody has
 * confirmed, so under it the scenarios assert only that the work completes,
 * and print what was refused.
 */
import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDOName, runDOName, type RunId, type RunSnapshot } from "@runmill/engine";
import { depth, testNamespace, type DepthRule } from "../../engine/test/fixtures/depth";
import { chainKeyed, chainLoop, chainRelay, chainReplay } from "./fixtures/chain";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_CHAIN: DurableObjectNamespace;
  }
}

const RULES: DepthRule[] = ["newest", "revert", "arrival"];
const ENV = "sdktest";

let logged: string[] = [];
const originals = { warn: console.warn, error: console.error };
/** A line logged by an object under the emulation, which only this file uses. */
const mine = () => depth.runningIn() !== undefined;
beforeEach(() => {
  logged = [];
  depth.reset();
  console.warn = (...args: unknown[]) => {
    if (mine()) logged.push(args.map(String).join(" "));
    originals.warn(...args);
  };
  console.error = (...args: unknown[]) => {
    if (mine()) logged.push(args.map(String).join(" "));
    originals.error(...args);
  };
});
afterEach(() => {
  console.warn = originals.warn;
  console.error = originals.error;
});
afterAll(() => {
  depth.rule = "newest";
});

/** The env a trigger from the test passes: the emulated namespace under the SDK's binding name. */
const chainEnv = () => ({ ...env, RUNMILL: testNamespace(env.RUNMILL_CHAIN) });

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const idOf = (name: string) => env.RUNMILL_CHAIN.idFromName(name).toString();

/**
 * Distinct runs that called `finish` on the named queue, read from the
 * emulation rather than asked of the objects: a test's own polling call is a
 * request too, and would lower the depth the object it polls is charged with.
 */
function finished(queue: string): number {
  const id = idOf(queueDOName(ENV, queue));
  return new Set(depth.calls.filter((c) => c.method === "finish" && c.obj === id).map((c) => c.key)).size;
}

/** Distinct runs a queue sent `start`, by the run objects that received one. */
function started(runIds?: Set<string>): number {
  return new Set(
    depth.calls.filter((c) => c.method === "start" && (runIds === undefined || runIds.has(c.obj))).map((c) => c.obj)
  ).size;
}

function trouble() {
  return {
    refused: depth.refused.reduce<Record<string, number>>((by, r) => {
      by[r.method] = (by[r.method] ?? 0) + 1;
      return by;
    }, {}),
    rescues: counted().filter((l) => /never landed|reached no pass|expired; re-dispatching/.test(l)).length,
    failedDispatches: counted().filter((l) => /dispatch of .* failed/.test(l)).length,
  };
}

const runIds = (line: string) => line.match(/run_[0-9a-z]+/g) ?? [];

/**
 * The lines that count against a chain. Local workerd's SQLite runs out of
 * memory now and then (`SQLITE_NOMEM`, which other suites meet as well) and
 * resets the object it happened in; what follows for that run is recovery
 * from the reset, not from depth, and is printed apart.
 */
function counted(): string[] {
  const reset = new Set(logged.filter((l) => l.includes("SQLITE_NOMEM")).flatMap(runIds));
  return logged.filter((l) => !runIds(l).some((id) => reset.has(id)));
}

const nomem = () => logged.filter((l) => l.includes("SQLITE_NOMEM")).length;

const clean = { refused: {}, rescues: 0, failedDispatches: 0 };

function report(scenario: string, extra: Record<string, unknown> = {}) {
  const met = trouble();
  const deepest = Math.max(0, ...depth.calls.map((c) => c.depth));
  console.log(`[depth] ${depth.rule} ${scenario} ${JSON.stringify({ deepest, ...met, nomem: nomem(), ...extra })}`);
  if (depth.rule === "arrival") return;
  // An out-of-memory reset does not always name the run it hit (workerd
  // logs some as a bare uncaught exception), so a scenario that met one
  // cannot tell its recoveries from a chain's. It still must refuse nothing.
  if (nomem() > 0) expect(met.refused).toEqual({});
  else expect(met).toEqual(clean);
}

async function state(runId: string): Promise<RunSnapshot> {
  const ns = testNamespace(env.RUNMILL_CHAIN);
  const stub = ns.get(ns.idFromName(runDOName(ENV, runId as RunId))) as unknown as {
    getState(): Promise<RunSnapshot>;
  };
  return stub.getState();
}

describe("a child triggered under a caller's key whose first reply was lost", () => {
  it("is on its parent's list", { timeout: 60_000 }, async () => {
    // The retry is answered with the run the first attempt made, marked as
    // one that already existed. The queue was told not to record it, so the
    // parent has to, and it can tell the run is its own call's: the id
    // derives from the call.
    depth.rule = "newest";
    const handle = await chainKeyed.trigger({ key: `keyed-${Date.now()}` }, { env: chainEnv() });
    const done = await waitFor(
      () => state(handle.runId).catch(() => undefined),
      (s) => s?.status === "completed" || s?.status === "failed",
      30_000
    );
    expect(done!.status).toBe("completed");
    const children = await (
      testNamespace(env.RUNMILL_CHAIN).get(env.RUNMILL_CHAIN.idFromName(runDOName(ENV, handle.runId))) as unknown as {
        children(): Promise<Array<{ runId: string }>>;
      }
    ).children();
    expect(children).toHaveLength(1);
    // The body returned the id its trigger resolved to.
    expect(done!.output).toContain(children[0]!.runId);
  });
});

describe.each(RULES)("under the %s rule", (rule) => {
  beforeEach(() => {
    depth.rule = rule;
  });

  describe("a task that triggers its successor without waiting", () => {
    for (const via of ["ctx", "module"] as const) {
      it(`runs forty generations through an env from ${via === "ctx" ? "its context" : "module scope"}`, { timeout: 180_000 }, async () => {
        await chainRelay.trigger({ n: 40, via }, { env: chainEnv() });
        await waitFor(() => finished("chain-relay"), (n) => n >= 41, 170_000);
        report(`relay via ${via}`);
      });
    }

    it("replays itself forty generations", { timeout: 180_000 }, async () => {
      await chainReplay.trigger({ n: 40 }, { env: chainEnv() });
      await waitFor(() => finished("chain-relay"), (n) => n >= 41, 170_000);
      report("replay relay");
    });
  });

  describe("a parent that triggers children in a loop", () => {
    it("starts every one of a hundred children without a rescue", { timeout: 180_000 }, async () => {
      const handle = await chainLoop.trigger({ n: 100 }, { env: chainEnv() });
      await waitFor(
        () => depth.calls.some((c) => c.method === "finish" && c.key === handle.runId),
        (done) => done,
        170_000
      );
      await waitFor(() => finished("chain-leaves"), (n) => n >= 100, 170_000);
      const done = await waitFor(
        () => state(handle.runId),
        (s) => s.status === "completed" || s.status === "failed",
        30_000
      );
      expect(done.status).toBe("completed");
      // Every child is on the parent's list, recorded from the replies.
      const children = (
        await (
          testNamespace(env.RUNMILL_CHAIN).get(env.RUNMILL_CHAIN.idFromName(runDOName(ENV, handle.runId))) as unknown as {
            children(): Promise<Array<{ runId: string }>>;
          }
        ).children()
      ).map((c) => c.runId);
      expect(children).toHaveLength(100);
      const childIds = new Set(children.map((id) => idOf(runDOName(ENV, id as RunId))));
      report("loop of 100", { started: started(childIds) });
      expect(started(childIds)).toBe(100);
    });
  });
});
