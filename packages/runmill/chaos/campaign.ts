/**
 * One chaos episode, end to end.
 *
 * An episode is: a fresh environment prefix, chaos armed at one rate with one
 * seed, a randomized workload, chaos disarmed, a drain window, then the
 * invariant sweep. Everything that decides what happens is either the seed or
 * an explicit option, so an episode that finds something replays from its
 * printed seed alone.
 *
 * The drain window is the part worth being careful about. Faults strand work
 * that the engine's own recovery paths are supposed to pick up: a lease
 * sweeper re-dispatching a run whose executor died, a batch retrying the
 * parent waitpoint it failed to complete, a bulk action resuming on its next
 * alarm. Checking invariants before those have had their chance would report
 * the engine's normal recovery as damage. So the window is generous, it is
 * driven by real time as well as by the virtual clock (alarms are real), and
 * it stops early the moment everything the model knows about has converged.
 */
import {
  setChaosInjector,
  setDefaultLaneRecount,
  setQueueWatch,
  queueWatch,
  chaosFaults,
  chaosCallCount,
  chaosMethodCounts,
  type ChaosConfig,
} from "@runmill/engine";
import { createTestEngine, type TestEngine } from "../src/test";
import { awaitEnvironmentDestroy, batches, bulk, runs } from "../src/index";
import {
  confirmWhenReady,
  discoverBatchIds,
  knownBatches,
  runWorkload,
  type WorkloadOptions,
} from "./generator";
import { checkInvariants, checkQueuesMidFlight, formatReport, type CheckReport } from "./invariants";
import { newModel, type ChaosModel } from "./model";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface EpisodeOptions extends WorkloadOptions {
  /** Fault rate. Zero arms the injector and injects nothing. */
  rate: number;
  /** Chaos config overrides: modes, role and method filters, caps. */
  chaos?: Partial<Omit<ChaosConfig, "seed" | "rate">>;
  /** Skip arming chaos at all, for the control episode. */
  noChaos?: boolean;
  /** Real milliseconds the drain window may take. Defaults to 45 seconds. */
  drainMs?: number;
  /** Virtual time to advance before draining, past every wait timeout. */
  drainAdvance?: string;
}

export interface EpisodeResult {
  model: ChaosModel;
  report: CheckReport;
  /** Cross-DO calls the episode made, faulted or not. */
  calls: number;
}

/**
 * Push the engine until everything the model knows about has converged, or
 * until the window closes. Returns true when it converged.
 */
async function drain(
  engine: TestEngine,
  model: ChaosModel,
  drainMs: number
): Promise<boolean> {
  const deadline = Date.now() + drainMs;
  // A filter action whose confirm window closed while chaos was armed is
  // released here, once, now that the faults are off. Without this the action
  // would rest in `awaiting-confirmation` forever and the campaign would be
  // reporting its own missed confirm as an engine bug.
  for (const record of model.bulks) {
    if (record.error !== undefined || record.bulkId === undefined || record.confirmed) continue;
    record.confirmed = await confirmWhenReady(engine, record.bulkId, 10_000);
  }
  for (;;) {
    try {
      await engine.settle({ timeoutMs: Math.min(20_000, Math.max(2_000, deadline - Date.now())) });
    } catch {
      // A settle that does not quiesce is information, not a failure. The
      // invariant sweep is what decides whether anything is actually wrong.
    }
    // Discovery runs inside the loop, ahead of every convergence check, and it
    // used to run once after the drain had already finished. That ordering made
    // the drain dishonest: `knownBatches` only holds records that have a batch
    // id, and the only batches carrying one before discovery are the
    // `batch-from-outside` ones, whose id the workload chose. Every batch a run
    // created for itself was invisible to `converged`, so the drain could
    // declare victory while all of them were still mid-flight, and the sweep
    // would then judge those same batches on `done` and `notified` a moment
    // later. Episodes reported it plainly: `batches=13` from the sweep against
    // ten the drain had ever looked at.
    //
    // A pass costs one run read per batch record still missing an id, and
    // nothing at all for one that has been resolved, so a converged episode
    // pays for this once. The window is unchanged: the deadline below is still
    // the only thing that ends the loop.
    await discoverBatchIds(engine, model);
    if (await converged(engine, model)) return true;
    if (Date.now() >= deadline) return false;
    // Real time, because batch drains, bulk drains, and lease recovery all
    // ride Durable Object alarms, which the virtual clock does not move.
    await sleep(250);
  }
}

