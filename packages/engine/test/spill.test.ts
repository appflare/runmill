/**
 * Spill tests use engine classes whose threshold is 256 bytes, so a test
 * controls what spills by choosing a value size. They cover the three spilled
 * kinds (trigger payload, run output, step result), retention of the stored
 * objects, replay reuse, and the failure a deployment without the option gets.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { newRunId, queueDOName, spillPrefix, type ReplaySource, type RunSnapshot, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_SPILL: DurableObjectNamespace;
    RUNMILL_SPILL_PRUNE: DurableObjectNamespace;
    R2_ARCHIVE: R2Bucket;
    R2_PAYLOADS: R2Bucket;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    replayOf?: RunId;
  }): Promise<{ runId: RunId }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  replaySource(): Promise<ReplaySource>;
  advanceClock(ms: number): Promise<void>;
}

const queueStub = (ns: DurableObjectNamespace, envName: string, queue: string) =>
  ns.get(ns.idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const runStub = (ns: DurableObjectNamespace, envName: string, runId: RunId) =>
  ns.get(ns.idFromName(`${envName}:run:${runId}`)) as unknown as RunStub;

/** Poll the run object until the predicate holds, ignoring an unstarted run. */
async function waitForRun(
  ns: DurableObjectNamespace,
  envName: string,
  runId: RunId,
  pred: (snap: RunSnapshot) => boolean,
  ms = 8000
): Promise<RunSnapshot> {
  const deadline = Date.now() + ms;
  let last = "never started";
  for (;;) {
    try {
      const snap = await runStub(ns, envName, runId).getState();
      if (pred(snap)) return snap;
      last = snap.status;
    } catch (err) {
      last = err instanceof Error ? err.message : String(last);
    }
    if (Date.now() > deadline) throw new Error(`waitForRun timeout for ${runId}; last: ${last}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Spilled object kinds under a run's prefix, in key order. */
async function spilledKinds(envName: string, runId: RunId): Promise<string[]> {
  const listed = await env.R2_PAYLOADS.list({ prefix: spillPrefix(envName, runId) });
  return listed.objects.map((o) => o.key.slice(spillPrefix(envName, runId).length).split("-")[0]!).sort();
}

describe("payload spill", () => {
  it("spills an oversized trigger payload and hands the task the real value", async () => {
    const envName = "spill-trigger";
    const ns = env.RUNMILL_SPILL;
    const blob = "x".repeat(5_000);
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "payload-size",
      payload: superjson.stringify({ blob }),
    });

    const snap = await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    expect(superjson.parse(snap.output!)).toBe(5_000);
    expect(await spilledKinds(envName, runId)).toEqual(["payload"]);

    // The stored payload is the reference, both on the queue item and the run.
    const source = await runStub(ns, envName, runId).replaySource();
    const ref = JSON.parse(source.payload) as { __runmillR2__: string; bytes: number };
    expect(ref.__runmillR2__.startsWith(spillPrefix(envName, runId))).toBe(true);
    expect(ref.bytes).toBeGreaterThan(5_000);
    expect(await (await env.R2_PAYLOADS.get(ref.__runmillR2__))!.text()).toBe(
      superjson.stringify({ blob })
    );

    // The snapshot resolves the payload the same way it resolves the output,
    // so no reader has to know the value left the run's storage.
    expect(superjson.parse(snap.payloadJson)).toEqual({ blob });
    expect(JSON.parse(snap.payloadJson).__runmillR2__).toBeUndefined();
  });

  it("resolves a spilled step result on the replay pass after a wait", async () => {
    const envName = "spill-step";
    const ns = env.RUNMILL_SPILL;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "big-step",
      payload: superjson.stringify({ size: 4_000 }),
    });

    await waitForRun(ns, envName, runId, (s) => s.status === "waiting");
    // The small trigger payload stayed inline; only the step result spilled.
    expect(await spilledKinds(envName, runId)).toEqual(["step"]);

    await runStub(ns, envName, runId).advanceClock(3_600_000 + 1_000);
    const done = await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    expect(superjson.parse(done.output!)).toEqual({ length: 4_000, head: "zzzz" });
    // Snapshots show the value, not the reference.
    const step = done.steps.find((s) => s.id === "blob")!;
    expect(superjson.parse(step.result!)).toBe("z".repeat(4_000));
  });

  it("spills an oversized payload a replay override supplies", async () => {
    const envName = "spill-replay-override";
    const ns = env.RUNMILL_SPILL;
    const source = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "payload-size",
      payload: superjson.stringify({ blob: "x".repeat(300) }),
    });
    await waitForRun(ns, envName, source.runId, (s) => s.status === "completed");

    // `runs.replay` with an override takes the trigger path: a new run id, the
    // source recorded, and a payload the queue spills on its own because it is
    // this run's first storage of that value.
    const replayRunId = newRunId();
    const blob = "o".repeat(4_000);
    await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "payload-size",
      payload: superjson.stringify({ blob }),
      runId: replayRunId,
      replayOf: source.runId,
    });

    const replayed = await waitForRun(ns, envName, replayRunId, (s) => s.status === "completed");
    expect(superjson.parse(replayed.output!)).toBe(4_000);
    expect(replayed.replayOf).toBe(source.runId);
    expect(superjson.parse(replayed.payloadJson)).toEqual({ blob });
    // The override was stored under the new run, not shared with the source.
    expect(await spilledKinds(envName, replayRunId)).toEqual(["payload"]);
  });

  it("spills an oversized run output and resolves it for readers", async () => {
    const envName = "spill-output";
    const ns = env.RUNMILL_SPILL;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "big-output",
      payload: superjson.stringify({ size: 3_000 }),
    });

    const snap = await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    expect(superjson.parse(snap.output!)).toBe("y".repeat(3_000));
    expect(await spilledKinds(envName, runId)).toEqual(["output"]);
  });

  it("retention deletes the run's spilled objects and archives resolved values", async () => {
    const envName = "spill-vacuum";
    const ns = env.RUNMILL_SPILL_PRUNE;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "big-output",
      payload: superjson.stringify({ size: 2_000, pad: "p".repeat(1_000) }),
    });
    await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    expect(await spilledKinds(envName, runId)).toEqual(["output", "payload"]);

    // The 300 ms retention period deletes the run and its spilled objects.
    const deadline = Date.now() + 20_000;
    for (;;) {
      if ((await spilledKinds(envName, runId)).length === 0) break;
      if (Date.now() > deadline) throw new Error(`spilled objects for ${runId} were not deleted`);
      await new Promise((r) => setTimeout(r, 25));
    }

    const listed = await env.R2_ARCHIVE.list({ prefix: `runmill/${envName}/runs/` });
    const key = listed.objects.find((o) => o.key.endsWith(`${runId}.json`))?.key;
    expect(key).toBeDefined();
    const body = (await (await env.R2_ARCHIVE.get(key!))!.json()) as { run: RunSnapshot };
    expect(superjson.parse(body.run.output!)).toBe("y".repeat(2_000));
  });

  it("gives a replayed payload a copy of its own when it is enqueued again", async () => {
    const envName = "spill-replay";
    const ns = env.RUNMILL_SPILL;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "payload-size",
      payload: superjson.stringify({ blob: "x".repeat(5_000) }),
    });
    await waitForRun(ns, envName, runId, (s) => s.status === "completed");
    const source = await runStub(ns, envName, runId).replaySource();

    const replayId = newRunId();
    await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: source.taskId,
      payload: source.payload,
      runId: replayId,
    });
    const replayed = await waitForRun(ns, envName, replayId, (s) => s.status === "completed");
    expect(superjson.parse(replayed.output!)).toBe(5_000);
    // Each run reads, and deletes, only the objects under its own prefix.
    expect(await spilledKinds(envName, replayId)).toEqual(["payload"]);
    expect(await spilledKinds(envName, runId)).toEqual(["payload"]);
  });

  it("fails a run whose step result passes the inline limit without the option", async () => {
    const envName = "spill-unconfigured-step";
    const ns = env.RUNMILL;
    const { runId } = await queueStub(ns, envName, "sq").enqueue({
      env: envName,
      queue: "sq",
      taskId: "big-step",
      payload: superjson.stringify({ size: 1_200_000 }),
    });
    const snap = await waitForRun(ns, envName, runId, (s) => s.status === "failed");
    expect(snap.error?.name).toBe("EngineError");
    expect(snap.error?.message).toMatch(/payloads: \{ spillTo/);
  });

  it("refuses a value past the inline limit when payloads is not configured", async () => {
    const envName = "spill-unconfigured";
    const ns = env.RUNMILL;
    await expect(
      queueStub(ns, envName, "sq").enqueue({
        env: envName,
        queue: "sq",
        taskId: "payload-size",
        payload: superjson.stringify({ blob: "x".repeat(1_100_000) }),
      })
    ).rejects.toThrow(/payloads: \{ spillTo/);
  });
});
