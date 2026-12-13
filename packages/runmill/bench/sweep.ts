/**
 * The invariant sweep, adapted from the durability harness to run entirely
 * over HTTPS against a deployed environment.
 *
 *   bun packages/runmill/bench/sweep.ts [--since=6h] [--quiet-ms=90000]
 *
 * The durability version could read the SQLite files directly and compare them
 * against a model of what the driver had asked for. Neither is available here:
 * storage is on Cloudflare's side of the wire, and several campaigns ran
 * against this environment rather than one, so there is no single model to
 * compare with. What is left is the stronger and simpler question, which is
 * the one the round is actually asking:
 *
 *   after the load stops, does the environment converge, and does it agree
 *   with itself?
 *
 * Convergence first. The sweep refuses to judge a moving system: it waits for
 * every queue to report empty and stay empty, because a run that is merely
 * still executing is not a violation and calling it one would make the sweep
 * a coin flip on timing.
 *
 * Then agreement. Every check below reads two places that must say the same
 * thing, and reports the disagreement rather than picking a winner.
 *
 * Severities carry the same meaning as round 1 and 2:
 *   HARD      a correctness failure. Nothing legitimate produces it.
 *   SOFT      a best-effort listing row that is allowed to be missing.
 *   PLATFORM  work stopped by something outside the engine's control.
 */
import { errorTally, harness } from "./lib/harness";
import type { BatchProgress, BulkRecord, IndexRow, QueueInfo, RunSnapshot } from "./lib/api";
import { round, sleep } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const SINCE = arg("since", "6h");
const QUIET_MS = Number(arg("quiet-ms", "90000"));
/** The most index rows the sweep reads, a thousand to a page. */
const LIMIT = Number(arg("limit", "250000"));

const h = harness("sweep");
const { api, log } = h;

export type Severity = "hard" | "soft" | "platform";

interface Violation {
  severity: Severity;
  check: string;
  detail: string;
  evidence?: unknown;
}

const violations: Violation[] = [];
const fail = (check: string, detail: string, evidence?: unknown): void => {
  violations.push({ severity: "hard", check, detail, evidence });
};
const warn = (check: string, detail: string, evidence?: unknown): void => {
  violations.push({ severity: "soft", check, detail, evidence });
};
const platform = (check: string, detail: string, evidence?: unknown): void => {
  violations.push({ severity: "platform", check, detail, evidence });
};

const TERMINAL = new Set(["completed", "failed", "canceled"]);

/**
 * Wait for every queue to be empty and stay empty for `QUIET_MS`.
 *
 * `bench-slow` is exempt by name: the bulk campaign deliberately leaves runs
 * parked on a thirty minute timer there, and those are working as designed.
 * Exempting it by name is honest; quietly treating any parked run as fine
 * would be the version of this that hides a real stall.
 */
async function waitQuiet(budgetMs: number): Promise<{ quiet: boolean; last?: QueueInfo[] }> {
  const startedAt = Date.now();
  let quietSince: number | undefined;
  let last: QueueInfo[] | undefined;
  for (;;) {
    const res = await api.queues();
    if (res.ok && res.body !== undefined) {
      last = res.body.queues;
      const busy = last.filter((q) => q.name !== "bench-slow" && (q.pending > 0 || q.executing > 0));
      if (busy.length === 0) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= QUIET_MS) return { quiet: true, last };
      } else {
        quietSince = undefined;
        log(`  busy: ${busy.map((q) => `${q.name} p${q.pending}/x${q.executing}`).join(" ")}`);
      }
    }
    if (Date.now() - startedAt > budgetMs) return { quiet: false, last };
    await sleep(5000);
  }
}

/**
 * A non-terminal run is only acceptable when it is parked on something with a
 * future deadline. Anything else is a run the engine forgot.
 */
