/**
 * Worker fixture for the chaos campaigns.
 *
 * It is deliberately separate from the default suite's fixture. The chaos
 * runs need tasks the normal tests do not have (a waitpoint that times out on
 * its own, a batch parent that reports the totals it woke with) and the
 * campaigns push far more work through their queues than any single test
 * does. Registering those tasks in the shared fixture would change the queue
 * listings, the task listings, and the settle sweep that the default suite
 * asserts on, so the chaos worker brings its own of everything and names every
 * queue with a `cx-` prefix.
 */
import {
  task,
  queue,
  schedule,
  batch,
  createRunmill,
  createRunmillHandler,
  withRunmill,
  metadata,
  wait,
  WaitpointTimeoutError,
} from "../src/worker";
import { chaosArmed, chaosWrap, parseDOName } from "@runmill/engine";

/** Main work queue. Wide enough that a campaign is not serialized by it. */
export const cxMain = queue({ name: "cx-main", concurrency: 8 });
/** Members of batches and awaited children, kept off the parents' queue. */
export const cxWork = queue({ name: "cx-work", concurrency: 8 });
/** Reserved for the pause and resume steps, so pausing stalls nothing else. */
export const cxPaused = queue({ name: "cx-paused", concurrency: 4 });
/** Two shards, so a campaign exercises the sharded dispatch path. */
export const cxSpread = queue({ name: "cx-spread", concurrency: 4, shards: 2 });
/**
 * Concurrency keys: runs on a handful of keyed lanes and the default lane
 * beside them, two slots a lane, so lanes fill and runs wait in them.
 */
export const cxLanes = queue({ name: "cx-lanes", concurrency: 2 });

/** Plain unit of work. The output echoes the payload so a replay is visible. */
export const cxNoop = task({
  id: "cx-noop",
  queue: cxMain,
  run: async (payload: { tag: string }) => ({ tag: payload.tag }),
});

/** Same, on the sharded queue. */
export const cxSpreadNoop = task({
  id: "cx-spread-noop",
  queue: cxSpread,
  run: async (payload: { tag: string }) => ({ tag: payload.tag }),
});

/** Same, on the queue the campaign pauses. */
export const cxPausedNoop = task({
  id: "cx-paused-noop",
  queue: cxPaused,
  run: async (payload: { tag: string }) => ({ tag: payload.tag }),
});

/** Two steps and a timed wait, so runs exist that suspend and resume. */
export const cxSteps = task({
  id: "cx-steps",
  queue: cxMain,
  run: async (payload: { tag: string }, { step, wait: w }) => {
    const a = await step.do("first", () => payload.tag.length);
    await w.for("1s");
    const b = await step.do("second", () => a * 2);
    return { tag: payload.tag, b };
  },
});

/** Plain work on the keyed queue. */
export const cxLaneNoop = task({
  id: "cx-lane-noop",
  queue: cxLanes,
  run: async (payload: { tag: string }) => ({ tag: payload.tag }),
});

/**
 * Holds its lane's slot for a few hundred milliseconds of real time, as a
 * run doing work does, so a burst of them fills its lanes with work due
 * behind them.
 */
export const cxLaneHold = task({
  id: "cx-lane-hold",
  queue: cxLanes,
  run: async (payload: { tag: string; ms: number }) => {
    await new Promise((r) => setTimeout(r, payload.ms));
    return { tag: payload.tag };
  },
});

/** Every queue the campaign uses, so its checks know each one's limit and shards. */
export const CX_QUEUES = [cxMain, cxWork, cxPaused, cxSpread, cxLanes];

/** A step, a timed wait and a step on the keyed queue: a run that gives its lane's slot back and takes it again. */
export const cxLaneSteps = task({
  id: "cx-lane-steps",
  queue: cxLanes,
  run: async (payload: { tag: string }, { step, wait: w }) => {
    const a = await step.do("first", () => payload.tag.length);
    await w.for("1s");
    const b = await step.do("second", () => a * 2);
    return { tag: payload.tag, b };
  },
});

/**
 * Parks on a caller-named token and never times out. The campaign either
 * completes it or leaves it parked on purpose, and the invariant checker uses
 * which of the two happened to decide whether a waiting run is legitimate.
 */
export const cxGate = task({
  id: "cx-gate",
  queue: cxMain,
  run: async (payload: { key: string }) => {
    const decision = await wait.forToken<{ ok: boolean }>({ id: payload.key });
    return { ok: decision.ok };
  },
});

