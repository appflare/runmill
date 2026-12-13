/**
 * Convergence waiting and end-state invariants, over HTTP.
 *
 * This is round 1's checker with its two severities kept and its transport
 * swapped. HARD still means correctness: a run the engine accepted and never
 * finished, an idempotency key that produced two live runs, a batch whose
 * counters do not add up, a queue that still claims work in flight long after
 * the work is gone. SOFT still means a listing lost a row, which under a
 * process kill is expected often enough that failing on it would drown the
 * real findings.
 *
 * One severity moved, and the move is worth stating. Round 1 could ask the
 * engine anything it liked, because it shared an isolate with it. Here every
 * question is an HTTP request that may itself fail, so "I could not read this"
 * is never HARD on its own: the checker retries, and only a stable answer
 * counts. A checker that failed on a transport error would fail on the kill
 * rather than on the damage.
 */
import {
  isTerminal,
  unwrapSuperjson,
  type Api,
  type BatchProgressLike,
  type IndexRowLike,
  type QueueInfoLike,
  type RunSnapshotLike,
} from "./api";
import type { DriverModel, RunRecord } from "./model";

/**
 * Three buckets, not two.
 *
 * `platform` is new this round and it exists because of a measured fact: local
 * `wrangler dev` writes a Durable Object alarm to disk and then never
 * re-schedules it when the process restarts (see control-alarm.ts, which
 * proves it on a plain Durable Object with no Runmill in it). Every recovery
 * the engine drives from an alarm is therefore unreachable here unless
 * something calls into the object from outside.
 *
 * Filing those as HARD would be dishonest twice over: it would blame the
 * engine for the harness, and it would bury the genuine findings under dozens
 * of identical stranded runs. Filing them as SOFT would be worse, because they
 * are not lost listing rows, they are stopped work. So they get their own
 * bucket, they are counted, and the report says exactly which of them would
 * still be stuck on a platform that delivers alarms.
 */
export type Severity = "hard" | "soft" | "platform";

export interface Violation {
  invariant: string;
  severity: Severity;
  message: string;
  detail?: Record<string, unknown>;
}

export interface SweepReport {
  hard: Violation[];
  soft: Violation[];
  platform: Violation[];
  softCounts: Record<string, number>;
  platformCounts: Record<string, number>;
  stats: Record<string, number>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Checks {
  readonly hard: Violation[] = [];
  readonly soft: Violation[] = [];
  readonly platform: Violation[] = [];
  fail(invariant: string, message: string, detail?: Record<string, unknown>): void {
    this.hard.push({ invariant, severity: "hard", message, detail });
  }
  warn(invariant: string, message: string, detail?: Record<string, unknown>): void {
    this.soft.push({ invariant, severity: "soft", message, detail });
  }
  platformLimit(invariant: string, message: string, detail?: Record<string, unknown>): void {
    this.platform.push({ invariant, severity: "platform", message, detail });
  }
}

function dumpRun(run: RunSnapshotLike | undefined): Record<string, unknown> | undefined {
  if (!run) return undefined;
  return {
    id: run.id,
    taskId: run.taskId,
    status: run.status,
    queueName: run.queueName,
    runAttempts: run.runAttempts,
    error: run.error,
    batchId: run.batchId,
    parentRunId: run.parentRunId,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ageMs: Date.now() - run.createdAt,
    steps: run.steps
      ?.filter((s) => s.seq >= 0)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        status: s.status,
        attempts: s.attempts,
        resumeAt: s.resumeAt,
        overdueMs: s.resumeAt ? Date.now() - s.resumeAt : undefined,
      })),
  };
}

/**
 * Is this run allowed to sit in a non-terminal state forever?
 *
 * `wait-timer` is included not because the engine is entitled to leave it
 * parked, but because this harness cannot deliver the alarm that would wake
 * it. The sweep still reports every one of them, in the platform bucket.
 */
