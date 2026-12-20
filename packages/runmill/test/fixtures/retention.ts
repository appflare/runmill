/**
 * How long a settled run is kept, read from its run object's record. The
 * deletion time is on no public read (`runs.list` rows and the run snapshot
 * leave it out), and the record's packing is the engine's, so this reads it
 * with the engine's own fixture, as `cancel-and-replay.test.ts` edits it.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { retryDOCall, runDOName } from "@runmill/engine";
import { readRun } from "../../../engine/test/fixtures/run-record";

/** Milliseconds from now until `runId` in environment `envName` is due for deletion, once it has a deletion time. */
export async function keptFor(runId: string, envName = "sdktest"): Promise<number> {
  const ns = (env as unknown as { RUNMILL: DurableObjectNamespace }).RUNMILL;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const run = await retryDOCall(() =>
      runInDurableObject(ns.get(ns.idFromName(runDOName(envName, runId as `run_${string}`))), (_i, state) =>
        readRun(state)
      )
    );
    if (run?.pruneAt !== undefined) return Number(run.pruneAt) - Date.now();
    if (Date.now() > deadline) throw new Error(`run ${runId} never got a deletion time`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Within a minute under `ms`, for the time between settling and reading. */
export function isAbout(actual: number, ms: number): boolean {
  return actual > ms - 60_000 && actual <= ms;
}
