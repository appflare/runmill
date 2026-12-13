/**
 * Scenario F: one long flood at one concurrency, to see whether the engine
 * holds its rate and its latency or degrades as the backlog and the index grow.
 *
 *   bun packages/runmill/bench/sustained.ts [--runs=100000] [--concurrency=128]
 *       [--task=bench-noop-shard] [--queue=bench-shard8] [--bucket=10]
 *
 * `flood.ts` answers "how fast at each concurrency" with a thousand runs per
 * level, too short for anything that builds up over minutes to show. This
 * driver sends the whole count at one level and cuts every measurement into
 * time buckets of `--bucket` seconds: accepts and accept latency by the second
 * the request was sent, end-to-end latency by the run's `createdAt`. A flat
 * curve says the rate is sustainable; a rising one says something accumulates.
 *
 * Depth is sampled every two seconds while the flood runs and while it
 * drains. A trigger that fails is not retried, and every one that fails is
 * counted by class. The harvest also counts index rows created inside the
 * flood's window that no reply named: a request that timed out on the client
 * but created a run on the server shows up there and nowhere else.
 */
import { errorTally, harness } from "./lib/harness";
import type { IndexRow, QueueInfo } from "./lib/api";
import { percentiles, pool, round, sleep, table } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const RUNS = Number(arg("runs", "100000"));
const CONCURRENCY = Number(arg("concurrency", "128"));
const TASK = arg("task", "bench-noop-shard");
const QUEUE = arg("queue", "bench-shard8");
const BUCKET_MS = Number(arg("bucket", "10")) * 1000;

const h = harness("sustained");
const { api, log } = h;

interface Sent {
  at: number;
  ms: number;
  runId?: string;
  kind?: string;
}

