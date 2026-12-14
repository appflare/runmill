/**
 * Chains a task body makes through the SDK, under the engine's emulation of
 * the platform's subrequest depth limit (`depth.ts` in the engine's test
 * fixtures).
 *
 * `RunmillChain` serves the SDK's binding name (`RUNMILL`) from a namespace of
 * its own (`RUNMILL_CHAIN`), so a body's `trigger` goes where the SDK sends
 * every trigger and stays inside the emulation. It is built from the engine
 * directly, because `createRunmill` would reconfigure the SDK the rest of the
 * suite runs on. It keeps the production lease, a five second lost-dispatch
 * rescue.
 */
import type { RunId, TaskContext, TaskRegistry } from "@runmill/engine";
import { defineRunmill } from "@runmill/engine/do";
import { depthLimited, moduleEnv } from "../../../engine/test/fixtures/depth";
import { runTaskBody } from "../../src/context";
import { queueNameOf } from "../../src/queue";
import { runs } from "../../src/runs";
import { task, type TaskHandle } from "../../src/task";

/** The env a body triggers with: its context's, or one held at module scope. */
type Via = "ctx" | "module";
const envOf = (via: Via, ctx: TaskContext) => (via === "module" ? moduleEnv() : ctx.env);

/** Triggers its successor without waiting, `n` generations. */
export const chainRelay = task({
  id: "chain-relay",
  queue: "chain-relay",
  run: async (payload: { n: number; via: Via }, ctx) => {
    if (payload.n <= 0) return 0;
    await chainRelay.trigger({ n: payload.n - 1, via: payload.via }, { env: envOf(payload.via, ctx) });
    return payload.n;
  },
});

/** Replays itself with one generation fewer, `n` generations. */
export const chainReplay = task({
  id: "chain-replay",
  queue: "chain-relay",
  run: async (payload: { n: number }, ctx) => {
    if (payload.n <= 0) return 0;
    await runs.replay(ctx.run.id as RunId, { payload: { n: payload.n - 1 }, env: ctx.env });
    return payload.n;
  },
});

export const chainLeaf = task({
  id: "chain-leaf",
  queue: "chain-leaves",
  run: async () => 1,
});

/** Triggers `n` children in a loop, waiting on none. */
export const chainLoop = task({
  id: "chain-loop",
  queue: "chain-relay",
  run: async (payload: { n: number }, ctx) => {
    for (let i = 0; i < payload.n; i++) await chainLeaf.trigger(undefined, { env: ctx.env });
    return payload.n;
  },
});

/**
 * An env whose first `enqueue` lands on the queue and then fails the way a
 * reset connection does, so the caller's retry is answered with the run the
 * first attempt made.
 */
function replyLostOnce(vars: Record<string, unknown>): Record<string, unknown> {
  const ns = vars.RUNMILL as DurableObjectNamespace;
  let lost = false;
  return {
    ...vars,
    RUNMILL: {
      idFromName: (name: string) => ns.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = ns.get(id) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        return {
          enqueue: async (...args: unknown[]) => {
            const reply = await stub.enqueue!(...args);
            if (lost) return reply;
            lost = true;
            throw new Error("Durable Object reset because its code was updated.");
          },
        };
      },
    },
  };
}

/** Triggers one child under a caller's key, and loses the first reply. */
export const chainKeyed = task({
  id: "chain-keyed",
  queue: "chain-relay",
  run: async (payload: { key: string }, ctx) => {
    const child = await chainLeaf.trigger(undefined, {
      env: replyLostOnce(ctx.env as Record<string, unknown>),
      idempotencyKey: payload.key,
    });
    return child.runId;
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const handles: Array<TaskHandle<any, any>> = [chainRelay, chainReplay, chainLeaf, chainLoop, chainKeyed];

const registry: TaskRegistry = Object.fromEntries(
  handles.map((h) => [
    h.id,
    {
      id: h.id,
      queue: queueNameOf(h.def.queue, h.id),
      run: (payload: unknown, ctx: TaskContext) => runTaskBody(ctx, payload, h.def.run),
    },
  ])
);

export const RunmillChain = depthLimited(
  defineRunmill(registry, {
    binding: "RUNMILL",
    queues: {
      "chain-relay": { concurrency: 5 },
      "chain-leaves": { concurrency: 10 },
    },
  }),
  { alias: { RUNMILL: "RUNMILL_CHAIN" } }
);
