/**
 * Scenario E: soak.
 *
 *   bun packages/runmill/bench/soak.ts [--minutes=20] [--rate=2]
 *
 * Twenty minutes of mixed low-rate load with the invariants polled the whole
 * way through. The flood scenarios ask what breaks at the ceiling; this one
 * asks what drifts when nothing is near the ceiling, which is a different
 * failure and the one a production deployment actually meets.
 *
 * The load is deliberately mixed and deliberately small. A single task type at
 * a steady rate would exercise one path repeatedly; what this wants is several
 * paths interleaved, so that a schedule tick, a waitpoint completion, a spill
 * to R2, and ordinary triggers are all in flight at once and can interfere
 * with each other if they are going to.
 *
 * Load is generated open-loop: each unit is launched on a clock and never
 * awaited. A closed loop would throttle itself the moment the system slowed
 * down, which would mean the soak stops applying pressure exactly when
 * pressure would show something.
 */
import { errorTally, harness } from "./lib/harness";
import type { QueueInfo } from "./lib/api";
import { openLoop, round, sleep, table } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const MINUTES = Number(arg("minutes", "20"));
const RATE = Number(arg("rate", "2"));
// Comfortably past the 128 KiB default spill threshold, so the value is
// certain to go to R2 rather than sitting near the boundary.
const BIG = "s".repeat(200_000);

const h = harness("soak");
const { api, log } = h;

interface Probe {
  t: number;
  queues: Array<{ name: string; pending: number; executing: number; parked: number }>;
  waitpointsOutstanding: number;
  scheduleNextTick?: number;
  scheduleLateMs?: number;
  runsListMs?: number;
  healthMs?: number;
  bootIds: number;
}

const probes: Probe[] = [];
const bootIds = new Set<string>();
const anomalies: string[] = [];
const spillRuns: string[] = [];
const tokenRuns: string[] = [];

async function loadUnit(i: number): Promise<void> {
  const pick = i % 10;
  if (pick === 7) {
    // One in ten parks on a token, so the soak always has waitpoints to
    // complete a minute or two later.
    const res = await api.trigger("bench-token", { label: `soak-${i}` }, { label: "soak-trigger" });
    if (res.ok && res.body !== undefined) tokenRuns.push(res.body.runId);
    return;
  }
  if (pick === 3) {
    // One in ten crosses the spill threshold in both directions.
    const res = await api.trigger("bench-spill", { blob: BIG }, { label: "soak-spill" });
    if (res.ok && res.body !== undefined) spillRuns.push(res.body.runId);
    return;
  }
  await api.trigger("bench-soak", { n: i }, { label: "soak-trigger" });
}

/** Complete any outstanding token this soak created, oldest first. */
async function completeSomeTokens(): Promise<number> {
  const res = await api.waitpoints(200);
  if (!res.ok || res.body === undefined) return 0;
  const outstanding = res.body.waitpoints.filter((w) => w.state === "outstanding");
  let completed = 0;
  for (const w of outstanding.slice(0, 5)) {
    const done = await api.completeToken(w.tokenId, { ok: true });
    if (done.ok) completed += 1;
  }
  return completed;
}

async function probeLoop(deadline: number, startedAt: number): Promise<void> {
  while (Date.now() < deadline) {
    const [q, wp, sc, health] = await Promise.all([
      api.queues(),
      api.waitpoints(200),
      api.schedules(),
      api.health(),
    ]);
    const runsRes = await api.runs("since=1h&limit=200", "soak-runs-list");

    if (health.ok && health.body !== undefined) bootIds.add(health.body.bootId);

    const sched = sc.ok ? sc.body?.schedules.find((s) => s.id === "bench-tick") : undefined;
    const lateMs =
      sched?.nextTick === undefined ? undefined : Math.max(0, Date.now() - sched.nextTick);

    const probe: Probe = {
      t: Date.now() - startedAt,
      queues: (q.ok ? (q.body?.queues ?? []) : []).map((x: QueueInfo) => ({
        name: x.name,
        pending: x.pending,
        executing: x.executing,
        parked: x.parked,
      })),
      waitpointsOutstanding: wp.ok
        ? (wp.body?.waitpoints.filter((w) => w.state === "outstanding").length ?? 0)
        : 0,
      scheduleNextTick: sched?.nextTick,
      scheduleLateMs: lateMs,
      runsListMs: runsRes.ok ? round(runsRes.ms) : undefined,
      healthMs: health.ok ? round(health.ms) : undefined,
      bootIds: bootIds.size,
    };
    probes.push(probe);

    // A schedule more than two minutes past due on a one minute cadence is a
    // tick that did not happen, not jitter.
    if (lateMs !== undefined && lateMs > 120_000) {
      anomalies.push(`t+${round(probe.t / 1000)}s: bench-tick is ${round(lateMs / 1000)}s past due`);
    }
    const backedUp = probe.queues.find((x) => x.pending > 500);
    if (backedUp !== undefined) {
      anomalies.push(`t+${round(probe.t / 1000)}s: ${backedUp.name} pending=${backedUp.pending}`);
    }

    await sleep(15_000);
  }
}

