/**
 * Scenario C: bulk action scale.
 *
 *   bun packages/runmill/bench/bulk.ts [--terminal=3000] [--inflight=2000]
 *
 * Both bulk sources are exercised, because they are different code paths with
 * different costs.
 *
 * A selection action carries its targets in the request body and opens
 * directly in `acting`: there is nothing to resolve, so the only number is the
 * drain rate. A filter action has to sweep index buckets first, parks at
 * `awaiting-confirmation` holding the true matched count, and does nothing
 * until it is confirmed. That gate is the interesting part: it means the cost
 * of a badly bounded filter is time, and the driver measures that time
 * separately from the acting that follows it.
 *
 * The cancel targets are genuinely mid-flight rather than merely recent. They
 * are aimed at a queue four wide running a task that parks for half an hour,
 * so a handful are executing and parked while the rest are pending, and the
 * action has to deal with both states rather than a uniform backlog.
 */
import { errorTally, harness } from "./lib/harness";
import type { BulkRecord, IndexRow } from "./lib/api";
import { percentiles, pool, round, sleep, table } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const TERMINAL_COUNT = Number(arg("terminal", "3000"));
const INFLIGHT_COUNT = Number(arg("inflight", "2000"));
const BLOB = "x".repeat(300);

const h = harness("bulk");
const { api, log } = h;

interface BulkSample {
  t: number;
  status: string;
  matched: number;
  done: number;
  pending: number;
  skipped: number;
  failed: number;
}

async function watchBulk(
  bulkId: string,
  until: (r: BulkRecord) => boolean,
  budgetMs: number,
  intervalMs = 1000
): Promise<{ samples: BulkSample[]; record?: BulkRecord; ms: number; timedOut: boolean }> {
  const startedAt = Date.now();
  const samples: BulkSample[] = [];
  let last: BulkRecord | undefined;
  for (;;) {
    // limit=1: the detail route pages members, and pulling thousands of member
    // rows once a second would measure the driver's patience, not the action.
    const res = await api.bulkGet(bulkId, 1);
    if (res.ok && res.body !== undefined) {
      const r = res.body.bulk;
      last = r;
      samples.push({
        t: Date.now() - startedAt,
        status: r.status,
        matched: r.matched,
        done: r.done,
        pending: r.pending,
        skipped: r.skipped,
        failed: r.failed,
      });
      if (until(r)) return { samples, record: r, ms: Date.now() - startedAt, timedOut: false };
    }
    if (Date.now() - startedAt > budgetMs) {
      return { samples, record: last, ms: Date.now() - startedAt, timedOut: true };
    }
    await sleep(intervalMs);
  }
}

/** Targets settled per second across the acting phase, mean and peak. */
function actRate(samples: BulkSample[]): { mean: number; peak: number } {
  const acting = samples.filter((s) => s.status === "acting" || s.status === "completed");
  let peak = 0;
  for (let i = 1; i < acting.length; i += 1) {
    const dt = acting[i]!.t - acting[i - 1]!.t;
    if (dt <= 0) continue;
    const settled = (s: BulkSample): number => s.done + s.skipped + s.failed;
    peak = Math.max(peak, ((settled(acting[i]!) - settled(acting[i - 1]!)) * 1000) / dt);
  }
  const first = acting[0];
  const last = acting.at(-1);
  const settled = (s: BulkSample): number => s.done + s.skipped + s.failed;
  const mean =
    first === undefined || last === undefined || last.t === first.t
      ? 0
      : ((settled(last) - settled(first)) * 1000) / (last.t - first.t);
  return { mean, peak };
}

