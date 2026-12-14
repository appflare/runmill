/**
 * Scenario A: trigger throughput and latency, unsharded queue against eight
 * shards.
 *
 *   bun packages/runmill/bench/flood.ts [--runs=1000] [--levels=8,16,32,64,128]
 *
 * The comparison is the whole point. `bench-noop` and `bench-noop-shard` have
 * identical bodies and differ only in the queue behind them, so subtracting
 * one curve from the other leaves the queue object's serialization and nothing
 * else.
 *
 * Before either of them runs, the same flood is aimed at `/bench/health`,
 * which never touches a Durable Object. That number is the ceiling this
 * driver, this laptop, and this network path can produce at each concurrency,
 * and no throughput figure below it means anything about the engine. A bench
 * that skips this control cannot tell "the engine saturated" from "the client
 * ran out of sockets", and the two look identical in the output.
 *
 * Each level drains fully before the next begins, so a level's numbers never
 * include work the previous level left behind. Drain is watched on
 * `GET /api/queues`, once a second: cheap enough not to become part of the
 * load, and it yields the admit-rate curve for free.
 */
import { errorTally, harness } from "./lib/harness";
import type { IndexRow, QueueInfo } from "./lib/api";
import { percentiles, pool, round, sleep, table, type Percentiles } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const RUNS = Number(arg("runs", "1000"));
const LEVELS = arg("levels", "8,16,32,64,128").split(",").map(Number);
const SUBJECTS = [
  { taskId: "bench-noop", queue: "bench-flat", shards: 1 },
  { taskId: "bench-noop-shard", queue: "bench-shard8", shards: 8 },
];

const h = harness("flood");
const { api, log } = h;

interface LevelResult {
  taskId: string;
  queue: string;
  shards: number;
  concurrency: number;
  requested: number;
  accepted: number;
  rejected: number;
  acceptWallMs: number;
  acceptPerSec: number;
  acceptLatency: Percentiles;
  drainWallMs: number;
  completedPerSec: number;
  peakPending: number;
  peakExecuting: number;
  curve: Array<{ t: number; pending: number; executing: number }>;
  e2e?: Percentiles;
  queueWait?: Percentiles;
  execution?: Percentiles;
  terminal: number;
  nonTerminal: number;
  errors: Array<{ kind: string; count: number }>;
}

/** Depth of one queue, summed over its shards. */
async function depth(queue: string): Promise<{ pending: number; executing: number } | undefined> {
  const res = await api.queues();
  if (!res.ok || res.body === undefined) return undefined;
  const q = res.body.queues.find((x: QueueInfo) => x.name === queue);
  return q === undefined ? undefined : { pending: q.pending, executing: q.executing };
}

/**
 * Wait until the queue reports nothing pending and nothing executing twice in
 * a row. Once is not enough: a shard that has admitted its last item but not
 * yet recorded the next one reads as empty for a moment, and calling that
 * drained would clip the tail off every measurement.
 */
async function drain(
  queue: string,
  budgetMs: number
): Promise<{
  ms: number;
  peakPending: number;
  peakExecuting: number;
  timedOut: boolean;
  curve: Array<{ t: number; pending: number; executing: number }>;
}> {
  const startedAt = Date.now();
  let peakPending = 0;
  let peakExecuting = 0;
  let emptyStreak = 0;
  // Time of the first empty reading, which is the honest drain time. The
  // confirmation poll after it costs another second of wall clock and belongs
  // to the measurement method, not to the system being measured.
  let firstEmpty: number | undefined;
  const curve: Array<{ t: number; pending: number; executing: number }> = [];
  for (;;) {
    const d = await depth(queue);
    if (d !== undefined) {
      curve.push({ t: Date.now() - startedAt, pending: d.pending, executing: d.executing });
      peakPending = Math.max(peakPending, d.pending);
      peakExecuting = Math.max(peakExecuting, d.executing);
      if (d.pending === 0 && d.executing === 0) {
        emptyStreak += 1;
        firstEmpty ??= Date.now() - startedAt;
      } else {
        emptyStreak = 0;
        firstEmpty = undefined;
      }
      if (emptyStreak >= 2) {
        return { ms: firstEmpty ?? Date.now() - startedAt, peakPending, peakExecuting, timedOut: false, curve };
      }
    }
    if (Date.now() - startedAt > budgetMs) {
      return { ms: Date.now() - startedAt, peakPending, peakExecuting, timedOut: true, curve };
    }
    await sleep(1000);
  }
}

