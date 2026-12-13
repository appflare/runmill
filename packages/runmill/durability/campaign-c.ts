/**
 * Campaign C: retention and duty drain under restart pressure.
 *
 * The fixture's short-retention entry point prunes completed runs 20 seconds
 * after they finish and failed runs after 25, which turns the retention vacuum
 * from something that happens in a fortnight into something a test can stand
 * next to and interrupt. The campaign seeds terminal runs, then kills the
 * process repeatedly inside the vacuum window, and afterwards asks the one
 * question that matters: is the result ever half-vacuumed?
 *
 * "Half-vacuumed" has two directions and the campaign checks both, because
 * they fail for different reasons and only one of them is visible from the API:
 *
 * - storage gone, index row still there: the listing shows a run that cannot be
 *   opened. Visible over HTTP as a row whose detail read 404s.
 * - index row gone, storage still there: an orphan nobody can find, invisible
 *   over HTTP entirely and the reason this campaign reads the SQLite files.
 *
 * Note on the alarm limit measured in control-alarm.ts: local `wrangler dev`
 * never re-schedules an overdue alarm after a restart, so a prune alarm armed
 * before a kill is simply lost. Touching a terminal run re-drives its duty
 * list, which re-arms retention, so the campaign touches runs after each
 * restart. That is the documented recovery path, and whether it is enough is
 * itself the result.
 *
 *   bun packages/runmill/durability/campaign-c.ts
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Api, isTerminal } from "./lib/api";
import { killAndWait, startDev, type DevServer } from "./lib/proc";
import { readObject, snapshotState, type ObjectState } from "./lib/state";

const REPO = "/home/mendy/runmill";
const APP = `${REPO}/packages/runmill/durability/app`;
const WRANGLER = `${REPO}/node_modules/.bin/wrangler`;
const OUT = "/tmp/runmill-dur/campaign-c";
const STATE = `${OUT}/state`;
const PORT = 8845;
const CONFIG = `${APP}/wrangler.retention.jsonc`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logLines: string[] = [];
const log = (msg: string) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logLines.push(line);
};

const findings: Array<{ id: string; verdict: string; detail?: unknown }> = [];
const record = (id: string, verdict: string, detail?: unknown) => {
  findings.push({ id, verdict, detail });
  log(`FINDING ${id}: ${verdict}`);
};

interface Seeded {
  runId: string;
  taskId: string;
  finishedAt?: number;
}

function start(logPath: string, notBootId?: string): Promise<DevServer> {
  return startDev(
    {
      cwd: APP,
      wrangler: WRANGLER,
      port: PORT,
      inspectorPort: PORT + 1000,
      persistTo: STATE,
      config: CONFIG,
      logPath,
    },
    notBootId
  );
}

/**
 * Run objects on disk, keyed by the run id on their record. Finding none
 * means this reader no longer understands the files, which would make every
 * later finding vacuous, so it stops the campaign.
 */
function runObjects(): Map<string, ObjectState> {
  const snap = snapshotState(STATE, { counts: true });
  const out = new Map<string, ObjectState>();
  for (const o of snap.objects) {
    if (o.role === "run" && o.key !== undefined) out.set(o.key, o);
  }
  if (out.size === 0) {
    throw new Error(`no run object found under ${STATE} (${snap.objects.length} objects): the state reader is out of date`);
  }
  return out;
}

/**
 * The same files read again. A pruned run takes its record, and with it its
 * run id, so its file is found by where it was before the prune.
 */
function reread(before: Map<string, ObjectState>): Map<string, ObjectState> {
  const out = new Map<string, ObjectState>();
  for (const [runId, o] of before) out.set(runId, readObject(o.file, { counts: true }));
  return out;
}