function parkedLegitimately(record: RunRecord, status: string): boolean {
  if (record.expect === "wait-open" && status === "waiting") return true;
  if (record.expect === "wait-timer" && status === "waiting") return true;
  return false;
}

export interface ConvergenceResult {
  converged: boolean;
  elapsedMs: number;
  /** What was still outstanding at the last poll. */
  outstanding: {
    runs: Array<{ runId: string; taskId: string; status: string }>;
    batches: string[];
    bulks: string[];
    queues: Array<{ name: string; pending: number; executing: number }>;
  };
  polls: number;
}

/**
 * Poll until everything the model is owed has settled, or the window expires.
 *
 * The window has to be generous: the lease watchdog is 60 seconds, so a run
 * whose isolate died holding a lease cannot restart before then however
 * healthy the engine is, and a batch that lost its alarm to the kill waits on
 * whatever re-arms it. A tight window would report the watchdog's normal
 * latency as a stuck run.
 */
export async function waitForConvergence(
  api: Api,
  model: DriverModel,
  opts: { timeoutMs?: number; pollMs?: number; quietPolls?: number } = {}
): Promise<ConvergenceResult> {
  const timeoutMs = opts.timeoutMs ?? 360_000;
  const pollMs = opts.pollMs ?? 3_000;
  // Settled state has to hold across consecutive polls: a batch can look done
  // for one poll while its parent has not been woken yet.
  const quietPolls = opts.quietPolls ?? 2;

  const started = Date.now();
  let quiet = 0;
  let polls = 0;
  let outstanding: ConvergenceResult["outstanding"] = {
    runs: [],
    batches: [],
    bulks: [],
    queues: [],
  };

  while (Date.now() - started < timeoutMs) {
    polls += 1;
    const pending: ConvergenceResult["outstanding"] = {
      runs: [],
      batches: [],
      bulks: [],
      queues: [],
    };

    const index = await api.allRuns("since=24h");
    const byId = new Map<string, IndexRowLike>();
    if (index.ok) for (const row of index.body.runs) byId.set(row.runId, row);

    for (const record of model.confirmedRuns()) {
      // A run behind a paused queue is never dispatched and has no object.
      // Waiting for it to converge would wait forever, correctly.
      if (record.expect === "queued-paused") continue;
      const row = byId.get(record.runId);
      if (!row) {
        // Not in the index yet. Ask the run itself before calling it pending.
        const direct = await api.run(record.runId);
        if (direct.ok) {
          const status = direct.body.run.status;
          if (isTerminal(status) || parkedLegitimately(record, status)) continue;
          pending.runs.push({ runId: record.runId, taskId: record.taskId, status });
        } else {
          pending.runs.push({ runId: record.runId, taskId: record.taskId, status: "absent" });
        }
        continue;
      }
      if (isTerminal(row.status)) continue;
      if (parkedLegitimately(record, row.status)) continue;
      pending.runs.push({ runId: record.runId, taskId: record.taskId, status: row.status });
    }

    for (const batch of model.batches.values()) {
      if (batch.origin !== "confirmed") continue;
      const detail = await api.batch(batch.batchId);
      if (!detail.ok) {
        pending.batches.push(batch.batchId);
        continue;
      }
      const progress = detail.body.progress;
      if (!progress || !progress.done || !progress.notified) pending.batches.push(batch.batchId);
    }

    for (const bulkRecord of model.bulks.values()) {
      if (bulkRecord.origin !== "confirmed" || !bulkRecord.confirmed) continue;
      const detail = await api.bulkGet(bulkRecord.bulkId);
      if (!detail.ok) {
        pending.bulks.push(bulkRecord.bulkId);
        continue;
      }
      const status = detail.body.bulk.status;
      if (status !== "completed" && status !== "aborted") pending.bulks.push(bulkRecord.bulkId);
    }

    const queues = await api.queues();
    if (queues.ok) {
      for (const q of queues.body.queues) {
        if (model.pausedQueues.has(q.name)) continue;
        if (q.pending > 0 || q.executing > 0) {
          pending.queues.push({ name: q.name, pending: q.pending, executing: q.executing });
        }
      }
    }

    outstanding = pending;
    const idle =
      pending.runs.length === 0 &&
      pending.batches.length === 0 &&
      pending.bulks.length === 0 &&
      pending.queues.length === 0;
    if (idle) {
      quiet += 1;
      if (quiet >= quietPolls) {
        return { converged: true, elapsedMs: Date.now() - started, outstanding: pending, polls };
      }
    } else {
      quiet = 0;
    }
    await sleep(pollMs);
  }

  return { converged: false, elapsedMs: Date.now() - started, outstanding, polls };
}