/** Control: how fast this driver can push requests that never reach the engine. */
async function healthControl(concurrency: number, count: number): Promise<{ perSec: number; p: Percentiles }> {
  const samples: number[] = [];
  const startedAt = Date.now();
  await pool(count, concurrency, async () => {
    const res = await api.health();
    samples.push(res.ms);
  });
  const wall = Date.now() - startedAt;
  return { perSec: (count * 1000) / wall, p: percentiles(samples) };
}

async function level(
  subject: (typeof SUBJECTS)[number],
  concurrency: number,
  tag: string
): Promise<{ result: LevelResult; ids: Set<string> }> {
  api.reset();
  const ids = new Set<string>();
  const accept: number[] = [];
  let rejected = 0;

  const startedAt = Date.now();
  await pool(RUNS, concurrency, async (i) => {
    const res = await api.trigger(subject.taskId, { n: i }, { label: "trigger" });
    accept.push(res.ms);
    if (res.ok && res.body !== undefined) ids.add(res.body.runId);
    else rejected += 1;
  });
  const acceptWallMs = Date.now() - startedAt;

  log(
    `  ${tag} accepted ${ids.size}/${RUNS} in ${acceptWallMs}ms ` +
      `(${round((ids.size * 1000) / acceptWallMs)}/s), rejected ${rejected}`
  );

  const drained = await drain(subject.queue, 15 * 60_000);
  log(
    `  ${tag} drained in ${drained.ms}ms` +
      `${drained.timedOut ? " (TIMED OUT)" : ""} peak pending ${drained.peakPending} executing ${drained.peakExecuting}`
  );

  return {
    ids,
    result: {
      taskId: subject.taskId,
      queue: subject.queue,
      shards: subject.shards,
      concurrency,
      requested: RUNS,
      accepted: ids.size,
      rejected,
      acceptWallMs,
      acceptPerSec: (ids.size * 1000) / acceptWallMs,
      acceptLatency: percentiles(accept),
      drainWallMs: drained.ms,
      completedPerSec: (ids.size * 1000) / (acceptWallMs + drained.ms),
      peakPending: drained.peakPending,
      peakExecuting: drained.peakExecuting,
      curve: drained.curve,
      terminal: 0,
      nonTerminal: 0,
      errors: errorTally(api),
    },
  };
}

/**
 * One paged index read per task rather than one per level. Every page costs a
 * fan-out across the index shards of the window, and reading the window five
 * times to answer the same question would put more load on the index plane
 * than the flood did.
 */
