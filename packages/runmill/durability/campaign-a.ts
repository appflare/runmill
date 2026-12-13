/**
 * Campaign A: kill and restart convergence under `wrangler dev`.
 *
 * One cycle is: build live state, start a phase's load, SIGKILL the whole
 * process group mid-load, restart against the same state directory, then wait
 * for the engine to converge on its own and sweep the invariants.
 *
 * State accumulates across cycles by design. Cycle 5 sweeps the runs cycle 1
 * created, so a run that survives its own kill and is quietly lost two
 * restarts later still gets caught.
 *
 * Run it with:
 *   bun packages/runmill/durability/campaign-a.ts
 * Options: --cycles=N --port=N --state=DIR --seed=N
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Api } from "./lib/api";
import { driveRecovery, formatSweep, sweep, waitForConvergence } from "./lib/invariants";
import { DriverModel } from "./lib/model";
import { APP, SCRATCH, WRANGLER } from "./lib/paths";
import { killAndWait, startDev, type DevServer } from "./lib/proc";
import { PHASES, settle, startPhase, steady, tokenOf, trigger, type Phase } from "./lib/workload";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};


const CYCLES = Number(arg("cycles", "5"));
const PORT = Number(arg("port", "8830"));
const STATE = arg("state", `${SCRATCH}/campaign-a/state`);
const OUT = arg("out", `${SCRATCH}/campaign-a`);
const SEED = Number(arg("seed", "20260830"));
const FRESH = process.argv.includes("--fresh");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logLines.push(line);
};
const logLines: string[] = [];

interface CycleResult {
  cycle: number;
  phase: Phase;
  killAfterMs: number;
  killedAt: number;
  portQuietMs: number;
  restartMs: number;
  convergedMs: number;
  converged: boolean;
  polls: number;
  hard: number;
  soft: number;
  softCounts: Record<string, number>;
  platform: number;
  platformCounts: Record<string, number>;
  stats: Record<string, number>;
  outstanding: unknown;
  levers?: Record<string, number>;
  idempotencyRecheck: string;
  scheduleTicksBefore: number;
  scheduleTicksAfter: number;
  hardDetail: unknown[];
}

async function countTicks(api: Api): Promise<number> {
  const res = await api.allRuns("since=24h&task=dur-tick");
  if (!res.ok) throw new Error(`schedule ticks could not be listed: ${res.error}`);
  return res.body.runs.length;
}

async function main(): Promise<void> {
  if (FRESH) rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  mkdirSync(OUT, { recursive: true });

  const api = new Api(PORT);
  const model = new DriverModel();
  const results: CycleResult[] = [];

  let server: DevServer = await startDev({
    cwd: APP,
    wrangler: WRANGLER,
    port: PORT,
    inspectorPort: PORT + 1000,
    persistTo: STATE,
    logPath: `${OUT}/wrangler.log`,
  });
  log(`started wrangler dev pid=${server.pid} boot=${server.bootId} state=${STATE}`);

  // A queue paused before the first kill, kept paused for the whole campaign.
  // Its backlog must survive every restart with the pause intact.
  model.at(0, "setup");
  const paused = await api.pauseQueue("dur-parked");
  if (paused.ok) {
    model.pausedQueues.add("dur-parked");
    log(`paused queue dur-parked`);
  } else {
    log(`WARNING could not pause dur-parked: ${paused.error}`);
  }
  for (let i = 0; i < 12; i++) {
    await trigger(api, model, "dur-parked", { n: i }, { expect: "queued-paused", queue: "dur-parked" });
  }
  log(`seeded 12 runs behind the paused queue`);

  for (let cycle = 1; cycle <= CYCLES; cycle++) {
    const phase = PHASES[(cycle - 1) % PHASES.length]!;
    model.at(cycle, phase);
    log(`=== cycle ${cycle}/${CYCLES} phase=${phase} ===`);

    const ticksBefore = await countTicks(api);

    // Background chatter, so the kill never lands on an idle engine.
    model.at(cycle, `${phase}:steady`);
    await steady(api, model, 24, SEED + cycle * 31);

    model.at(cycle, phase);
    const jobs = startPhase(api, model, phase, SEED + cycle * 977);

    // Where in the phase the kill lands. Varied per cycle, and always inside
    // the window where the phase is doing its characteristic work.
    const killAfterMs = phase === "bulk-drain" ? 6500 : 1200 + ((cycle * 733) % 2600);
    await sleep(killAfterMs);

    const killedAt = Date.now();
    log(`SIGKILL process group ${server.pid} after ${killAfterMs}ms of ${phase}`);
    const portQuietMs = await killAndWait(server);
    log(`port quiet after ${portQuietMs}ms`);

    // Requests still outstanding when the process died become `lost` entries.
    const lostBefore = model.lost.length;
    await settle(jobs);
    log(`${model.lost.length - lostBefore} requests were in flight and never answered`);

    const restartAt = Date.now();
    server = await startDev(
      {
        cwd: APP,
        wrangler: WRANGLER,
        port: PORT,
        inspectorPort: PORT + 1000,
        persistTo: STATE,
        logPath: `${OUT}/wrangler.log`,
      },
      server.bootId
    );
    const restartMs = Date.now() - restartAt;
    log(`restarted pid=${server.pid} boot=${server.bootId} in ${restartMs}ms`);

    // Nudge every role whose alarm the kill took with it, using only calls a
    // real operator could make. What still fails to converge after this is a
    // statement about the engine's recovery surface.
    const levers = await driveRecovery(api, model, log);

    // Idempotency must still dedupe against keys written before the kill.
    const recheck = await recheckIdempotency(api, model);
    log(`idempotency recheck: ${recheck}`);

    // Complete the tokens the model promised to complete. Doing this after the
    // restart is the point: the token outlived the process that minted it.
    await closeTokens(api, model);

    // Two rounds. If the first window does not converge, apply the levers
    // again and give it a second, shorter one: a single nudge can arrive
    // before the object it needs to reach has finished restarting. Anything
    // still outstanding after the second round is genuinely not converging.
    let convergence = await waitForConvergence(api, model, { timeoutMs: 150_000 });
    if (!convergence.converged) {
      log(`first window did not converge; applying recovery levers again`);
      log(`outstanding after round 1: ${JSON.stringify(convergence.outstanding).slice(0, 1200)}`);
      await driveRecovery(api, model, log);
      convergence = await waitForConvergence(api, model, { timeoutMs: 120_000 });
    }
    log(
      `convergence: ${convergence.converged ? "reached" : "TIMED OUT"} in ${convergence.elapsedMs}ms over ${convergence.polls} polls`
    );
    if (!convergence.converged) {
      log(`still outstanding: ${JSON.stringify(convergence.outstanding).slice(0, 2000)}`);
    }

    const report = await sweep(api, model);
    log(formatSweep(report));

    const ticksAfter = await countTicks(api);
    log(`schedule dur-tick runs: ${ticksBefore} before, ${ticksAfter} after`);

    results.push({
      cycle,
      phase,
      killAfterMs,
      killedAt,
      portQuietMs,
      restartMs,
      convergedMs: convergence.elapsedMs,
      converged: convergence.converged,
      polls: convergence.polls,
      hard: report.hard.length,
      soft: report.soft.length,
      softCounts: report.softCounts,
      platform: report.platform.length,
      platformCounts: report.platformCounts,
      stats: report.stats,
      outstanding: convergence.converged ? undefined : convergence.outstanding,
      idempotencyRecheck: recheck,
      levers,
      scheduleTicksBefore: ticksBefore,
      scheduleTicksAfter: ticksAfter,
      hardDetail: report.hard,
    });

    writeFileSync(`${OUT}/results.json`, JSON.stringify({ results, model: model.summary() }, null, 2));
  }

  // Final settle with nothing new arriving, then one last sweep.
  log(`=== final sweep ===`);
  await driveRecovery(api, model, log);
  const finalConvergence = await waitForConvergence(api, model, { timeoutMs: 150_000 });
  const finalReport = await sweep(api, model);
  log(
    `final convergence ${finalConvergence.converged ? "reached" : "TIMED OUT"} in ${finalConvergence.elapsedMs}ms`
  );
  log(formatSweep(finalReport));

  // The paused queue must still be paused and still holding its backlog.
  const queues = await api.queues();
  if (queues.ok) {
    const q = queues.body.queues.find((x) => x.name === "dur-parked");
    log(`paused queue after ${CYCLES} kills: ${JSON.stringify(q)}`);
  }

  writeFileSync(
    `${OUT}/results.json`,
    JSON.stringify(
      {
        results,
        final: {
          converged: finalConvergence.converged,
          elapsedMs: finalConvergence.elapsedMs,
          hard: finalReport.hard,
          softCounts: finalReport.softCounts,
          platform: finalReport.platform,
          platformCounts: finalReport.platformCounts,
          stats: finalReport.stats,
        },
        model: model.summary(),
        lost: model.lost,
        notes: model.notes,
      },
      null,
      2
    )
  );
  writeFileSync(`${OUT}/driver.log`, logLines.join("\n"));

  log(`killing final server pid=${server.pid}`);
  await killAndWait(server).catch(() => undefined);

  const totalHard = results.reduce((n, r) => n + r.hard, 0) + finalReport.hard.length;
  log(`DONE cycles=${CYCLES} totalHardViolations=${totalHard}`);
  process.exit(totalHard > 0 ? 1 : 0);
}

/**
 * Re-trigger every idempotency key the model already used and confirm the
 * engine hands back the original run rather than minting a second one.
 *
 * Only keys whose run completed are checked: the engine releases a key when
 * its run fails or is canceled, so a fresh run there is correct behaviour and
 * asserting otherwise would be a bug in the checker, not the engine.
 */