/** Read a run, retrying transport failures so a flaky read is never a finding. */
async function readRun(api: Api, runId: string): Promise<RunSnapshotLike | undefined | "error"> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await api.run(runId);
    if (res.ok) return res.body.run;
    if (res.status === 404) return undefined;
    await sleep(500);
  }
  return "error";
}

/**
 * End-state sweep. Call it only after `waitForConvergence`, because every
 * statement below is about a settled system: asking mid-flight reports normal
 * progress as damage.
 */
export async function sweep(api: Api, model: DriverModel): Promise<SweepReport> {
  const checks = new Checks();

  const index = await api.allRuns("since=24h");
  const indexed = new Map<string, IndexRowLike>();
  if (index.ok) {
    for (const row of index.body.runs) indexed.set(row.runId, row);
  } else {
    checks.warn("index-query-failed", `run index query failed: ${index.error}`);
  }

  let terminal = 0;
  let waiting = 0;
  let missing = 0;
  let unreadable = 0;

  // 1. Every accepted run reached a terminal state or a legitimate wait.
  let parkedOnLostTimer = 0;
  let heldByPausedQueue = 0;
  let stuckOnLostRetry = 0;
  for (const record of model.confirmedRuns()) {
    const snapshot = await readRun(api, record.runId);

    // Runs held behind a paused queue are checked the other way round: they
    // must NOT have run. An object here means the pause did not hold.
    if (record.expect === "queued-paused") {
      if (snapshot === "error" || snapshot === undefined) {
        heldByPausedQueue += 1;
        continue;
      }
      if (isTerminal(snapshot.status) || snapshot.status === "running") {
        checks.fail(
          "paused-queue-dispatched",
          `run ${record.runId} sits behind the paused queue "${record.queue ?? "dur-parked"}" but reached "${snapshot.status}": the pause did not survive`,
          { record, run: dumpRun(snapshot) }
        );
      } else {
        heldByPausedQueue += 1;
      }
      continue;
    }
    if (snapshot === "error") {
      unreadable += 1;
      checks.warn("run-unreadable", `run ${record.runId} could not be read after three tries`, {
        record,
      });
      continue;
    }
    const row = indexed.get(record.runId);
    if (snapshot === undefined) {
      // No object. A run canceled before it ever dispatched is correct this
      // way; anything else the engine accepted and then dropped is a lost run.
      if (record.canceled) {
        checks.warn(
          "run-canceled-predispatch",
          `run ${record.runId} was canceled before dispatch and has no object`,
          { record, indexStatus: row?.status }
        );
        continue;
      }
      missing += 1;
      checks.fail(
        "run-lost",
        `run ${record.runId} (${record.taskId}) was accepted by the engine and has no object after convergence` +
          (row ? `; the index still lists it as "${row.status}"` : "; it is not in the index either"),
        { record, indexRow: row }
      );
      continue;
    }
    if (isTerminal(snapshot.status)) {
      terminal += 1;
      if (record.expect === "wait-closed" && snapshot.status === "canceled") {
        // Fine: a canceled run stops wherever it was.
      }
      continue;
    }
    if (snapshot.status === "waiting") {
      waiting += 1;
      if (record.expect === "wait-timer") {
        // Parked on a sleep whose alarm this harness destroyed. Report it, with
        // the overdue amount, and do not blame the engine for it.
        //
        // The queue does now sweep parked items: it records each one's expected
        // resume time and re-kicks anything more than PARKED_GRACE_MS past due.
        // Two things have to happen before that reaches a run here, though, and
        // neither is instant. The item has to be overdue by more than the grace,
        // and something has to drive a dispatch on its queue, because the
        // queue's own alarm was destroyed by the same kill. So a run reported
        // below is not necessarily unrecoverable; a run barely past due is
        // simply inside the grace, and the next `queues/:name/resume` lever
        // after the grace elapses is what collects it.
        //
        // The threshold stays at "overdue at all" rather than moving to the
        // grace. This counter measures what has not resumed yet, and widening
        // it to match the fix would be tuning the measurement to the answer.
        const timerStep = snapshot.steps?.find((s) => s.kind === "sleep" && s.status === "pending");
        const overdueMs = timerStep?.resumeAt ? Date.now() - timerStep.resumeAt : undefined;
        if (overdueMs !== undefined && overdueMs > 0) {
          parkedOnLostTimer += 1;
          checks.platformLimit(
            "run-parked-on-lost-timer",
            `run ${record.runId} (${record.taskId}) is parked on a sleep that came due ${Math.round(overdueMs / 1000)}s ago; local wrangler dev never re-scheduled the alarm, so it waits for the queue's parked sweep to notice on the next dispatch after the grace period`,
            { record, run: dumpRun(snapshot) }
          );
        }
        continue;
      }
      if (parkedLegitimately(record, snapshot.status)) continue;
      checks.fail(
        "run-stranded-waiting",
        `run ${record.runId} (${record.taskId}) is still "waiting" after convergence, but the driver ${
          record.expect === "wait-closed"
            ? `completed its token ${record.tokenId}`
            : "never parked it on an open wait"
        }`,
        { record, run: dumpRun(snapshot) }
      );
      continue;
    }
    if (snapshot.status === "running") {
      // Two very different things wear this status, and telling them apart is
      // the whole value of the check.
      //
      // A run suspended on a step-retry backoff stays "running" and releases
      // its queue slot, so its queue item sits in `parked`. The stale-lease
      // sweep scans `executing` and admission scans `pending`, so a parked
      // item is invisible to both, and its only wake is a per-run alarm this
      // harness cannot deliver. That looks exactly like a stuck lease and is
      // not one: the lease was already released.
      //
      // A run still holding its lease with no pending timer is the real
      // lease re-kick failure, and that one is an engine correctness problem.
      const overdueStep = snapshot.steps?.find(
        (s) => s.status === "pending" && s.resumeAt !== undefined && s.resumeAt < Date.now()
      );
      if (overdueStep) {
        stuckOnLostRetry += 1;
        checks.platformLimit(
          "run-stuck-on-lost-retry-timer",
          `run ${record.runId} (${record.taskId}) reports "running" but is suspended on step "${overdueStep.id}", whose retry came due ${Math.round(
            (Date.now() - overdueStep.resumeAt!) / 1000
          )}s ago; its queue item is parked, so neither the stale-lease sweep nor admission can see it, and local wrangler dev never re-scheduled the alarm`,
          { record, run: dumpRun(snapshot) }
        );
        continue;
      }
      checks.fail(
        "run-stuck-running",
        `run ${record.runId} (${record.taskId}) is still "running" ${Math.round(
          (Date.now() - snapshot.createdAt) / 1000
        )}s after creation with no pending timer, long past the lease watchdog: the restart never re-kicked it`,
        { record, run: dumpRun(snapshot) }
      );
      continue;
    }
    checks.fail(
      "run-not-terminal",
      `run ${record.runId} (${record.taskId}) rests in "${snapshot.status}" after convergence`,
      { record, run: dumpRun(snapshot) }
    );
  }

  // 2. Idempotency. A key that produced two runs is only a violation while the
  //    first run is still holding the key: the engine releases a key when its
  //    run does not complete, so a failed run legitimately frees it. The
  //    driver only puts keys on a task that always completes, so any second
  //    run here is a real duplicate.
  let dupKeys = 0;
  for (const [key, ids] of model.idempotency) {
    if (ids.size < 2) continue;
    const list = [...ids];
    const snapshots = await Promise.all(list.map((id) => readRun(api, id)));
    const live = list.filter((_, i) => {
      const s = snapshots[i];
      return s !== undefined && s !== "error";
    });
    const statuses = snapshots.map((s) =>
      s === undefined ? "absent" : s === "error" ? "unreadable" : s.status
    );
    // Only count as a duplicate when more than one of them completed: a run
    // that failed or was canceled released the key by design.
    const completed = statuses.filter((s) => s === "completed").length;
    if (completed > 1) {
      dupKeys += 1;
      checks.fail(
        "idempotency-duplicate-run",
        `idempotency key "${key}" produced ${ids.size} distinct runs, ${completed} of which completed`,
        { key, runIds: list, statuses, live }
      );
    } else {
      checks.warn(
        "idempotency-key-reused-after-release",
        `key "${key}" produced ${ids.size} runs but only ${completed} completed, so the key was released and legitimately reused`,
        { key, runIds: list, statuses }
      );
    }
  }

  // 3. Batches.
  let batchesDone = 0;
  for (const record of model.batches.values()) {
    const detail = await api.batch(record.batchId);
    if (!detail.ok) {
      if (record.origin !== "confirmed") {
        checks.warn(
          "batch-unknown-request-absent",
          `batch ${record.batchId} came from an interrupted request and cannot be read`,
          { record, error: detail.error }
        );
        continue;
      }
      checks.fail(
        "batch-unreadable",
        `batch ${record.batchId} could not be read after convergence: ${detail.error}`,
        { record }
      );
      continue;
    }
    const progress = detail.body.progress;
    if (!progress) {
      checks.fail(
        "batch-progress-missing",
        `batch ${record.batchId} has no live progress (source "${detail.body.source}")`,
        { record, detail: detail.body.batch }
      );
      continue;
    }
    if (record.origin !== "confirmed") {
      // An interrupted create leaves a real, possibly unsealed batch. Nothing
      // is owed, but the shape is still worth recording.
      checks.warn(
        "batch-from-interrupted-create",
        `batch ${record.batchId} came from an interrupted create: sealed=${progress.sealed} appended=${progress.appended} created=${progress.created} settled=${progress.settled} done=${progress.done}`,
        { record, progress }
      );
      continue;
    }
    checkBatch(checks, record.batchId, record.total, progress);
    if (progress.done && progress.notified) batchesDone += 1;
  }

  // 4. Batch parents woke exactly once, with the batch's own totals.
  for (const record of model.batches.values()) {
    if (record.kind !== "parent-wait" || record.parentRunId === undefined) continue;
    if (record.origin !== "confirmed") continue;
    const parent = await readRun(api, record.parentRunId);
    if (parent === undefined || parent === "error") continue; // Covered above.
    if (parent.status !== "completed") continue; // Covered by invariant 1.
    const summary = unwrapSuperjson(parent.output) as
      | { total?: number; succeeded?: number; failed?: number; canceled?: number }
      | undefined;
    if (!summary || typeof summary.total !== "number") {
      checks.fail(
        "batch-parent-no-summary",
        `batch ${record.batchId}: parent ${record.parentRunId} completed without a batch summary`,
        { record, parent: dumpRun(parent), output: parent.output }
      );
      continue;
    }
    if (record.total !== undefined && summary.total !== record.total) {
      checks.fail(
        "batch-parent-wrong-total",
        `batch ${record.batchId}: parent woke with total ${summary.total}, the driver asked for ${record.total}`,
        { record, summary }
      );
    }
    const summed = (summary.succeeded ?? 0) + (summary.failed ?? 0) + (summary.canceled ?? 0);
    if (summed !== summary.total) {
      checks.fail(
        "batch-parent-summary-disagrees",
        `batch ${record.batchId}: parent woke with succeeded+failed+canceled (${summed}) not equal to total (${summary.total})`,
        { record, summary }
      );
    }
  }

  // 5. Bulk actions.
  for (const record of model.bulks.values()) {
    if (!record.confirmed) continue;
    const detail = await api.bulkGet(record.bulkId);
    if (!detail.ok) {
      if (record.origin !== "confirmed") {
        checks.warn("bulk-unknown-request-absent", `bulk ${record.bulkId} cannot be read`, {
          record,
        });
        continue;
      }
      checks.fail("bulk-unreadable", `bulk ${record.bulkId} could not be read: ${detail.error}`, {
        record,
      });
      continue;
    }
    const bulkRecord = detail.body.bulk;
    if (bulkRecord.status !== "completed" && bulkRecord.status !== "aborted") {
      checks.fail(
        "bulk-not-terminal",
        `bulk ${record.kind} ${record.bulkId} rests in "${bulkRecord.status}" after convergence: its drain never resumed`,
        { record, bulk: bulkRecord, members: detail.body.members.slice(0, 20) }
      );
    }
    const summed = bulkRecord.done + bulkRecord.skipped + bulkRecord.failed;
    if (summed + bulkRecord.pending !== bulkRecord.matched) {
      checks.fail(
        "bulk-counters-disagree",
        `bulk ${record.bulkId}: done+skipped+failed (${summed}) plus pending (${bulkRecord.pending}) does not equal matched (${bulkRecord.matched})`,
        { record, bulk: bulkRecord }
      );
    }
    if (
      (bulkRecord.status === "completed" || bulkRecord.status === "aborted") &&
      bulkRecord.pending !== 0
    ) {
      checks.fail(
        "bulk-finished-with-pending",
        `bulk ${record.bulkId} finished as "${bulkRecord.status}" with ${bulkRecord.pending} members still pending`,
        { record, bulk: bulkRecord, members: detail.body.members.slice(0, 20) }
      );
    }
  }

  // 6. Queues: nothing in flight, nothing pending, paused state as the driver
  //    left it, no lane accounting for work that is gone.
  const queues = await api.queues();
  if (!queues.ok) {
    checks.warn("queue-query-failed", `queue listing failed: ${queues.error}`);
  } else {
    for (const q of queues.body.queues) {
      const shouldBePaused = model.pausedQueues.has(q.name);
      if (q.paused && !shouldBePaused) {
        checks.fail("queue-left-paused", `queue "${q.name}" is paused and the driver resumed it`, {
          queue: q,
        });
      }
      if (!q.paused && shouldBePaused) {
        checks.fail(
          "queue-lost-pause",
          `queue "${q.name}" is running and the driver paused it: the pause did not survive the restart`,
          { queue: q }
        );
      }
      if (shouldBePaused) continue;
      if (q.executing > 0) {
        checks.fail(
          "queue-executing-after-drain",
          `queue "${q.name}" still reports ${q.executing} executing after convergence`,
          { queue: q }
        );
      }
      if (q.pending > 0) {
        checks.fail(
          "queue-pending-after-drain",
          `queue "${q.name}" still holds ${q.pending} pending items after convergence`,
          { queue: q }
        );
      }
      if (q.pending + q.executing + q.parked === 0 && q.lanes > 0) {
        checks.fail(
          "queue-lane-leak",
          `queue "${q.name}" holds no items but still accounts for ${q.lanes} lanes`,
          { queue: q }
        );
      }
    }
  }

  // 7. Soft sweeps: index rows, waitpoint directory.
  let indexRows = indexed.size;
  const missingIndex = model
    .confirmedRuns()
    .filter((r) => !indexed.has(r.runId))
    .map((r) => r.runId);
  if (missingIndex.length > 0) {
    checks.warn(
      "index-rows-missing",
      `${missingIndex.length} of ${model.confirmedRuns().length} accepted runs have no index row`,
      { missing: missingIndex.slice(0, 25) }
    );
  }

  const directory = await api.waitpoints();
  if (directory.ok) {
    const listed = new Set(directory.body.waitpoints.map((w) => w.tokenId));
    const stale = [...model.completedTokens].filter((t) => listed.has(t));
    if (stale.length > 0) {
      checks.warn(
        "waitpoint-completed-still-listed",
        `${stale.length} completed tokens are still listed as outstanding in the directory`,
        { tokens: stale.slice(0, 20) }
      );
    }
  } else {
    checks.warn("waitpoint-query-failed", `waitpoint listing failed: ${directory.error}`);
  }

  const softCounts: Record<string, number> = {};
  for (const v of checks.soft) softCounts[v.invariant] = (softCounts[v.invariant] ?? 0) + 1;
  const platformCounts: Record<string, number> = {};
  for (const v of checks.platform) {
    platformCounts[v.invariant] = (platformCounts[v.invariant] ?? 0) + 1;
  }

  return {
    hard: checks.hard,
    soft: checks.soft,
    platform: checks.platform,
    softCounts,
    platformCounts,
    stats: {
      modeledRuns: model.runs.size,
      confirmedRuns: model.confirmedRuns().length,
      terminalRuns: terminal,
      waitingRuns: waiting,
      lostRuns: missing,
      unreadableRuns: unreadable,
      duplicateKeys: dupKeys,
      batchesDone,
      modeledBatches: model.batches.size,
      modeledBulks: model.bulks.size,
      indexRows,
      lostRequests: model.lost.length,
      parkedOnLostTimer,
      heldByPausedQueue,
      stuckOnLostRetry,
    },
  };
}

