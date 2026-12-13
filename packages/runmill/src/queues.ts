/**
 * Inspect and control queues from application code. Calls go straight to the
 * queue Durable Objects, so they work inside a Worker without HTTP.
 */
import {
  DEFAULT_CONCURRENCY,
  queueShardDOName,
  retryDOCall,
  type QueueConfig,
  type QueueStats,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import { resolveTarget } from "./env";
import { queueNameOf, queueShardsOf } from "./queue";
import { allRegisteredTasks } from "./registry";

export interface QueueInfo {
  name: string;
  /** Items admitted but not started, including delayed ones. */
  pending: number;
  executing: number;
  /** Runs holding no slot while they wait on a sleep, token, or child. */
  parked: number;
  /**
   * Distinct lanes holding a waiting or executing item, summed over shards.
   * Runs without a concurrency key form one lane, and a sharded queue counts
   * that default lane once per shard that holds unkeyed work. A lane whose
   * runs are all parked is not counted.
   */
  lanes: number;
  /** True only when every shard of the queue is paused. */
  paused: boolean;
  /** Concurrency for the whole queue. Each shard enforces its share. */
  concurrency: number;
  rateLimit?: { max: number; per: number };
  /** Durable Objects this queue spreads across. */
  shards: number;
}

interface QueueControlStub {
  stats(): Promise<QueueStats>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
}

/** Every queue this deployment can dispatch through. */
export function knownQueues(): Set<string> {
  const names = new Set(sdkConfig().queues);
  for (const handle of allRegisteredTasks()) names.add(queueNameOf(handle.def.queue, handle.id));
  return names;
}

const EMPTY: QueueStats = {
  pending: 0,
  executing: 0,
  parked: 0,
  duePending: 0,
  lanes: 0,
  paused: false,
};

function limitsOf(name: string): QueueConfig {
  return sdkConfig().queueConfigs[name] ?? {};
}

function describe(name: string, perShard: QueueStats[]): QueueInfo {
  const limits = limitsOf(name);
  const sum = (pick: (s: QueueStats) => number) => perShard.reduce((n, s) => n + pick(s), 0);
  return {
    name,
    pending: sum((s) => s.pending),
    executing: sum((s) => s.executing),
    parked: sum((s) => s.parked),
    lanes: sum((s) => s.lanes),
    // A queue only counts as paused once no shard admits work.
    paused: perShard.every((s) => s.paused),
    concurrency: limits.concurrency ?? DEFAULT_CONCURRENCY,
    rateLimit: limits.rateLimit,
    shards: perShard.length,
  };
}

/**
 * Run a control method on every shard of a queue and combine the results. A
 * pause or resume must reach all of them, and stats are only meaningful summed.
 */
async function call(
  name: string,
  env: unknown,
  method: keyof QueueControlStub
): Promise<QueueInfo> {
  const { envName, ns } = resolveTarget(env, "queues");
  const stats: QueueStats[] = [];
  for (let shard = 0; shard < queueShardsOf(name); shard++) {
    try {
      stats.push(
        await retryDOCall(() => {
          const stub = ns.get(
            ns.idFromName(queueShardDOName(envName, name, shard))
          ) as unknown as QueueControlStub;
          return stub[method]();
        })
      );
    } catch (err) {
      // A shard that never received work has no Durable Object state and is empty.
      if (err instanceof Error && err.message.includes("not initialized")) stats.push(EMPTY);
      else throw err;
    }
  }
  return describe(name, stats);
}

export const queues = {
  /** Every configured queue and every task's default queue, name-sorted. */
  async list(opts: { env?: unknown } = {}): Promise<QueueInfo[]> {
    const names = [...knownQueues()].sort();
    const infos: QueueInfo[] = [];
    for (const name of names) infos.push(await call(name, opts.env, "stats"));
    return infos;
  },

  /**
   * Stop admitting new runs. The queue keeps accepting and deduplicating
   * triggers, runs already executing finish, and a parked run may still resume.
   * Returns `undefined` for a queue this deployment does not know.
   */
  async pause(name: string, opts: { env?: unknown } = {}): Promise<QueueInfo | undefined> {
    if (!knownQueues().has(name)) return undefined;
    return call(name, opts.env, "pauseQueue");
  },

  /** Admit work again, starting with everything already due. */
  async resume(name: string, opts: { env?: unknown } = {}): Promise<QueueInfo | undefined> {
    if (!knownQueues().has(name)) return undefined;
    return call(name, opts.env, "resumeQueue");
  },
};
