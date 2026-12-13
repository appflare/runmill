/**
 * Scenario B: batch scale.
 *
 *   bun packages/runmill/bench/batches.ts [--members=5000] [--tree=1000]
 *
 * Two shapes, because they stress different objects.
 *
 * Part 1 is fire-and-forget: one `batch.trigger` of five thousand members over
 * the HTTP batch-trigger route. The route takes the whole list and the SDK
 * splits it into append RPCs, so the request returns as soon as the batch is
 * sealed and the creation happens afterwards on the batch object's own alarm.
 * What is being measured is that background creation: members created per
 * second, and whether the rate holds from the first member to the last.
 *
 * Part 2 is `batchTriggerAndWait` from inside a run, a thousand members. The
 * parent parks on the batch and only the batch's notify can wake it, so this
 * measures the one path in the engine where a single object has to fan in
 * results from a thousand others and then wake exactly one run exactly once.
 *
 * Wake-once is checked two ways, because one way is not enough. `notifyAttempts`
 * on the batch is the engine's own count of how many times it delivered the
 * notification. The `wakes` metadata list on the parent is the run's count of
 * how many times its body was entered. They answer different questions, and a
 * disagreement between them is more interesting than either one alone.
 */
import { errorTally, harness } from "./lib/harness";
import { unwrapSuperjson, type BatchProgress, type IndexRow } from "./lib/api";
import { round, sleep, table } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const MEMBERS = Number(arg("members", "5000"));
const TREE = Number(arg("tree", "1000"));
/** "ff", "tree", or "both". Lets one half be re-run without redoing the other. */
const ONLY = arg("only", "both");

const h = harness("batches");
const { api, log } = h;

interface Sample {
  t: number;
  created: number;
  settled: number;
  sealed: boolean;
  done: boolean;
  notifyAttempts: number;
}

/**
 * Poll a batch until it settles, keeping the whole curve. `limit=1` on every
 * read: the detail route returns member index rows alongside progress, and
 * asking for five thousand of them once a second would have the driver
 * generating more index load than the batch does.
 */
async function watch(
  batchId: string,
  budgetMs: number,
  intervalMs = 1000
): Promise<{ samples: Sample[]; progress?: BatchProgress; timedOut: boolean }> {
  const startedAt = Date.now();
  const samples: Sample[] = [];
  let last: BatchProgress | undefined;
  for (;;) {
    const res = await api.batch(batchId, 1);
    if (res.ok && res.body?.progress !== undefined) {
      const p = res.body.progress;
      last = p;
      samples.push({
        t: Date.now() - startedAt,
        created: p.created,
        settled: p.settled,
        sealed: p.sealed,
        done: p.done,
        notifyAttempts: p.notifyAttempts,
      });
      if (p.done) return { samples, progress: p, timedOut: false };
    }
    if (Date.now() - startedAt > budgetMs) return { samples, progress: last, timedOut: true };
    await sleep(intervalMs);
  }
}

/** Highest sustained rate over any one-second-or-longer window of the curve. */
function rateOf(samples: Sample[], field: "created" | "settled"): { peak: number; mean: number } {
  let peak = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const dt = samples[i]!.t - samples[i - 1]!.t;
    if (dt <= 0) continue;
    const d = samples[i]![field] - samples[i - 1]![field];
    peak = Math.max(peak, (d * 1000) / dt);
  }
  const first = samples[0];
  const last = samples.at(-1);
  const mean =
    first === undefined || last === undefined || last.t === first.t
      ? 0
      : ((last[field] - first[field]) * 1000) / (last.t - first.t);
  return { peak, mean };
}