async function classifyStuck(row: IndexRow): Promise<{ ok: boolean; reason: string; snapshot?: RunSnapshot }> {
  const res = await api.run(row.runId);
  if (!res.ok || res.body === undefined) {
    return { ok: false, reason: `index lists ${row.status} but the run does not open: ${res.kind}` };
  }
  const run = res.body.run;
  if (TERMINAL.has(run.status)) {
    // The index row is stale, not the run. Listing rows are best effort.
    return { ok: true, reason: `index stale: row says ${row.status}, run says ${run.status}`, snapshot: run };
  }
  const now = Date.now();
  const waiting = run.steps.filter((s) => s.status !== "completed");
  const futureWake = waiting.find((s) => s.resumeAt !== undefined && s.resumeAt > now);
  if (futureWake !== undefined) {
    return {
      ok: true,
      reason: `parked on ${futureWake.kind} until ${new Date(futureWake.resumeAt!).toISOString()}`,
      snapshot: run,
    };
  }
  const tokenWait = waiting.find((s) => s.kind === "token" || s.kind === "waitpoint");
  if (tokenWait !== undefined) {
    return { ok: true, reason: `parked on an outstanding ${tokenWait.kind}`, snapshot: run };
  }
  const batchWait = waiting.find((s) => s.kind === "batch");
  if (batchWait !== undefined && run.batchId !== undefined) {
    const b = await api.batch(run.batchId, 1);
    const p = b.ok ? b.body?.progress : undefined;
    if (p !== undefined && !p.done) {
      return { ok: true, reason: `parked on batch ${run.batchId} (${p.settled}/${p.total} settled)`, snapshot: run };
    }
    return {
      ok: false,
      reason: `parked on batch ${run.batchId} which reports done=${p?.done} notified=${p?.notified} notifyAttempts=${p?.notifyAttempts}`,
      snapshot: run,
    };
  }
  return {
    ok: false,
    reason: `status ${run.status} with no future wake and no outstanding wait`,
    snapshot: run,
  };
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}, window ${SINCE}, quiet threshold ${QUIET_MS}ms`);

  log("waiting for the environment to go quiet");
  const quiet = await waitQuiet(20 * 60_000);
  if (!quiet.quiet) {
    platform("convergence", "queues never went quiet inside the budget", quiet.last);
    log("  never went quiet; sweeping anyway and reporting what is still moving");
  } else {
    log(`  quiet for ${QUIET_MS}ms`);
  }

  // Runs.
  log("checking runs");
  const runsRes = await api.runsAll(`since=${SINCE}`, "sweep-runs", LIMIT);
  const rows = runsRes.ok ? (runsRes.body?.runs ?? []) : [];
  if (!runsRes.ok) fail("runs-list", `runs list failed: ${runsRes.kind}`);
  log(`  ${rows.length} index rows in ${runsRes.body?.pages ?? 0} pages, ${round(runsRes.ms)}ms`);

  const byStatus = new Map<string, number>();
  for (const r of rows) byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
  log(`  statuses: ${[...byStatus].map(([k, v]) => `${k}=${v}`).join(" ")}`);

  const nonTerminal = rows.filter((r) => !TERMINAL.has(r.status));
  const parked: Array<{ runId: string; reason: string }> = [];
  // Bounded on purpose: a legitimate parked population can be thousands
  // strong, and opening every one would take longer than the campaign did.
  // The sample is taken from the front of the list, which is newest first,
  // so it favours the runs most likely to be genuinely stuck.
  const sample = nonTerminal.slice(0, 200);
  for (const row of sample) {
    const verdict = await classifyStuck(row);
    if (verdict.ok) parked.push({ runId: row.runId, reason: verdict.reason });
    else fail("run-terminal-or-parked", `${row.runId} (${row.taskId}): ${verdict.reason}`, verdict.snapshot);
  }
  log(`  ${nonTerminal.length} non-terminal, sampled ${sample.length}, ${parked.length} legitimately parked`);

  // Batches.
  log("checking batches");
  const batchList = await api.get<{ batches: Array<{ batchId: string; status: string; total: number; settled: number }> }>(
    "/batches?limit=500",
    { label: "sweep-batches", timeoutMs: 60_000 }
  );
  const batches = batchList.ok ? (batchList.body?.batches ?? []) : [];
  if (!batchList.ok) warn("batch-list", `batch directory read failed: ${batchList.kind}`);
  let settledBatches = 0;
  for (const b of batches) {
    const detail = await api.batch(b.batchId, 1);
    const p: BatchProgress | undefined = detail.ok ? detail.body?.progress : undefined;
    if (p === undefined) {
      // A pruned batch keeps its directory row and loses its object, which is
      // documented behaviour, not a violation.
      if (b.status === "settled" || b.status === "canceled") settledBatches += 1;
      else warn("batch-progress", `${b.batchId} status ${b.status} has no readable progress`);
      continue;
    }
    if (!p.done) {
      fail("batch-settled", `${b.batchId} not done: total=${p.total} created=${p.created} settled=${p.settled} sealed=${p.sealed}`, p);
      continue;
    }
    settledBatches += 1;
    const sum = p.succeeded + p.failed + p.canceled;
    if (sum !== p.settled) {
      fail("batch-counters", `${b.batchId}: succeeded+failed+canceled=${sum} but settled=${p.settled}`, p);
    }
    if (p.total !== undefined && p.settled !== p.total) {
      fail("batch-total", `${b.batchId}: settled=${p.settled} but total=${p.total}`, p);
    }
    if (p.parentRunId !== undefined && !p.notified) {
      // notifyAttempts counts FAILED pushes, not deliveries, and the notify
      // ladder is unbounded, so a retried wake is normal. Wake-once evidence
      // is the notified flag here plus the parent pass count checked on the
      // run itself, never the attempt counter.
      fail("batch-wake-missing", `${b.batchId} settled but never woke its parent`, p);
    }
  }
  log(`  ${batches.length} batches, ${settledBatches} settled`);

  // Bulk actions.
  log("checking bulk actions");
  const bulkList = await api.get<{ actions: BulkRecord[] }>("/bulk?limit=500", {
    label: "sweep-bulk",
    timeoutMs: 60_000,
  });
  const actions = bulkList.ok ? (bulkList.body?.actions ?? []) : [];
  if (!bulkList.ok) warn("bulk-list", `bulk directory read failed: ${bulkList.kind}`);
  let finishedActions = 0;
  for (const a of actions) {
    const detail = await api.bulkGet(a.bulkId, 1);
    const r = detail.ok ? detail.body?.bulk : undefined;
    if (r === undefined) {
      warn("bulk-detail", `${a.bulkId} listed but does not open: ${detail.kind}`);
      continue;
    }
    if (r.status === "awaiting-confirmation") {
      // Waiting for a human is the documented resting state, not a stall.
      log(`  ${r.bulkId} parked at the confirmation gate, matched=${r.matched}`);
      continue;
    }
    if (r.status !== "completed" && r.status !== "aborted") {
      fail("bulk-finished", `${r.bulkId} status ${r.status} pending=${r.pending} done=${r.done}`, r);
      continue;
    }
    finishedActions += 1;
    if (r.status === "completed") {
      const sum = r.done + r.skipped + r.failed;
      if (sum !== r.matched) {
        fail("bulk-counters", `${r.bulkId}: done+skipped+failed=${sum} but matched=${r.matched}`, r);
      }
      if (r.pending !== 0) {
        fail("bulk-pending", `${r.bulkId} completed with pending=${r.pending}`, r);
      }
    }
  }
  log(`  ${actions.length} actions, ${finishedActions} finished`);

  // Queues and schedules.
  log("checking queues and schedules");
  const queues = quiet.last ?? [];
  for (const q of queues) {
    if (q.name === "bench-slow") continue;
    if (q.pending > 0 || q.executing > 0) {
      fail("queue-drained", `${q.name} still holds pending=${q.pending} executing=${q.executing}`, q);
    }
  }
  const scheds = await api.schedules();
  const schedules = scheds.ok ? (scheds.body?.schedules ?? []) : [];
  for (const s of schedules) {
    if (!s.active) continue;
    if (s.nextTick === undefined) {
      fail("schedule-armed", `${s.id} is active with no nextTick`, s);
    } else if (s.nextTick < Date.now() - 120_000) {
      platform("schedule-late", `${s.id} nextTick is ${round((Date.now() - s.nextTick) / 1000)}s in the past`, s);
    }
  }

  // Counter agreement between the index plane and the metrics plane.
  log("checking counter agreement");
  const metrics = await api.metricsRuns("24h");
  if (metrics.ok && metrics.body !== undefined) {
    const totals = metrics.body.metrics.totals;
    const metricsSum = Object.values(totals).reduce((a, b) => a + b, 0);
    const seriesSum = metrics.body.metrics.series.reduce((a, s) => a + s.total, 0);
    if (metricsSum !== seriesSum) {
      fail("metrics-series-sum", `totals sum to ${metricsSum} but the series sums to ${seriesSum}`, {
        totals,
        seriesSum,
      });
    }
    const taskSum = metrics.body.metrics.tasks.reduce((a, t) => a + t.runs, 0);
    if (taskSum !== metricsSum) {
      fail("metrics-task-sum", `per-task runs sum to ${taskSum} but totals sum to ${metricsSum}`, {
        totals,
        taskSum,
      });
    }
    log(`  metrics totals ${JSON.stringify(totals)} (series ${seriesSum}, tasks ${taskSum})`);
  } else {
    warn("metrics", `metrics read failed: ${metrics.kind}`);
  }

  const hard = violations.filter((v) => v.severity === "hard");
  const soft = violations.filter((v) => v.severity === "soft");
  const plat = violations.filter((v) => v.severity === "platform");

  const verdict = {
    at: new Date().toISOString(),
    origin: h.originLabel,
    window: SINCE,
    quiet: quiet.quiet,
    indexRows: rows.length,
    statuses: Object.fromEntries(byStatus),
    nonTerminal: nonTerminal.length,
    sampledNonTerminal: sample.length,
    legitimatelyParked: parked.length,
    parkedReasons: parked.slice(0, 40),
    batches: batches.length,
    settledBatches,
    actions: actions.length,
    finishedActions,
    hard: hard.length,
    soft: soft.length,
    platform: plat.length,
    violations,
    apiErrors: errorTally(api),
  };
  h.save("verdict.json", verdict);

  const lines = [
    "## Invariant sweep",
    "",
    `Window ${SINCE}, ${rows.length} index rows, converged: ${quiet.quiet}`,
    `Statuses: ${[...byStatus].map(([k, v]) => `${k}=${v}`).join(", ")}`,
    `Non-terminal ${nonTerminal.length} (sampled ${sample.length}, ${parked.length} legitimately parked)`,
    `Batches ${batches.length} (${settledBatches} settled), actions ${actions.length} (${finishedActions} finished)`,
    "",
    `HARD ${hard.length}, SOFT ${soft.length}, PLATFORM ${plat.length}`,
    "",
    ...violations.map((v) => `- ${v.severity.toUpperCase()} ${v.check}: ${v.detail}`),
    "",
    hard.length === 0 ? "VERDICT: no hard invariant violations." : "VERDICT: HARD VIOLATIONS PRESENT.",
  ].join("\n");

  console.log(`\n${lines}\n`);
  await Bun.write(`${h.out}/report.md`, lines);
  process.exit(hard.length === 0 ? 0 : 1);
}

await main();
