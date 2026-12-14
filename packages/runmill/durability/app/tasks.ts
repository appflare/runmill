/**
 * Task and queue definitions for the durability fixture app.
 *
 * This app exists so a driver outside the Worker can create every kind of
 * live state the engine can hold (parked waits, in-flight batches, paused
 * queue backlog, retrying runs, schedules) and then have the process killed
 * underneath it. Nothing here is meant to ship: it is a test rig.
 *
 * Determinism where it costs nothing shaped every choice in this file. A
 * child that fails on `i % 7` fails the same members on every rerun, so a
 * batch's succeeded/failed split is predictable and the driver's model can
 * assert on it. Randomness only appears where the point is to be
 * unpredictable (the flaky task).
 */
import {
  batch,
  logger,
  metadata,
  queue,
  schedule,
  task,
  wait,
  type RunmillConfig,
} from "runmill";

/** Main queue. Wide enough that a kill lands mid-flight rather than mid-wait. */
export const mainQueue = queue({ name: "dur-main", concurrency: 8 });

/** Deliberately narrow, so work backs up behind runs in flight. */
export const slowQueue = queue({ name: "dur-slow", concurrency: 2 });

/** The queue the driver pauses to build a pending backlog. */
export const parkedQueue = queue({ name: "dur-parked", concurrency: 4 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Completes in one step. The bulk of the workload. */
export const quick = task({
  id: "dur-quick",
  queue: mainQueue,
  run: async (payload: { n: number }, { step }) => {
    const doubled = await step.do("double", () => payload.n * 2);
    return { ok: true, n: payload.n, doubled };
  },
});

/**
 * Several steps with real gaps between them, so an ungraceful kill has a wide
 * window to land inside an attempt rather than between runs. On restart the
 * completed steps must replay from storage rather than run again, which the
 * driver checks by asserting the recorded side-effect count.
 */
export const steps = task({
  id: "dur-steps",
  queue: slowQueue,
  run: async (payload: { n: number; delayMs?: number }, { step }) => {
    const gap = payload.delayMs ?? 250;
    const a = await step.do("one", async () => {
      await sleep(gap);
      return payload.n + 1;
    });
    const b = await step.do("two", async () => {
      await sleep(gap);
      return a * 2;
    });
    const c = await step.do("three", async () => {
      await sleep(gap);
      return b - 1;
    });
    return { ok: true, a, b, c };
  },
});

/**
 * Batch member. Fails deterministically on every seventh index so a batch
 * settles with a known succeeded/failed split, and never retries, so a failure
 * is terminal on the first attempt and the batch counters settle promptly.
 */
export const child = task({
  id: "dur-child",
  queue: mainQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { i: number; group?: string; delayMs?: number }, { step }) => {
    if (payload.i % 7 === 6) throw new Error(`child ${payload.i} fails by design`);
    return step.do("work", async () => {
      // A settlement window the driver can widen, so a kill can land while
      // children are still finishing rather than only between batches.
      if (payload.delayMs) await sleep(payload.delayMs);
      return { i: payload.i, group: payload.group ?? "none" };
    });
  },
});

/**
 * A `batchTriggerAndWait` parent. The run parks on the batch, so a kill during
 * child settlement leaves a parent that only the batch's own notify can wake.
 * That wake is the single most interesting thing in this campaign.
 */
export const batchParent = task({
  id: "dur-batch-parent",
  queue: mainQueue,
  run: async (payload: { size: number; group: string; childDelayMs?: number }) => {
    const members = Array.from({ length: payload.size }, (_, i) =>
      child.with({ i, group: payload.group, delayMs: payload.childDelayMs })
    );
    const result = await batch.triggerAndWait(members);
    metadata.set("batchId", result.batchId);
    return {
      total: result.total,
      succeeded: result.succeeded,
      failed: result.failed,
      canceled: result.canceled,
      batchId: result.batchId,
    };
  },
});

/**
 * Parks on a token with no timeout worth reaching. The token id goes into
 * metadata before the wait, so the driver can complete it later, including
 * after a restart: that is the point, the token has to outlive the process
 * that created it.
 */
export const tokenWait = task({
  id: "dur-token-wait",
  queue: mainQueue,
  run: async (payload: { label: string }) => {
    const token = await wait.createToken({ timeout: "30m" });
    metadata.set("tokenId", token.id);
    logger.info("parked on token", { tokenId: token.id, label: payload.label });
    const decision = await wait.forToken<{ approved: boolean }>(token);
    return { label: payload.label, approved: decision.approved, tokenId: token.id };
  },
});

/** Parks on a timer. Restart has to re-arm the wake. */
export const sleeper = task({
  id: "dur-sleep",
  queue: mainQueue,
  run: async (payload: { duration: string; n: number }, { step }) => {
    await step.do("before", () => payload.n);
    await wait.for(payload.duration);
    const after = await step.do("after", () => payload.n * 10);
    return { ok: true, after };
  },
});

/** Retries a few times on a coin flip, so some runs are mid-retry at kill time. */
export const flaky = task({
  id: "dur-flaky",
  queue: mainQueue,
  retry: { maxAttempts: 4, minDelay: "2s" },
  run: async (payload: { n: number }, { step }) =>
    step.do("attempt", ({ attempt }) => {
      if (attempt < 3 && Math.random() < 0.6) throw new Error("transient");
      return { n: payload.n, attempt };
    }),
});

/** Always fails, to populate terminal failed runs for retention and bulk replay. */
export const doomed = task({
  id: "dur-doomed",
  queue: mainQueue,
  retry: { maxAttempts: 1 },
  run: async (_p: void, { step }) =>
    step.do("boom", () => {
      throw new Error("doomed by design");
    }),
});

/** Runs on the paused queue, so triggering it builds a backlog that never starts. */
export const parked = task({
  id: "dur-parked",
  queue: parkedQueue,
  run: async (payload: { n: number }, { step }) => step.do("noop", () => payload.n),
});

/** Ticks often enough that a multi-minute campaign sees several fires. */
export const tick = schedule({
  id: "dur-tick",
  every: "1m",
  run: async ({ scheduledAt }) => scheduledAt.toISOString(),
});

export const allTasks = [
  quick,
  steps,
  child,
  batchParent,
  tokenWait,
  sleeper,
  flaky,
  doomed,
  parked,
  tick,
];

export const allQueues = [mainQueue, slowQueue, parkedQueue];

/**
 * Shared config, with retention left to the caller. Campaign C needs periods
 * measured in seconds; every other campaign needs periods long enough that
 * nothing is pruned while it is still being asserted on.
 */
export function durabilityConfig(retention: RunmillConfig["retention"]): RunmillConfig {
  return { tasks: allTasks, queues: allQueues, retention };
}
