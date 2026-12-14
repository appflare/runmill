/**
 * A replayed spawn creates the same child, not a second one.
 *
 * `triggerAndWait` enqueues its child inside the memoized `$spawn` step, and
 * the memo entry that names the child is written only after the queue
 * answers. Two things can come between the two: the queue's reply can be lost
 * after the enqueue landed, and the run object can be reset while the reply is
 * on its way. Either way the next pass runs the spawn again. When the child id
 * was minted fresh inside the step, that second spawn was a second child: the
 * customer's task ran twice, and the first child's completion was kept on the
 * parent for a wait it would never write.
 *
 * The child id is now derived from the parent run and the spawn's memo key, so
 * the second spawn asks for the same run, and the queue's `child:<runId>` key
 * turns it into a read of the one that exists.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  deriveChildRunId,
  isRunId,
  queueDOName,
  runDOName,
  setChaosInjector,
  spawnMemoKey,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  getTrace(): Promise<RunTrace>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `stablekid${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const ns = () => env.RUNMILL;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const ran = (tag: string) => counters[`count-only.${tag}`] ?? 0;
/** The memo key of the body's `triggerAndWait` of count-only with `{ tag }`. */
const spawnOf = (tag: string) =>
  spawnMemoKey({ taskId: "count-only" }, { payload: superjson.stringify({ tag }) });

async function trigger(taskId: string, payload: unknown): Promise<RunId> {
  const { runId } = await stub<QueueStub>(queueDOName(testEnv, taskId)).enqueue({
    env: testEnv,
    queue: taskId,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const settled = (runId: RunId) =>
  waitFor(
    () => run(runId).getState(),
    (s) => s.status === "completed" || s.status === "failed"
  );

/** The children a parent lists, and how many of them its memo waited on. */
async function childrenOf(runId: RunId) {
  const trace = await run(runId).getTrace();
  return trace.children.map((c) => c.runId);
}

describe("a triggerAndWait whose enqueue landed and whose reply was lost", () => {
  it("retries onto the same child, which runs once", async () => {
    setChaosInjector(testEnv, {
      seed: 11,
      rate: 1,
      modes: ["after"],
      roles: ["queue"],
      methods: ["enqueueMany"],
      maxFaults: 1,
    });
    const tag = `${testEnv}-lost`;
    const parentId = await trigger("spawn-counted", { tag });

    // The spawn step failed on the lost reply and parked on its backoff, with
    // the child already enqueued. Five seconds of virtual time runs the retry.
    await waitFor(
      () => run(parentId).getState(),
      (s) => s.steps.some((e) => e.id === "$spawn" && e.attempts >= 1 && e.status === "pending")
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["enqueueMany"]);
    await waitFor(async () => ran(tag), (n) => n >= 1);
    await run(parentId).advanceClock(6_000);

    const done = await settled(parentId);
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe(tag);
    expect(ran(tag)).toBe(1);

    // The one child is the one the derivation names, and it is the only one
    // the parent knows of.
    const expected = await deriveChildRunId(parentId, "count-only", spawnOf(tag), 0);
    expect(isRunId(expected)).toBe(true);
    expect(await childrenOf(parentId)).toEqual([expected]);
    const child = await run(expected).getState();
    expect(child.status).toBe("completed");
    expect(child.parentRunId).toBe(parentId);
  });
});

describe("a triggerAndWait whose run object reset before the memo write", () => {
  it("spawns the same child on the next pass", async () => {
    // The enqueue lands at once and its reply is held, which is the window a
    // reset has to fall in: the child exists and the parent has not written
    // the entry that names it.
    setChaosInjector(testEnv, {
      seed: 12,
      rate: 1,
      modes: ["delay-after"],
      delayMs: 3_000,
      roles: ["queue"],
      methods: ["enqueueMany"],
      maxFaults: 1,
    });
    const tag = `${testEnv}-reset`;
    const parentId = await trigger("spawn-counted", { tag });
    await waitFor(async () => ran(tag), (n) => n >= 1);
    const before = await run(parentId).getState();
    expect(before.steps.some((e) => e.id === "$spawn")).toBe(false);

    await runInDurableObject(
      ns().get(ns().idFromName(runDOName(testEnv, parentId))),
      async (_instance, state) => {
        try {
          state.abort("reset");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }
    ).catch(() => {});

    // The queue's lease watchdog dispatches the run again, and that pass
    // replays the body into the spawn.
    const done = await settled(parentId);
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe(tag);
    expect(ran(tag)).toBe(1);
    expect(await childrenOf(parentId)).toEqual([await deriveChildRunId(parentId, "count-only", spawnOf(tag), 0)]);
  });
});

describe("a waited batch whose member enqueue reply was lost", () => {
  it("runs every member once", async () => {
    setChaosInjector(testEnv, {
      seed: 13,
      rate: 1,
      modes: ["after"],
      roles: ["queue"],
      methods: ["enqueueMany"],
      maxFaults: 1,
    });
    const tag = `${testEnv}-batch`;
    const size = 4;
    const parentId = await trigger("batch-counted", { tag, size });
    const done = await settled(parentId);
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["enqueueMany"]);
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toEqual({ total: size, succeeded: size });
    expect(Array.from({ length: size }, (_, i) => ran(`${tag}-${i}`))).toEqual([1, 1, 1, 1]);
  });
});

describe("a body retried after its child returned", () => {
  it("keeps the child the first attempt spawned", async () => {
    // A genuine new attempt replays the same memo, so the spawn it reaches is
    // already recorded and returns the first attempt's child. Nothing about
    // that changed; this pins it.
    const tag = `${testEnv}-attempt`;
    const parentId = await trigger("spawn-then-throw", { tag });
    const done = await settled(parentId);
    expect(done.status).toBe("completed");
    expect(done.runAttempts).toBe(1);
    expect(superjson.parse(done.output!)).toBe(tag);
    expect(ran(tag)).toBe(1);
    expect(await childrenOf(parentId)).toHaveLength(1);
  });
});