/**
 * Parks on a token with a short timeout, so a clock advance settles it
 * without anyone completing it. Catching the timeout turns it into a normal
 * completion, which keeps the run terminal either way.
 */
export const cxTimed = task({
  id: "cx-timed",
  queue: cxMain,
  run: async (payload: { key: string }) => {
    try {
      const decision = await wait.forToken<{ ok: boolean }>({
        id: payload.key,
        timeout: "30s",
      });
      return { timedOut: false, ok: decision.ok };
    } catch (err) {
      if (err instanceof WaitpointTimeoutError) return { timedOut: true, ok: false };
      throw err;
    }
  },
});

/**
 * Fails on its only attempt, so its run settles `failed` and owes a
 * `run.failed` alert to the hub. Drawn only by the campaign that aims at the
 * alert hop; every other campaign leaves it out.
 */
export const cxFail = task({
  id: "cx-fail",
  queue: cxMain,
  retry: { maxAttempts: 1 },
  run: async (payload: { tag: string }) => {
    throw new Error(`cx-fail ${payload.tag}`);
  },
});

/** Leaf of a chain or a batch. */
export const cxLeaf = task({
  id: "cx-leaf",
  queue: cxWork,
  run: async (payload: { n: number }) => ({ doubled: payload.n * 2 }),
});

/**
 * Awaits its children one at a time. This is the `triggerAndWait` chain: each
 * hop spawns a child, parks the parent, and wakes it again.
 */
export const cxChain = task({
  id: "cx-chain",
  queue: cxMain,
  run: async (payload: { hops: number }) => {
    const seen: number[] = [];
    for (let i = 0; i < payload.hops; i++) {
      const result = await cxLeaf.triggerAndWait({ n: i });
      if (result.ok) seen.push(result.output.doubled);
    }
    return { hops: payload.hops, seen };
  },
});

/** Passes this isolate has given each `cx-fork` run. */
const forkPasses = new Map<string, number>();

/**
 * Two branches that each wait on a child of `cx-leaf`, the shape whose calls
 * a later pass can reach in another order than the pass that made them. On a
 * run's first pass the first-listed branch is held outside the engine, so the
 * second branch spawns its child first and the pass parks on it before the
 * first branch gets to its call; on every later pass the first branch reaches
 * its call first. Each branch must still get its own child: `a` is 0 and `b`
 * is 2. The hold is longer than a faulted spawn takes, because two spawns that
 * are both new in one pass may not overlap.
 */
export const cxFork = task({
  id: "cx-fork",
  queue: cxMain,
  run: async (_payload: Record<string, never>, ctx) => {
    const pass = (forkPasses.get(ctx.run.id) ?? 0) + 1;
    forkPasses.set(ctx.run.id, pass);
    const branch = async (n: number) => {
      const result = await cxLeaf.triggerAndWait({ n });
      return result.ok ? result.output.doubled : -1;
    };
    const [a, b] = await Promise.all([
      (async () => {
        if (pass === 1) await new Promise((r) => setTimeout(r, 2_000));
        return branch(0);
      })(),
      branch(1),
    ]);
    return { a, b };
  },
});

/**
 * The run's bindings with the engine namespace's stubs wrapped by the chaos
 * injector. The engine wraps every stub it makes itself, but a task body's
 * `trigger` enqueues through the SDK's own stub, so this is how that enqueue
 * meets the campaign's faults: a lost reply, a reset, a delay.
 */