/**
 * Nudge the engine back into motion after a restart, using only calls a real
 * operator or dashboard could make.
 *
 * This exists because of the alarm limit: local `wrangler dev` never
 * re-schedules an overdue alarm, so work that was mid-flight when the process
 * died stays mid-flight until something calls into the owning object. Each
 * lever below is the documented entry point that re-arms one role's alarm, so
 * what converges after this ran, and what does not, is a statement about the
 * engine's recovery surface rather than about the harness.
 *
 * - `POST /api/queues/:name/resume` re-dispatches a shard, which sweeps stale
 *   execution leases and re-arms the shard alarm. This is what recovers a run
 *   killed mid-attempt.
 * - `GET /api/runs/:id` re-drives a terminal run's outstanding duty list.
 * - `POST /api/bulk/:id/confirm` re-arms a bulk drain that stopped while
 *   acting.
 * - `POST /api/schedules/:id/kick` re-arms a schedule that missed its tick.
 *
 * There is deliberately no lever for a batch stalled mid-creation or for a run
 * parked on a timer: no HTTP route reaches either, which is itself a finding.
 */
export async function driveRecovery(
  api: Api,
  model: DriverModel,
  log: (msg: string) => void
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    queuesResumed: 0,
    runsTouched: 0,
    bulksConfirmed: 0,
    schedulesKicked: 0,
  };

  const queues = await api.queues();
  if (queues.ok) {
    for (const q of queues.body.queues) {
      // Never resume the queue the campaign is deliberately holding paused.
      if (model.pausedQueues.has(q.name)) continue;
      const res = await api.resumeQueue(q.name);
      if (res.ok) counts.queuesResumed! += 1;
    }
  }

  // Touch every run the model still considers outstanding, which re-drives any
  // duty list whose alarm the kill took with it.
  for (const record of model.confirmedRuns()) {
    if (record.expect === "queued-paused") continue;
    const res = await api.run(record.runId);
    if (res.ok) counts.runsTouched! += 1;
  }

  for (const record of model.bulks.values()) {
    if (!record.confirmed) continue;
    const detail = await api.bulkGet(record.bulkId);
    if (!detail.ok) continue;
    if (detail.body.bulk.status === "acting") {
      const res = await api.bulkConfirm(record.bulkId);
      if (res.ok) counts.bulksConfirmed! += 1;
    }
  }

  const schedules = await api.schedules();
  if (schedules.ok) {
    for (const s of schedules.body.schedules) {
      const res = await api.post(`/schedules/${s.id}/kick`);
      if (res.ok) counts.schedulesKicked! += 1;
    }
  }

  log(`recovery levers applied: ${JSON.stringify(counts)}`);
  return counts;
}