async function recheckIdempotency(api: Api, model: DriverModel): Promise<string> {
  const keys = [...model.idempotency.entries()].filter(([, ids]) => ids.size === 1).slice(-25);
  let checked = 0;
  let deduped = 0;
  let released = 0;
  const mismatches: string[] = [];
  for (const [key, ids] of keys) {
    const original = [...ids][0]!;
    const before = await api.run(original);
    if (!before.ok) continue;
    if (before.body.run.status !== "completed") continue; // Key may be released.
    checked += 1;
    const res = await api.trigger("dur-quick", { n: -1 }, { idempotencyKey: key });
    if (!res.ok) continue;
    model.addIdempotency(key, res.body.runId);
    if (res.body.runId === original && res.body.deduplicated) {
      deduped += 1;
    } else if (res.body.runId !== original) {
      mismatches.push(`${key}: ${original} -> ${res.body.runId} (deduplicated=${res.body.deduplicated})`);
      model.addRun(res.body.runId, "dur-quick", "terminal", { idempotencyKey: key });
    } else {
      released += 1;
    }
  }
  return `${deduped}/${checked} keys still dedupe post-restart${
    mismatches.length > 0 ? `; MISMATCHES: ${mismatches.join(", ")}` : ""
  }${released > 0 ? `; ${released} same-run-not-flagged` : ""}`;
}

