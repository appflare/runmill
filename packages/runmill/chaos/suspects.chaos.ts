/**
 * Targeted mini-campaigns aimed at the known suspects: the places where a
 * write and the action that depends on it sit either side of an await, so no
 * transaction can cover them.
 *
 * Each campaign here narrows chaos to the exact RPC on the exact hop, raises
 * the rate far above anything the broad campaign uses, and biases the workload
 * toward the shape that reaches it. That is the difference between hoping a
 * random sweep lands on a rare path and aiming at it.
 *
 * A note on coverage, because it decides what these campaigns can and cannot
 * prove. The chaos hook sits at the cross-object stub seam, so it can fault a
 * pair only when the two halves are separated by a call to another object.
 * Four of the eight suspects are like that and are covered here. The other
 * four (a run cancel arming its own prune alarm, the executor persisting then
 * emitting a span, and the two alert paths) put both halves inside a single
 * object: local SQL, a local alarm, or an outbound channel fetch. No fault at
 * the stub seam can land between them. Reaching those needs a second seam of
 * the same kind as the existing coupled-write injector, placed at the await
 * itself, which is a separate piece of work and is called out in the report.
 */
import { describe, expect, it } from "vitest";
import { episodeLine, runEpisodeContained, runEpisode, type EpisodeResult } from "./campaign";
import { formatReport } from "./invariants";
import { ACTION_NAMES } from "./generator";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

/** Run several seeds of one mini-campaign and report them together. */
async function campaign(
  name: string,
  seeds: number[],
  make: (seed: number) => Parameters<typeof runEpisode>[0],
  /** `role.method` keys the workload must have reached, faulted or not. */
  mustSee: string[] = [],
  /**
   * `role.method` keys that must have had a fault injected into them. A
   * campaign that faults several methods can otherwise pass on faults in
   * one of them alone, which proves nothing about the others.
   */
  mustFault: string[] = []
): Promise<void> {
  const failures: string[] = [];
  const results: EpisodeResult[] = [];
  for (const seed of seeds) {
    const result = await runEpisodeContained(make(seed));
    results.push(result);
    console.log(`[${name}] ${episodeLine(result)}`);
    if (result.report.hard.length > 0) {
      failures.push(
        `\n=== ${name} seed ${seed} ===\n${formatReport(result.report, result.model)}`
      );
    }
  }
  // Every campaign here must actually have injected something. A mini-campaign
  // that faults nothing passes for the wrong reason, and a method name that
  // stops matching after a refactor would fail silently forever.
  const injected = results.reduce((sum, r) => sum + r.report.faults.length, 0);
  const seen: Record<string, number> = {};
  for (const result of results) {
    for (const [key, count] of Object.entries(result.model.methodCounts)) {
      seen[key] = (seen[key] ?? 0) + count;
    }
  }
  const faulted: Record<string, number> = {};
  for (const result of results) {
    for (const fault of result.report.faults) {
      const key = `${fault.role}.${fault.method}`;
      faulted[key] = (faulted[key] ?? 0) + 1;
    }
  }
  console.log(`[${name}] calls seen: ${JSON.stringify(seen)}`);
  console.log(`[${name}] faults injected: ${JSON.stringify(faulted)}`);
  expect(
    injected,
    `${name} injected no faults. Calls actually seen: ${JSON.stringify(seen)}`
  ).toBeGreaterThan(0);
  for (const key of mustSee) {
    expect(seen[key] ?? 0, `${name} never reached ${key}. Calls seen: ${JSON.stringify(seen)}`).toBeGreaterThan(0);
  }
  for (const key of mustFault) {
    expect(
      faulted[key] ?? 0,
      `${name} injected no fault into ${key}. Faults: ${JSON.stringify(faulted)}; ` +
        `calls seen: ${JSON.stringify(seen)}`
    ).toBeGreaterThan(0);
  }
  if (failures.length > 0) throw new Error(failures.join(""));
}