function checkBatch(
  checks: Checks,
  batchId: string,
  expectedTotal: number | undefined,
  progress: BatchProgressLike
): void {
  const where = { batchId, expectedTotal, progress };
  if (!progress.sealed) {
    checks.fail(
      "batch-unsealed",
      `batch ${batchId} was accepted by the engine and never sealed`,
      where
    );
    return;
  }
  if (expectedTotal !== undefined && progress.total !== expectedTotal) {
    checks.fail(
      "batch-total-mismatch",
      `batch ${batchId} reports total ${progress.total}, the driver asked for ${expectedTotal}`,
      where
    );
  }
  const summed = progress.succeeded + progress.failed + progress.canceled;
  if (summed !== progress.settled) {
    checks.fail(
      "batch-counters-disagree",
      `batch ${batchId}: succeeded+failed+canceled (${summed}) does not equal settled (${progress.settled})`,
      where
    );
  }
  if (progress.total !== undefined && progress.created < progress.total) {
    checks.fail(
      "batch-members-not-created",
      `batch ${batchId} created ${progress.created} of ${progress.total} member runs: creation never resumed after the kill`,
      where
    );
  }
  if (progress.total !== undefined && progress.settled > progress.total) {
    checks.fail(
      "batch-oversettled",
      `batch ${batchId} settled ${progress.settled} members of ${progress.total}: a member settled twice`,
      where
    );
  }
  if (!progress.done) {
    checks.fail(
      "batch-not-done",
      `batch ${batchId} is not done: ${progress.settled} of ${progress.total} members settled`,
      where
    );
    return;
  }
  if (!progress.notified) {
    checks.fail(
      "batch-not-notified",
      `batch ${batchId} is done but never notified its parent (${progress.notifyAttempts} attempts)`,
      where
    );
  }
}

export function formatSweep(report: SweepReport): string {
  const lines: string[] = [];
  lines.push(`stats: ${JSON.stringify(report.stats)}`);
  if (report.hard.length > 0) {
    lines.push(`HARD violations (${report.hard.length}):`);
    for (const v of report.hard) {
      lines.push(`  [${v.invariant}] ${v.message}`);
      if (v.detail) lines.push(`    ${JSON.stringify(v.detail)}`);
    }
  } else {
    lines.push("HARD violations: none");
  }
  if (report.platform.length > 0) {
    lines.push(
      `PLATFORM limits (${report.platform.length}): ${JSON.stringify(report.platformCounts)}`
    );
    for (const v of report.platform.slice(0, 8)) lines.push(`  [${v.invariant}] ${v.message}`);
    if (report.platform.length > 8) lines.push(`  ... ${report.platform.length - 8} more`);
  }
  if (report.soft.length > 0) {
    lines.push(`SOFT losses (${report.soft.length}): ${JSON.stringify(report.softCounts)}`);
    for (const v of report.soft.slice(0, 20)) lines.push(`  [${v.invariant}] ${v.message}`);
  }
  return lines.join("\n");
}