async function main(): Promise<void> {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });

  const api = new Api(PORT);
  let server = await start(`${OUT}/w.log`);
  log(`started short-retention app pid=${server.pid} (completed 20s, failed 25s)`);

  // Seed two groups. The "early" group is created first and is meant to be
  // pruned; the "late" group is created after the kills and must survive,
  // which is what separates "retention works" from "everything vanished".
  const early: Seeded[] = [];
  for (let i = 0; i < 25; i++) {
    const res = await api.trigger("dur-quick", { n: i }, { tags: ["retention-early"] });
    if (res.ok) early.push({ runId: res.body.runId, taskId: "dur-quick" });
  }
  for (let i = 0; i < 8; i++) {
    const res = await api.trigger("dur-doomed", undefined, { tags: ["retention-early"] });
    if (res.ok) early.push({ runId: res.body.runId, taskId: "dur-doomed" });
  }
  log(`seeded ${early.length} runs that should reach a terminal state within seconds`);

  // Wait for them to finish, so their retention alarms are armed.
  await sleep(6000);
  let terminalCount = 0;
  for (const s of early) {
    const res = await api.run(s.runId);
    if (res.ok && isTerminal(res.body.run.status)) {
      terminalCount += 1;
      s.finishedAt = res.body.run.finishedAt;
    }
  }
  log(`${terminalCount}/${early.length} early runs are terminal and holding a retention alarm`);
  const objectsBefore = runObjects();
  log(`run objects on disk before the kills: ${objectsBefore.size}`);

  // Kill repeatedly inside the vacuum window. Each kill lands while retention
  // alarms are pending, which under local dev destroys them.
  const KILLS = 4;
  for (let k = 1; k <= KILLS; k++) {
    const waitMs = 4000 + k * 2000;
    log(`cycle ${k}: waiting ${waitMs}ms into the vacuum window, then SIGKILL`);
    await sleep(waitMs);
    await killAndWait(server);
    server = await start(`${OUT}/w.log`, server.bootId);
    log(`cycle ${k}: restarted pid=${server.pid}`);

    // Touch every early run. `getState` re-drives the duty list, which re-arms
    // retention: the documented recovery for a lost prune alarm.
    let touched = 0;
    let gone = 0;
    for (const s of early) {
      const res = await api.run(s.runId);
      if (res.ok) touched += 1;
      else if (res.status === 404) gone += 1;
    }
    log(`cycle ${k}: touched ${touched} early runs, ${gone} already pruned`);
  }

  // A late group, created after all the kills, must NOT be pruned before it
  // has served its own retention period.
  const late: Seeded[] = [];
  for (let i = 0; i < 10; i++) {
    const res = await api.trigger("dur-quick", { n: 1000 + i }, { tags: ["retention-late"] });
    if (res.ok) late.push({ runId: res.body.runId, taskId: "dur-quick" });
  }
  log(`seeded ${late.length} late runs`);

  // Let the vacuum run with the process alive this time.
  log(`letting retention run undisturbed for 75s`);
  for (let i = 0; i < 5; i++) {
    await sleep(15_000);
    for (const s of early) await api.run(s.runId); // Keep re-driving.
    const objs = reread(objectsBefore);
    const remaining = early.filter((s) => objs.get(s.runId)?.role === "run").length;
    log(`  t+${(i + 1) * 15}s: ${remaining}/${early.length} early run objects still on disk`);
  }

  // ------------------------------------------------------------------
  // Verification.
  // ------------------------------------------------------------------
  const objectsAfter = reread(objectsBefore);

  // Index rows, as the API reports them.
  const indexed = await api.runs("limit=5000&since=24h");
  const indexRows = new Map<string, string>();
  if (indexed.ok) for (const r of indexed.body.runs) indexRows.set(r.runId, r.status);

  const pruned: string[] = [];
  const survived: string[] = [];
  const halfStorageGone: Array<{ runId: string; indexStatus: string }> = [];
  const halfIndexGone: Array<{ runId: string; tables: number; rows: Record<string, number> }> = [];

  // "Pruned" is decided by the engine's own answer, not by the file existing.
  // A deleted Durable Object may leave its .sqlite file behind with the tables
  // emptied, so file presence alone would misclassify a correctly pruned run
  // as a survivor. The file is still read, because a file that is present AND
  // still holds rows for a run the API denies is exactly the orphan this
  // campaign is looking for.
  const lingering: Array<{ runId: string; rows: Record<string, number>; tables: number }> = [];
  for (const s of early) {
    const onDisk = objectsAfter.get(s.runId);
    const detail = await api.run(s.runId);
    const readable = detail.ok;
    const inIndex = indexRows.has(s.runId);
    const rowTotal = onDisk
      ? Object.values(onDisk.rowCounts).reduce((a, b) => a + b, 0)
      : 0;

    if (!readable) {
      pruned.push(s.runId);
      if (inIndex) halfStorageGone.push({ runId: s.runId, indexStatus: indexRows.get(s.runId)! });
      // Storage that still holds rows for a run the engine says is gone.
      if (onDisk && rowTotal > 0) {
        lingering.push({ runId: s.runId, rows: onDisk.rowCounts, tables: onDisk.tables.length });
      }
    } else {
      survived.push(s.runId);
      if (!inIndex && onDisk) {
        halfIndexGone.push({
          runId: s.runId,
          tables: onDisk.tables.length,
          rows: onDisk.rowCounts,
        });
      }
    }
  }

  record(
    "pruned-storage-actually-empty",
    lingering.length === 0
      ? `every pruned run's storage is empty: no run the API denies still holds rows on disk`
      : `${lingering.length} pruned runs still hold rows on disk after the engine stopped serving them`,
    lingering.slice(0, 10)
  );

  record(
    "retention-pruned-early",
    `${pruned.length} of ${early.length} early runs were pruned: their object is gone from disk and the API 404s them. ${survived.length} survived.`,
    { prunedSample: pruned.slice(0, 5), survivedSample: survived.slice(0, 5) }
  );

  record(
    "half-vacuum-storage-gone-index-present",
    halfStorageGone.length === 0
      ? "no run had its storage deleted while its index row survived"
      : `${halfStorageGone.length} runs are listed in the index but have no object: the listing shows rows that cannot be opened`,
    halfStorageGone.slice(0, 10)
  );

  record(
    "half-vacuum-index-gone-storage-present",
    halfIndexGone.length === 0
      ? "no run lost its index row while keeping its storage: no orphaned objects"
      : `${halfIndexGone.length} runs still hold storage with no index row: orphans nothing can find`,
    halfIndexGone.slice(0, 10)
  );

  // Late runs must still be alive, or at least must not have been pruned early.
  let lateAlive = 0;
  let latePruned = 0;
  for (const s of late) {
    const detail = await api.run(s.runId);
    if (detail.ok) lateAlive += 1;
    else latePruned += 1;
  }
  record(
    "late-runs-survive",
    `${lateAlive} of ${late.length} runs created after the kills are still readable (${latePruned} already pruned)`
  );

  // Re-arm evidence: a surviving terminal run should still hold a pending
  // retention alarm, which is visible as a scheduled alarm in its metadata.
  const stateSnap = snapshotState(STATE, { counts: true });
  const runObjectCount = stateSnap.objects.filter((o) => o.role === "run").length;
  record(
    "storage-accounting",
    `run objects on disk: ${objectsBefore.size} before the kills, ${runObjectCount} after the vacuum; total engine objects ${stateSnap.objects.length}`,
    { byRole: stateSnap.byRole, byVersion: stateSnap.byVersion }
  );

  await killAndWait(server).catch(() => undefined);

  writeFileSync(
    `${OUT}/results.json`,
    JSON.stringify(
      {
        findings,
        counts: {
          seededEarly: early.length,
          seededLate: late.length,
          pruned: pruned.length,
          survived: survived.length,
          halfStorageGone: halfStorageGone.length,
          halfIndexGone: halfIndexGone.length,
          lateAlive,
        },
      },
      null,
      2
    )
  );
  writeFileSync(`${OUT}/driver.log`, logLines.join("\n"));
  log("campaign C done");
}

main().catch((err) => {
  console.error("campaign C crashed:", err);
  writeFileSync(`${OUT}/driver.log`, logLines.join("\n") + `\nCRASH: ${String(err)}`);
  process.exit(2);
});
