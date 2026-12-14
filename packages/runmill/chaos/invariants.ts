/**
 * End-state invariant checker for a chaos episode.
 *
 * This is the artifact the later rounds reuse. It takes a model of what a
 * workload did and the engine that ran it, and it sweeps the engine asking
 * whether the two still agree. It is deliberately independent of the
 * generator: nothing here knows which actions were drawn, only what the model
 * claims happened, so a new workload generator in a later round can reuse the
 * whole file by filling in the same model.
 *
 * Two severities, and the distinction is the whole point.
 *
 * HARD means correctness. A run that never reached a terminal state, a
 * duplicated idempotency key that produced two runs, a batch whose counters do
 * not add up: those are engine bugs whatever caused them, so the checker
 * fails and dumps enough state to reproduce.
 *
 * SOFT means a listing lost a row. Index writes, tag fan-out, directory
 * registrations, and alert deliveries are best effort by design: a lost write
 * there costs a row in a view and never costs correctness. The checker counts
 * them and reports them, and a campaign passes with soft losses, because under
 * injected faults some soft loss is the documented behaviour rather than a
 * finding.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import {
  isTerminalStatus,
  queueShardDOName,
  scheduleDOName,
  runDOName,
  type BatchProgress,
  type BulkRecord,
  type ChaosFault,
  type IndexRow,
  type QueueStats,
  type RunsCursor,
  type RunId,
  type RunSnapshot,
} from "@runmill/engine";
import type { TestEngine } from "../src/test";
import { batches, bulk, queues, runs, schedules, waitpoints, type DynamicSchedule } from "../src/index";

/**
 * Every run the index lists in the last day, read page by page: one listing
 * returns at most 1,000 rows and reads at most the read budget of index
 * objects. A run keeps its row's place, so each comes back once.
 */
async function listAllRuns(env: unknown): Promise<IndexRow[]> {
  const rows: IndexRow[] = [];
  let after: RunsCursor | undefined;
  for (;;) {
    const page = await runs.list({ env, limit: 1_000, since: "24h", after });
    rows.push(...page.runs);
    if (page.next === undefined) return rows;
    after = page.next;
  }
}
import { DYN_SCHEDULE_OWNERS, knownBatches } from "./generator";
import { summarizeModel, type ChaosModel } from "./model";
import { CX_QUEUES, cxAlerts } from "./worker";

/**
 * How long the alert check waits for a delivery still on its way before it
 * asks the run whether one is still owed. A failed run's alert is a duty the
 * run retries on its own alarm, and the last retry the workload's faults
 * pushed it to can still be pending when the drain ends.
 */
const ALERT_WAIT_MS = 30_000;

/**
 * The longest a run's duty retry is ever armed ahead (the top of the engine's
 * retry ladder), and the time a retry that has come due gets to land. A run
 * that still owes its alert past its next retry, with chaos disarmed, is not
 * retrying its way there: it is stuck.
 */
const DUTY_RETRY_CEILING_MS = 300_000;
const DUTY_RETRY_SLACK_MS = 15_000;

/**
 * How long the directory check waits for a dynamic schedule that still owes
 * its directories a write. The schedule retries on its own alarm, in real
 * time, and a few faults in a row push that retry minutes out, so the check
 * fires the alarm of each schedule still owing rather than waiting for it:
 * the faults are off by then, and the alarm sends everything owed whenever
 * it runs. A write still owed after that is a schedule that cannot drain.
 */
const SCHEDULE_DIR_WAIT_MS = 20_000;

/**
 * How many times a read a hard check depends on is tried before its failure
 * counts. Chaos is off by the time the checks run, so a read that keeps
 * failing is a broken read path, and a broken read must not pass for a clean
 * check: it fails the episode as `check-read-failed`.
 */
const CHECK_READ_ATTEMPTS = 4;
const CHECK_READ_BACKOFF_MS = 250;

async function readForCheck<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (err) {
      if (attempt >= CHECK_READ_ATTEMPTS) throw err;
      await new Promise((r) => setTimeout(r, CHECK_READ_BACKOFF_MS * 2 ** (attempt - 1)));
    }
  }
}

export type Severity = "hard" | "soft";

export interface Violation {
  /** Stable id, so a campaign can count the same invariant across episodes. */
  invariant: string;
  severity: Severity;
  message: string;
  /** State dumped alongside the violation, enough to reproduce and diagnose. */
  detail?: Record<string, unknown>;
}

export interface CheckReport {
  seed: number;
  rate: number;
  internalEnv: string;
  hard: Violation[];
  soft: Violation[];
  /** Counts of each soft invariant that fired, for the loss statistics. */
  softCounts: Record<string, number>;
  /** Every fault the episode injected, in order. */
  faults: ChaosFault[];
  stats: {
    modeledRuns: number;
    terminalRuns: number;
    waitingRuns: number;
    missingRuns: number;
    knownBatches: number;
    modeledBulks: number;
    indexRows: number;
    faultCount: number;
    workloadErrors: number;
  };
}

/** Decoded run output, or `undefined` when there is none or it will not parse. */
function output(snapshot: RunSnapshot | undefined): unknown {
  if (!snapshot?.output) return undefined;
  try {
    return superjson.parse(snapshot.output);
  } catch {
    return undefined;
  }
}

/** A run snapshot reduced to what a failure dump needs. */
function dumpRun(snapshot: RunSnapshot | undefined): Record<string, unknown> | undefined {
  if (!snapshot) return undefined;
  return {
    id: snapshot.id,
    taskId: snapshot.taskId,
    status: snapshot.status,
    queueName: snapshot.queueName,
    runAttempts: snapshot.runAttempts,
    error: snapshot.error,
    batchId: snapshot.batchId,
    parentRunId: snapshot.parentRunId,
    replayOf: snapshot.replayOf,
    createdAt: snapshot.createdAt,
    startedAt: snapshot.startedAt,
    finishedAt: snapshot.finishedAt,
    steps: snapshot.steps
      .filter((e) => e.seq >= 0)
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        status: e.status,
        attempts: e.attempts,
        resumeAt: e.resumeAt,
      })),
  };
}

