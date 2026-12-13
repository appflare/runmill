/**
 * Seeded random workload for a chaos episode.
 *
 * The generator picks a sequence of actions from one PRNG, so a seed replays
 * the same workload exactly. Every action records what it did into the model
 * before it records anything the engine said, and an action whose own call
 * throws is recorded as a workload error rather than being retried: under
 * chaos a call failing is a legitimate outcome, and hiding it behind a retry
 * would hide the fault the campaign is looking for.
 *
 * The mix is deliberately not uniform. Plain triggers are the cheapest way to
 * put pressure on the queues, waits and batches are where the coupled writes
 * live, and the control actions (cancel, replay, bulk, pause) matter most when
 * they race work that is already in flight, so they are drawn only once the
 * episode has runs to aim them at.
 */
import superjson from "superjson";
import {
  alertDOName,
  mulberry32,
  scheduleDOName,
  type BatchId,
  type BulkId,
  type RunId,
} from "@runmill/engine";
import type { TestEngine } from "../src/test";
import { batch, bulk, queues, runs, schedules } from "../src/index";
import {
  recordRun,
  type ChaosModel,
  type ModelBatch,
  type ModelBulk,
  type ModelDynSchedule,
  type WaitDisposition,
} from "./model";
import {
  cxBatchFire,
  cxBatchWait,
  cxChain,
  cxFork,
  cxFail,
  cxFire,
  cxGate,
  cxLeaf,
  cxNoop,
  cxPausedNoop,
  cxSpreadNoop,
  cxLaneNoop,
  cxLaneHold,
  cxLaneSteps,
  cxSteps,
  cxTimed,
  cxBeat,
  cxDyn,
} from "./worker";

export interface WorkloadOptions {
  seed: number;
  /** Called after each action, with chaos still armed: the mid-flight checks. */
  afterAction?: (step: number, action: string) => Promise<void>;
  /** Actions to draw. Defaults to 40. */
  steps?: number;
  /** Upper bound on batch and bulk sizes. Tens, not thousands. */
  scale?: number;
  /**
   * Per-action weight overrides by name, for a mini-campaign that wants to
   * concentrate on one path. A weight of zero drops the action entirely.
   * Unnamed actions keep their default weight, so a bias is a short list.
   */
  weights?: Record<string, number>;
}

/** Names of every action, so a mini-campaign's `weights` can be checked. */
export const ACTION_NAMES = [
  "trigger-plain",
  "trigger-idempotent",
  "trigger-steps",
  "trigger-sharded",
  "trigger-keyed",
  "trigger-delayed",
  "trigger-gate",
  "trigger-timed-wait",
  "trigger-chain",
  "trigger-fire",
  "trigger-fork",
  "batch-trigger-and-wait",
  "batch-fire-and-forget",
  "batch-from-outside",
  "complete-waitpoint",
  "cancel-live-run",
  "replay-run",
  "bulk-selection",
  "bulk-filter",
  "schedule-tick",
  "schedule-watchdog",
  "dynamic-schedule",
  "dynamic-schedule-race",
  "trigger-failing",
  "pause-and-resume-queue",
  "advance-clock",
  "settle",
] as const;

/** One action the generator can draw, with the weight it is drawn at. */
interface Action {
  name: string;
  weight: number;
  /** False when the episode has nothing for this action to act on yet. */
  ready?: (ctx: Ctx) => boolean;
  go: (ctx: Ctx) => Promise<void>;
}

interface Ctx {
  engine: TestEngine;
  model: ChaosModel;
  rand: () => number;
  /** Tokens created and not yet completed, in creation order. */
  openTokens: string[];
  /** Runs that could still be canceled: not yet asked to be. */
  live: RunId[];
  /** Runs the campaign has already settled at least once. */
  settled: RunId[];
  scale: number;
  step: number;
  /**
   * Offset the alert hub's clock was last moved to. The hub keeps its own
   * clock, which the engine's `advance` does not move, so the watchdog action
   * carries it forward itself and never moves it back.
   */
  hubOffset: number;
}

/**
 * The dynamic schedules a campaign works on, and the owners it labels them
 * with. Few of each, so creates, updates, owner moves, pauses and deletes
 * land on the same schedules and race each other's directory writes.
 */
