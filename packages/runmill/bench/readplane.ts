/**
 * Scenario D: the read plane while something else is hammering the write
 * plane.
 *
 *   bun packages/runmill/bench/readplane.ts [--seconds=600] [--batch=batch_x] [--bulk=bulk_x]
 *
 * Run this next to a campaign, not on its own. On a quiet environment every
 * read is fast and the numbers mean nothing; the question is what an operator
 * with the dashboard open sees while the system is busy, and whether any read
 * path fails rather than merely slows.
 *
 * The reads are the ones the dashboard actually issues, at roughly the rate it
 * issues them, and each is timed separately. Mixing them into one percentile
 * would hide the fact that they have very different costs: a runs list fans
 * out across index shards for the whole window, metrics reads a different
 * plane entirely, and a batch or bulk detail poll is a single object.
 */
import { errorTally, harness } from "./lib/harness";
import { round, sleep, table } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const SECONDS = Number(arg("seconds", "600"));
const BATCH_ID = arg("batch", "");
const BULK_ID = arg("bulk", "");

const h = harness("readplane");
const { api, log } = h;

/**
 * One reader per endpoint, each on its own cadence. Separate loops rather than
 * one round-robin: a round-robin would let the slowest endpoint set the
 * sampling rate of every other one, so a stall in the runs list would silently
 * thin out the metrics sample exactly when metrics mattered most.
 */
async function reader(
  label: string,
  intervalMs: number,
  deadline: number,
  work: () => Promise<{ ok: boolean; kind?: string; note?: string }>
): Promise<{ label: string; calls: number; failures: number }> {
  let calls = 0;
  let failures = 0;
  while (Date.now() < deadline) {
    const res = await work();
    calls += 1;
    if (!res.ok) {
      failures += 1;
      if (failures <= 5) log(`  ${label} failed: ${res.kind}`);
    }
    await sleep(intervalMs);
  }
  return { label, calls, failures };
}

async function main(): Promise<void> {
  const deadline = Date.now() + SECONDS * 1000;
  log(`origin ${h.originLabel}, reading for ${SECONDS}s${BATCH_ID ? `, batch ${BATCH_ID}` : ""}${BULK_ID ? `, bulk ${BULK_ID}` : ""}`);

  let widestRows = 0;

  const jobs = [
    // The dashboard's default view.
    reader("runs-list-24h", 2000, deadline, async () => {
      const res = await api.runs("since=24h&limit=100", "runs-list-24h");
      return { ok: res.ok, kind: res.kind };
    }),
    // A wide window at the list's largest page, which is where index fan-out
    // shows up.
    reader("runs-list-wide", 5000, deadline, async () => {
      const res = await api.runs("since=24h&limit=1000", "runs-list-wide");
      if (res.ok && res.body !== undefined) widestRows = Math.max(widestRows, res.body.runs.length);
      return { ok: res.ok, kind: res.kind };
    }),
    // A filtered listing, the shape a task-scoped view uses.
    reader("runs-list-task", 3000, deadline, async () => {
      const res = await api.runs("task=bench-noop&status=completed&since=6h&limit=200", "runs-list-task");
      return { ok: res.ok, kind: res.kind };
    }),
    reader("metrics-runs", 5000, deadline, async () => {
      const res = await api.metricsRuns("6h");
      return { ok: res.ok, kind: res.kind };
    }),
    reader("metrics-queues", 5000, deadline, async () => {
      const res = await api.metricsQueues("6h");
      return { ok: res.ok, kind: res.kind };
    }),
    reader("queues", 2000, deadline, async () => {
      const res = await api.queues();
      return { ok: res.ok, kind: res.kind };
    }),
  ];

  if (BATCH_ID.length > 0) {
    jobs.push(
      reader("batch-detail", 2000, deadline, async () => {
        const res = await api.batch(BATCH_ID, 100);
        return { ok: res.ok, kind: res.kind };
      })
    );
  }
  if (BULK_ID.length > 0) {
    jobs.push(
      reader("bulk-detail", 2000, deadline, async () => {
        const res = await api.bulkGet(BULK_ID, 100);
        return { ok: res.ok, kind: res.kind };
      })
    );
  }

  const summaries = await Promise.all(jobs);

  const rows = summaries.map((s) => {
    const p = api.stats(s.label);
    return [
      s.label,
      s.calls,
      s.failures,
      p ? round(p.p50) : "n/a",
      p ? round(p.p95) : "n/a",
      p ? round(p.p99) : "n/a",
      p ? round(p.max) : "n/a",
    ];
  });

  const results = {
    seconds: SECONDS,
    widestRowsSeen: widestRows,
    endpoints: summaries.map((s) => ({ ...s, stats: api.stats(s.label) })),
    errors: errorTally(api),
  };
  h.save("results.json", results);

  const report = [
    "## Read plane under load",
    "",
    table(["endpoint", "calls", "failures", "p50 ms", "p95 ms", "p99 ms", "max ms"], rows),
    "",
    `Widest runs list observed: ${widestRows} rows`,
    "",
    "## Errors",
    "",
    errorTally(api).map((e) => `- ${e.count} x ${e.kind}`).join("\n") || "- none",
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