async function fireAndForget(): Promise<Record<string, unknown>> {
  log(`part 1: batch.trigger with ${MEMBERS} members`);
  const payloads = Array.from({ length: MEMBERS }, (_, i) => ({ i, group: "ff" }));

  const startedAt = Date.now();
  const res = await api.batchTrigger("bench-child", payloads, 180_000);
  const acceptMs = Date.now() - startedAt;
  if (!res.ok || res.body === undefined) {
    log(`  batch-trigger failed after ${acceptMs}ms: ${res.kind}`);
    return { failed: res.kind, acceptMs };
  }
  const { batchId, total } = res.body;
  log(`  sealed batch ${batchId} total=${total} in ${acceptMs}ms (request returned, creation continues)`);

  const watched = await watch(batchId, 30 * 60_000, 1000);
  const p = watched.progress;
  const created = rateOf(watched.samples, "created");
  const settled = rateOf(watched.samples, "settled");

  // Time from the seal to the last member being created, which is the number
  // the docs page calls creation drain.
  const creationDone = watched.samples.find((s) => s.created >= total);
  const settleDone = watched.samples.find((s) => s.done);

  log(
    `  created ${p?.created}/${total} settled ${p?.settled} ` +
      `create mean ${round(created.mean)}/s peak ${round(created.peak)}/s ` +
      `settle mean ${round(settled.mean)}/s`
  );

  h.save("ff-curve.json", watched.samples);
  return {
    batchId,
    total,
    acceptMs,
    creationDrainMs: creationDone?.t,
    settleMs: settleDone?.t,
    createPerSecMean: created.mean,
    createPerSecPeak: created.peak,
    settlePerSecMean: settled.mean,
    settlePerSecPeak: settled.peak,
    timedOut: watched.timedOut,
    final: p,
  };
}

async function tree(): Promise<Record<string, unknown>> {
  log(`part 2: batchTriggerAndWait tree with ${TREE} members, started from inside a run`);
  const res = await api.call<{ runId: string }>(
    "POST",
    `${h.origin}/bench/tree?size=${TREE}&group=tree`,
    { label: "tree-start", timeoutMs: 60_000 }
  );
  if (!res.ok || res.body === undefined) {
    log(`  tree start failed: ${res.kind}`);
    return { failed: res.kind };
  }
  const parentRunId = res.body.runId;
  log(`  parent run ${parentRunId}`);

  /*
   * Find the batch through the environment's batch directory, keyed on the
   * parent run id.
   *
   * The parent's own `metadata.batchId` is not usable for this. It is set
   * after the await returns, so by the time it exists the batch has already
   * settled and the creation curve this scenario is trying to record is over.
   * The directory row is registered when the batch is created, which is early
   * enough to watch, and it carries `parentRunId` precisely so a caller can
   * find a tree's batch without being the run that made it.
   */
  let batchId: string | undefined;
  const findStart = Date.now();
  while (batchId === undefined && Date.now() - findStart < 120_000) {
    const dir = await api.get<{ batches: Array<{ batchId: string; parentRunId?: string }> }>(
      "/batches?limit=20",
      { label: "tree-find-batch", timeoutMs: 30_000 }
    );
    if (dir.ok && dir.body !== undefined) {
      batchId = dir.body.batches.find((b) => b.parentRunId === parentRunId)?.batchId;
    }
    if (batchId === undefined) await sleep(500);
  }
  if (batchId === undefined) {
    log("  never learned the tree's batch id");
    return { parentRunId, failed: "no batch id" };
  }
  log(`  tree batch ${batchId}`);

  const watched = await watch(batchId, 30 * 60_000, 1000);
  const p = watched.progress;
  const created = rateOf(watched.samples, "created");
  const settled = rateOf(watched.samples, "settled");

  // Wait for the parent to actually come back, which is a separate event from
  // the batch reporting done.
  let parent = await api.run(parentRunId);
  const waitStart = Date.now();
  while (
    parent.ok &&
    parent.body !== undefined &&
    !["completed", "failed", "canceled"].includes(parent.body.run.status) &&
    Date.now() - waitStart < 300_000
  ) {
    await sleep(1000);
    parent = await api.run(parentRunId);
  }

  const snap = parent.ok ? parent.body?.run : undefined;
  const meta = snap?.metadata ?? {};
  const wakes = parseWakes(meta.wakes);
  const wokeAt = Number(unwrapSuperjson(meta.wokeAt)) || undefined;

  // Settle-to-wake: the gap between the last child finishing and the parent's
  // body resuming. Both timestamps come from the Worker, never from the
  // driver's clock.
  const outcomes = await api.batch(batchId, 1000);
  let lastChildFinishedAt: number | undefined;
  const memberRows: IndexRow[] = outcomes.ok ? (outcomes.body?.runs ?? []) : [];
  for (const row of memberRows) {
    const end = row.finishedAt ?? row.updatedAt;
    if (lastChildFinishedAt === undefined || end > lastChildFinishedAt) lastChildFinishedAt = end;
  }

  log(
    `  parent ${snap?.status} wakes=${wakes.length} notifyAttempts=${p?.notifyAttempts} ` +
      `settle->wake ${wokeAt && lastChildFinishedAt ? wokeAt - lastChildFinishedAt : "n/a"}ms`
  );

  h.save("tree-curve.json", watched.samples);
  h.save("tree-parent.json", snap ?? { missing: true });

  return {
    parentRunId,
    batchId,
    size: TREE,
    parentStatus: snap?.status,
    wakeCount: wakes.length,
    wakeTimestamps: wakes,
    notifyAttempts: p?.notifyAttempts,
    notified: p?.notified,
    awaitedMs: Number(unwrapSuperjson(meta.awaitedMs)) || undefined,
    settleToWakeMs: wokeAt !== undefined && lastChildFinishedAt !== undefined ? wokeAt - lastChildFinishedAt : undefined,
    lastChildFinishedAt,
    wokeAt,
    memberRowsSeen: memberRows.length,
    creationDrainMs: watched.samples.find((s) => s.created >= TREE)?.t,
    settleMs: watched.samples.find((s) => s.done)?.t,
    createPerSecMean: created.mean,
    createPerSecPeak: created.peak,
    settlePerSecMean: settled.mean,
    settlePerSecPeak: settled.peak,
    final: p,
  };
}

