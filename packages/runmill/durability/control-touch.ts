/**
 * Control experiment 2: what actually restarts work after a kill?
 *
 * The first control established that local `wrangler dev` persists a Durable
 * Object alarm to disk but never re-schedules it when the process restarts. So
 * under this harness nothing wakes an object by itself, and the only recovery
 * path left is the engine's own re-drive when something touches the object.
 * That is exactly the mechanism campaign A was asked to prove, so it gets a
 * dedicated experiment with one variable at a time.
 *
 * Three subjects, each killed mid-flight and then observed twice: once for a
 * window in which nothing touches it, and again while the driver reads it.
 *
 * - `sleep`: a run parked on `wait.for`. Its wake is an alarm on the run.
 * - `running`: a run killed mid-attempt, holding an execution lease. Its
 *   recovery is the lease watchdog, also an alarm.
 * - `batch`: a batchTriggerAndWait parent whose children were still settling.
 *
 * The untouched window is deliberately longer than the 60 second lease
 * timeout, so "it did not recover" cannot be confused with "it had not had
 * time to".
 *
 *   bun packages/runmill/durability/control-touch.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { Api } from "./lib/api";
import { APP, SCRATCH, WRANGLER } from "./lib/paths";
import { killAndWait, startDev, type DevServer } from "./lib/proc";

const DIR = `${SCRATCH}/touch-control`;
const PORT = 8881;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

interface Subject {
  name: string;
  runId: string;
  statusAtKill?: string;
}

async function statusOf(api: Api, runId: string): Promise<string> {
  const res = await api.run(runId);
  if (!res.ok) return res.status === 404 ? "absent" : `error:${res.error}`;
  return res.body.run.status;
}

/** Status from the index only. Reading the index does not touch the run's own object. */
async function indexStatus(api: Api, runId: string): Promise<string> {
  const res = await api.allRuns("since=24h");
  if (!res.ok) throw new Error(`the run index could not be listed: ${res.error}`);
  return res.body.runs.find((r) => r.runId === runId)?.status ?? "absent";
}

async function main(): Promise<void> {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(`${DIR}/state`, { recursive: true });
  const api = new Api(PORT);

  let server: DevServer = await startDev({
    cwd: APP,
    wrangler: WRANGLER,
    port: PORT,
    inspectorPort: PORT + 1000,
    persistTo: `${DIR}/state`,
    logPath: `${DIR}/w.log`,
  });
  log(`started pid=${server.pid}`);

  const subjects: Subject[] = [];

  // Subject 1: parked on a 45s sleep, so it is definitely still parked at kill.
  const sleeper = await api.trigger("dur-sleep", { duration: "45s", n: 1 });
  if (sleeper.ok) subjects.push({ name: "sleep", runId: sleeper.body.runId });

  // Subject 2: mid-attempt when the kill lands. dur-steps holds each step for
  // 2s, so a kill 3s in lands inside the run.
  const stepping = await api.trigger("dur-steps", { n: 1, delayMs: 2000 });
  if (stepping.ok) subjects.push({ name: "running", runId: stepping.body.runId });

  // Subject 3: a parent waiting on children that are slow enough to still be
  // settling when the kill lands.
  const parent = await api.trigger("dur-batch-parent", {
    size: 120,
    group: "touch",
    childDelayMs: 1500,
  });
  if (parent.ok) subjects.push({ name: "batch-parent", runId: parent.body.runId });

  await sleep(3500);
  for (const s of subjects) s.statusAtKill = await statusOf(api, s.runId);
  log(`status at kill: ${JSON.stringify(subjects)}`);

  log(`SIGKILL pid=${server.pid}`);
  await killAndWait(server);

  server = await startDev(
    {
      cwd: APP,
      wrangler: WRANGLER,
      port: PORT,
      inspectorPort: PORT + 1000,
      persistTo: `${DIR}/state`,
      logPath: `${DIR}/w.log`,
    },
    server.bootId
  );
  const restartedAt = Date.now();
  log(`restarted pid=${server.pid}`);

  // Four escalating nudges, each given its own window, so the report can say
  // which one recovers a subject rather than only that something did.
  const settledAt: Record<string, string> = {};
  const timeline: Record<string, string[]> = {};
  for (const s of subjects) timeline[s.name] = [];

  const record = async (stage: string): Promise<boolean> => {
    let allDone = true;
    for (const s of subjects) {
      if (settledAt[s.name] !== undefined) continue;
      // Read the index during the untouched stage, the object otherwise.
      const status =
        stage === "untouched" ? await indexStatus(api, s.runId) : await statusOf(api, s.runId);
      timeline[s.name]!.push(`${stage}@${Math.round((Date.now() - restartedAt) / 1000)}s=${status}`);
      if (status === "completed" || status === "failed" || status === "canceled") {
        settledAt[s.name] = stage;
        log(`${s.name}: reached "${status}" during stage "${stage}"`);
      } else {
        allDone = false;
      }
    }
    return allDone;
  };

  // Stage 1: nothing touches anything. Only the index is read, and the index
  // lives on its own objects, so this cannot be mistaken for a nudge.
  const UNTOUCHED_MS = 90_000; // Comfortably past the 60s lease timeout.
  log(`stage 1 "untouched": ${UNTOUCHED_MS / 1000}s reading only the index`);
  const stage1End = Date.now() + UNTOUCHED_MS;
  while (Date.now() < stage1End) {
    await record("untouched");
    await sleep(15_000);
  }

  // Stage 2: read each run's own object. This is GET /api/runs/:id, the call
  // a dashboard makes, and the most obvious candidate for a re-drive on touch.
  log(`stage 2 "read-run": touching each run's own object for 45s`);
  const stage2End = Date.now() + 45_000;
  while (Date.now() < stage2End) {
    if (await record("read-run")) break;
    await sleep(5000);
  }

  // Stage 3: read the queues. `stats()` contacts every queue shard object,
  // which is where a stale-lease sweep would live if it is not on the run.
  log(`stage 3 "queue-stats": calling GET /api/queues for 45s`);
  const stage3End = Date.now() + 45_000;
  while (Date.now() < stage3End) {
    await api.queues();
    if (await record("queue-stats")) break;
    await sleep(5000);
  }

  // Stage 4: send new work to the same queues. An enqueue is the one call that
  // certainly reaches the shard and certainly re-arms its alarm, so if
  // anything short of a redeploy recovers these runs, it is this.
  log(`stage 4 "new-work": enqueueing fresh runs on the same queues for 90s`);
  const stage4End = Date.now() + 90_000;
  let n = 0;
  while (Date.now() < stage4End) {
    await api.trigger("dur-quick", { n: n++ });
    await api.trigger("dur-steps", { n: n++, delayMs: 50 });
    if (await record("new-work")) break;
    await sleep(5000);
  }

  log(`=== verdicts ===`);
  for (const s of subjects) {
    const final = await statusOf(api, s.runId);
    log(
      `${s.name}: atKill="${s.statusAtKill}" final="${final}" ${
        settledAt[s.name] !== undefined
          ? `RECOVERED during stage "${settledAt[s.name]}"`
          : "NEVER RECOVERED through any stage"
      }`
    );
    log(`  timeline: ${timeline[s.name]!.join(" ")}`);
  }

  const queues = await api.queues();
  if (queues.ok) log(`queues: ${JSON.stringify(queues.body.queues)}`);

  await killAndWait(server).catch(() => undefined);
  log("done");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
