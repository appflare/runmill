/**
 * Dashboard metrics from application code. Both queries read the same Durable
 * Objects the runs list and the queue list already use, and both return
 * bucketed payloads of a fixed size: the run series aggregates inside each
 * index shard, and queue depth comes from a ring buffer each queue shard keeps
 * on its own dispatch path.
 */
import {
  DEFAULT_METRICS_RANGE,
  QUEUE_DEPTH_SAMPLE_MS,
  metricsRangeMs,
  queryRunsMetrics,
  queueShardDOName,
  retryDOCall,
  type MetricsRange,
  type QueueDepthPoint,
  type QueueDepthSample,
  type QueueDepthSeries,
  type QueuesMetrics,
  type RunsMetrics,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import { resolveTarget } from "./env";
import { queueShardsOf } from "./queue";
import { knownQueues } from "./queues";

// Response shapes live in the engine so the Worker SDK and the browser client
// name them once. They are re-exported here because this is where a caller
// looks for them.
export type { QueueDepthPoint, QueueDepthSeries, QueuesMetrics } from "@runmill/engine";

export interface MetricsOptions {
  /** Window ending now. Defaults to `"24h"`. */
  range?: MetricsRange;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

interface DepthStub {
  depthSeries(args?: { since?: number; limit?: number }): Promise<QueueDepthSample[]>;
}

export const metrics = {
  /**
   * Runs by status over time plus per-task duration percentiles. Counts are
   * exact. Percentiles come from a capped sample of the newest finished runs
   * per task, and `RunsMetrics.truncated` reports when a cap applied. A run
   * that never started (one canceled before its first pass) has no duration
   * and is left out of the percentiles while still being counted.
   */
  async runs(opts: MetricsOptions = {}): Promise<RunsMetrics> {
    const { envName, ns } = resolveTarget(opts.env, "metrics.runs");
    return queryRunsMetrics(ns, { env: envName, range: opts.range }, sdkConfig().index);
  },

  /** Depth series per queue, with each queue's shards summed by sample bucket. */
  async queues(opts: MetricsOptions = {}): Promise<QueuesMetrics> {
    const { envName, ns } = resolveTarget(opts.env, "metrics.queues");
    const range = opts.range ?? DEFAULT_METRICS_RANGE;
    const until = Date.now();
    const since = until - metricsRangeMs(range);
    const names = [...knownQueues()].sort();
    const queues: QueueDepthSeries[] = [];
    for (const name of names) {
      const shards = queueShardsOf(name);
      const merged = new Map<number, QueueDepthPoint>();
      for (let shard = 0; shard < shards; shard++) {
        for (const sample of await shardSamples(ns, envName, name, shard, since)) {
          // Shards sample on their own clocks, so align to the grid before
          // summing. Two shards that sampled 20 seconds apart belong together.
          const at = Math.floor(sample.at / QUEUE_DEPTH_SAMPLE_MS) * QUEUE_DEPTH_SAMPLE_MS;
          const point = merged.get(at);
          if (point) {
            point.pending += sample.pending;
            point.executing += sample.executing;
          } else {
            merged.set(at, { at, pending: sample.pending, executing: sample.executing });
          }
        }
      }
      queues.push({
        name,
        shards,
        points: [...merged.values()].sort((a, b) => a.at - b.at),
      });
    }
    return { range, since, until, bucketMs: QUEUE_DEPTH_SAMPLE_MS, queues };
  },
};

async function shardSamples(
  ns: DurableObjectNamespace,
  envName: string,
  name: string,
  shard: number,
  since: number
): Promise<QueueDepthSample[]> {
  try {
    return await retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(queueShardDOName(envName, name, shard))
      ) as unknown as DepthStub;
      return stub.depthSeries({ since });
    });
  } catch (err) {
    // A shard that never received work has no Durable Object state, which
    // reads as an empty series rather than an error.
    if (err instanceof Error && err.message.includes("not initialized")) return [];
    throw err;
  }
}