class Checks {
  readonly hard: Violation[] = [];
  readonly soft: Violation[] = [];

  fail(invariant: string, message: string, detail?: Record<string, unknown>): void {
    this.hard.push({ invariant, severity: "hard", message, detail });
  }

  warn(invariant: string, message: string, detail?: Record<string, unknown>): void {
    this.soft.push({ invariant, severity: "soft", message, detail });
  }
}

/**
 * Sweep the engine against the model. Call it after chaos is disarmed and the
 * drain window has passed: every invariant here is an end-state statement, and
 * asking any of them mid-flight would report normal progress as damage.
 */
export async function checkInvariants(
  engine: TestEngine,
  model: ChaosModel
): Promise<CheckReport> {
  const checks = new Checks();
  const env = engine.bindings;
  // The campaign disarms chaos before draining, which discards the live log,
  // so the model carries the copy taken at disarm time.
  const faults = model.faultLog;

  // Snapshot every modeled run once. Later invariants read from this map
  // rather than calling again, so the check sees one consistent end state.
  const snapshots = new Map<RunId, RunSnapshot | undefined>();
  for (const runId of model.runs.keys()) {
    snapshots.set(
      runId,
      await runs.get(runId, { env }).catch(() => undefined)
    );
  }

  // 0. The episode actually happened.
  //
  // An episode whose workload recorded nothing is not a clean episode, it is
  // an episode that never ran: a runtime that has given out fails every call,
  // the generator records each one as a workload error, and the model ends up
  // empty. Every invariant below then passes over nothing and the campaign
  // reports a pass. This check is first so that reading cannot happen.
  if (model.runs.size === 0 && model.actionTrace.length > 0) {
    checks.fail(
      "episode-recorded-nothing",
      `the workload drew ${model.actionTrace.length} actions and recorded no runs at all, ` +
        `so the engine was unreachable for the whole episode rather than well behaved`,
      { workloadErrors: model.workloadErrors.slice(0, 10), actions: model.actionTrace.length }
    );
  }

  let terminalRuns = 0;
  let waitingRuns = 0;
  let missingRuns = 0;

  // 1. Every run the model created is terminal, or legitimately parked on a
  //    wait the model never completed.
  for (const [runId, record] of model.runs) {
    if (record.error !== undefined) continue; // The trigger itself failed.
    const snapshot = snapshots.get(runId);
    if (!snapshot) {
      missingRuns += 1;
      if (record.canceled) {
        // A run canceled before it ever dispatched has no object: the cancel
        // wrote a tombstone and the queue item was swept. That is correct.
        checks.warn("run-canceled-predispatch", `run ${runId} was canceled before dispatch`, {
          runId,
          taskId: record.taskId,
        });
        continue;
      }
      checks.fail(
        "run-missing",
        `run ${runId} (${record.taskId}) has no object after the drain window: it was accepted by a queue and never dispatched`,
        { runId, record, queue: record.queue }
      );
      continue;
    }
    if (isTerminalStatus(snapshot.status)) {
      terminalRuns += 1;
      continue;
    }
    if (snapshot.status === "waiting") {
      waitingRuns += 1;
      if (record.wait === "left-open") continue; // Parked on purpose.
      checks.fail(
        "run-stranded-waiting",
        `run ${runId} (${record.taskId}) is still waiting, but the model ${
          record.wait === "completed"
            ? `completed its token "${record.tokenId}"`
            : record.wait === "times-out"
              ? `advanced past its wait timeout`
              : "never parked it on a wait"
        }`,
        { runId, record, run: dumpRun(snapshot) }
      );
      continue;
    }
    checks.fail(
      "run-not-terminal",
      `run ${runId} (${record.taskId}) ended in "${snapshot.status}" after the drain window`,
      { runId, record, run: dumpRun(snapshot) }
    );
  }

  // 1b. A run that failed owes the hub its `run.failed` alert, as a duty it
  //     retries until the hub takes it, and the hub delivers every
  //     occurrence of an unthrottled rule. So every such run's alert reaches
  //     the capture channel, at least once.
  const owed = [...model.runs.values()].filter(
    (r) => r.expectAlert === true && r.error === undefined && snapshots.get(r.runId)?.status === "failed"
  );
  const alerted = () =>
    new Set(cxAlerts.filter((a) => a.type === "run.failed").map((a) => a.runId));
  //
  //     Elapsed time alone cannot decide this: after enough failed drives the
  //     duty's next retry is minutes away, and a wait shorter than that calls
  //     a run that is still retrying a loss. So once the plain wait is over,
  //     each run still missing its alert is asked, from its stored duty list
  //     and alarm, whether delivery is still owed and a retry is coming. The
  //     wait goes on until that retry has come due and had time to land, and
  //     no further: chaos is disarmed by now, so a retry that comes due
  //     delivers. What remains is a real loss, and the detail says which:
  //     the duty was discharged and nothing arrived, the duty is owed with no
  //     retry armed, or the retry came and went.
  let undelivered = owed.filter((r) => !alerted().has(r.runId));
  const alertStart = Date.now();
  let alertDeadline = alertStart + ALERT_WAIT_MS;
  const alertCeiling = alertStart + ALERT_WAIT_MS + DUTY_RETRY_CEILING_MS + DUTY_RETRY_SLACK_MS;
  for (;;) {
    undelivered = undelivered.filter((r) => !alerted().has(r.runId));
    if (undelivered.length === 0) break;
    if (Date.now() >= alertDeadline) {
      let retryDue = 0;
      for (const record of undelivered) {
        const duty = await alertDutyState(engine, record.runId);
        if (duty?.retryAt !== undefined) retryDue = Math.max(retryDue, duty.retryAt + DUTY_RETRY_SLACK_MS);
      }
      if (retryDue <= Date.now() || Date.now() >= alertCeiling) break;
      alertDeadline = Math.min(retryDue, alertCeiling);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  for (const record of undelivered) {
    const duty = await alertDutyState(engine, record.runId);
    const why =
      duty === undefined
        ? "its duty list could not be read"
        : !duty.owed
          ? "its alert duty was discharged and nothing arrived"
          : duty.alarmAt === null
            ? "its alert duty is still owed and no retry is armed"
            : duty.retryAt === undefined
              ? `its alert duty is still owed and the run's alarm is ${duty.alarmAt - Date.now()}ms away, past any retry`
              : "its alert duty is still owed after its retry came due";
    checks.fail(
      "alert-undelivered",
      `run ${record.runId} (${record.taskId}) failed and its run.failed alert never reached a channel: ${why}`,
      { runId: record.runId, duty, run: dumpRun(snapshots.get(record.runId)) }
    );
  }

  // 2. Idempotency: a duplicated key produced exactly one run.
  for (const [key, seen] of model.idempotency) {
    if (seen.length < 2) continue;
    const distinct = [...new Set(seen)];
    if (distinct.length !== 1) {
      checks.fail(
        "idempotency-duplicate-run",
        `idempotency key "${key}" was used ${seen.length} times and produced ${distinct.length} distinct runs`,
        {
          key,
          runIds: distinct,
          runs: distinct.map((id) => dumpRun(snapshots.get(id))),
        }
      );
      continue;
    }
    const snapshot = snapshots.get(distinct[0]!);
    if (snapshot && snapshot.idempotencyKey !== undefined && snapshot.idempotencyKey !== key) {
      checks.fail(
        "idempotency-key-mismatch",
        `run ${distinct[0]} reports idempotency key "${snapshot.idempotencyKey}", the model used "${key}"`,
        { key, run: dumpRun(snapshot) }
      );
    }
  }

  // 3. Batches.
  const batchList = knownBatches(model);
  for (const record of batchList) {
    const detail = await batches.get(record.batchId, { env }).catch(() => undefined);
    const progress = detail?.progress;
    if (!progress) {
      checks.fail(
        "batch-object-missing",
        `batch ${record.batchId} has no live progress after the drain window`,
        { batch: record, source: detail?.source }
      );
      continue;
    }
    checkOneBatch(checks, record, progress, snapshots);
  }

  // 3b. Awaited children: a completed parent has no child it did not wait on.
  //
  // A `cx-chain` parent awaits its children one at a time, each through a
  // `$spawn` step whose memo entry is written after the queue answers. A
  // lost answer, or a parent reset before the write, sends the next pass
  // into the spawn again, and it must ask for the child that already exists
  // rather than make a second one. A second one shows up as a run naming the
  // parent that the parent's memo never waits on: the customer's task ran
  // twice. Only completed parents are judged, because a parent that was
  // canceled or failed mid-spawn can leave one behind legitimately.
  //
  // The children come from the index, which is best effort, so a lost row
  // can hide a duplicate but never invent one. A row is written only by a run
  // that exists, so every row this flags is a real extra run.
  //
  // A `cx-fork` parent waits on two children from two branches whose calls a
  // later pass can reach in another order than the pass that spawned them, so
  // the same holds for it, and each branch must have got its own child back:
  // a branch holding the other's output is a call that lost its child.
  const chainParents = new Map<RunId, Set<string>>();
  for (const [runId, record] of model.runs) {
    if (record.taskId !== "cx-chain" && record.taskId !== "cx-fork") continue;
    const snapshot = snapshots.get(runId);
    if (snapshot?.status !== "completed") continue;
    chainParents.set(
      runId,
      new Set(
        snapshot.steps
          .filter((e) => e.kind === "token" && e.tokenId?.startsWith("$child:"))
          .map((e) => e.tokenId!.slice("$child:".length))
      )
    );
    if (record.taskId === "cx-fork") {
      let out: unknown;
      try {
        out = snapshot.output === undefined ? undefined : superjson.parse(snapshot.output);
      } catch {
        out = snapshot.output;
      }
      const { a, b } = (out ?? {}) as { a?: number; b?: number };
      if (a !== 0 || b !== 2) {
        checks.fail(
          "child-crossed",
          `completed cx-fork ${runId} reports ${JSON.stringify(out)}: a branch did not get the ` +
            `child it asked for, so its call lost its child to the other branch`,
          { parent: dumpRun(snapshot) }
        );
      }
    }
  }
  // 3c. Fire-and-forget children: a completed parent has one child per
  // trigger it made.
  //
  // A `cx-fire` parent starts its children with a plain `trigger` and waits
  // after each, so every trigger line is replayed on later passes. The memo
  // records each call's child under a `$trigger:` entry, and a replay, a lost
  // enqueue reply, or a reset before the entry was written must all come back
  // to that child. A run naming the parent that no entry records is a trigger
  // that made a second child. The same index caveat as above applies.
  const fireParents = new Map<RunId, Set<string>>();
  for (const [runId, record] of model.runs) {
    if (record.taskId !== "cx-fire") continue;
    const snapshot = snapshots.get(runId);
    if (snapshot?.status !== "completed") continue;
    const recorded = new Set<string>();
    for (const e of snapshot.steps) {
      if (!e.id.startsWith("$trigger:") || e.result === undefined) continue;
      try {
        recorded.add((superjson.parse(e.result) as { runId: string }).runId);
      } catch {
        // An unreadable entry records nothing; its child is then flagged.
      }
    }
    fireParents.set(runId, recorded);
  }
  if (chainParents.size > 0 || fireParents.size > 0) {
    let listed: IndexRow[] = [];
    try {
      listed = await readForCheck(() => listAllRuns(env));
    } catch (err) {
      checks.fail(
        "check-read-failed",
        `the run listing the child checks read threw ${CHECK_READ_ATTEMPTS} times, so no child was checked: ${String(err)}`,
        { parents: [...chainParents.keys(), ...fireParents.keys()].slice(0, 25) }
      );
    }
    for (const row of listed) {
      if (row.parentRunId === undefined) continue;
      const waited = chainParents.get(row.parentRunId);
      if (waited !== undefined && !waited.has(row.runId)) {
        checks.fail(
          "child-not-awaited",
          `run ${row.runId} (${row.taskId}) names completed parent ${row.parentRunId} (cx-chain or cx-fork), ` +
            `which never waited on it: a spawn made a second child`,
          {
            child: row,
            parent: dumpRun(snapshots.get(row.parentRunId)),
            waited: [...waited],
          }
        );
      }
      const fired = fireParents.get(row.parentRunId);
      if (fired !== undefined && !fired.has(row.runId)) {
        checks.fail(
          "child-not-recorded",
          `run ${row.runId} (${row.taskId}) names completed parent ${row.parentRunId} (cx-fire), ` +
            `whose memo records no trigger of it: a trigger made a second child`,
          {
            child: row,
            parent: dumpRun(snapshots.get(row.parentRunId)),
            recorded: [...fired],
          }
        );
      }
    }
  }

  // 4. Bulk actions.
  for (const record of model.bulks) {
    if (record.error !== undefined || record.bulkId === undefined) continue;
    if (!record.confirmed) continue; // Resting in awaiting-confirmation by design.
    const detail = await bulk.get(record.bulkId, { env, limit: 500 }).catch(() => undefined);
    if (!detail) {
      checks.fail("bulk-record-missing", `bulk action ${record.bulkId} has no record`, {
        bulk: record,
      });
      continue;
    }
    const bulkRecord = detail.bulk;
    if (bulkRecord.status !== "completed" && bulkRecord.status !== "aborted") {
      checks.fail(
        "bulk-not-terminal",
        `bulk ${record.kind} ${record.bulkId} rests in "${bulkRecord.status}" after the drain window`,
        { bulk: record, record: bulkRecord, members: detail.members.slice(0, 20) }
      );
    }
    const summed = bulkRecord.done + bulkRecord.skipped + bulkRecord.failed;
    if (summed + bulkRecord.pending !== bulkRecord.matched) {
      checks.fail(
        "bulk-counters-disagree",
        `bulk ${record.bulkId}: done+skipped+failed+pending (${summed}+${bulkRecord.pending}) does not equal matched (${bulkRecord.matched})`,
        { bulk: record, record: bulkRecord }
      );
    }
    if (
      (bulkRecord.status === "completed" || bulkRecord.status === "aborted") &&
      summed !== bulkRecord.matched
    ) {
      checks.fail(
        "bulk-finished-with-pending",
        `bulk ${record.bulkId} finished as "${bulkRecord.status}" with ${bulkRecord.pending} members still pending`,
        { bulk: record, record: bulkRecord, members: detail.members.slice(0, 20) }
      );
    }
    // Every replay member's created run must exist and be terminal.
    if (record.kind === "replay") {
      for (const member of detail.members) {
        if (member.createdRunId === undefined) continue;
        const created = await runs.get(member.createdRunId, { env }).catch(() => undefined);
        if (!created) {
          checks.fail(
            "bulk-replay-run-missing",
            `bulk replay ${record.bulkId} recorded run ${member.createdRunId} for source ${member.runId}, but no such run exists`,
            { bulk: record, member }
          );
          continue;
        }
        if (!isTerminalStatus(created.status) && created.status !== "waiting") {
          checks.fail(
            "bulk-replay-run-not-terminal",
            `bulk replay ${record.bulkId} created run ${member.createdRunId} which ended in "${created.status}"`,
            { bulk: record, member, run: dumpRun(created) }
          );
        }
      }
    }
  }

  // 5. Queues: nothing executing, nothing due, no lane accounting left behind.
  for (const name of model.queues) {
    const shards = await shardStats(checks, engine, name);
    for (const [shard, stats] of shards.entries()) {
      if (!stats) continue;
      if (stats.executing > 0) {
        checks.fail(
          "queue-executing-after-drain",
          `queue "${name}" shard ${shard} still reports ${stats.executing} executing after the drain window`,
          { queue: name, shard, stats }
        );
      }
      if (stats.duePending > 0) {
        checks.fail(
          "queue-due-after-drain",
          `queue "${name}" shard ${shard} still has ${stats.duePending} due pending items after the drain window`,
          { queue: name, shard, stats }
        );
      }
      if (stats.paused && !model.pausedQueues.has(name)) {
        checks.fail(
          "queue-left-paused",
          `queue "${name}" shard ${shard} is paused and the model resumed it`,
          { queue: name, shard, stats }
        );
      }
      if (stats.pending + stats.executing + stats.parked === 0 && stats.lanes > 0) {
        checks.fail(
          "queue-lane-leak",
          `queue "${name}" shard ${shard} holds no items but still accounts for ${stats.lanes} lanes`,
          { queue: name, shard, stats }
        );
      }
      // The lane records admission reads (`queue_lane`) agree with the items.
      // A count too high starves a lane and one too low runs it over its
      // limit, so a disagreement is a correctness failure even when the
      // drain happened to finish.
      const lanes = await laneRecords(checks, engine, queueShardDOName(engine.internalEnv, name, shard));
      if (lanes && JSON.stringify(lanes.stored) !== JSON.stringify(lanes.expected)) {
        checks.fail(
          "queue-lane-records",
          `queue "${name}" shard ${shard} holds lane records that disagree with its items`,
          { queue: name, shard, stored: lanes.stored, expected: lanes.expected }
        );
      }
    }
  }

  // The queue checks run after every action (see `checkQueuesMidFlight`):
  // a lane over its limit, or lane records that disagreed with the items,
  // at any moment of the episode.
  for (const v of model.midFlight.violations) checks.fail(v.invariant, v.message, v.detail);
  // Every default-lane count the shards recounted and found wrong. The
  // campaign has each ask recount, so a drift is found at the next ask.
  for (const drift of model.queueWatch?.drifts ?? []) {
    checks.fail("queue-default-lane-drift", `a queue shard's default-lane count drifted: ${drift}`, { drift });
  }

  // 6. Waitpoints: a completed token is no longer listed as outstanding.
  //
  // Soft, and the reason matters. This started as a hard check, and it fired
  // on a campaign run at rate zero with no faults injected at all, which
  // settles what it is measuring: not damage from a fault, but a plain
  // ordering race between the run registering its token in the directory and
  // the completion unregistering it. The directory is documented best effort
  // and nothing about waiting, completing, or timing out reads it, so a stale
  // row costs a listing and never costs correctness. It is counted rather than
  // failed, and reported, because a row that says "outstanding" forever is
  // worth someone's attention even though it is not a correctness bug.
  for (const token of model.completedTokens) {
    const row = await waitpoints.get(token, { env }).catch(() => undefined);
    if (row === undefined) continue;
    checks.warn(
      "waitpoint-completed-still-listed",
      `token "${token}" was completed but the directory still lists it as "${row.state}"`,
      { token, row }
    );
  }

  // Dynamic schedules: each schedule object, once it owes its directories
  // nothing, agrees with both of them. The shard directory lists exactly the
  // schedules whose object holds one, with the object's owner and state, and
  // each owner directory lists exactly the schedules labelled with that
  // owner. A schedule still owing a write after the wait is reported, not
  // failed: its alarm is what delivers it, and the check cannot tell a retry
  // armed a minute out from one that is lost.
  if (model.dynSchedules.size > 0) {
    await checkDynamicSchedules(checks, engine, model);
  }

  // Soft sweep. Nothing below can fail an episode.
  let indexRows = 0;
  try {
    const listed = await listAllRuns(env);
    const indexed = new Set(listed.map((row) => row.runId));
    indexRows = indexed.size;
    const expected = [...model.runs.keys()].filter(
      (id) => model.runs.get(id)!.error === undefined
    );
    const missing = expected.filter((id) => !indexed.has(id));
    if (missing.length > 0) {
      checks.warn(
        "index-rows-missing",
        `${missing.length} of ${expected.length} modeled runs have no index row`,
        { missing: missing.slice(0, 25), total: expected.length }
      );
    }
  } catch (err) {
    checks.warn("index-query-failed", `index query threw: ${String(err)}`);
  }

  try {
    const listed = await batches.list({ env, limit: 500 });
    const rows = new Set(listed.map((row) => row.batchId));
    const missing = batchList.filter((b) => !rows.has(b.batchId));
    if (missing.length > 0) {
      checks.warn(
        "batch-directory-rows-missing",
        `${missing.length} of ${batchList.length} known batches have no directory row`,
        { missing: missing.map((b) => b.batchId) }
      );
    }
  } catch (err) {
    checks.warn("batch-directory-failed", `batch directory listing threw: ${String(err)}`);
  }

  try {
    const listed = await bulk.list({ env, limit: 500 });
    const rows = new Set(listed.map((row) => row.bulkId));
    const expected = model.bulks.filter((b) => b.error === undefined && b.bulkId !== undefined);
    const missing = expected.filter((b) => !rows.has(b.bulkId));
    if (missing.length > 0) {
      checks.warn(
        "bulk-directory-rows-missing",
        `${missing.length} of ${expected.length} bulk actions have no directory row`,
        { missing: missing.map((b) => b.bulkId) }
      );
    }
  } catch (err) {
    checks.warn("bulk-directory-failed", `bulk directory listing threw: ${String(err)}`);
  }

  // Tag fan-out, on a sample: asking for every tag would cost a round trip per
  // run, and a sample is enough to measure a loss rate.
  const tagSample = [...model.tags].slice(0, 12);
  let tagMisses = 0;
  for (const tag of tagSample) {
    try {
      const listed = await runs.list({ env, tag, limit: 100 });
      if (listed.runs.length === 0) tagMisses += 1;
    } catch {
      tagMisses += 1;
    }
  }
  if (tagMisses > 0) {
    checks.warn(
      "tag-listing-empty",
      `${tagMisses} of ${tagSample.length} sampled tags list no runs`,
      { sampled: tagSample.length }
    );
  }

  const softCounts: Record<string, number> = {};
  for (const violation of checks.soft) {
    softCounts[violation.invariant] = (softCounts[violation.invariant] ?? 0) + 1;
  }

  return {
    seed: model.seed,
    rate: model.rate,
    internalEnv: model.internalEnv,
    hard: checks.hard,
    soft: checks.soft,
    softCounts,
    faults,
    stats: {
      modeledRuns: model.runs.size,
      terminalRuns,
      waitingRuns,
      missingRuns,
      knownBatches: batchList.length,
      modeledBulks: model.bulks.length,
      indexRows,
      faultCount: faults.length,
      workloadErrors: model.workloadErrors.length,
    },
  };
}

interface DynObjectState {
  active: boolean;
  id?: string;
  externalId?: string;
  everyMs?: number;
  directoryPending?: boolean;
}

async function checkDynamicSchedules(
  checks: Checks,
  engine: TestEngine,
  model: ChaosModel
): Promise<void> {
  const env = engine.bindings;
  const ns = engine.namespace;
  const stubOf = (id: string) => ns.get(ns.idFromName(scheduleDOName(engine.internalEnv, `cx-dyn::${id}`)));
  const readObject = (id: string): Promise<DynObjectState> =>
    (stubOf(id) as unknown as { scheduleState(): Promise<DynObjectState> }).scheduleState();

  const objects = new Map<string, DynObjectState>();
  const deadline = Date.now() + SCHEDULE_DIR_WAIT_MS;
  for (;;) {
    for (const id of model.dynSchedules.keys()) {
      try {
        objects.set(id, await readObject(id));
      } catch (err) {
        checks.fail("dynamic-schedule-unreadable", `schedule "${id}" threw on read: ${String(err)}`);
        return;
      }
    }
    const pending = [...objects].filter(([, o]) => o.directoryPending).map(([id]) => id);
    if (pending.length === 0 || Date.now() >= deadline) break;
    for (const id of pending) await runDurableObjectAlarm(stubOf(id)).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 250));
  }

  const listAll = async (opts: { externalId?: string }): Promise<DynamicSchedule[]> => {
    const rows: DynamicSchedule[] = [];
    let cursor: string | undefined;
    do {
      const page = await schedules.list({ env, task: "cx-dyn", limit: 500, cursor, ...opts });
      rows.push(...page.schedules);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return rows;
  };
  let everything: DynamicSchedule[];
  const byOwner = new Map<string, DynamicSchedule[]>();
  try {
    everything = await listAll({});
    for (const owner of DYN_SCHEDULE_OWNERS) byOwner.set(owner, await listAll({ externalId: owner }));
  } catch (err) {
    checks.fail("dynamic-schedule-list-failed", `schedules.list threw: ${String(err)}`);
    return;
  }
  const listed = new Map(everything.map((row) => [row.id, row]));

  for (const [id, object] of objects) {
    const record = model.dynSchedules.get(id)!;
    const present = object.id !== undefined;
    // The model is the campaign's own account. Where it is certain, the
    // object has to match it whatever the directories say.
    if (record.certain) {
      const wrong =
        record.present !== present ||
        (present &&
          (record.active !== object.active || record.externalId !== object.externalId));
      if (wrong) {
        checks.fail(
          "dynamic-schedule-disagrees-with-model",
          `schedule "${id}" is ${JSON.stringify(object)} but the campaign left it ${JSON.stringify(record)}`,
          { id, object, record }
        );
      }
    }
    if (object.directoryPending) {
      checks.fail(
        "dynamic-schedule-directory-pending",
        `schedule "${id}" still owes its directories a write ${SCHEDULE_DIR_WAIT_MS} ms after the drain, with its alarm fired`,
        { id, object }
      );
      continue;
    }
    const row = listed.get(id);
    const rowWrong = present
      ? row === undefined ||
        row.active !== object.active ||
        row.externalId !== object.externalId ||
        row.everyMs !== object.everyMs
      : row !== undefined;
    if (rowWrong) {
      checks.fail(
        "dynamic-schedule-shard-disagrees",
        `schedule "${id}" is ${JSON.stringify(object)} but its shard directory lists ${JSON.stringify(row)}`,
        { id, object, row }
      );
    }
    for (const [owner, rows] of byOwner) {
      const ownerRow = rows.find((r) => r.id === id);
      const should = present && object.externalId === owner;
      if (should !== (ownerRow !== undefined) || (ownerRow && ownerRow.active !== object.active)) {
        checks.fail(
          "dynamic-schedule-owner-disagrees",
          `schedule "${id}" is ${JSON.stringify(object)} but owner "${owner}" lists ${JSON.stringify(ownerRow)}`,
          { id, owner, object, ownerRow }
        );
      }
    }
  }
  for (const row of everything) {
    if (!objects.has(row.id)) {
      checks.fail(
        "dynamic-schedule-unknown-row",
        `the shard directory lists "${row.id}", which the campaign never created`,
        { row }
      );
    }
  }
}

/** Batch invariants, split out because there are several of them per batch. */
function checkOneBatch(
  checks: Checks,
  record: { batchId: string; expectedMembers: number; parentRunId?: RunId; waited: boolean },
  progress: BatchProgress,
  snapshots: Map<RunId, RunSnapshot | undefined>
): void {
  const where = { batch: record, progress };
  if (!progress.sealed) {
    checks.fail("batch-unsealed", `batch ${record.batchId} was never sealed`, where);
    return;
  }
  if (progress.total !== record.expectedMembers) {
    checks.fail(
      "batch-total-mismatch",
      `batch ${record.batchId} reports total ${progress.total}, the model appended ${record.expectedMembers}`,
      where
    );
  }
  const summed = progress.succeeded + progress.failed + progress.canceled;
  if (summed !== progress.settled) {
    checks.fail(
      "batch-counters-disagree",
      `batch ${record.batchId}: succeeded+failed+canceled (${summed}) does not equal settled (${progress.settled})`,
      where
    );
  }
  if (progress.total !== undefined && progress.created < progress.total) {
    checks.fail(
      "batch-members-not-created",
      `batch ${record.batchId} created ${progress.created} of ${progress.total} member runs`,
      where
    );
  }
  if (progress.total !== undefined && progress.settled > progress.total) {
    checks.fail(
      "batch-oversettled",
      `batch ${record.batchId} settled ${progress.settled} members of ${progress.total}`,
      where
    );
  }
  if (!progress.done) {
    checks.fail(
      "batch-not-done",
      `batch ${record.batchId} is not done: ${progress.settled} of ${progress.total} members settled`,
      where
    );
    return;
  }
  if (!progress.notified) {
    checks.fail(
      "batch-not-notified",
      `batch ${record.batchId} is done but never notified its parent (${progress.notifyAttempts} attempts)`,
      where
    );
  }
  // A waiting parent was woken exactly once, with the batch's own summary.
  if (!record.waited || record.parentRunId === undefined) return;
  const parent = snapshots.get(record.parentRunId);
  if (!parent || parent.status !== "completed") return; // Covered by invariant 1.
  const summary = output(parent) as
    | { total?: number; succeeded?: number; failed?: number; canceled?: number }
    | undefined;
  if (!summary || typeof summary.total !== "number") {
    checks.fail(
      "batch-parent-no-summary",
      `batch ${record.batchId}: parent ${record.parentRunId} completed without a batch summary`,
      { ...where, parent: dumpRun(parent) }
    );
    return;
  }
  if (summary.total !== record.expectedMembers) {
    checks.fail(
      "batch-parent-wrong-total",
      `batch ${record.batchId}: parent woke with total ${summary.total}, the model appended ${record.expectedMembers}`,
      { ...where, summary, parent: dumpRun(parent) }
    );
  }
  const parentSummed =
    (summary.succeeded ?? 0) + (summary.failed ?? 0) + (summary.canceled ?? 0);
  if (parentSummed !== summary.total) {
    checks.fail(
      "batch-parent-summary-disagrees",
      `batch ${record.batchId}: parent woke with succeeded+failed+canceled (${parentSummed}) not equal to total (${summary.total})`,
      { ...where, summary, parent: dumpRun(parent) }
    );
  }
}

/**
 * Whether a failed run still owes its `run.failed` alert, read from the run
 * object's own storage. Read in place rather than through `getState`, which
 * re-drives an owed duty list and would make the checker the thing that
 * delivers it. `retryAt` is the run's alarm when the alert is owed and the
 * alarm is close enough to be the duty's retry; an alarm further out than the
 * retry ladder ever arms is something else, such as retention.
 */
async function alertDutyState(
  engine: TestEngine,
  runId: RunId
): Promise<{ owed: boolean; attempts: number; alarmAt: number | null; retryAt?: number } | undefined> {
  const stub = engine.namespace.get(
    engine.namespace.idFromName(runDOName(engine.internalEnv, runId))
  ) as unknown as DurableObjectStub;
  try {
    return await runInDurableObject(stub, async (_instance, state) => {
      // The duty list is a field of the run record, in the run object's
      // key-value storage (see the engine's `run-store.ts`).
      const record = state.storage.kv.get<{ duties?: { p: string[]; a: number } }>("run")?.duties;
      const owed = record?.p.includes("alert") ?? false;
      const alarmAt = await state.storage.getAlarm();
      const retryAt =
        owed && alarmAt !== null && alarmAt <= Date.now() + DUTY_RETRY_CEILING_MS ? alarmAt : undefined;
      return { owed, attempts: record?.a ?? 0, alarmAt, retryAt };
    });
  } catch {
    return undefined;
  }
}

/**
 * The queue checks run after every action, with chaos armed: on each shard of
 * each queue the episode used, inside the shard, so the reading is one
 * moment of its storage. No lane may hold more executing items than the
 * shard's limit, a lane's own (each concurrency key has the queue's full
 * limit, and so does the default lane); and the lane records admission reads
 * must agree with the items at every moment, not only after the drain.
 * Either failing is a hard violation, kept on the model for the sweep. The
 * same reading counts the lanes found at their limit with a due item waiting
 * in them, which is the contention the keyed-lane actions are there to make.
 */
export async function checkQueuesMidFlight(engine: TestEngine, model: ChaosModel, step: number, action: string): Promise<void> {
  const flight = model.midFlight;
  for (const name of model.queues) {
    const def = CX_QUEUES.find((q) => q.name === name)?.def;
    const shards = def?.shards ?? 1;
    for (let shard = 0; shard < shards; shard++) {
      const doName = queueShardDOName(engine.internalEnv, name, shard);
      const stub = engine.namespace.get(engine.namespace.idFromName(doName)) as unknown as DurableObjectStub;
      let seen:
        | {
            limit: number | undefined;
            executing: Array<{ lane: string; n: number }>;
            fullWithDue: string[];
            records: { stored: LaneRow[]; expected: LaneRow[] } | undefined;
          }
        | undefined;
      try {
        seen = await runInDurableObject(stub, async (_instance, state) => {
          const sql = state.storage.sql;
          const tables = new Set(
            sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name))
          );
          if (!tables.has("queue_item")) return undefined;
          const meta = (key: string) =>
            tables.has("_rm_meta")
              ? (sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray()[0]?.value as string | undefined)
              : undefined;
          const config = JSON.parse(meta("queue_config") ?? "null") as { concurrency?: number; shards?: number } | null;
          const total = config?.concurrency ?? def?.concurrency;
          const limit = total === undefined ? undefined : Math.ceil(total / (config?.shards ?? def?.shards ?? 1));
          const executing = sql
            .exec(`SELECT concurrency_key, COUNT(*) AS n FROM queue_item WHERE state = 'executing' GROUP BY 1`)
            .toArray()
            .map((r) => ({ lane: r.concurrency_key === null ? "" : `.${String(r.concurrency_key)}`, n: Number(r.n) }));
          const now = Date.now() + Number(meta("clock_offset") ?? 0);
          const due = new Set(
            sql
              .exec(`SELECT DISTINCT concurrency_key AS k FROM queue_item WHERE state = 'pending' AND score <= ?`, now)
              .toArray()
              .map((r) => (r.k === null ? "" : `.${String(r.k)}`))
          );
          const fullWithDue = limit === undefined ? [] : executing.filter((e) => e.n >= limit && due.has(e.lane)).map((e) => e.lane);
          return { limit, executing, fullWithDue, records: tables.has("queue_lane") ? laneRecordsIn(sql) : undefined };
        });
      } catch {
        // A shard that cannot be read now, under faults, is read again after
        // the next action; the sweep after the drain reads it for certain.
        continue;
      }
      if (seen === undefined) continue;
      flight.snapshots++;
      for (const lane of seen.fullWithDue) {
        if (lane === "") flight.fullWithDue.default++;
        else flight.fullWithDue.keyed++;
      }
      const over = seen.limit === undefined ? [] : seen.executing.filter((e) => e.n > seen!.limit!);
      if (over.length > 0) {
        flight.violations.push({
          invariant: "queue-lane-over-limit",
          message: `after action ${step} (${action}), queue "${name}" shard ${shard} ran a lane over its limit of ${seen.limit}`,
          detail: { queue: name, shard, step, action, limit: seen.limit, executing: seen.executing },
        });
      }
      const records = seen.records;
      if (records && JSON.stringify(records.stored) !== JSON.stringify(records.expected)) {
        flight.violations.push({
          invariant: "queue-lane-records-mid-flight",
          message: `after action ${step} (${action}), queue "${name}" shard ${shard} held lane records that disagree with its items`,
          detail: { queue: name, shard, step, action, stored: records.stored, expected: records.expected },
        });
      }
    }
  }
}

