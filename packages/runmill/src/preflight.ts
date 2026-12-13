/**
 * The pre-deploy check: which tasks have runs that have not settled, and of
 * those, which hold recorded steps a change to the task's body replays
 * against. It reads the queue shards, where every such run holds an item, and
 * never opens a run object.
 */
import {
  appsDOName,
  EngineError,
  PREFLIGHT_PAGE_DEFAULT,
  PREFLIGHT_PAGE_MAX,
  preflightQueues,
  queueDirDOName,
  queueShardKey,
  retryDOCall,
  type PreflightReport,
} from "@runmill/engine";
import { resolveTarget } from "./env";
import { queueShardsOf } from "./queue";
import { knownQueues } from "./queues";
import { getRegisteredTask } from "./registry";

export {
  mergePreflightReports,
  type PreflightReport,
  type PreflightTask,
  type PreflightVersion,
} from "@runmill/engine";

export interface PreflightOptions {
  /**
   * Only these task ids. Omit to report every task with a run that has not
   * settled. A deploy pipeline that knows which tasks a change touched passes
   * those.
   */
  tasks?: string[];
  /** Continue after a previous page: its `next`. */
  cursor?: string;
  /**
   * Queue shards to read in this call, 1 to 1,000. Each is one subrequest.
   * The default of 40 keeps a page inside the Workers Free plan's 50.
   */
  limit?: number;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

interface QueueDirStub {
  queueDirList(args: { env: string }): Promise<string[]>;
}

interface AppsServedStub {
  appTasksServed(args: { env: string; taskIds: string[] }): Promise<string[]>;
}

/**
 * Count the runs that have not settled, per task: where they stand, the code
 * version their latest pass ran on, how many drifted, and how long the
 * longest wait has to go. Runs their queue never dispatched are counted
 * apart, under `notStarted`: they have nothing recorded, so any version of
 * the task body is safe for them, though they will run on it.
 *
 * With `tasks`, the report also says which of them this deployment serves,
 * under `knownTasks`, so a caller can tell a misspelled id, which nothing
 * serves and no run holds, from a task that simply has no runs.
 *
 * One call reads one page of queue shards. A report with `next` is not the
 * whole environment: call again with `cursor: report.next` until it is absent,
 * and combine the pages with `mergePreflightReports`.
 *
 * ```ts
 * const pages = [await preflight({ tasks: ["send-receipt"] })];
 * while (pages.at(-1)!.next) {
 *   pages.push(await preflight({ tasks: ["send-receipt"], cursor: pages.at(-1)!.next }));
 * }
 * const report = mergePreflightReports(pages);
 * ```
 */
export async function preflight(opts: PreflightOptions = {}): Promise<PreflightReport> {
  const limit = opts.limit ?? PREFLIGHT_PAGE_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > PREFLIGHT_PAGE_MAX) {
    throw new EngineError(`preflight limit must be a whole number from 1 to ${PREFLIGHT_PAGE_MAX} (got ${limit})`);
  }
  const { envName, ns } = resolveTarget(opts.env, "preflight");
  const keys = await preflightShardKeys(ns, envName);
  const start = opts.cursor === undefined ? 0 : keys.findIndex((key) => key > opts.cursor!);
  const page = start === -1 ? [] : keys.slice(start, start + limit);
  const report = await preflightQueues(ns, { env: envName, shardKeys: page, taskIds: opts.tasks });
  if (opts.tasks && opts.tasks.length > 0) report.knownTasks = await knownTaskIds(ns, envName, opts.tasks);
  if (start !== -1 && start + limit < keys.length) report.next = page[page.length - 1];
  return report;
}

/**
 * Which of `taskIds` this deployment serves: the Worker's own registry, then
 * one read of the app registry for the rest.
 */
async function knownTaskIds(ns: DurableObjectNamespace, envName: string, taskIds: string[]): Promise<string[]> {
  const known = taskIds.filter((id) => getRegisteredTask(id) !== undefined);
  const rest = taskIds.filter((id) => getRegisteredTask(id) === undefined);
  if (rest.length > 0) {
    const served = await retryDOCall(() => {
      const stub = ns.get(ns.idFromName(appsDOName(envName))) as unknown as AppsServedStub;
      return stub.appTasksServed({ env: envName, taskIds: rest });
    });
    known.push(...rest.filter((id) => served.includes(id)));
  }
  return [...new Set(known)].sort();
}

/**
 * Every queue shard that may hold a run, sorted so pages are stable: the
 * shards of every queue this deployment configures, and every shard the
 * environment's queue directory lists. The directory is what reaches a queue
 * this deployment no longer names, such as the default queue of a task it
 * removed, which is exactly where that task's runs wait. Configuration covers
 * a shard whose join to the directory has not landed yet.
 */
async function preflightShardKeys(ns: DurableObjectNamespace, envName: string): Promise<string[]> {
  const keys = new Set<string>();
  for (const queue of knownQueues()) {
    for (let shard = 0; shard < queueShardsOf(queue); shard++) keys.add(queueShardKey(queue, shard));
  }
  const listed = await retryDOCall(() => {
    const stub = ns.get(ns.idFromName(queueDirDOName(envName))) as unknown as QueueDirStub;
    return stub.queueDirList({ env: envName });
  });
  for (const key of listed) keys.add(key);
  return [...keys].sort();
}