describe("suspect 1: completeWaitpoint then wake", () => {
  /**
   * The strand. `completeWaitpoint` commits the token locally and then calls
   * `#wake`, whose first cross-object act is `queue.acquire(runId)`. A fault
   * on that acquire leaves the token completed and the run parked. The queue
   * item is `parked`, not `executing`, so the lease sweeper does not see it:
   * nothing re-dispatches the run.
   */
  it("wave of completes with the wake acquire faulted", { timeout: 900_000 }, async () => {
    await campaign("suspect-1-acquire", [4001, 4002, 4003], (seed) => ({
      seed,
      rate: 0.6,
      steps: 26,
      scale: 4,
      chaos: { methods: ["acquire"], modes: ["before"] },
      weights: {
        "trigger-gate": 24,
        "complete-waitpoint": 24,
        settle: 8,
        "advance-clock": 4,
        "trigger-plain": 3,
        "trigger-timed-wait": 4,
        "trigger-idempotent": 0,
        "trigger-sharded": 0,
        "trigger-chain": 0,
        "batch-trigger-and-wait": 0,
        "batch-fire-and-forget": 0,
        "batch-from-outside": 0,
        "bulk-selection": 0,
        "bulk-filter": 0,
        "replay-run": 0,
        "cancel-live-run": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 60_000,
    }));
  });

  /**
   * The same pair from the other side, in `after` mode: the token directory
   * calls the run's `completeWaitpoint`, the run completes the token and
   * wakes, and the directory is then told the call failed. The effect landed
   * and the caller believes it did not.
   */
  it("completeWaitpoint answered with a dropped response", { timeout: 900_000 }, async () => {
    await campaign("suspect-1-after", [4101, 4102, 4103], (seed) => ({
      seed,
      rate: 0.5,
      steps: 26,
      scale: 4,
      chaos: { methods: ["completeWaitpoint"], modes: ["after", "after-retry"] },
      weights: {
        "trigger-gate": 24,
        "complete-waitpoint": 24,
        settle: 8,
        "advance-clock": 4,
        "trigger-chain": 6,
        "batch-trigger-and-wait": 6,
        "trigger-idempotent": 0,
        "trigger-sharded": 0,
        "bulk-selection": 0,
        "bulk-filter": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 60_000,
    }));
  });
});

describe("suspect 8: spawnChildren then recordChild", () => {
  /**
   * `spawnChildren` enqueues a chunk of children with a bare `enqueueMany`,
   * then records each of them on the parent. In `after` mode the children are
   * enqueued and the caller is told they were not, so the parent's own
   * `run_child` rows are never written and the awaited children are started
   * without the parent knowing.
   */
  it("child spawn told its enqueue failed after it landed", { timeout: 900_000 }, async () => {
    await campaign("suspect-8-spawn", [4201, 4202, 4203], (seed) => ({
      seed,
      rate: 0.5,
      steps: 26,
      scale: 5,
      chaos: { methods: ["enqueueMany"], modes: ["after", "before"] },
      weights: {
        "trigger-chain": 20,
        "trigger-fork": 10,
        "batch-trigger-and-wait": 16,
        "batch-fire-and-forget": 8,
        settle: 8,
        "advance-clock": 4,
        "trigger-plain": 3,
        "trigger-gate": 0,
        "complete-waitpoint": 0,
        "trigger-timed-wait": 0,
        "trigger-idempotent": 0,
        "trigger-sharded": 0,
        "bulk-selection": 0,
        "bulk-filter": 0,
        "replay-run": 0,
        "cancel-live-run": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 90_000,
    }));
  });
});

describe("batch storms", () => {
  /**
   * Faults on the hop a finished child uses to tell its batch what happened.
   * The counters, the settled total, and the single wake of the waiting parent
   * all hang off this call, so it is where a batch would lose or double count.
   */
  it("child settle calls faulted under a batch storm", { timeout: 900_000 }, async () => {
    await campaign("batch-settle", [4301, 4302, 4303], (seed) => ({
      seed,
      rate: 0.45,
      steps: 24,
      scale: 8,
      chaos: {
        methods: ["settleBatchMember", "sealBatch", "appendBatchMembers"],
        modes: ["before", "after", "after-retry"],
      },
      weights: {
        "batch-trigger-and-wait": 24,
        "batch-fire-and-forget": 12,
        "batch-from-outside": 12,
        settle: 8,
        "advance-clock": 4,
        "trigger-gate": 0,
        "complete-waitpoint": 0,
        "trigger-timed-wait": 0,
        "trigger-idempotent": 0,
        "trigger-sharded": 0,
        "bulk-selection": 0,
        "bulk-filter": 0,
        "replay-run": 0,
        "cancel-live-run": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 120_000,
    }));
  });
});

describe("cancel storms racing dispatch", () => {
  /**
   * Cancels aimed at runs that are being dispatched at the same moment, with
   * the dispatch hops themselves faulted. This is where a cancel and a start
   * can both believe they won.
   */
  it("cancel and dispatch faulted together", { timeout: 900_000 }, async () => {
    await campaign("cancel-storm", [4401, 4402, 4403], (seed) => ({
      seed,
      rate: 0.35,
      steps: 30,
      scale: 5,
      chaos: {
        methods: ["cancel", "start", "resume", "finish", "release"],
        modes: ["before", "after"],
      },
      weights: {
        "trigger-plain": 14,
        "trigger-gate": 10,
        "trigger-steps": 8,
        "cancel-live-run": 20,
        "bulk-selection": 8,
        "complete-waitpoint": 8,
        settle: 8,
        "advance-clock": 5,
        "trigger-idempotent": 0,
        "batch-trigger-and-wait": 0,
        "batch-fire-and-forget": 0,
        "batch-from-outside": 0,
        "trigger-chain": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 90_000,
    }));
  });
});

describe("bulk action drains under fault", () => {
  /**
   * A bulk action reaches every target over a cross-object hop from its own
   * alarm. Faulting those is how a member ends up acted on but recorded as
   * pending, or recorded as done without the act having landed.
   */
  it("bulk member hops faulted", { timeout: 900_000 }, async () => {
    await campaign("bulk-drain", [4501, 4502, 4503], (seed) => ({
      seed,
      rate: 0.4,
      steps: 30,
      scale: 5,
      chaos: {
        methods: ["cancel", "getState", "replaySource", "enqueue", "indexScan"],
        modes: ["before", "after"],
      },
      weights: {
        "trigger-plain": 16,
        "trigger-steps": 8,
        "bulk-selection": 20,
        "bulk-filter": 14,
        settle: 8,
        "advance-clock": 4,
        "trigger-gate": 0,
        "complete-waitpoint": 0,
        "trigger-timed-wait": 0,
        "trigger-chain": 0,
        "batch-trigger-and-wait": 0,
        "batch-fire-and-forget": 0,
        "batch-from-outside": 0,
        "schedule-tick": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 90_000,
    }));
  });
});

describe("suspects 6 and 7: sweep guard and alert latch", () => {
  /**
   * `#sweepSchedules` advances its own guard before it kicks anything, and
   * `#checkDepth` latches a threshold before the notify it fires and forgets.
   * Neither half is separated by a stub call from the write that guards it, so
   * what these campaigns can prove is narrower: that faulting the one hop each
   * of them does make (`kickSchedule`, `notifyAlert`) costs no correctness.
   * They are here so the surfaces are swept rather than assumed.
   *
   * `schedule-tick` alone reaches none of the three methods: the harness
   * triggers the schedule's task directly, nothing configures the schedule,
   * and nothing fails. `schedule-watchdog` configures it for real, makes it
   * expire missed ticks, loses its alarm, and lets the hub's sweep revive it;
   * `trigger-failing` fails a run, which owes a `run.failed` alert. The
   * checker holds every such run to its alert reaching the channel.
   */
  it("schedule kicks and alert notifies faulted", { timeout: 900_000 }, async () => {
    await campaign("sweep-and-latch", [4601, 4602, 4603], (seed) => ({
      seed,
      rate: 0.6,
      steps: 26,
      scale: 4,
      chaos: {
        methods: ["kickSchedule", "notifyAlert", "registerSchedule"],
        modes: ["before", "after"],
      },
      weights: {
        "schedule-watchdog": 10,
        "trigger-failing": 10,
        "schedule-tick": 6,
        "trigger-plain": 10,
        "trigger-steps": 6,
        settle: 8,
        "advance-clock": 6,
        "trigger-gate": 0,
        "complete-waitpoint": 0,
        "trigger-idempotent": 0,
        "trigger-chain": 0,
        "batch-trigger-and-wait": 0,
        "batch-fire-and-forget": 0,
        "batch-from-outside": 0,
        "bulk-selection": 0,
        "bulk-filter": 0,
        "replay-run": 0,
        "cancel-live-run": 0,
        "pause-and-resume-queue": 0,
      },
      drainMs: 60_000,
    }),
    // Reached, and faulted: each of the three is made several times over
    // the three seeds (about 9 registrations, which a schedule makes only
    // when its hub lease needs renewing, 45 notifies and 19 kicks), so at
    // rate 0.6 a method that is reached and never faulted is a filter that
    // stopped matching, not bad luck (0.4^9 for the registrations).
    ["alert.registerSchedule", "schedule.kickSchedule", "alert.notifyAlert"],
    ["alert.registerSchedule", "schedule.kickSchedule", "alert.notifyAlert"]);
  });
});

describe("dynamic schedule directories under fault", () => {
  /**
   * A dynamic schedule writes its shard and owner directories over a
   * cross-object hop after its own state has committed, and owes the write
   * until it lands. Faulting those hops (and delaying them, so an older write
   * reaches a directory after a newer one) is how a directory would come to
   * list a deleted schedule, miss a live one, or show a stale owner or state.
   * The checker holds both directories to every schedule object that owes
   * nothing once the drain is over.
   */
  it("directory writes faulted and reordered", { timeout: 900_000 }, async () => {
    const weights: Record<string, number> = Object.fromEntries(ACTION_NAMES.map((n) => [n, 0]));
    weights["dynamic-schedule"] = 12;
    weights["dynamic-schedule-race"] = 10;
    weights["trigger-plain"] = 3;
    weights.settle = 3;
    await campaign("schedule-directories", [4701, 4702, 4703], (seed) => ({
      seed,
      rate: 0.5,
      steps: 36,
      scale: 3,
      chaos: {
        methods: ["scheduleDirPut", "scheduleDirRemove"],
        modes: ["before", "after", "delay", "delay-after"],
        delayMs: 150,
      },
      weights,
      drainMs: 30_000,
    }),
    // A directory must also have turned away a write strictly older than the
    // one it holds (`stale`), not only the retry of one whose answer was lost.
    // Faults that never produce an out-of-order write leave the version check
    // unexercised however many writes they break.
    ["schedshard.scheduleDirPut", "schedowner.scheduleDirPut", "schedshard.scheduleDirRemove", "schedshard.scheduleDirPut:stale"],
    ["schedshard.scheduleDirPut", "schedowner.scheduleDirPut"]);
  });
});
