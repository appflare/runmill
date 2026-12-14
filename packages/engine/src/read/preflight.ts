import { retryDOCall } from "../retry-call";
import { queueDOName } from "../do/naming";

/**
 * The pre-deploy check reads the queues, not the run index.
 *
 * Every run that has not settled holds an item on the queue shard that
 * dispatched it, from the moment it is triggered until its terminal state
 * removes it: queued, delayed, running, parked on a sleep, a token, a child or
 * a retry backoff, and parked as `pending-version`. A shard holds only its
 * unsettled runs, so the count costs one grouped query per shard however long
 * the runs have been parked.
 *
 * The count is as good as the list of shards and the moment it was taken. A
 * shard nothing configures is reached only through the queue directory, which
 * a new shard joins on the dispatch after its first item; a trigger that lands
 * after a shard was read is not in the report; and a run started without a
 * queue, which only a test does, holds no item. Where the check has to guess,
 * it guesses towards "in flight": only an item that was never dispatched
 * counts as not started.
 */

/**
 * One group of a queue shard's items: the runs of one task that stand in the
 * same place, last ran on the same code, and share a drift marker. A shard
 * answers with a handful of these however many items it holds.
 */
export interface PreflightGroup {
  taskId: string;
  /**
   * Where the runs stand as their queue sees them. `queued` is an item that
   * was never dispatched; `waiting` is a run parked on a sleep, a token, a
   * child or a retry backoff, or one waiting for a slot to resume.
   */
  state: "queued" | "running" | "waiting" | "pending-version";
  /** Code version of the runs' latest pass, as they last reported it. */
  codeVersion?: string;
  codeTag?: string;
  drifted: boolean;
  runs: number;
  /** Latest time a timed wait among the runs resumes, in epoch milliseconds. */
  lastResumeAt?: number;
  /** Runs parked on a wait with no end time, such as a token with no timeout. */
  openWaits: number;
  /** When the oldest of those parked, in epoch milliseconds. */
  oldestOpenWaitAt?: number;
}

/** Runs in flight that last ran on one code version. */
export interface PreflightVersion {
  /**
   * Version id of the runs' latest pass. Absent when the runs have not
   * reported one: a run still in its first pass, or a pass on code with no
   * version metadata.
   */
  codeVersion?: string;
  /** The tag a Worker deploy set with `--tag`, when it set one. */
  codeTag?: string;
  runs: number;
  drifted: number;
}

/** One task's runs that have not settled, as the pre-deploy check reports them. */
export interface PreflightTask {
  taskId: string;
  /**
   * Runs their queue has dispatched and that have not settled. These may
   * hold recorded steps a changed task body replays against, or be running
   * one right now.
   */
  inFlight: number;
  running: number;
  waiting: number;
  pendingVersion: number;
  /** Runs in flight that already recorded replay drift. */
  drifted: number;
  /** Runs in flight by the code version of their latest pass, most runs first. */
  versions: PreflightVersion[];
  /**
   * Latest time a timed wait among the runs in flight resumes, in epoch
   * milliseconds. Absent when none of them waits on a timer.
   */
  lastResumeAt?: number;
  /** Runs in flight parked on a wait with no end time. */
  openWaits: number;
  /** When the oldest of those parked, in epoch milliseconds. */
  oldestOpenWaitAt?: number;
  /**
   * Runs their queue has never dispatched: delayed, or held by a full lane, a
   * rate limit or a paused queue. They have no run object and nothing
   * recorded, so no change to the task body can break them, and they are not
   * in `inFlight`. They will still run, on whatever code is deployed when
   * they start.
   */
  notStarted: number;
}

export interface PreflightReport {
  env: string;
  checkedAt: number;
  /** Tasks with at least one run that has not settled, most runs in flight first. */
  tasks: PreflightTask[];
  totals: { inFlight: number; drifted: number; notStarted: number };
  /** Queue shards this report read. */
  shards: number;
  /**
   * Of the task ids the check was asked about, the ones this deployment
   * serves: tasks the Worker registers and tasks a registered app serves.
   * Present only when the check named tasks. A requested id missing here and
   * absent from `tasks` is most likely a typo: nothing serves it and no run
   * of it exists, so a gate that passes on it checked nothing. A removed task
   * whose runs are still draining is missing here too, but has runs.
   */
  knownTasks?: string[];
  /**
   * Present when more queue shards remain. Pass it back as `cursor` and
   * merge the pages with `mergePreflightReports`; a report with `next` is not
   * the whole environment.
   */
  next?: string;
}

/** Queue shards one page reads unless the caller asks for another size. */
export const PREFLIGHT_PAGE_DEFAULT = 40;
/** The most queue shards one page may read. */
export const PREFLIGHT_PAGE_MAX = 1_000;

/**
 * Shards read at once. A Worker invocation may have six connections waiting
 * at a time, so more in flight only queue behind those.
 */
const PREFLIGHT_CONCURRENCY = 6;

interface QueuePreflightStub {
  queuePreflight(args: { env: string; queue: string; taskIds?: string[] }): Promise<PreflightGroup[]>;
}

/**
 * Count the runs that have not settled on these queue shards, per task: one
 * grouped read per shard and nothing else, never a run object. The caller
 * names the shards and pages through them; see `preflight` in the SDK.
 */