function chaosEnv(env: unknown): Record<string, unknown> {
  const vars = env as Record<string, unknown>;
  const ns = vars.RUNMILL as DurableObjectNamespace;
  const names = new WeakMap<DurableObjectId, string>();
  const wrapped = new Proxy(ns, {
    get(target, prop) {
      if (prop === "idFromName") {
        return (name: string) => {
          const id = target.idFromName(name);
          names.set(id, name);
          return id;
        };
      }
      if (prop === "get") {
        return (id: DurableObjectId) => {
          const stub = target.get(id);
          const name = names.get(id);
          if (name === undefined || !chaosArmed()) return stub;
          const parsed = parseDOName(name);
          return chaosWrap(name, stub as object, parsed.env, parsed.role);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...vars, RUNMILL: wrapped };
}

/**
 * Starts its children without waiting for them, a timed wait after each, so
 * every trigger line is replayed on the passes that follow it. Each trigger
 * is recorded in the run's memo; the checker holds the children it finds
 * against those records.
 */
export const cxFire = task({
  id: "cx-fire",
  queue: cxMain,
  run: async (payload: { count: number }, ctx) => {
    const started: string[] = [];
    for (let i = 0; i < payload.count; i++) {
      const handle = await cxLeaf.trigger({ n: i }, { env: chaosEnv(ctx.env) });
      started.push(handle.runId);
      await ctx.wait.for("1s");
    }
    return { started };
  },
});

/**
 * Waits on a whole batch and reports the totals it woke with. The checker
 * reads this output to prove the parent was woken exactly once and with the
 * batch's own summary rather than with a partial count.
 */
export const cxBatchWait = task({
  id: "cx-batch-wait",
  queue: cxMain,
  run: async (payload: { rows: number[] }) => {
    const result = await batch.triggerAndWait(payload.rows.map((n) => cxLeaf.with({ n })));
    metadata.set("batchId", result.batchId);
    return {
      batchId: result.batchId,
      total: result.total,
      succeeded: result.succeeded,
      failed: result.failed,
      canceled: result.canceled,
    };
  },
});

/** Starts a batch and returns without waiting for it. */
export const cxBatchFire = task({
  id: "cx-batch-fire",
  queue: cxMain,
  run: async (payload: { rows: number[] }) => {
    const started = await batch.trigger(payload.rows.map((n) => cxLeaf.with({ n })));
    metadata.set("batchId", started.batchId);
    return started;
  },
});

/**
 * Target of the dynamic schedules the campaign creates, pauses, resumes and
 * deletes. Their interval is a year, so none of them ever fires inside an
 * episode: what the campaign exercises is the schedule object and its
 * directories, not the tick, which `cx-beat` already covers.
 */
export const cxDyn = task({
  id: "cx-dyn",
  queue: cxMain,
  run: async (payload: { n: number }) => ({ n: payload.n }),
});

export const cxTicks: string[] = [];

/** Recurrence the campaign ticks by hand. */
export const cxBeat = schedule({
  id: "cx-beat",
  every: "15m",
  queue: "cx-main",
  run: async ({ scheduledAt }) => {
    cxTicks.push(scheduledAt.toISOString());
    return scheduledAt.toISOString();
  },
});

/**
 * Alert deliveries captured in memory. The checker reads the `run.failed`
 * ones to prove a failed run's alert reached a channel.
 */
export const cxAlerts: Array<{ channel: string; kind: string; type: string; runId?: string }> = [];

export const Runmill = createRunmill({
  tasks: [
    cxNoop,
    cxSpreadNoop,
    cxPausedNoop,
    cxSteps,
    cxLaneNoop,
    cxLaneSteps,
    cxLaneHold,
    cxGate,
    cxTimed,
    cxFail,
    cxLeaf,
    cxChain,
    cxFire,
    cxFork,
    cxBatchWait,
    cxBatchFire,
    cxBeat,
    cxDyn,
  ],
  // Short, so a run stranded in `executing` is recovered inside a drain window
  // rather than after a minute. A campaign that strands a run wants the
  // sweeper's own recovery attempt to have happened before the checker looks.
  leaseTimeoutMs: 1_000,
  // Paced down for the same reason the default fixture does it: a batch of a
  // dozen members still streams through several appends and drains over
  // several alarm ticks, which is where the interesting faults land.
  batch: { appendChunk: 2, createChunk: 2 },
  bulk: { resolveSlice: 2, actChunk: 2 },
  alerts: {
    channels: {
      ops: {
        type: "capture",
        send: async (delivery) => {
          const event = delivery.event as { type: string; runId?: string };
          cxAlerts.push({ channel: "ops", kind: delivery.kind, type: event.type, runId: event.runId });
        },
      },
    },
    // Only the campaign aimed at the alert and schedule hops configures the
    // recurrence or fails a run, so these rules fire nowhere else.
    rules: [
      { on: "run.failed", channels: ["ops"] },
      { on: "schedule.missed", channels: ["ops"] },
    ],
  },
});

const api = createRunmillHandler();

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const res = await api(req, env);
      if (res) return res;
      return new Response("not found", { status: 404 });
    });
  },
};