interface StatsStub {
  stats(): Promise<QueueStats>;
}

interface LaneRow {
  lane: string;
  executing: number;
  head: number | null;
  rhead: number | null;
}

/**
 * A queue shard's lane records next to the ones its items call for, worked
 * out from `queue_item` rather than by the engine's own check.
 */
function laneRecordsIn(sql: SqlStorage): { stored: LaneRow[]; expected: LaneRow[] } {
  const byLane = (a: LaneRow, b: LaneRow) => (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0);
  const expected = new Map<string, LaneRow>();
  for (const r of sql
    .exec(`SELECT concurrency_key AS k, state, score, started, metered FROM queue_item`)
    .toArray()) {
    if (r.state !== "pending" && r.state !== "executing") continue;
    const lane = r.k === null ? "" : `.${String(r.k)}`;
    let row = expected.get(lane);
    if (!row) expected.set(lane, (row = { lane, executing: 0, head: null, rhead: null }));
    const score = Number(r.score);
    if (r.state === "executing") row.executing++;
    else {
      if (row.head === null || score < row.head) row.head = score;
      if (Number(r.started) === 1 && r.metered === null && (row.rhead === null || score < row.rhead)) {
        row.rhead = score;
      }
    }
  }
  const stored = sql
    .exec(`SELECT lane, executing, head, rhead FROM queue_lane`)
    .toArray()
    .map((r) => ({
      lane: String(r.lane),
      executing: Number(r.executing),
      head: r.head === null ? null : Number(r.head),
      rhead: r.rhead === null ? null : Number(r.rhead),
    }));
  // The engine keeps a record for a keyed lane only, and only while it
  // has a waiting item or two or more executing (`LANE_TRIGGERS`); the
  // default lane never has one.
  const kept = [...expected.values()].filter((r) => r.lane !== "" && (r.head !== null || r.executing >= 2));
  return { stored: stored.sort(byLane), expected: kept.sort(byLane) };
}