async function attachLatencies(
  taskId: string,
  levels: LevelResult[],
  idsByLevel: Map<number, Set<string>>
): Promise<void> {
  const res = await api.runsAll(`task=${taskId}&since=3h`, "runs-list-harvest");
  if (!res.ok || res.body === undefined) {
    log(`  harvest for ${taskId} failed: ${res.kind}`);
    return;
  }
  const byId = new Map<string, IndexRow>();
  for (const row of res.body.runs) byId.set(row.runId, row);
  log(`  harvested ${res.body.runs.length} index rows for ${taskId} in ${res.body.pages} pages, ${round(res.ms)}ms`);

  for (const lvl of levels) {
    const ids = idsByLevel.get(lvl.concurrency);
    if (ids === undefined) continue;
    const e2e: number[] = [];
    const wait: number[] = [];
    const exec: number[] = [];
    let terminal = 0;
    let missing = 0;
    for (const id of ids) {
      const row = byId.get(id);
      if (row === undefined) {
        missing += 1;
        continue;
      }
      if (row.status === "completed" || row.status === "failed" || row.status === "canceled") {
        terminal += 1;
        const end = row.finishedAt ?? row.updatedAt;
        e2e.push(end - row.createdAt);
        if (row.startedAt !== undefined) {
          wait.push(row.startedAt - row.createdAt);
          exec.push(end - row.startedAt);
        }
      }
    }
    lvl.terminal = terminal;
    lvl.nonTerminal = ids.size - terminal;
    if (e2e.length > 0) lvl.e2e = percentiles(e2e);
    if (wait.length > 0) lvl.queueWait = percentiles(wait);
    if (exec.length > 0) lvl.execution = percentiles(exec);
    if (missing > 0) log(`  ${taskId} c=${lvl.concurrency}: ${missing} ids absent from the index`);
  }
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}, ${RUNS} runs per level, levels ${LEVELS.join(",")}`);

  log("control: /bench/health flood, no Durable Object on the path");
  const control: Array<{ concurrency: number; perSec: number; p: Percentiles }> = [];
  for (const c of LEVELS) {
    const r = await healthControl(c, Math.max(400, c * 8));
    control.push({ concurrency: c, ...r });
    log(`  c=${c}: ${round(r.perSec)} req/s, p50 ${round(r.p.p50)}ms p95 ${round(r.p.p95)}ms`);
    await sleep(1000);
  }

  const results: LevelResult[] = [];
  for (const subject of SUBJECTS) {
    log(`subject ${subject.taskId} on ${subject.queue} (${subject.shards} shard(s))`);
    const idsByLevel = new Map<number, Set<string>>();
    const mine: LevelResult[] = [];
    for (const c of LEVELS) {
      const { result, ids } = await level(subject, c, `${subject.taskId} c=${c}`);
      idsByLevel.set(c, ids);
      mine.push(result);
      results.push(result);
      // Long enough that the previous level's alarms and index writes are done
      // and short enough that isolates stay warm, so the next level measures
      // steady state rather than a cold start.
      await sleep(10_000);
    }
    await attachLatencies(subject.taskId, mine, idsByLevel);
  }

  h.save("control.json", control);
  h.save("levels.json", results);

  const rows = results.map((r) => [
    r.taskId,
    r.shards,
    r.concurrency,
    `${r.accepted}/${r.requested}`,
    round(r.acceptPerSec),
    round(r.acceptLatency.p50),
    round(r.acceptLatency.p95),
    round(r.acceptLatency.p99),
    round(r.drainWallMs / 1000, 1),
    round(r.completedPerSec),
    r.e2e ? round(r.e2e.p50) : "n/a",
    r.e2e ? round(r.e2e.p95) : "n/a",
    r.e2e ? round(r.e2e.p99) : "n/a",
    r.nonTerminal,
  ]);

  const report = [
    "## Control: /bench/health (no Durable Object)",
    "",
    table(
      ["concurrency", "req/s", "p50 ms", "p95 ms", "p99 ms"],
      control.map((c) => [c.concurrency, round(c.perSec), round(c.p.p50), round(c.p.p95), round(c.p.p99)])
    ),
    "",
    "## Trigger flood",
    "",
    table(
      [
        "task",
        "shards",
        "conc",
        "accepted",
        "accept/s",
        "acc p50",
        "acc p95",
        "acc p99",
        "drain s",
        "runs/s e2e",
        "e2e p50",
        "e2e p95",
        "e2e p99",
        "stuck",
      ],
      rows
    ),
    "",
    "## Errors",
    "",
    results
      .flatMap((r) =>
        r.errors.map((e) => `- ${r.taskId} c=${r.concurrency}: ${e.count} x ${e.kind}`)
      )
      .join("\n") || "- none",
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