/** Fire `count` triggers at `concurrency`, returning the accepted run ids. */
async function seed(
  taskId: string,
  count: number,
  concurrency: number,
  payload: (i: number) => unknown
): Promise<{ ids: string[]; ms: number }> {
  const ids: string[] = [];
  const startedAt = Date.now();
  await pool(count, concurrency, async (i) => {
    const res = await api.trigger(taskId, payload(i), { label: `seed-${taskId}` });
    if (res.ok && res.body !== undefined) ids.push(res.body.runId);
  });
  return { ids, ms: Date.now() - startedAt };
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}`);

  // Step 1: terminal population for the filter replay. Bounded by wall clock
  // on both sides so the filter can name exactly this window and sweep
  // nothing else the round created.
  const terminalSince = Date.now() - 1000;
  log(`seeding ${TERMINAL_COUNT} bench-small runs for the filter replay`);
  const seeded = await seed("bench-small", TERMINAL_COUNT, 48, (i) => ({
    n: i,
    label: `bulk-${i}`,
    blob: BLOB,
  }));
  log(`  accepted ${seeded.ids.length}/${TERMINAL_COUNT} in ${seeded.ms}ms (${round((seeded.ids.length * 1000) / seeded.ms)}/s)`);

  log("  waiting for them to reach a terminal state");
  const waitStart = Date.now();
  let terminalRows: IndexRow[] = [];
  const wanted = new Set(seeded.ids);
  for (;;) {
    const res = await api.runsAll(`task=bench-small&since=2h`, "bulk-terminal-poll");
    if (res.ok && res.body !== undefined) {
      terminalRows = res.body.runs.filter(
        (r) => wanted.has(r.runId) && ["completed", "failed", "canceled"].includes(r.status)
      );
      log(`   ${terminalRows.length}/${wanted.size} terminal (list read ${round(res.ms)}ms, ${res.body.runs.length} rows)`);
      if (terminalRows.length >= wanted.size) break;
    }
    if (Date.now() - waitStart > 15 * 60_000) {
      log("   giving up waiting; proceeding with what is terminal");
      break;
    }
    await sleep(5000);
  }
  const terminalUntil = Date.now() + 1000;

  // Step 2: in-flight population for the selection cancel.
  log(`seeding ${INFLIGHT_COUNT} bench-slow-park runs (queue is 4 wide, task parks for 30m)`);
  const parked = await seed("bench-slow-park", INFLIGHT_COUNT, 48, (i) => ({ n: i }));
  log(`  accepted ${parked.ids.length}/${INFLIGHT_COUNT} in ${parked.ms}ms`);
  await sleep(5000);
  const qs = await api.queues();
  const slow = qs.ok ? qs.body?.queues.find((q) => q.name === "bench-slow") : undefined;
  log(`  bench-slow now pending=${slow?.pending} executing=${slow?.executing} parked=${slow?.parked}`);

  // Step 3: selection cancel. No confirmation gate on this source, so the
  // clock starts at the request and never stops.
  log(`selection bulk cancel of ${parked.ids.length} run ids`);
  const cancelStart = Date.now();
  const cancelRes = await api.bulkStart({
    kind: "cancel",
    name: "bench selection cancel",
    runIds: parked.ids,
  });
  const cancelAcceptMs = Date.now() - cancelStart;
  let cancelSummary: Record<string, unknown> = { failed: cancelRes.kind, acceptMs: cancelAcceptMs };
  if (cancelRes.ok && cancelRes.body !== undefined) {
    log(`  action ${cancelRes.body.bulkId} accepted in ${cancelAcceptMs}ms`);
    const watched = await watchBulk(
      cancelRes.body.bulkId,
      (r) => r.status === "completed" || r.status === "aborted",
      20 * 60_000
    );
    const rate = actRate(watched.samples);
    log(
      `  cancel finished in ${watched.ms}ms status=${watched.record?.status} ` +
        `matched=${watched.record?.matched} done=${watched.record?.done} ` +
        `skipped=${watched.record?.skipped} failed=${watched.record?.failed} ` +
        `act mean ${round(rate.mean)}/s peak ${round(rate.peak)}/s`
    );
    h.save("cancel-curve.json", watched.samples);
    cancelSummary = {
      bulkId: cancelRes.body.bulkId,
      acceptMs: cancelAcceptMs,
      endToEndMs: watched.ms,
      actMeanPerSec: rate.mean,
      actPeakPerSec: rate.peak,
      timedOut: watched.timedOut,
      final: watched.record,
    };
  }

  // Step 4: filter replay, which must pass the confirmation gate.
  log(`filter bulk replay over bench-small in [${terminalSince}, ${terminalUntil}]`);
  const replayStart = Date.now();
  const replayRes = await api.bulkStart({
    kind: "replay",
    name: "bench filter replay",
    filter: { taskId: "bench-small", since: terminalSince, until: terminalUntil },
  });
  const replayAcceptMs = Date.now() - replayStart;
  let replaySummary: Record<string, unknown> = { failed: replayRes.kind, acceptMs: replayAcceptMs };
  if (replayRes.ok && replayRes.body !== undefined) {
    const bulkId = replayRes.body.bulkId;
    log(`  action ${bulkId} accepted in ${replayAcceptMs}ms, resolving`);
    const resolved = await watchBulk(
      bulkId,
      (r) => r.status === "awaiting-confirmation" || r.status === "completed" || r.status === "aborted",
      20 * 60_000
    );
    log(
      `  resolved in ${resolved.ms}ms status=${resolved.record?.status} matched=${resolved.record?.matched} ` +
        `window=[${resolved.record?.resolvedSince}, ${resolved.record?.resolvedUntil}]`
    );

    let confirmMs: number | undefined;
    let acted: Awaited<ReturnType<typeof watchBulk>> | undefined;
    if (resolved.record?.status === "awaiting-confirmation") {
      const confirmStart = Date.now();
      const confirmed = await api.bulkConfirm(bulkId);
      confirmMs = Date.now() - confirmStart;
      log(`  confirmed in ${confirmMs}ms -> ${confirmed.ok ? confirmed.body?.bulk.status : confirmed.kind}`);
      acted = await watchBulk(
        bulkId,
        (r) => r.status === "completed" || r.status === "aborted",
        30 * 60_000
      );
      const rate = actRate(acted.samples);
      log(
        `  replay acted in ${acted.ms}ms status=${acted.record?.status} done=${acted.record?.done} ` +
          `skipped=${acted.record?.skipped} failed=${acted.record?.failed} ` +
          `act mean ${round(rate.mean)}/s peak ${round(rate.peak)}/s`
      );
      h.save("replay-curve.json", [...resolved.samples, ...acted.samples]);
      replaySummary = {
        bulkId,
        acceptMs: replayAcceptMs,
        resolveMs: resolved.ms,
        matched: resolved.record?.matched,
        resolvedSince: resolved.record?.resolvedSince,
        resolvedUntil: resolved.record?.resolvedUntil,
        confirmMs,
        actMs: acted.ms,
        endToEndMs: resolved.ms + (confirmMs ?? 0) + acted.ms,
        actMeanPerSec: rate.mean,
        actPeakPerSec: rate.peak,
        timedOut: acted.timedOut,
        final: acted.record,
      };
    } else {
      h.save("replay-curve.json", resolved.samples);
      replaySummary = {
        bulkId,
        acceptMs: replayAcceptMs,
        resolveMs: resolved.ms,
        matched: resolved.record?.matched,
        note: `never reached the gate, status ${resolved.record?.status}`,
        final: resolved.record,
      };
    }
  }

  const listStats = api.stats("bulk-terminal-poll");
  const results = {
    seeded: { terminal: seeded.ids.length, inflight: parked.ids.length },
    terminalWindow: { since: terminalSince, until: terminalUntil },
    cancel: cancelSummary,
    replay: replaySummary,
    runsListWhileSeeding: listStats,
    errors: errorTally(api),
  };
  h.save("results.json", results);
  h.save("seeded-ids.json", { terminal: seeded.ids, inflight: parked.ids });

  const report = [
    "## Bulk actions",
    "",
    table(
      ["action", "source", "targets", "accept ms", "resolve s", "confirm ms", "act s", "act/s mean", "act/s peak", "end to end s"],
      [
        [
          "cancel (mid-flight)",
          "selection",
          String(cancelSummary.final ? (cancelSummary.final as BulkRecord).matched : parked.ids.length),
          String(cancelSummary.acceptMs ?? "n/a"),
          "n/a (no gate)",
          "n/a",
          cancelSummary.endToEndMs ? round((cancelSummary.endToEndMs as number) / 1000, 1) : "n/a",
          round((cancelSummary.actMeanPerSec as number) ?? 0),
          round((cancelSummary.actPeakPerSec as number) ?? 0),
          cancelSummary.endToEndMs ? round(((cancelSummary.acceptMs as number) + (cancelSummary.endToEndMs as number)) / 1000, 1) : "n/a",
        ],
        [
          "replay (terminal)",
          "filter",
          String(replaySummary.matched ?? "n/a"),
          String(replaySummary.acceptMs ?? "n/a"),
          replaySummary.resolveMs ? round((replaySummary.resolveMs as number) / 1000, 1) : "n/a",
          String(replaySummary.confirmMs ?? "n/a"),
          replaySummary.actMs ? round((replaySummary.actMs as number) / 1000, 1) : "n/a",
          round((replaySummary.actMeanPerSec as number) ?? 0),
          round((replaySummary.actPeakPerSec as number) ?? 0),
          replaySummary.endToEndMs ? round((replaySummary.endToEndMs as number) / 1000, 1) : "n/a",
        ],
      ]
    ),
    "",
    `Runs list while seeding: ${listStats ? `n=${listStats.n} p50 ${round(listStats.p50)}ms p95 ${round(listStats.p95)}ms max ${round(listStats.max)}ms` : "n/a"}`,
    "",
    "## Errors",
    "",
    errorTally(api).map((e) => `- ${e.count} x ${e.kind}`).join("\n") || "- none",
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