/**
 * A queue shard's lane records next to the ones its items call for, worked
 * out here from `queue_item` rather than by the engine's own check. Undefined
 * for a shard with no lane table, and for one that cannot be read, which is
 * failed as `check-read-failed`.
 */
async function laneRecords(
  checks: Checks,
  engine: TestEngine,
  doName: string
): Promise<{ stored: LaneRow[]; expected: LaneRow[] } | undefined> {
  try {
    return await readForCheck(() => {
      const stub = engine.namespace.get(engine.namespace.idFromName(doName)) as unknown as DurableObjectStub;
      return runInDurableObject(stub, async (_instance, state) => {
        const sql = state.storage.sql;
        const table = sql
          .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_lane'`)
          .toArray();
        return table.length === 0 ? undefined : laneRecordsIn(sql);
      });
    });
  } catch (err) {
    checks.fail(
      "check-read-failed",
      `the lane records of ${doName} threw ${CHECK_READ_ATTEMPTS} times, so they were not checked: ${String(err)}`,
      { doName }
    );
    return undefined;
  }
}

/**
 * Per-shard stats for one queue, read straight from the shard objects. The SDK
 * listing sums across shards, and a lane leak on one shard is easier to read
 * when the shards are apart. A shard whose stats cannot be read is undefined,
 * and failed as `check-read-failed`.
 */
