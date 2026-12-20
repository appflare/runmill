/**
 * A task's own `retention` overrides the engine's for that task's runs. The
 * default engine class keeps completed runs 14 days and failed runs 60 days;
 * the fixture tasks `retain-short` and `retain-failed` override one period
 * each. The test reads the deletion time the run object stores when it
 * settles.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runDOName, type RunId } from "../src/index";
import { defineRunmill } from "../src/do/index";
import { readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<unknown>;
  cancel(): Promise<{ canceled: boolean }>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let uniq = 0;
const testEnv = "taskretention";
const stub = <T>(runId: RunId) => env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(testEnv, runId))) as unknown as T;

async function start(taskId: string, payload: unknown): Promise<RunId> {
  const runId = `run_01taskret${++uniq}`.padEnd(30, "0") as RunId;
  await stub<RunStub>(runId).start({ env: testEnv, runId, taskId, payload: superjson.stringify(payload) });
  return runId;
}

/** The run's status and how long after now it is due for deletion, once it has a deletion time. */
async function settled(runId: RunId): Promise<{ status: string; keptFor: number }> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const run = await runInDurableObject(stub<DurableObjectStub>(runId), async (_i, state) => readRun(state));
    if (run?.pruneAt !== undefined) return { status: run.status, keptFor: Number(run.pruneAt) - Date.now() };
    if (Date.now() > deadline) throw new Error(`run ${runId} never got a deletion time: ${JSON.stringify(run)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Within a minute under `ms`, for the time between settling and reading. */
function expectAbout(actual: number, ms: number): void {
  expect(actual).toBeGreaterThan(ms - 60_000);
  expect(actual).toBeLessThanOrEqual(ms);
}

describe("task retention", () => {
  it("schedules a completed run's deletion on its task's period, while another task keeps the default", async () => {
    const short = await settled(await start("retain-short", {}));
    expect(short.status).toBe("completed");
    expectAbout(short.keptFor, HOUR);

    const plain = await settled(await start("simple", { n: 1 }));
    expect(plain.status).toBe("completed");
    expectAbout(plain.keptFor, 14 * DAY);
  });

  it("keeps a failed run for its task's failedRuns, or the global period when the task sets none", async () => {
    const own = await settled(await start("retain-failed", null));
    expect(own.status).toBe("failed");
    expectAbout(own.keptFor, 2 * HOUR);

    const fallback = await settled(await start("retain-short", { fail: true }));
    expect(fallback.status).toBe("failed");
    expectAbout(fallback.keptFor, 60 * DAY);
  });

  it("keeps a canceled run for its task's completedRuns", async () => {
    const runId = await start("retain-short", { park: true });
    expect((await stub<RunStub>(runId).cancel()).canceled).toBe(true);
    const canceled = await settled(runId);
    expect(canceled.status).toBe("canceled");
    expectAbout(canceled.keptFor, HOUR);
  });

  it("refuses a task retention period that is not a duration", () => {
    expect(() =>
      defineRunmill({ bad: { id: "bad", retention: { completedRuns: "soon" }, run: () => null } })
    ).toThrow(/task "bad": retention\.completedRuns: invalid duration/);
    expect(() =>
      defineRunmill({ bad: { id: "bad", retention: { failedRuns: -1 }, run: () => null } })
    ).toThrow(/task "bad": retention\.failedRuns: invalid duration/);
  });

  it("refuses a task retention period under the 10 minute floor, naming the task", () => {
    expect(() =>
      defineRunmill({ brief: { id: "brief", retention: { completedRuns: "5m" }, run: () => null } })
    ).toThrow(/task "brief": retention\.completedRuns is "5m", below the 10 minute floor/);
    expect(() =>
      defineRunmill({ brief: { id: "brief", retention: { completedRuns: "10m", failedRuns: 0 }, run: () => null } })
    ).toThrow(/task "brief": retention\.failedRuns is 0, below the 10 minute floor/);
    expect(() => defineRunmill({ ok: { id: "ok", retention: { completedRuns: "10m" }, run: () => null } })).not.toThrow();
  });

  it("refuses a task retention that is not an object, as untyped code might pass", () => {
    expect(() =>
      defineRunmill({ bad: { id: "bad", retention: "1h" as never, run: () => null } })
    ).toThrow(/task "bad": retention must be an object/);
  });
});