/** True when every run, batch, and bulk action the model holds has settled. */
async function converged(engine: TestEngine, model: ChaosModel): Promise<boolean> {
  const env = engine.bindings;
  for (const [runId, record] of model.runs) {
    if (record.error !== undefined || record.wait === "left-open") continue;
    const snapshot = await runs.get(runId, { env }).catch(() => undefined);
    if (!snapshot) return false;
    const terminal =
      snapshot.status === "completed" ||
      snapshot.status === "failed" ||
      snapshot.status === "canceled";
    if (!terminal) return false;
  }
  for (const record of knownBatches(model)) {
    const detail = await batches.get(record.batchId, { env }).catch(() => undefined);
    if (!detail?.progress?.done || !detail.progress.notified) return false;
  }
  for (const record of model.bulks) {
    if (record.error !== undefined || record.bulkId === undefined || !record.confirmed) continue;
    const detail = await bulk.get(record.bulkId, { env, limit: 1 }).catch(() => undefined);
    const status = detail?.bulk.status;
    if (status !== "completed" && status !== "aborted") return false;
  }
  return true;
}

/** Run one episode and return its model and invariant report. */
export async function runEpisode(opts: EpisodeOptions): Promise<EpisodeResult> {
  const engine = await createTestEngine();
  const model = newModel({
    seed: opts.seed,
    rate: opts.noChaos ? 0 : opts.rate,
    envName: engine.envName,
    internalEnv: engine.internalEnv,
  });

  if (!opts.noChaos) {
    setChaosInjector(engine.internalEnv, {
      seed: opts.seed,
      rate: opts.rate,
      ...opts.chaos,
    });
  }
  // Every ask for the default lane's executing count recounts it, so a
  // count the shard let drift is found at the next ask and reported here,
  // and the engine's account of its queues is kept for the report.
  setDefaultLaneRecount(engine.internalEnv, true);
  setQueueWatch(engine.internalEnv, true);

  try {
    await runWorkload(engine, model, {
      ...opts,
      afterAction: (step, action) => checkQueuesMidFlight(engine, model, step, action),
    });
  } finally {
    // Disarmed before the drain, always. A fault landing during recovery
    // would make a converged engine look stranded and a stranded one look
    // like a fresh fault, and neither reading would be worth anything. The
    // log is copied out first, because disarming discards it.
    model.faultLog = chaosFaults(engine.internalEnv);
    model.callCount = chaosCallCount(engine.internalEnv);
    model.methodCounts = chaosMethodCounts(engine.internalEnv);
    setChaosInjector(engine.internalEnv, undefined);
  }

  // Past every wait timeout and every retry backoff the workload left behind.
  await engine.advance(opts.drainAdvance ?? "5m").catch(() => undefined);
  await drain(engine, model, opts.drainMs ?? 45_000);
  // The drain discovers on every pass, so this is a catch-up rather than the
  // first look: it covers a parent that only became readable after the last
  // pass, and it is what keeps the sweep's view of the model complete no matter
  // how the drain ended.
  await discoverBatchIds(engine, model);

  model.queueWatch = queueWatch(engine.internalEnv);
  setQueueWatch(engine.internalEnv, false);
  setDefaultLaneRecount(engine.internalEnv, false);
  const report = await checkInvariants(engine, model);

  // Tear the episode's environment down once the sweep has read it.
  //
  // The Workers test pool runs every episode in one runtime with
  // `isolatedStorage: false`, so nothing reclaims an episode's Durable Objects
  // on its own. An episode leaves a few hundred of them (a run object apiece,
  // plus queues, index shards, tags, tokens, batches, and bulk actions), and a
  // campaign of any length accumulates thousands until the runtime gives out.
  // When that happened the campaign did not stop: the episodes after it kept
  // running against a dead runtime and reported zero calls and zero runs,
  // which reads exactly like a clean pass. Reclaiming here is what makes a
  // long campaign both possible and trustworthy.
  //
  // The window is deliberately small, and it is the whole difference between a
  // campaign that survives its first episode and one that does not. The sweep
  // walks the run index, the index is one Durable Object per hour bucket per
  // shard, and an object is created by being addressed. Asking for ninety days
  // therefore built eight hundred index objects on the first chunk alone, for
  // an episode whose runs span minutes: enough new SQLite databases that
  // workerd could not allocate for the next one, after which every object born
  // in this runtime failed at its first table with `SQLITE_NOMEM` and every
  // later episode reported zero calls and zero runs. An episode advances its
  // own clock by minutes and index rows are written on that clock, so hours of
  // headroom is generous and costs a couple of dozen objects instead.
  // The walk ticks on its own alarm now, so the episode waits for it rather
  // than for one long call. Waiting is what keeps the next episode's index
  // objects from inheriting this one's rows.
  await awaitEnvironmentDestroy(engine.internalEnv, {
    confirm: engine.internalEnv,
    env: engine.bindings,
    since: "6h",
    timeoutMs: 60_000,
  }).catch(() => undefined);

  return { model, report, calls: model.callCount };
}