export async function preflightQueues(
  ns: DurableObjectNamespace,
  query: { env: string; shardKeys: string[]; taskIds?: string[] }
): Promise<PreflightReport> {
  const checkedAt = Date.now();
  const taskIds = query.taskIds && query.taskIds.length > 0 ? query.taskIds : undefined;
  const groups: PreflightGroup[] = [];
  for (let i = 0; i < query.shardKeys.length; i += PREFLIGHT_CONCURRENCY) {
    const wave = await Promise.all(
      query.shardKeys.slice(i, i + PREFLIGHT_CONCURRENCY).map((key) =>
        retryDOCall(() => {
          const stub = ns.get(ns.idFromName(queueDOName(query.env, key))) as unknown as QueuePreflightStub;
          return stub.queuePreflight({ env: query.env, queue: key, taskIds });
        })
      )
    );
    for (const slice of wave) groups.push(...slice);
  }
  const tasks = summarizePreflightGroups(groups);
  return { env: query.env, checkedAt, tasks, totals: totalsOf(tasks), shards: query.shardKeys.length };
}

/** Fold grouped items from every shard into one entry per task. */
function summarizePreflightGroups(groups: PreflightGroup[]): PreflightTask[] {
  const byTask = new Map<string, PreflightTask>();
  for (const g of groups) {
    const task = taskEntry(byTask, g.taskId);
    if (g.state === "queued") {
      task.notStarted += g.runs;
      continue;
    }
    task.inFlight += g.runs;
    if (g.state === "running") task.running += g.runs;
    else if (g.state === "pending-version") task.pendingVersion += g.runs;
    else task.waiting += g.runs;
    if (g.drifted) task.drifted += g.runs;
    task.openWaits += g.openWaits;
    task.lastResumeAt = maxOf(task.lastResumeAt, g.lastResumeAt);
    task.oldestOpenWaitAt = minOf(task.oldestOpenWaitAt, g.oldestOpenWaitAt);
    addVersion(task, { codeVersion: g.codeVersion, codeTag: g.codeTag, runs: g.runs, drifted: g.drifted ? g.runs : 0 });
  }
  return finish(byTask);
}

/**
 * Combine reports over different queue shards, such as the pages of one
 * check. Every count is a sum and every time an extreme, so the order of the
 * pages does not matter. The result carries the last report's `next`.
 */
export function mergePreflightReports(reports: PreflightReport[]): PreflightReport {
  if (reports.length === 0) throw new Error("mergePreflightReports needs at least one report");
  const byTask = new Map<string, PreflightTask>();
  for (const report of reports) {
    for (const t of report.tasks) {
      const task = taskEntry(byTask, t.taskId);
      task.inFlight += t.inFlight;
      task.running += t.running;
      task.waiting += t.waiting;
      task.pendingVersion += t.pendingVersion;
      task.drifted += t.drifted;
      task.openWaits += t.openWaits;
      task.notStarted += t.notStarted;
      task.lastResumeAt = maxOf(task.lastResumeAt, t.lastResumeAt);
      task.oldestOpenWaitAt = minOf(task.oldestOpenWaitAt, t.oldestOpenWaitAt);
      for (const v of t.versions) addVersion(task, v);
    }
  }
  const tasks = finish(byTask);
  const last = reports[reports.length - 1]!;
  const merged: PreflightReport = {
    env: last.env,
    checkedAt: Math.min(...reports.map((r) => r.checkedAt)),
    tasks,
    totals: totalsOf(tasks),
    shards: reports.reduce((n, r) => n + r.shards, 0),
  };
  const known = reports.filter((r) => r.knownTasks !== undefined);
  if (known.length > 0) merged.knownTasks = [...new Set(known.flatMap((r) => r.knownTasks!))].sort();
  if (last.next !== undefined) merged.next = last.next;
  return merged;
}

function taskEntry(byTask: Map<string, PreflightTask>, taskId: string): PreflightTask {
  let task = byTask.get(taskId);
  if (!task) {
    task = {
      taskId,
      inFlight: 0,
      running: 0,
      waiting: 0,
      pendingVersion: 0,
      drifted: 0,
      versions: [],
      openWaits: 0,
      notStarted: 0,
    };
    byTask.set(taskId, task);
  }
  return task;
}

function addVersion(task: PreflightTask, v: PreflightVersion): void {
  const same = task.versions.find((e) => e.codeVersion === v.codeVersion && e.codeTag === v.codeTag);
  if (same) {
    same.runs += v.runs;
    same.drifted += v.drifted;
    return;
  }
  const entry: PreflightVersion = { runs: v.runs, drifted: v.drifted };
  if (v.codeVersion !== undefined) entry.codeVersion = v.codeVersion;
  if (v.codeTag !== undefined) entry.codeTag = v.codeTag;
  task.versions.push(entry);
}

function finish(byTask: Map<string, PreflightTask>): PreflightTask[] {
  const out: PreflightTask[] = [];
  for (const task of byTask.values()) {
    task.versions.sort((a, b) => b.runs - a.runs || (a.codeVersion ?? "").localeCompare(b.codeVersion ?? ""));
    if (task.lastResumeAt === undefined) delete task.lastResumeAt;
    if (task.oldestOpenWaitAt === undefined) delete task.oldestOpenWaitAt;
    out.push(task);
  }
  return out.sort(
    (a, b) => b.inFlight - a.inFlight || b.notStarted - a.notStarted || a.taskId.localeCompare(b.taskId)
  );
}

function totalsOf(tasks: PreflightTask[]): PreflightReport["totals"] {
  return {
    inFlight: tasks.reduce((n, t) => n + t.inFlight, 0),
    drifted: tasks.reduce((n, t) => n + t.drifted, 0),
    notStarted: tasks.reduce((n, t) => n + t.notStarted, 0),
  };
}

const maxOf = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);
const minOf = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);