async function shardStats(
  checks: Checks,
  engine: TestEngine,
  name: string
): Promise<Array<QueueStats | undefined>> {
  let shards: number;
  try {
    const listed = await readForCheck(() => queues.list({ env: engine.bindings }));
    shards = listed.find((q) => q.name === name)?.shards ?? 1;
  } catch (err) {
    checks.fail(
      "check-read-failed",
      `the queue listing threw ${CHECK_READ_ATTEMPTS} times, so queue "${name}" was not checked: ${String(err)}`,
      { queue: name }
    );
    return [];
  }
  const out: Array<QueueStats | undefined> = [];
  for (let shard = 0; shard < shards; shard++) {
    const doName = queueShardDOName(engine.internalEnv, name, shard);
    try {
      out.push(
        await readForCheck(() =>
          (engine.namespace.get(engine.namespace.idFromName(doName)) as unknown as StatsStub).stats()
        )
      );
    } catch (err) {
      checks.fail(
        "check-read-failed",
        `the stats of ${doName} threw ${CHECK_READ_ATTEMPTS} times, so it was not checked: ${String(err)}`,
        { queue: name, shard }
      );
      out.push(undefined);
    }
  }
  return out;
}

/**
 * A report rendered for a test failure message: the seed and rate first, then
 * every hard violation with its dump, then the fault log. Everything the
 * orchestrator needs to replay the episode is in this string.
 */
