/**
 * Reproduction and mechanism probe for the stuck batch campaign A found.
 *
 * The batch is sealed, all 800 members were created, and 788 settled. The
 * other 12 member runs have each reached a terminal state on disk, and the
 * batch still records them as `created`. So the work is done and the batch
 * does not know it: `done=false`, `notified=false`, forever.
 *
 * This probe restarts the engine on that same state directory and asks two
 * questions in order.
 *
 * 1. Does reading the batch fix it? `GET /api/batches/:id` re-arms the batch
 *    alarm only when `#repairBatchCounters` finds drift, and counters
 *    recomputed from member rows that still say `created` are self-consistent,
 *    so the prediction is no.
 * 2. Does reading the member runs fix it? `getState()` re-drives a run's duty
 *    list, and `notify` is the duty that tells the batch a member settled. If
 *    that closes the batch, the lost work is one duty per member and the
 *    engine has no way to notice it on its own.
 *
 *   bun packages/runmill/durability/probe-stuck-batch.ts <batchId> [stateDir]
 */
import { Database } from "bun:sqlite";
import { Api } from "./lib/api";
import { APP, SCRATCH, WRANGLER } from "./lib/paths";
import { killAndWait, startDev } from "./lib/proc";
import { objectFiles, readObject } from "./lib/state";

const BATCH = process.argv[2] ?? "batch_01m1akn52bfkztakx4rmq7rf4x";
const STATE = process.argv[3] ?? `${SCRATCH}/campaign-a/state`;
const PORT = 8890;
const NS = "runmill-durability-Runmill";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

/** Member rows the batch still considers unsettled, read from its own storage. */
function unsettledMembers(): Array<{ ordinal: number; runId: string; state: string }> {
  for (const file of objectFiles(STATE, NS)) {
    // The object says what it is on its format row (see `readObject`).
    const object = readObject(file);
    if (object.role !== "batch" || object.key !== BATCH) continue;
    let db: Database | undefined;
    try {
      db = new Database(file, { readonly: true });
      const rows = db
        .query(`SELECT ordinal, run_id, state FROM batch_member WHERE state != 'settled'`)
        .all() as Array<{ ordinal: number; run_id: string; state: string }>;
      return rows.map((r) => ({ ordinal: r.ordinal, runId: r.run_id, state: r.state }));
    } catch {
      // Unreadable.
    } finally {
      db?.close();
    }
  }
  return [];
}

async function main(): Promise<void> {
  const stuck = unsettledMembers();
  log(`batch ${BATCH} has ${stuck.length} members the batch object does not consider settled`);
  log(`states: ${JSON.stringify([...new Set(stuck.map((s) => s.state))])}`);

  const api = new Api(PORT);
  let server = await startDev({
    cwd: APP,
    wrangler: WRANGLER,
    port: PORT,
    inspectorPort: PORT + 1000,
    persistTo: STATE,
    logPath: `${SCRATCH}/probe-batch.log`,
  });
  log(`engine up pid=${server.pid}`);

  // Question 1 must run before anything touches a member run. Reading a run
  // re-drives its duty list, which is the very repair being tested, so asking
  // the members what they are first would answer question 2 by accident and
  // make question 1 look like a success. (The first version of this probe did
  // exactly that.)
  //
  // Question 1: does reading the batch repair it?
  const before = await api.batch(BATCH);
  log(
    `batch before: ${before.ok ? JSON.stringify(before.body.progress) : before.error}`
  );
  for (let i = 0; i < 6; i++) {
    await api.batch(BATCH);
    await sleep(2000);
  }
  const afterRead = await api.batch(BATCH);
  const p1 = afterRead.ok ? afterRead.body.progress : undefined;
  log(`after 6 reads of the batch over 12s: settled=${p1?.settled} done=${p1?.done} notified=${p1?.notified}`);
  const readFixed = p1?.done === true;
  log(`Q1 reading the batch repairs it: ${readFixed ? "YES" : "NO"}`);

  // What each member run actually thinks it is. This is already a touch, so it
  // belongs on the question 2 side of the line.
  const statuses: Record<string, number> = {};
  for (const m of stuck) {
    const res = await api.run(m.runId);
    const s = res.ok ? res.body.run.status : `unreadable:${res.status}`;
    statuses[s] = (statuses[s] ?? 0) + 1;
  }
  log(`member run statuses as the engine reports them: ${JSON.stringify(statuses)}`);

  // Question 2: does touching the member runs repair it?
  log(`touching the ${stuck.length} unsettled member runs (GET /api/runs/:id)`);
  for (const m of stuck) await api.run(m.runId);
  for (let i = 0; i < 10; i++) {
    const now = await api.batch(BATCH);
    const p = now.ok ? now.body.progress : undefined;
    log(`  t+${i * 3}s settled=${p?.settled}/${p?.total} done=${p?.done} notified=${p?.notified}`);
    if (p?.done && p?.notified) break;
    await sleep(3000);
  }
  const final = await api.batch(BATCH);
  const p2 = final.ok ? final.body.progress : undefined;
  log(`Q2 touching the members repairs it: ${p2?.done ? "YES" : "NO"}`);
  log(`final progress: ${JSON.stringify(p2)}`);

  await killAndWait(server).catch(() => undefined);
  log("done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