/**
 * `metadata.append` values arrive SuperJSON-encoded as an array of strings.
 * A single `metadata.set` of the same key would decode to a bare string, so
 * both shapes are accepted rather than assuming the list form exists.
 */
function parseWakes(raw: string | undefined): number[] {
  const decoded = unwrapSuperjson(raw);
  const list = Array.isArray(decoded) ? decoded : decoded === undefined ? [] : [decoded];
  return list.map((v) => Number(v)).filter((n) => Number.isFinite(n));
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}`);
  const ff = ONLY === "tree" ? { skipped: true } : await fireAndForget();
  if (ONLY === "both") await sleep(15_000);
  const t = ONLY === "ff" ? { skipped: true } : await tree();

  // The detail poll ran continuously against a live batch for the whole
  // campaign, which makes it the read-plane sample for this shape.
  const readLatency = {
    batchDetail: api.stats("batch-get"),
    runGet: api.stats("run-get"),
    batchTrigger: api.stats("batch-trigger"),
  };
  const results = {
    members: MEMBERS,
    treeSize: TREE,
    fireAndForget: ff,
    tree: t,
    readLatency,
    errors: errorTally(api),
  };
  h.save("results.json", results);

  const report = [
    "## Batch scale",
    "",
    table(
      ["shape", "members", "accept ms", "creation drain s", "create/s mean", "create/s peak", "settle/s mean", "full settle s"],
      [
        [
          "batch.trigger (fire and forget)",
          MEMBERS,
          String(ff.acceptMs ?? "n/a"),
          ff.creationDrainMs ? round((ff.creationDrainMs as number) / 1000, 1) : "n/a",
          round((ff.createPerSecMean as number) ?? 0),
          round((ff.createPerSecPeak as number) ?? 0),
          round((ff.settlePerSecMean as number) ?? 0),
          ff.settleMs ? round((ff.settleMs as number) / 1000, 1) : "n/a",
        ],
        [
          "batchTriggerAndWait (in run)",
          TREE,
          "n/a",
          t.creationDrainMs ? round((t.creationDrainMs as number) / 1000, 1) : "n/a",
          round((t.createPerSecMean as number) ?? 0),
          round((t.createPerSecPeak as number) ?? 0),
          round((t.settlePerSecMean as number) ?? 0),
          t.settleMs ? round((t.settleMs as number) / 1000, 1) : "n/a",
        ],
      ]
    ),
    "",
    "## Wake once",
    "",
    table(
      ["parent status", "body entries (wakes)", "notifyAttempts", "notified", "settle to wake ms", "awaited ms"],
      [
        [
          String(t.parentStatus ?? "n/a"),
          String(t.wakeCount ?? "n/a"),
          String(t.notifyAttempts ?? "n/a"),
          String(t.notified ?? "n/a"),
          String(t.settleToWakeMs ?? "n/a"),
          String(t.awaitedMs ?? "n/a"),
        ],
      ]
    ),
    "",
    "## Read latency during the campaign",
    "",
    table(
      ["call", "n", "p50 ms", "p95 ms", "p99 ms", "max ms"],
      Object.entries(readLatency)
        .filter(([, p]) => p !== undefined)
        .map(([name, p]) => [name, p!.n, round(p!.p50), round(p!.p95), round(p!.p99), round(p!.max)])
    ),
    "",
    "## Errors",
    "",
    errorTally(api).map((e) => `- ${e.count} x ${e.kind}`).join("\n") || "- none",
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