export function formatReport(report: CheckReport, model: ChaosModel): string {
  const lines: string[] = [];
  lines.push(
    `chaos episode seed=${report.seed} rate=${report.rate} env=${report.internalEnv}`
  );
  lines.push(`model: ${JSON.stringify(summarizeModel(model))}`);
  lines.push(`stats: ${JSON.stringify(report.stats)}`);
  if (report.hard.length > 0) {
    lines.push(`HARD violations (${report.hard.length}):`);
    for (const violation of report.hard) {
      lines.push(`  [${violation.invariant}] ${violation.message}`);
      if (violation.detail) lines.push(`    ${JSON.stringify(violation.detail)}`);
    }
  }
  if (report.soft.length > 0) {
    lines.push(`SOFT losses (${report.soft.length}):`);
    for (const violation of report.soft) {
      lines.push(`  [${violation.invariant}] ${violation.message}`);
    }
  }
  if (model.workloadErrors.length > 0) {
    lines.push(`workload errors (${model.workloadErrors.length}):`);
    for (const err of model.workloadErrors.slice(0, 25)) lines.push(`  ${err}`);
  }
  lines.push(`cross-DO calls seen: ${JSON.stringify(model.methodCounts)}`);
  lines.push(`fault log (${report.faults.length}):`);
  for (const fault of report.faults.slice(0, 60)) {
    lines.push(
      `  #${fault.ordinal} ${fault.mode} ${fault.role} ${fault.target}.${fault.method}()`
    );
  }
  return lines.join("\n");
}