async function depth(): Promise<{ pending: number; executing: number } | undefined> {
  const res = await api.queues();
  if (!res.ok || res.body === undefined) return undefined;
  const q = res.body.queues.find((x: QueueInfo) => x.name === QUEUE);
  return q === undefined ? undefined : { pending: q.pending, executing: q.executing };
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}, ${RUNS} runs of ${TASK} on ${QUEUE} at concurrency ${CONCURRENCY}`);
  api.reset();

  const startedAt = Date.now();
  const curve: Array<{ t: number; pending: number; executing: number }> = [];
  let flooding = true;
  let drainedAt: number | undefined;
  let emptyStreak = 0;
  const monitor = (async () => {
    for (;;) {
      const d = await depth();
      const t = Date.now() - startedAt;
      if (d !== undefined) {
        curve.push({ t, ...d });
        if (!flooding && d.pending === 0 && d.executing === 0) {
          emptyStreak += 1;
          drainedAt ??= t;
          if (emptyStreak >= 2) return;
        } else {
          emptyStreak = 0;
          drainedAt = undefined;
        }
      }
      if (t > 60 * 60_000) return;
      await sleep(2000);
    }
  })();

  const sent: Sent[] = new Array(RUNS);
  let done = 0;
  const progress = setInterval(() => {
    log(`  sent ${done}/${RUNS}, depth ${JSON.stringify(curve.at(-1) ?? {})}`);
  }, 15_000);
  await pool(RUNS, CONCURRENCY, async (i) => {
    const at = Date.now() - startedAt;
    const res = await api.trigger(TASK, { n: i }, { label: "trigger" });
    sent[i] = res.ok && res.body !== undefined
      ? { at, ms: res.ms, runId: res.body.runId }
      : { at, ms: res.ms, kind: res.kind ?? `status ${res.status}` };
    done += 1;
  });
  clearInterval(progress);
  const floodMs = Date.now() - startedAt;
  flooding = false;
  const ids = new Set(sent.filter((s) => s.runId !== undefined).map((s) => s.runId!));
  log(`flood done: ${ids.size}/${RUNS} accepted in ${floodMs}ms (${round((ids.size * 1000) / floodMs)}/s)`);
  await monitor;
  const drainMs = drainedAt === undefined ? undefined : drainedAt - floodMs;
  log(drainMs === undefined ? "drain NOT observed within budget" : `drained ${drainMs}ms after the last accept`);

  // Accept curve, by the time each request was sent.
  const buckets = new Map<number, Sent[]>();
  for (const s of sent) {
    const b = Math.floor(s.at / BUCKET_MS);
    (buckets.get(b) ?? buckets.set(b, []).get(b)!).push(s);
  }
  const acceptCurve = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([b, xs]) => {
      const ok = xs.filter((x) => x.runId !== undefined);
      const p = percentiles(xs.map((x) => x.ms));
      // The last bucket ends with the flood, not on the bucket grid.
      const spanMs = Math.min(BUCKET_MS, floodMs - b * BUCKET_MS);
      return { fromS: (b * BUCKET_MS) / 1000, sent: xs.length, accepted: ok.length, perSec: (ok.length * 1000) / spanMs, p50: p.p50, p95: p.p95, p99: p.p99, max: p.max };
    });

  // Harvest every row of the task since the flood began, then match by id.
  const since = new Date(startedAt - 60_000).toISOString();
  const res = await api.runsAll(`task=${TASK}&since=${encodeURIComponent(since)}`, "runs-list-harvest", RUNS + 50_000);
  const rows = res.body?.runs ?? [];
  log(`harvested ${rows.length} rows in ${res.body?.pages ?? "?"} pages, ${round(res.ms)}ms${res.ok ? "" : ` (FAILED: ${res.kind})`}`);
  const byId = new Map<string, IndexRow>();
  for (const r of rows) byId.set(r.runId, r);
  const unreplied = rows.filter((r) => !ids.has(r.runId) && r.createdAt >= startedAt && r.createdAt <= startedAt + floodMs + 5_000);

  const statuses = new Map<string, number>();
  const e2eBuckets = new Map<number, number[]>();
  const all: number[] = [];
  const stuck: string[] = [];
  let missing = 0;
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) {
      missing += 1;
      stuck.push(id);
      continue;
    }
    statuses.set(row.status, (statuses.get(row.status) ?? 0) + 1);
    if (row.status !== "completed") {
      stuck.push(id);
      continue;
    }
    const e2e = (row.finishedAt ?? row.updatedAt) - row.createdAt;
    all.push(e2e);
    const b = Math.floor((row.createdAt - startedAt) / BUCKET_MS);
    (e2eBuckets.get(b) ?? e2eBuckets.set(b, []).get(b)!).push(e2e);
  }
  const e2eCurve = [...e2eBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([b, xs]) => ({ fromS: (b * BUCKET_MS) / 1000, ...percentiles(xs) }));

  // Every run that did not complete is a finding: keep its record.
  const records: unknown[] = [];
  for (const id of stuck.slice(0, 50)) {
    const r = await api.run(id);
    records.push({ id, ok: r.ok, kind: r.kind, run: r.body?.run });
  }
  const queues = await api.queues();

  const summary = {
    task: TASK,
    queue: QUEUE,
    concurrency: CONCURRENCY,
    requested: RUNS,
    accepted: ids.size,
    failedTriggers: RUNS - ids.size,
    floodMs,
    acceptPerSec: (ids.size * 1000) / floodMs,
    acceptLatency: percentiles(sent.map((s) => s.ms)),
    drainMs,
    completedPerSec: drainMs === undefined ? undefined : (ids.size * 1000) / (floodMs + drainMs),
    peakPending: Math.max(0, ...curve.map((c) => c.pending)),
    peakExecuting: Math.max(0, ...curve.map((c) => c.executing)),
    e2e: percentiles(all),
    statuses: Object.fromEntries(statuses),
    missingFromIndex: missing,
    unrepliedRunsCreated: unreplied.length,
    unrepliedStatuses: Object.fromEntries(
      [...unreplied.reduce((m, r) => m.set(r.status, (m.get(r.status) ?? 0) + 1), new Map<string, number>())]
    ),
    errors: errorTally(api),
  };
  h.save("summary.json", summary);
  h.save("accept-curve.json", acceptCurve);
  h.save("e2e-curve.json", e2eCurve);
  h.save("depth-curve.json", curve);
  h.save("stuck.json", { ids: stuck, records, queues: queues.body });

  const report = [
    "## Summary",
    "",
    "```json",
    JSON.stringify(summary, null, 2),
    "```",
    "",
    "## Accepts by send time",
    "",
    table(
      ["from s", "sent", "accepted", "accept/s", "p50 ms", "p95 ms", "p99 ms", "max ms"],
      acceptCurve.map((c) => [c.fromS, c.sent, c.accepted, round(c.perSec), round(c.p50), round(c.p95), round(c.p99), round(c.max)])
    ),
    "",
    "## End-to-end by createdAt",
    "",
    table(
      ["from s", "runs", "p50 ms", "p95 ms", "p99 ms", "max ms"],
      e2eCurve.map((c) => [c.fromS, c.n, round(c.p50), round(c.p95), round(c.p99), round(c.max)])
    ),
    "",
    "## Errors",
    "",
    summary.errors.map((e) => `- ${e.count} x ${e.kind}`).join("\n") || "- none",
  ].join("\n");
  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