/**
 * Complete the tokens of every run the model marked `wait-closed`.
 *
 * A run created just before the kill may not have parked yet when the restart
 * finishes, so this polls rather than taking one look. Leaving a run
 * un-completed would make the sweep report it as stranded, which would be the
 * driver's fault rather than the engine's. A run that never parks inside the
 * window is left alone deliberately: that is a real finding and the sweep
 * should see it.
 */
async function closeTokens(api: Api, model: DriverModel, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let outstanding = 0;
    for (const record of model.runs.values()) {
      if (record.expect !== "wait-closed") continue;
      if (record.tokenId !== undefined) continue; // Already completed.
      const snapshot = await api.run(record.runId);
      if (!snapshot.ok) {
        outstanding += 1;
        continue;
      }
      const status = snapshot.body.run.status;
      if (status === "completed" || status === "failed" || status === "canceled") {
        // Reached a terminal state without the driver completing its token.
        // Nothing left to close; the sweep decides whether that is correct.
        record.tokenId = "(terminal before completion)";
        continue;
      }
      if (status !== "waiting") {
        outstanding += 1;
        continue; // Not parked yet.
      }
      const token = await tokenOf(api, record.runId);
      if (token === undefined) {
        outstanding += 1;
        continue;
      }
      const done = await api.completeToken(token, { approved: true });
      if (done.ok && done.body.completed) {
        record.tokenId = token;
        model.completedTokens.add(token);
      } else {
        outstanding += 1;
      }
    }
    if (outstanding === 0) break;
    await sleep(2000);
  }
  const closed = [...model.runs.values()].filter((r) => r.expect === "wait-closed" && r.tokenId);
  const open = [...model.runs.values()].filter((r) => r.expect === "wait-closed" && !r.tokenId);
  log(`tokens completed: ${closed.length}; never closed: ${open.length}`);
}

main().catch((err) => {
  console.error("driver crashed:", err);
  process.exit(2);
});
