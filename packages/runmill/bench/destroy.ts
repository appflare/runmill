/**
 * Empty the bench environment's storage and prove it is empty.
 *
 *   bun packages/runmill/bench/destroy.ts [--since=90d]
 *
 * The Worker stays deployed: this deletes the data it holds, not the Worker
 * itself. Deleting the Worker is `wrangler delete --name runmill-bench`, and
 * it is deliberately not done here, because a script that can delete a
 * deployment is a script that will eventually delete the wrong one.
 *
 * The destroy is asynchronous: the route writes down the work and answers with
 * a handle in milliseconds, and the walk runs on its own object at its own
 * pace. So this driver starts it, follows the status route until it settles,
 * and prints the curve on the way, which is the only honest way to report the
 * wall clock of a job nobody is holding a request open for.
 *
 * The result is confirmed rather than trusted. The walk's own counts are a
 * claim; the check afterwards is a fresh read of the runs list, the batch
 * directory, the bulk directory, the waitpoint directory, and every queue's
 * depth.
 */
import { errorTally, harness } from "./lib/harness";
import { round, sleep } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const SINCE = arg("since", "90d");
/** How often the status route is read while the walk runs. */
const POLL_MS = Number(arg("poll", "5000"));
/** How long this driver watches before it stops watching and says so. */
const MAX_WAIT_MS = Number(arg("wait", "3600000"));

const h = harness("destroy");
const { api, log } = h;

/**
 * What the environment holds, read fresh. The runs list covers the same window
 * the destroy walks: a wider one would count runs the destroy was never asked
 * to touch, and reads an index object per bucket shard in it.
 */
async function census(label: string): Promise<Record<string, number>> {
  const [runs, batches, actions, waitpoints, queues] = await Promise.all([
    api.runsAll(`since=${SINCE}`, "census-runs"),
    api.get<{ batches: unknown[] }>("/batches?limit=500", { label: "census-batches", timeoutMs: 60_000 }),
    api.get<{ actions: unknown[] }>("/bulk?limit=500", { label: "census-bulk", timeoutMs: 60_000 }),
    api.waitpoints(2000),
    api.queues(),
  ]);
  const depth = (queues.body?.queues ?? []).reduce((a, q) => a + q.pending + q.executing + q.parked, 0);
  const out = {
    runs: runs.body?.runs.length ?? -1,
    batches: batches.body?.batches.length ?? -1,
    bulkActions: actions.body?.actions.length ?? -1,
    waitpoints: waitpoints.body?.waitpoints.length ?? -1,
    queueDepth: depth,
  };
  log(`${label}: ${JSON.stringify(out)}`);
  return out;
}

async function main(): Promise<void> {
  log(`origin ${h.originLabel}`);

  const env = await api.get<{ name: string; isProduction: boolean }>("/environment", { label: "env" });
  if (!env.ok || env.body === undefined) throw new Error(`cannot read environment: ${env.kind}`);
  const name = env.body.name;
  log(`environment "${name}" (isProduction=${env.body.isProduction})`);

  const before = await census("before");

  log(`destroying "${name}" with since=${SINCE}`);
  const startedAt = Date.now();
  const res = await api.destroy(name, SINCE);
  const acceptedMs = Date.now() - startedAt;
  if (!res.ok || res.body === undefined) {
    log(`destroy was not accepted after ${round(acceptedMs)}ms: ${res.kind}`);
    h.save("results.json", { before, failed: res.kind, ms: acceptedMs, errors: errorTally(api) });
    process.exit(1);
  }
  log(
    `accepted in ${round(acceptedMs)}ms: ${res.body.destroyId} ` +
      `(started=${res.body.started})`
  );

  // The curve, sampled while the walk runs. Each sample is one cheap read of
  // the status route, which is deliberately not part of the work.
  const curve: Array<{ atMs: number; phase: string; ticks: number; runs: number }> = [];
  let final = undefined as undefined | Awaited<ReturnType<typeof api.destroyStatus>>["body"];
  for (;;) {
    await sleep(POLL_MS);
    const status = await api.destroyStatus(name);
    if (!status.ok || status.body === undefined) {
      log(`status read failed: ${status.kind}`);
      continue;
    }
    const d = status.body.destroy;
    const atMs = Date.now() - startedAt;
    curve.push({ atMs, phase: d.phase, ticks: d.ticks, runs: d.destroyed.runs ?? 0 });
    log(
      `${round(atMs / 1000)}s phase=${d.phase} ticks=${d.ticks} ` +
        `matched=${d.matched} destroyed=${JSON.stringify(d.destroyed)}`
    );
    if (d.status !== "running") {
      final = status.body;
      break;
    }
    if (atMs > MAX_WAIT_MS) {
      log(`giving up watching after ${round(atMs / 1000)}s; the walk keeps going`);
      final = status.body;
      break;
    }
  }
  const ms = Date.now() - startedAt;
  const walk = final!.destroy;

  // Directory rows settle a moment after the walk reports done.
  await sleep(5000);
  const after = await census("after");

  const leftovers = Object.entries(after).filter(([, v]) => v > 0);
  const results = {
    environment: name,
    since: SINCE,
    acceptedMs,
    destroyMs: ms,
    destroyId: walk.destroyId,
    status: walk.status,
    ticks: walk.ticks,
    matched: walk.matched,
    summary: walk.destroyed,
    curve,
    before,
    after,
    emptied: leftovers.length === 0,
    leftovers: Object.fromEntries(leftovers),
    errors: errorTally(api),
  };
  h.save("results.json", results);

  const report = [
    "## Environment destroy",
    "",
    `Environment: ${name}`,
    `Handle returned in: ${round(acceptedMs)}ms`,
    `Walk: ${walk.status} after ${round(ms / 1000)}s and ${walk.ticks} ticks`,
    `Matched: ${walk.matched}`,
    `Summary: ${JSON.stringify(walk.destroyed)}`,
    `Before: ${JSON.stringify(before)}`,
    `After: ${JSON.stringify(after)}`,
    "",
    leftovers.length === 0
      ? "Storage is empty."
      : `Still present: ${leftovers.map(([k, v]) => `${k}=${v}`).join(", ")}`,
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
