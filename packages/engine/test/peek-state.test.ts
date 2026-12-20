/**
 * `peekState` reads a run as `getState` does, and answers `undefined` for a
 * run object nothing has created, where `getState` throws.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { newRunId, runDOName, type RunId, type RunSnapshot } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  peekState(): Promise<RunSnapshot | undefined>;
}

const testEnv = "peekstate";
const runStub = (runId: RunId) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(testEnv, runId))) as unknown as RunStub;

describe("peekState", () => {
  it("reads a started run as getState does", async () => {
    const runId = newRunId();
    const started = await runStub(runId).start({
      env: testEnv,
      runId,
      taskId: "chatty",
      payload: superjson.stringify({ lines: 1, chunks: 1 }),
    });
    expect(started.status).toBe("completed");
    expect(await runStub(runId).peekState()).toEqual(await runStub(runId).getState());
  });

  it("answers undefined for a run object nothing created", async () => {
    expect(await runStub(newRunId()).peekState()).toBeUndefined();
  });
});