async function tokenLoop(deadline: number): Promise<number> {
  let total = 0;
  // Give the first tokens time to exist before trying to complete anything.
  await sleep(60_000);
  while (Date.now() < deadline) {
    total += await completeSomeTokens();
    await sleep(45_000);
  }
  return total;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + MINUTES * 60_000;
  log(`origin ${h.originLabel}, soaking ${MINUTES} minutes at ${RATE}/s mixed`);

  const scheduleBefore = await api.schedules();
  log(`  schedules: ${JSON.stringify(scheduleBefore.body?.schedules ?? [])}`);

  const [launched, , completedTokens] = await Promise.all([
    openLoop(RATE, MINUTES * 60_000, loadUnit),
    probeLoop(deadline, startedAt),
    tokenLoop(deadline),
  ]);

  log(`launched ${launched} units, completed ${completedTokens} waitpoints`);

  // Let the tail finish before reporting, so the last probe is not mistaken
  // for a stall that was only the soak stopping mid-flight.
  await sleep(30_000);

  // Confirm the spill path actually round-tripped rather than merely being
  // configured. Reading the output back proves the reference resolved.
  let spillOk = 0;
  let spillBad = 0;
  for (const runId of spillRuns.slice(0, 10)) {
    const res = await api.run(runId);
    if (res.ok && res.body?.run.status === "completed") {
      const out = res.body.run.output ?? "";
      if (out.includes("__runmillR2__")) {
        spillBad += 1;
        anomalies.push(`${runId}: output came back as an unresolved R2 reference`);
      } else if (out.length > 100_000) spillOk += 1;
      else {
        spillBad += 1;
        anomalies.push(`${runId}: output is only ${out.length} bytes, expected the echoed blob`);
      }
    } else if (res.ok) {
      anomalies.push(`${runId}: spill run status ${res.body?.run.status}`);
      spillBad += 1;
    }
  }

  const alerts = await api.alertActivity(200);
  const activity = alerts.ok ? (alerts.body?.activity ?? []) : [];

  const finalQueues = await api.queues();
  const results = {
    minutes: MINUTES,
    rate: RATE,
    launched,
    completedTokens,
    distinctIsolates: bootIds.size,
    spillRunsChecked: spillRuns.length,
    spillOk,
    spillBad,
    anomalies,
    alertActivityRows: activity.length,
    alertActivity: activity.slice(0, 30),
    finalQueues: finalQueues.body?.queues,
    probes,
    latency: {
      runsList: api.stats("soak-runs-list"),
      trigger: api.stats("soak-trigger"),
      spillTrigger: api.stats("soak-spill"),
      health: api.stats("health"),
      queues: api.stats("queues"),
    },
    errors: errorTally(api),
  };
  h.save("results.json", results);

  const lat = results.latency;
  const report = [
    "## Soak",
    "",
    `${MINUTES} minutes at ${RATE}/s mixed, ${launched} units launched, ${completedTokens} waitpoints completed, ${bootIds.size} distinct isolates seen.`,
    "",
    table(
      ["call", "n", "p50 ms", "p95 ms", "p99 ms", "max ms"],
      Object.entries(lat)
        .filter(([, p]) => p !== undefined)
        .map(([name, p]) => [name, p!.n, round(p!.p50), round(p!.p95), round(p!.p99), round(p!.max)])
    ),
    "",
    `Spill round trips verified: ${spillOk} ok, ${spillBad} bad, of ${spillRuns.length} spill runs created.`,
    `Alert activity rows: ${activity.length}.`,
    "",
    "## Anomalies",
    "",
    anomalies.length === 0 ? "- none" : anomalies.map((a) => `- ${a}`).join("\n"),
    "",
    "## Errors",
    "",
    errorTally(api).map((e) => `- ${e.count} x ${e.kind}`).join("\n") || "- none",
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
