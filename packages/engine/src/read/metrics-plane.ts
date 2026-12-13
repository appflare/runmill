import { retryDOCall } from "../retry-call";
import { indexDOName } from "../do/naming";
import { RUN_STATUSES, type RunStatus } from "../do/model";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  indexTargets,
  type IndexConfig,
} from "./index-plane";

/**
 * Metrics reads over the same sharded index objects the runs list uses. Each
 * index object aggregates its own rows and returns counts plus a small sample
 * of durations, so a metrics request never streams run rows back to the
 * Worker. Every payload on this path is bucketed and capped.
 */

/** Ranges the metrics endpoints accept. */
export const METRICS_RANGES = ["6h", "12h", "24h"] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number];

export const DEFAULT_METRICS_RANGE: MetricsRange = "24h";

const RANGE_MS: Record<MetricsRange, number> = {
  "6h": 21_600_000,
  "12h": 43_200_000,
  "24h": 86_400_000,
};

/** Buckets in a series, before the minimum bucket width applies. */
export const METRICS_BUCKETS = 24;
/** Narrowest bucket a series uses. */
export const MIN_METRICS_BUCKET_MS = 900_000; // 15m
/**
 * Newest duration samples kept per task across the whole range. Each index
 * object applies its own smaller per-shard caps first, so the merged sample is
 * bounded by both.
 */
export const METRICS_TASK_SAMPLE_CAP = 1_000;

export function isMetricsRange(value: string): value is MetricsRange {
  return (METRICS_RANGES as readonly string[]).includes(value);
}

export function metricsRangeMs(range: MetricsRange): number {
  return RANGE_MS[range];
}

/** Bucket width for a range: range/24, never below 15 minutes. */
export function metricsBucketMs(range: MetricsRange): number {
  return Math.max(MIN_METRICS_BUCKET_MS, Math.floor(RANGE_MS[range] / METRICS_BUCKETS));
}

/** One bucket of the runs-by-status series. */
export interface RunsSeriesPoint {
  /** Bucket start in epoch ms. The bucket covers `[at, at + bucketMs)`. */
  at: number;
  /** Runs listed in this bucket (`IndexRow.listedAt`), by their status now. */
  counts: Record<RunStatus, number>;
  /** Sum of `counts`. */
  total: number;
}

/** Duration percentiles and counts for one task over the whole range. */
export interface TaskDurationStats {
  taskId: string;
  /** Runs of this task listed in the range, whatever their status. */
  runs: number;
  /** Rows that carried both a start and a finish stamp and fed the percentiles. */
  sampled: number;
  /** Median execution duration in ms, or `undefined` with no samples. */
  p50?: number;
  /** 95th percentile execution duration in ms, or `undefined` with no samples. */
  p95?: number;
}

export interface RunsMetrics {
  range: MetricsRange;
  /** Inclusive window in epoch ms. */
  since: number;
  until: number;
  bucketMs: number;
  /** Buckets covering the window, oldest first, zero-filled. */
  series: RunsSeriesPoint[];
  /** Status counts over the whole window. */
  totals: Record<RunStatus, number>;
  /** Per-task counts and percentiles, busiest task first. */
  tasks: TaskDurationStats[];
  /**
   * Newest listed rows per task that percentiles may use. A task with more
   * finished runs than this in the window reports approximate percentiles.
   */
  sampleCap: number;
  /**
   * True when a cap dropped duration samples, so at least one task's
   * percentiles come from a subset of the range. Counts stay exact either way.
   */
  truncated: boolean;
}

/**
 * One depth reading for a whole queue, summed over its shards. The queue side
 * of the metrics plane is assembled in the Worker, because only the SDK knows
 * which queues a deployment has and how many shards each one uses. The shapes
 * live here so the engine, the SDK, and the browser client all name them once.
 */
export interface QueueDepthPoint {
  /** Sample bucket start in epoch ms, aligned to a 60 second grid. */
  at: number;
  /** Peak pending depth in the bucket, summed over shards. */
  pending: number;
  /** Peak count of runs holding a slot in the bucket, summed over shards. */
  executing: number;
}

export interface QueueDepthSeries {
  name: string;
  /** Durable Objects the queue spreads across. */
  shards: number;
  /**
   * Samples in the window, oldest first. Shards sample when they dispatch, so
   * a bucket with no activity has no point and an idle queue has none at all.
   */
  points: QueueDepthPoint[];
}

export interface QueuesMetrics {
  range: MetricsRange;
  /** Inclusive window in epoch ms. */
  since: number;
  until: number;
  /** Width of one sample bucket. */
  bucketMs: number;
  /** Every known queue in name order, including ones with no samples. */
  queues: QueueDepthSeries[];
}