/**
 * Run an episode and turn a throw into a reported violation.
 *
 * An episode can fail in a way that escapes the invariant sweep entirely: a
 * workload call throwing something the generator does not catch, or the
 * runtime itself giving out under a fault storm. Left alone that takes down
 * the whole campaign and every episode after it never runs, which is how a
 * single finding hides all the others. Here it becomes one hard violation on
 * an otherwise empty report, with the same seed and the same fault log, so the
 * campaign carries on and the throw is triaged like anything else.
 */
export async function runEpisodeContained(opts: EpisodeOptions): Promise<EpisodeResult> {
  try {
    return await runEpisode(opts);
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const model = newModel({
      seed: opts.seed,
      rate: opts.rate,
      envName: "unknown",
      internalEnv: "unknown",
    });
    return {
      model,
      calls: 0,
      report: {
        seed: opts.seed,
        rate: opts.rate,
        internalEnv: "unknown",
        hard: [
          {
            invariant: "episode-threw",
            severity: "hard",
            message: `episode threw before the invariant sweep could run: ${message}`,
            detail: { stack: err instanceof Error ? err.stack : undefined },
          },
        ],
        soft: [],
        softCounts: {},
        faults: [],
        stats: {
          modeledRuns: 0,
          terminalRuns: 0,
          waitingRuns: 0,
          missingRuns: 0,
          knownBatches: 0,
          modeledBulks: 0,
          indexRows: 0,
          faultCount: 0,
          workloadErrors: 0,
        },
      },
    };
  }
}

/** Throw with the full reproduction dump when an episode has hard violations. */
export function assertClean(result: EpisodeResult): void {
  if (result.report.hard.length === 0) return;
  throw new Error(formatReport(result.report, result.model));
}

/** One line per episode, for the campaign's own progress output. */
export function episodeLine(result: EpisodeResult): string {
  const { report } = result;
  const soft = Object.entries(report.softCounts)
    .map(([k, n]) => `${k}=${n}`)
    .join(" ");
  return (
    `seed=${report.seed} rate=${report.rate} calls=${result.calls} faults=${report.faults.length} ` +
    `runs=${report.stats.modeledRuns} terminal=${report.stats.terminalRuns} ` +
    `waiting=${report.stats.waitingRuns} missing=${report.stats.missingRuns} ` +
    `batches=${report.stats.knownBatches} bulks=${report.stats.modeledBulks} ` +
    `${lanesLine(result.model)} ` +
    `HARD=${report.hard.length}${soft ? ` soft(${soft})` : ""}`
  );
}

/**
 * The episode's lane contention: shard snapshots taken after the actions,
 * and how many found a keyed or the default lane at its limit with a due
 * item behind it; then the engine's own counts of passes whose admission
 * read the default lane full with work due, and of lost dispatches rescued
 * and stale leases re-kicked, on keyed and on default lanes.
 */
function lanesLine(model: ChaosModel): string {
  const f = model.midFlight;
  const ev = model.queueWatch?.events ?? {};
  const n = (k: string) => ev[k] ?? 0;
  return (
    `lanes(snaps=${f.snapshots} fullDue=${f.fullWithDue.keyed}k/${f.fullWithDue.default}d ` +
    `passesDefaultFull=${n("default-full-due")} lost=${n("lost-dispatch:keyed")}k/${n("lost-dispatch:default")}d ` +
    `stale=${n("stale-lease:keyed")}k/${n("stale-lease:default")}d drifts=${model.queueWatch?.drifts.length ?? 0})`
  );
}
