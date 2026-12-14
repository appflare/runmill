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
 * list, but once that list is empty (`#reDriveDuties` returns early) the touch
 * does not re-arm retention either. So whether the early runs are pruned says
 * nothing locally, and the campaign records it as not meaningful here; the
 * half-vacuum checks are what it is for.
 *
 *   bun packages/runmill/durability/campaign-c.ts
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Api, isTerminal } from "./lib/api";
import { APP, SCRATCH, WRANGLER } from "./lib/paths";
import { killAndWait, startDev, type DevServer } from "./lib/proc";
import { readObject, snapshotState, type ObjectState } from "./lib/state";

const OUT = `${SCRATCH}/campaign-c`;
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
  // Every early run is found again by its file, so one missing here would
  // drop out of every later check unseen.
  const unseen = early.filter((s) => !objectsBefore.has(s.runId));
  if (unseen.length > 0) {
    throw new Error(
      `${unseen.length} of ${early.length} early runs have no object on disk before the kills ` +
        `(${unseen.slice(0, 5).map((s) => s.runId).join(", ")}): the later checks would not see them`
    );
  }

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

    // Touch every early run. `getState` re-drives a duty list that still owes
    // something; it does not re-arm retention on a run that owes nothing.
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
  // has served its own retention period. That is checked once every late run
  // has finished and before the first of them is due (20s after it finished),
  // because the vacuum below runs far past that.
  const late: Seeded[] = [];
  for (let i = 0; i < 10; i++) {
    const res = await api.trigger("dur-quick", { n: 1000 + i }, { tags: ["retention-late"] });
    if (res.ok) late.push({ runId: res.body.runId, taskId: "dur-quick" });
  }
  log(`seeded ${late.length} late runs`);
  const LATE_RETENTION_MS = 20_000;
  const lateDeadline = Date.now() + 10_000;
  let lateFinished = 0;
  while (Date.now() < lateDeadline) {
    lateFinished = 0;
    for (const s of late) {
      if (s.finishedAt === undefined) {
        const res = await api.run(s.runId);
        if (res.ok && isTerminal(res.body.run.status)) s.finishedAt = res.body.run.finishedAt;
      }
      if (s.finishedAt !== undefined) lateFinished += 1;
    }
    if (lateFinished === late.length) break;
    await sleep(250);
  }
  let lateAlive = 0;
  for (const s of late) if ((await api.run(s.runId)).ok) lateAlive += 1;
  const checkedAt = Date.now();
  const firstDue = Math.min(...late.map((s) => (s.finishedAt ?? checkedAt) + LATE_RETENTION_MS));
  if (lateFinished < late.length) {
    record("late-runs-survive", `not checked: only ${lateFinished} of ${late.length} late runs finished within 10s`);
  } else if (checkedAt >= firstDue) {
    record("late-runs-survive", `not checked: the check ran after the first late run's retention was due`);
  } else {
    record(
      "late-runs-survive",
      `${lateAlive} of ${late.length} runs created after the kills are readable before their retention is due` +
        (lateAlive < late.length ? `: ${late.length - lateAlive} were pruned early` : "")
    );
  }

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
  const indexed = await api.allRuns("since=24h");
  if (!indexed.ok) throw new Error(`the run index could not be listed: ${indexed.error}`);
  const indexRows = new Map<string, string>();
  for (const r of indexed.body.runs) indexRows.set(r.runId, r.status);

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

  // Not meaningful locally: the kills drop the early runs' prune alarms, and
  // a touch does not re-arm them (see the note at the top of this file).
  record(
    "retention-pruned-early",
    `not meaningful locally: ${pruned.length} of ${early.length} early runs were pruned (the API 404s them), ` +
      `${survived.length} survived`,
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

  // The late runs, by now well past their retention with the process alive
  // throughout, should have gone the way retention sends them.
  let latePruned = 0;
  for (const s of late) if (!(await api.run(s.runId)).ok) latePruned += 1;
  record(
    "late-runs-pruned-after-retention",
    `${latePruned} of ${late.length} late runs were pruned once their retention had passed`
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
          latePruned,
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