export const DYN_SCHEDULE_IDS = ["ds-0", "ds-1", "ds-2", "ds-3"] as const;
export const DYN_SCHEDULE_OWNERS = ["own-a", "own-b"] as const;

/** The hub's sweep interval plus the grace a tick gets before it counts as missed. */
const HUB_SWEEP_REACH_MS = 2 * 60 * 60 * 1000;

const pick = <T>(rand: () => number, list: readonly T[]): T =>
  list[Math.floor(rand() * list.length) % list.length]!;

const between = (rand: () => number, lo: number, hi: number): number =>
  lo + Math.floor(rand() * (hi - lo + 1));

/** Short deterministic label. Derived from the PRNG, never from the clock. */
const label = (ctx: Ctx, prefix: string): string =>
  `${prefix}-${ctx.model.seed.toString(36)}-${ctx.step}-${Math.floor(ctx.rand() * 1e6).toString(36)}`;

/**
 * Wait for a filter action to reach `awaiting-confirmation` and confirm it.
 *
 * Returns true when the action is no longer waiting on a human: either the
 * confirm moved it, or it had already finished on its own. Returns false when
 * the window closed with the action still resolving or still unconfirmed,
 * which the model records so the checker does not demand a terminal status of
 * an action nobody ever released.
 */
export async function confirmWhenReady(
  engine: TestEngine,
  bulkId: BulkId,
  windowMs: number
): Promise<boolean> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    const detail = await bulk.get(bulkId, { env: engine.bindings, limit: 1 }).catch(() => undefined);
    const status = detail?.bulk.status;
    if (status === "completed" || status === "aborted" || status === "acting") return true;
    if (status === "awaiting-confirmation") {
      const confirmed = await bulk
        .confirm(bulkId, { env: engine.bindings })
        .catch(() => undefined);
      // A confirm that landed leaves `awaiting-confirmation` behind.
      if (confirmed && confirmed.status !== "awaiting-confirmation") return true;
      if (Date.now() >= deadline) return false;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Run one workload call, recording a throw instead of letting it escape. */
async function attempt<T>(
  ctx: Ctx,
  what: string,
  fn: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    ctx.model.workloadErrors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Settle, tolerating a settle that does not quiesce inside its window. */
async function quiesce(ctx: Ctx, timeoutMs: number): Promise<void> {
  try {
    await ctx.engine.settle({ timeoutMs });
  } catch (err) {
    ctx.model.workloadErrors.push(
      `settle: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

const ACTIONS: Action[] = [
  {
    name: "trigger-plain",
    weight: 10,
    async go(ctx) {
      const tag = label(ctx, "t");
      const run = await attempt(ctx, "trigger cx-noop", () =>
        ctx.engine.trigger(cxNoop, { tag }, { tags: [tag] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-noop",
        queue: "cx-main",
        tags: [tag],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-idempotent",
    weight: 6,
    async go(ctx) {
      // The same key is used twice on purpose. The engine must answer with one
      // run, and the model records both calls so the checker can prove it.
      const key = label(ctx, "idem");
      const tag = `${key}-tag`;
      for (let i = 0; i < 2; i++) {
        const run = await attempt(ctx, `trigger cx-noop idem ${key}`, () =>
          ctx.engine.trigger(cxNoop, { tag }, { idempotencyKey: key, tags: [tag] })
        );
        if (!run) continue;
        recordRun(ctx.model, {
          runId: run.runId as RunId,
          taskId: "cx-noop",
          queue: "cx-main",
          tags: [tag],
          idempotencyKey: key,
          canceled: false,
        });
        ctx.live.push(run.runId as RunId);
      }
    },
  },
  {
    name: "trigger-steps",
    weight: 5,
    async go(ctx) {
      const tag = label(ctx, "s");
      const run = await attempt(ctx, "trigger cx-steps", () =>
        ctx.engine.trigger(cxSteps, { tag }, { tags: [tag] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-steps",
        queue: "cx-main",
        tags: [tag],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-sharded",
    weight: 4,
    async go(ctx) {
      const tag = label(ctx, "sh");
      const run = await attempt(ctx, "trigger cx-spread-noop", () =>
        ctx.engine.trigger(cxSpreadNoop, { tag }, { tags: [tag] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-spread-noop",
        queue: "cx-spread",
        tags: [tag],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    // A burst on two keyed lanes and the default lane, two slots a lane:
    // mostly runs that hold their slot a few hundred milliseconds, so each
    // lane fills and runs wait due behind it, under the faults. Some park
    // and take their slot back, some finish at once, and some are delayed,
    // so they wait in the line before they can be admitted.
    name: "trigger-keyed",
    weight: 8,
    async go(ctx) {
      const keys = ["lane-a", "lane-b", "lane-c", "lane-d"];
      const first = pick(ctx.rand, keys);
      const second = pick(ctx.rand, keys.filter((k) => k !== first));
      const lanes = [first, second, undefined] as const;
      const n = between(ctx.rand, 6, 12);
      for (let i = 0; i < n; i++) {
        const tag = label(ctx, "k");
        const key = lanes[i % lanes.length];
        const roll = ctx.rand();
        const kind = roll < 0.6 ? "hold" : roll < 0.8 ? "steps" : "noop";
        const task = kind === "hold" ? cxLaneHold : kind === "steps" ? cxLaneSteps : cxLaneNoop;
        const delayMs = ctx.rand() < 0.15 ? between(ctx.rand, 200, 3_000) : undefined;
        const ms = between(ctx.rand, 150, 500);
        const opts = {
          tags: [tag],
          ...(key === undefined ? {} : { concurrencyKey: key }),
          ...(delayMs === undefined ? {} : { delay: delayMs }),
        };
        const run = await attempt(ctx, `trigger ${task.id}`, () =>
          kind === "hold"
            ? ctx.engine.trigger(cxLaneHold, { tag, ms }, opts)
            : ctx.engine.trigger(kind === "steps" ? cxLaneSteps : cxLaneNoop, { tag }, opts)
        );
        if (!run) continue;
        recordRun(ctx.model, {
          runId: run.runId as RunId,
          taskId: task.id,
          queue: "cx-lanes",
          tags: [tag],
          ...(key === undefined ? {} : { concurrencyKey: key }),
          ...(delayMs === undefined ? {} : { delayMs }),
          canceled: false,
        });
        ctx.live.push(run.runId as RunId);
      }
    },
  },
  {
    // A plain run that waits in the line until its delay passes.
    name: "trigger-delayed",
    weight: 4,
    async go(ctx) {
      const tag = label(ctx, "d");
      const delayMs = between(ctx.rand, 200, 3_000);
      const run = await attempt(ctx, "trigger cx-noop delayed", () =>
        ctx.engine.trigger(cxNoop, { tag }, { tags: [tag], delay: delayMs })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-noop",
        queue: "cx-main",
        tags: [tag],
        delayMs,
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-gate",
    weight: 8,
    async go(ctx) {
      const key = label(ctx, "gate");
      // Most gates get completed later; a few are left open on purpose, which
      // is the only shape of `waiting` the checker accepts at the end.
      const disposition: WaitDisposition = ctx.rand() < 0.75 ? "completed" : "left-open";
      const run = await attempt(ctx, "trigger cx-gate", () =>
        ctx.engine.trigger(cxGate, { key }, { tags: [key] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-gate",
        queue: "cx-main",
        tags: [key],
        tokenId: key,
        wait: disposition,
        canceled: false,
      });
      if (disposition === "completed") ctx.openTokens.push(key);
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-timed-wait",
    weight: 4,
    async go(ctx) {
      const key = label(ctx, "timed");
      const run = await attempt(ctx, "trigger cx-timed", () =>
        ctx.engine.trigger(cxTimed, { key }, { tags: [key] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-timed",
        queue: "cx-main",
        tags: [key],
        tokenId: key,
        wait: "times-out",
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-chain",
    weight: 5,
    async go(ctx) {
      const hops = between(ctx.rand, 1, 3);
      const run = await attempt(ctx, "trigger cx-chain", () =>
        ctx.engine.trigger(cxChain, { hops })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-chain",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-fire",
    weight: 3,
    async go(ctx) {
      const count = between(ctx.rand, 1, 3);
      const run = await attempt(ctx, "trigger cx-fire", () =>
        ctx.engine.trigger(cxFire, { count })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-fire",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "trigger-fork",
    weight: 2,
    async go(ctx) {
      const run = await attempt(ctx, "trigger cx-fork", () => ctx.engine.trigger(cxFork, {}));
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-fork",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "batch-trigger-and-wait",
    weight: 6,
    async go(ctx) {
      const size = between(ctx.rand, 2, Math.max(2, ctx.scale));
      const rows = Array.from({ length: size }, (_, i) => i);
      const run = await attempt(ctx, "trigger cx-batch-wait", () =>
        ctx.engine.trigger(cxBatchWait, { rows })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-batch-wait",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      // The id is minted inside the run, so it is discovered afterwards from
      // the parent's own output. Until then the model holds the parent and the
      // member count, which is what the parent-wake invariant needs.
      ctx.model.batches.push({
        batchId: undefined as unknown as BatchId,
        expectedMembers: size,
        parentRunId: run.runId as RunId,
        waited: true,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "batch-fire-and-forget",
    weight: 4,
    async go(ctx) {
      const size = between(ctx.rand, 2, Math.max(2, ctx.scale));
      const rows = Array.from({ length: size }, (_, i) => i);
      const run = await attempt(ctx, "trigger cx-batch-fire", () =>
        ctx.engine.trigger(cxBatchFire, { rows })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-batch-fire",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      ctx.model.batches.push({
        batchId: undefined as unknown as BatchId,
        expectedMembers: size,
        parentRunId: run.runId as RunId,
        waited: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "batch-from-outside",
    weight: 4,
    async go(ctx) {
      // Started from outside a run, so the generator learns the batch id
      // directly instead of reading it back. These are the batches the
      // checker can hold to the full counter invariant.
      const size = between(ctx.rand, 2, Math.max(2, ctx.scale));
      const members = Array.from({ length: size }, (_, i) => cxLeaf.with({ n: i }));
      const started = await attempt(ctx, "batch.trigger from outside", () =>
        batch.trigger(members, { env: ctx.engine.bindings })
      );
      const record: ModelBatch = {
        batchId: started?.batchId ?? (undefined as unknown as BatchId),
        expectedMembers: size,
        waited: false,
        error: started ? undefined : "startBatch threw",
      };
      ctx.model.batches.push(record);
    },
  },
  {
    name: "complete-waitpoint",
    weight: 9,
    ready: (ctx) => ctx.openTokens.length > 0,
    async go(ctx) {
      const at = Math.floor(ctx.rand() * ctx.openTokens.length) % ctx.openTokens.length;
      const token = ctx.openTokens.splice(at, 1)[0]!;
      const done = await attempt(ctx, `completeWaitpoint ${token}`, async () => {
        await ctx.engine.completeWaitpoint(token, { ok: true });
        return true;
      });
      // The token is recorded as completed only when the call returned. A call
      // that threw leaves the run parked, and the checker is told so.
      if (done) ctx.model.completedTokens.push(token);
      else {
        for (const run of ctx.model.runs.values()) {
          if (run.tokenId === token) run.wait = "left-open";
        }
      }
    },
  },
  {
    name: "cancel-live-run",
    weight: 5,
    ready: (ctx) => ctx.live.length > 0,
    async go(ctx) {
      const at = Math.floor(ctx.rand() * ctx.live.length) % ctx.live.length;
      const runId = ctx.live.splice(at, 1)[0]!;
      const record = ctx.model.runs.get(runId);
      if (!record) return;
      // A cancel is asked for whatever the run is doing. Racing a dispatch is
      // the point, so nothing waits for the run to reach a particular state.
      const res = await attempt(ctx, `cancel ${runId}`, () =>
        runs.cancel(runId, { env: ctx.engine.bindings })
      );
      if (res === undefined) return;
      record.canceled = true;
      // A canceled run never resumes, so a token it was parked on is no
      // longer something the campaign will complete.
      if (record.tokenId !== undefined) {
        record.wait = "left-open";
        const at2 = ctx.openTokens.indexOf(record.tokenId);
        if (at2 >= 0) ctx.openTokens.splice(at2, 1);
      }
    },
  },
  {
    name: "replay-run",
    weight: 4,
    ready: (ctx) => ctx.settled.length > 0,
    async go(ctx) {
      const source = pick(ctx.rand, ctx.settled);
      const record = ctx.model.runs.get(source);
      if (!record || record.replayedBy !== undefined) return;
      const replay = await attempt(ctx, `replay ${source}`, () =>
        runs.replay(source, { env: ctx.engine.bindings })
      );
      if (!replay) return;
      record.replayedBy = replay.runId;
      recordRun(ctx.model, {
        runId: replay.runId,
        taskId: record.taskId,
        queue: record.queue,
        tags: record.tags,
        canceled: false,
        replayOf: source,
        tokenId: record.tokenId,
        // A replay of a run that parked on a token gets the same token id, and
        // that token's result has already been consumed by the original run.
        // Whether the replay resumes depends on whether a buffered result is
        // still being held, which is a lifetime question and not a resilience
        // one. The model therefore promises nothing about it: `left-open`
        // accepts either a terminal state or a run still parked, so a replay
        // like this exercises the path without asserting an outcome the
        // campaign never arranged.
        wait: record.tokenId === undefined ? undefined : "left-open",
      });
      ctx.live.push(replay.runId);
    },
  },
  {
    name: "bulk-selection",
    weight: 4,
    ready: (ctx) => ctx.model.runs.size >= 3,
    async go(ctx) {
      const all = [...ctx.model.runs.keys()];
      const size = Math.min(all.length, between(ctx.rand, 2, 5));
      const selected: RunId[] = [];
      while (selected.length < size) {
        const candidate = pick(ctx.rand, all);
        if (!selected.includes(candidate)) selected.push(candidate);
      }
      const kind: "cancel" | "replay" = ctx.rand() < 0.5 ? "cancel" : "replay";
      const started = await attempt(ctx, `bulk ${kind} selection`, () =>
        kind === "cancel"
          ? bulk.cancel(selected, { env: ctx.engine.bindings })
          : bulk.replay(selected, { env: ctx.engine.bindings })
      );
      const record: ModelBulk = {
        bulkId: started?.bulkId ?? (undefined as unknown as BulkId),
        kind,
        source: "selection",
        selected,
        confirmed: true, // A selection needs no confirmation.
        error: started ? undefined : "start threw",
      };
      ctx.model.bulks.push(record);
      if (kind === "cancel" && started) {
        for (const runId of selected) {
          const run = ctx.model.runs.get(runId);
          if (!run) continue;
          run.canceled = true;
          if (run.tokenId !== undefined) {
            run.wait = "left-open";
            const at = ctx.openTokens.indexOf(run.tokenId);
            if (at >= 0) ctx.openTokens.splice(at, 1);
          }
        }
      }
    },
  },
  {
    name: "bulk-filter",
    weight: 3,
    ready: (ctx) => ctx.model.runs.size >= 3,
    async go(ctx) {
      // A filter over one task id: it resolves to exactly the runs of that
      // task this episode created, because the environment prefix is its own.
      const taskId = pick(ctx.rand, ["cx-noop", "cx-leaf", "cx-steps"] as const);
      const started = await attempt(ctx, `bulk cancel filter ${taskId}`, () =>
        bulk.cancel({ filter: { taskId } }, { env: ctx.engine.bindings })
      );
      const record: ModelBulk = {
        bulkId: started?.bulkId ?? (undefined as unknown as BulkId),
        kind: "cancel",
        source: "filter",
        selected: [],
        filterTaskId: taskId,
        confirmed: false,
        error: started ? undefined : "start threw",
      };
      ctx.model.bulks.push(record);
      if (!started) return;
      // A filter action rests until it is confirmed, and confirming one that
      // is still resolving does nothing at all: the call returns the record
      // unchanged and the action later settles into `awaiting-confirmation`
      // with nobody left to confirm it. So the confirm waits for the action to
      // get there first, and the model only claims it was confirmed when it
      // actually moved.
      record.confirmed = await confirmWhenReady(ctx.engine, started.bulkId, 10_000);
      // A cancel over a task's runs may stop anything of that task that is
      // still live, so the model stops expecting them to complete.
      for (const run of ctx.model.runs.values()) {
        if (run.taskId !== taskId) continue;
        run.canceled = true;
        if (run.tokenId !== undefined) run.wait = "left-open";
      }
    },
  },
  {
    name: "schedule-tick",
    weight: 3,
    async go(ctx) {
      const run = await attempt(ctx, "tick cx-beat", () => ctx.engine.tick(cxBeat));
      if (!run) return;
      ctx.model.scheduleTicks += 1;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-beat",
        queue: "cx-main",
        tags: [],
        canceled: false,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    // The schedule watchdog, end to end. Off unless a campaign weights it:
    // it configures the recurrence for real, which the other campaigns never
    // do, so leaving it at zero keeps their draws exactly as they were.
    //
    // Configuring registers the schedule with the alert hub
    // (`registerSchedule`). Advancing past several ticks makes the schedule
    // fire the latest one and expire the rest, which registers again and
    // reports the expired ticks (`notifyAlert`, `schedule.missed`). Then the
    // schedule loses its own alarm, which is the failure the watchdog exists
    // for, and the hub's clock is carried past the tick, its grace, and the
    // sweep interval, so the hub's sweep finds the schedule overdue and
    // revives it (`kickSchedule`).
    name: "schedule-watchdog",
    weight: 0,
    async go(ctx) {
      const ns = ctx.engine.namespace;
      const env = ctx.engine.internalEnv;
      const stubOf = <T>(name: string) => ns.get(ns.idFromName(name)) as unknown as T;
      await attempt(ctx, "reconcile cx-beat", () => ctx.engine.reconcileSchedules());
      await attempt(ctx, "advance 45m", () => ctx.engine.advance("45m"));
      await attempt(ctx, "drop cx-beat alarm", () =>
        stubOf<{ dropAlarm(): Promise<boolean> }>(scheduleDOName(env, cxBeat.id)).dropAlarm()
      );
      const target =
        Math.max(ctx.hubOffset, ctx.engine.now() - Date.now()) + HUB_SWEEP_REACH_MS;
      ctx.hubOffset = target;
      await attempt(ctx, "advance the alert hub", () =>
        stubOf<{ advanceClockTo(offsetMs: number): Promise<void> }>(alertDOName(env)).advanceClockTo(
          target
        )
      );
    },
  },
  {
    // Create, update, pause, resume or delete one of a few dynamic schedules.
    // Each writes the schedule's directories, which is the path this action
    // is here for: the checker holds the directories to the schedule objects
    // once the drain is over. Every random draw happens before the call, so
    // the action sequence does not depend on what the engine answered.
    //
    // On in the broad campaign as well as in the schedule campaign in
    // `suspects.chaos.ts`. It was off for a while: the sequence it shifts
    // seed 3407 into (with the race at 2) bulk-replays a `cx-gate` run twice,
    // so three runs park on one token id, and the token object then kept only
    // the last run to register, which stranded the original at rate 0. The
    // token object now resumes every run waiting on the id
    // (`test/token-waiters.test.ts` in the engine).
    name: "dynamic-schedule",
    weight: 4,
    async go(ctx) {
      const id = pick(ctx.rand, DYN_SCHEDULE_IDS);
      const roll = ctx.rand();
      const owner = pick(ctx.rand, [...DYN_SCHEDULE_OWNERS, undefined]);
      const activeRoll = ctx.rand();
      const n = between(ctx.rand, 0, 999);
      const env = ctx.engine.bindings;
      const prev: ModelDynSchedule = ctx.model.dynSchedules.get(id) ?? {
        id,
        present: false,
        active: false,
        certain: true,
      };
      const next: ModelDynSchedule = { ...prev };
      let ok: unknown;
      if (roll < 0.5) {
        const active = activeRoll < 0.2 ? false : activeRoll < 0.3 ? true : undefined;
        ok = await attempt(ctx, `schedules.create ${id}`, () =>
          schedules.create(cxDyn, { id, externalId: owner, every: "365d", payload: { n }, active, env })
        );
        if (ok !== undefined) {
          next.present = true;
          next.externalId = owner;
          next.active = active ?? (prev.present ? prev.active : true);
          next.certain = prev.certain || active !== undefined;
        }
      } else if (roll < 0.8) {
        const pause = roll < 0.65;
        ok = await attempt(ctx, `schedules.${pause ? "pause" : "resume"} ${id}`, async () => {
          const res = pause
            ? await schedules.pause(cxDyn, { id, env })
            : await schedules.resume(cxDyn, { id, env });
          return res ?? null;
        });
        if (ok !== undefined && next.present) next.active = !pause;
      } else {
        ok = await attempt(ctx, `schedules.delete ${id}`, () => schedules.delete(cxDyn, { id, env }));
        if (ok !== undefined) {
          next.present = false;
          next.active = false;
          next.externalId = undefined;
          next.certain = true;
        }
      }
      if (ok === undefined) next.certain = false;
      ctx.model.dynSchedules.set(id, next);
    },
  },
  {
    // Two calls on one dynamic schedule at once: a create racing a delete, a
    // pause, or another create with a different owner. The schedule object
    // takes them one at a time, but their directory writes can still be out
    // together, and under a delayed fault an older write reaches a directory
    // after a newer one. Which call landed last is not knowable from here, so
    // the model gives up its claim on this schedule until a later call fixes
    // it, and the checker holds the directories to the object instead.
    name: "dynamic-schedule-race",
    weight: 2,
    async go(ctx) {
      const id = pick(ctx.rand, DYN_SCHEDULE_IDS);
      const other = pick(ctx.rand, ["delete", "pause", "create"] as const);
      const ownerA = pick(ctx.rand, DYN_SCHEDULE_OWNERS);
      const ownerB = pick(ctx.rand, [...DYN_SCHEDULE_OWNERS, undefined]);
      const env = ctx.engine.bindings;
      const create = (externalId: string | undefined) =>
        attempt(ctx, `race schedules.create ${id}`, () =>
          schedules.create(cxDyn, { id, externalId, every: "365d", payload: { n: 0 }, env })
        );
      await Promise.all([
        create(ownerA),
        other === "delete"
          ? attempt(ctx, `race schedules.delete ${id}`, () => schedules.delete(cxDyn, { id, env }))
          : other === "pause"
            ? attempt(ctx, `race schedules.pause ${id}`, () => schedules.pause(cxDyn, { id, env }))
            : create(ownerB),
      ]);
      const prev = ctx.model.dynSchedules.get(id);
      ctx.model.dynSchedules.set(id, {
        id,
        present: prev?.present ?? false,
        active: prev?.active ?? false,
        externalId: prev?.externalId,
        certain: false,
      });
    },
  },
  {
    // A run that fails owes the hub a `run.failed` alert, delivered as a duty
    // the run retries until it lands. Off unless a campaign weights it.
    name: "trigger-failing",
    weight: 0,
    async go(ctx) {
      const tag = label(ctx, "f");
      const run = await attempt(ctx, "trigger cx-fail", () =>
        ctx.engine.trigger(cxFail, { tag }, { tags: [tag] })
      );
      if (!run) return;
      recordRun(ctx.model, {
        runId: run.runId as RunId,
        taskId: "cx-fail",
        queue: "cx-main",
        tags: [tag],
        canceled: false,
        expectAlert: true,
      });
      ctx.live.push(run.runId as RunId);
    },
  },
  {
    name: "pause-and-resume-queue",
    weight: 3,
    async go(ctx) {
      const tag = label(ctx, "p");
      await attempt(ctx, "pause cx-paused", () =>
        queues.pause("cx-paused", { env: ctx.engine.bindings })
      );
      ctx.model.pausedQueues.add("cx-paused");
      const run = await attempt(ctx, "trigger cx-paused-noop", () =>
        ctx.engine.trigger(cxPausedNoop, { tag }, { tags: [tag] })
      );
      if (run) {
        recordRun(ctx.model, {
          runId: run.runId as RunId,
          taskId: "cx-paused-noop",
          queue: "cx-paused",
          tags: [tag],
          canceled: false,
        });
        ctx.live.push(run.runId as RunId);
      }
      // Resumed in the same action. A queue left paused would make every
      // later settle time out, which would mask the faults instead of
      // exposing them.
      const resumed = await attempt(ctx, "resume cx-paused", () =>
        queues.resume("cx-paused", { env: ctx.engine.bindings })
      );
      if (resumed !== undefined) ctx.model.pausedQueues.delete("cx-paused");
    },
  },
  {
    name: "advance-clock",
    weight: 5,
    async go(ctx) {
      // Past the timed wait's own timeout often enough that those runs settle
      // during the episode rather than only in the drain window.
      const ms = pick(ctx.rand, ["1s", "5s", "45s"] as const);
      await attempt(ctx, `advance ${ms}`, () => ctx.engine.advance(ms));
    },
  },
  {
    name: "settle",
    weight: 6,
    async go(ctx) {
      await quiesce(ctx, 20_000);
      for (const runId of ctx.model.runs.keys()) {
        if (!ctx.settled.includes(runId)) ctx.settled.push(runId);
      }
    },
  },
];

/**
 * Draw and run `steps` actions against the engine, filling in the model as it
 * goes. The caller arms chaos before calling this and disarms it after.
 */
export async function runWorkload(
  engine: TestEngine,
  model: ChaosModel,
  opts: WorkloadOptions
): Promise<void> {
  const ctx: Ctx = {
    engine,
    model,
    // A stream of its own, offset from the fault stream, so a change to how
    // many calls the engine makes does not shift which actions are drawn.
    rand: mulberry32(opts.seed ^ 0x5f3759df),
    openTokens: [],
    live: [],
    settled: [],
    scale: opts.scale ?? 6,
    step: 0,
    hubOffset: 0,
  };
  const weightOf = (action: Action): number => opts.weights?.[action.name] ?? action.weight;
  const steps = opts.steps ?? 40;
  for (let i = 0; i < steps; i++) {
    ctx.step = i;
    const eligible = ACTIONS.filter(
      (a) => weightOf(a) > 0 && (a.ready === undefined || a.ready(ctx))
    );
    if (eligible.length === 0) continue;
    const total = eligible.reduce((sum, a) => sum + weightOf(a), 0);
    let roll = ctx.rand() * total;
    let chosen = eligible[eligible.length - 1]!;
    for (const action of eligible) {
      roll -= weightOf(action);
      if (roll <= 0) {
        chosen = action;
        break;
      }
    }
    model.actionTrace.push(chosen.name);
    await chosen.go(ctx);
    await opts.afterAction?.(i, chosen.name);
  }
  // Anything the campaign said it would complete, it completes, so the only
  // runs left waiting at the end are the ones deliberately left open.
  for (const token of [...ctx.openTokens]) {
    const done = await attempt(ctx, `final completeWaitpoint ${token}`, async () => {
      await engine.completeWaitpoint(token, { ok: true });
      return true;
    });
    if (done) model.completedTokens.push(token);
    else {
      for (const run of model.runs.values()) if (run.tokenId === token) run.wait = "left-open";
    }
  }
}

/**
 * Fill in the batch ids the generator could not know: a batch started inside a
 * run mints its id there, and the parent reports it in its own output. Called
 * after the drain, with chaos already disarmed.
 */
export async function discoverBatchIds(engine: TestEngine, model: ChaosModel): Promise<void> {
  for (const record of model.batches) {
    if (record.batchId !== undefined || record.parentRunId === undefined) continue;
    const snapshot = await runs
      .get(record.parentRunId, { env: engine.bindings })
      .catch(() => undefined);
    // Metadata comes back SuperJSON encoded, exactly as the run stored it.
    const raw = snapshot?.metadata?.["batchId"];
    if (typeof raw !== "string") continue;
    const decoded = (() => {
      try {
        return superjson.parse(raw);
      } catch {
        return undefined;
      }
    })();
    if (typeof decoded === "string" && decoded.startsWith("batch_")) {
      record.batchId = decoded as BatchId;
    }
  }
}

/** Batches whose id is known, which are the ones the checker can hold. */
export function knownBatches(model: ChaosModel): ModelBatch[] {
  return model.batches.filter((b) => typeof b.batchId === "string");
}