/** Aggregate one index object returns. Sizes are capped by the constants above. */
export interface IndexMetricsSlice {
  /** Status counts keyed by bucket index relative to the query's `since`. */
  buckets: Array<{ bucket: number; status: RunStatus; count: number }>;
  /** Row counts per task id in range. */
  tasks: Array<{ taskId: string; runs: number }>;
  /**
   * Execution durations of the newest listed finished runs in range, per
   * task. `at` is the run's listing time, which lets the caller merge
   * slices into one recency ordering.
   */
  samples: Array<{ taskId: string; at: number; durationMs: number }>;
  /** True when a cap dropped duration samples this object could have sent. */
  capped: boolean;
}

export interface RunsMetricsQuery {
  env: string;
  range?: MetricsRange;
  /** Window end, defaulting to now. The window is `[until - range, until]`. */
  until?: number;
}

interface IndexMetricsStub {
  indexMetrics(args: {
    env: string;
    key: string;
    since: number;
    until: number;
    bucketMs: number;
  }): Promise<IndexMetricsSlice>;
}

function zeroCounts(): Record<RunStatus, number> {
  const counts = {} as Record<RunStatus, number>;
  for (const status of RUN_STATUSES) counts[status] = 0;
  return counts;
}

/**
 * Nearest-rank percentile over an ascending array. `p` is a fraction, so 0.95
 * asks for p95. An empty array has no percentile.
 */
export function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Runs-by-status series plus per-task duration percentiles for one
 * environment. Every index object in the window aggregates its own rows, and
 * this function merges the slices: counts add up exactly, and durations are
 * trimmed to the newest `METRICS_TASK_SAMPLE_CAP` per task before the
 * percentiles are taken.
 */
export async function queryRunsMetrics(
  ns: DurableObjectNamespace,
  query: RunsMetricsQuery,
  config: IndexConfig = {}
): Promise<RunsMetrics> {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const indexBucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  const range = query.range ?? DEFAULT_METRICS_RANGE;
  const bucketMs = metricsBucketMs(range);
  const until = query.until ?? Date.now();
  // Align the window to the bucket grid so the newest bucket is a whole one
  // and two requests a few seconds apart return the same bucket starts.
  const lastBucketStart = Math.floor(until / bucketMs) * bucketMs;
  const bucketCount = Math.ceil(metricsRangeMs(range) / bucketMs);
  const since = lastBucketStart - (bucketCount - 1) * bucketMs;

  const targets = indexTargets(since, until, shards, indexBucketMs, config.maxQueryTargets);
  const slices = await Promise.all(
    targets.map(({ bucket, shard }) =>
      retryDOCall(() => {
        const stub = ns.get(
          ns.idFromName(indexDOName(query.env, bucket, shard))
        ) as unknown as IndexMetricsStub;
        return stub.indexMetrics({
          env: query.env,
          key: `${bucket}:${shard}`,
          since,
          until,
          bucketMs,
        });
      })
    )
  );

  const series: RunsSeriesPoint[] = Array.from({ length: bucketCount }, (_, i) => ({
    at: since + i * bucketMs,
    counts: zeroCounts(),
    total: 0,
  }));
  const totals = zeroCounts();
  const runsByTask = new Map<string, number>();
  const samplesByTask = new Map<string, Array<{ at: number; durationMs: number }>>();
  let capped = false;

  for (const slice of slices) {
    for (const row of slice.buckets) {
      const point = series[row.bucket];
      // A row outside the aligned grid is dropped rather than folded into an
      // edge bucket, which would overstate that bucket.
      if (!point) continue;
      point.counts[row.status] = (point.counts[row.status] ?? 0) + row.count;
      point.total += row.count;
      totals[row.status] = (totals[row.status] ?? 0) + row.count;
    }
    for (const task of slice.tasks) {
      runsByTask.set(task.taskId, (runsByTask.get(task.taskId) ?? 0) + task.runs);
    }
    for (const sample of slice.samples) {
      let list = samplesByTask.get(sample.taskId);
      if (!list) samplesByTask.set(sample.taskId, (list = []));
      list.push({ at: sample.at, durationMs: sample.durationMs });
    }
    if (slice.capped) capped = true;
  }

  const tasks: TaskDurationStats[] = [];
  for (const [taskId, runs] of runsByTask) {
    let samples = samplesByTask.get(taskId) ?? [];
    if (samples.length > METRICS_TASK_SAMPLE_CAP) {
      capped = true;
      // Slices arrive newest-first inside one index object but not across
      // them, so order by activity before trimming. The cap then keeps the
      // newest runs rather than whichever object answered first.
      samples.sort((a, b) => b.at - a.at);
      samples = samples.slice(0, METRICS_TASK_SAMPLE_CAP);
    }
    const durations = samples.map((s) => s.durationMs).sort((a, b) => a - b);
    tasks.push({
      taskId,
      runs,
      sampled: durations.length,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
    });
  }
  tasks.sort((a, b) => b.runs - a.runs || a.taskId.localeCompare(b.taskId));

  return {
    range,
    since,
    until,
    bucketMs,
    series,
    totals,
    tasks,
    sampleCap: METRICS_TASK_SAMPLE_CAP,
    truncated: capped,
  };
}
