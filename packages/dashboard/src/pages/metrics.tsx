/**
 * The metrics screen: one stacked area of runs by status leading the page, a
 * live strip pinned under the header, and the supporting reads underneath.
 *
 * Everything here comes from the bucketed metrics endpoints, plus two small
 * run-list probes for the two counts that have to be current rather than
 * bucketed. Each cell says what it measures, because "Running" over a
 * 24 hour index and "Running" right now are different numbers. Every count
 * is of runs listed in a window, by their status now: the run index files a
 * run under its listing time, so a run listed before the window is in none
 * of them, however recently it changed.
 */
import { Activity, AlertTriangle, CheckCircle2, Layers, XCircle } from "lucide-react";
import { useQueryState } from "nuqs";
import { Link } from "react-router-dom";
import { LatencyBars } from "@/components/charts/latency-bars";
import { Sparkline } from "@/components/charts/sparkline";
import {
  ChartLegend,
  StackedAreaChart,
  type StackedAreaPoint,
  type StackedAreaSeries,
} from "@/components/charts/stacked-area";
import { PageHeader, PageMain, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { RelativeTime } from "@/components/shared/relative-time";
import { Skeleton } from "@/components/ui/skeleton";
import {
  api,
  type AlertActivityRow,
  type QueueDepthSeries,
  type RunsMetrics,
} from "@/lib/api";
import { useEnvironments } from "@/lib/environments";
import { usePoll } from "@/lib/use-poll";
import { METRICS_RANGES, type MetricsRange, metricsRangeParser } from "@/lib/url-state";
import { cn, formatClockTime, formatDuration, truncate } from "@/lib/utils";

/** Every read on this page shares one cadence, and none of it is per-run. */
const POLL_MS = 30_000;

/**
 * Rows a live probe counts. The probe asks the index for runs still in one
 * status, so this caps the answer rather than the work.
 */
const PROBE_LIMIT = 500;

/** Deliveries the feed shows before it hands off to the alerts screen. */
const ACTIVITY_ROWS = 10;

/** Busiest tasks the duration table lists. */
const TASK_ROWS = 12;

/**
 * Stack order, bottom to top. Failures sit on the baseline so their height
 * reads on its own. `canceled` and `pending-version` share one layer because
 * they share one design token: two identical greys in one chart would be a
 * distinction nobody can see, and the tiles below break the two apart.
 */
const RUN_SERIES: StackedAreaSeries[] = [
  {
    key: "failed",
    label: "failed",
    color: "hsl(var(--status-error))",
    swatch: "bg-status-error",
  },
  {
    key: "inactive",
    label: "canceled or pending version",
    color: "hsl(var(--muted-foreground))",
    swatch: "bg-muted-foreground",
  },
  {
    key: "waiting",
    label: "waiting",
    color: "hsl(var(--status-warning))",
    swatch: "bg-status-warning",
  },
  {
    key: "running",
    label: "running",
    color: "hsl(var(--status-active))",
    swatch: "bg-status-active",
  },
  {
    key: "completed",
    label: "completed",
    color: "hsl(var(--status-success))",
    swatch: "bg-status-success",
  },
];

/** Bucket width as the range control would write it. */
function bucketLabel(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return formatDuration(ms);
}

function toAreaPoints(metrics: RunsMetrics): StackedAreaPoint[] {
  return metrics.series.map((point) => ({
    at: point.at,
    values: {
      failed: point.counts.failed,
      inactive: point.counts.canceled + point.counts["pending-version"],
      waiting: point.counts.waiting,
      running: point.counts.running,
      completed: point.counts.completed,
    },
  }));
}

function totalRuns(metrics: RunsMetrics): number {
  return Object.values(metrics.totals).reduce((sum, value) => sum + value, 0);
}

/* ------------------------------------------------------------------- header */

function RangeControl({
  range,
  onChange,
}: {
  range: MetricsRange;
  onChange: (next: MetricsRange) => void;
}) {
  return (
    <div className="flex items-center border border-border" aria-label="Metrics range">
      {METRICS_RANGES.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={range === option}
          onClick={() => onChange(option)}
          className={cn(
            "px-2.5 py-1 font-mono text-[11px]",
            range === option
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {option}
        </button>
      ))}
    </div>
  );
}

/* --------------------------------------------------------------- live strip */

function StripCell({
  label,
  value,
  title,
  tone,
  pending,
}: {
  label: string;
  value: string;
  /** What the cell measures, in full. */
  title: string;
  tone?: "error" | "warning" | "active";
  pending?: boolean;
}) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col justify-center px-3 first:pl-3 sm:px-4 sm:first:pl-6" title={title}>
      <span className="truncate text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      {pending === true ? (
        <Skeleton className="mt-0.5 h-4 w-12" />
      ) : (
        <span
          className={cn(
            "truncate font-mono text-sm font-medium tabular-nums",
            tone === "error" && "text-status-error",
            tone === "warning" && "text-status-warning",
            tone === "active" && "text-status-active"
          )}
        >
          {value}
        </span>
      )}
    </div>
  );
}

function LiveStrip({
  range,
  metrics,
  queueCount,
  live,
}: {
  range: MetricsRange;
  metrics: RunsMetrics | undefined;
  queueCount: number | undefined;
  live: { running: number; waiting: number } | undefined;
}) {
  const busiest = metrics?.tasks[0];
  const probeNote = `Runs in this status now among those listed in the last 24 hours, up to ${PROBE_LIMIT}. A run listed before that is not counted, however long it has been running or waiting.`;

  // The cells keep their width and the strip scrolls sideways rather than
  // crushing six numbers into a phone. Nothing changes above the width where
  // they already fit.
  return (
    <div className="flex h-14 shrink-0 items-stretch divide-x divide-border overflow-x-auto border-b border-border bg-muted/30">
      <StripCell
        label="Running, listed 24h"
        value={live === undefined ? "0" : live.running.toLocaleString()}
        title={probeNote}
        tone={live !== undefined && live.running > 0 ? "active" : undefined}
        pending={live === undefined}
      />
      <StripCell
        label="Waiting, listed 24h"
        value={live === undefined ? "0" : live.waiting.toLocaleString()}
        title={probeNote}
        tone={live !== undefined && live.waiting > 0 ? "warning" : undefined}
        pending={live === undefined}
      />
      <StripCell
        label={`Failed, listed ${range}`}
        value={metrics === undefined ? "0" : metrics.totals.failed.toLocaleString()}
        title={`Runs listed in the last ${range} that failed.`}
        tone={metrics !== undefined && metrics.totals.failed > 0 ? "error" : undefined}
        pending={metrics === undefined}
      />
      <StripCell
        label={busiest === undefined ? "P95 busiest task" : `P95 ${truncate(busiest.taskId, 18)}`}
        value={
          busiest?.p95 === undefined ? "no samples" : formatDuration(busiest.p95)
        }
        title={
          busiest === undefined
            ? `95th percentile execution time of the busiest task, over finished runs listed in the last ${range}.`
            : `95th percentile execution time of ${busiest.taskId}, the task with the most runs listed in the last ${range}, over ${busiest.sampled.toLocaleString()} of them that finished.`
        }
        pending={metrics === undefined}
      />
      <StripCell
        label={`Runs listed ${range}`}
        value={metrics === undefined ? "0" : totalRuns(metrics).toLocaleString()}
        title={`Runs listed in the last ${range}, each in the bucket it was listed in, by its status now.`}
        pending={metrics === undefined}
      />
      <StripCell
        label="Queues"
        value={queueCount === undefined ? "0" : queueCount.toLocaleString()}
        title="Queues this deployment declares, whether or not they sampled depth in this range."
        pending={queueCount === undefined}
      />
      <div className="flex flex-1 shrink-0 items-center justify-end gap-4 pl-4 pr-3 sm:pr-6">
        <span className="hidden text-[10px] uppercase tracking-wider text-muted-foreground lg:inline">
          runs per {metrics === undefined ? "bucket" : bucketLabel(metrics.bucketMs)}
        </span>
        <Sparkline
          points={
            metrics === undefined
              ? []
              : metrics.series.map((point) => ({ at: point.at, value: point.total }))
          }
          since={metrics?.since ?? 0}
          until={metrics?.until ?? 1}
          ariaLabel="Total runs per bucket over the selected range"
          className="w-40"
        />
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- stat tiles */

function StatTile({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone?: "error" | "success" | "muted";
}) {
  return (
    <div className="min-w-0 bg-background p-3">
      <div className="truncate text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </div>
      <div
        className={cn(
          "mt-1 truncate text-xl font-semibold tabular-nums",
          tone === "error" && "text-status-error",
          tone === "success" && "text-status-success"
        )}
        title={value}
      >
        {value}
      </div>
      <div className="truncate font-mono text-[10px] text-muted-foreground" title={hint}>
        {hint}
      </div>
    </div>
  );
}

function StatTiles({ metrics, range }: { metrics: RunsMetrics; range: MetricsRange }) {
  const totals = metrics.totals;
  const finished = totals.completed + totals.failed;
  const busiest = metrics.tasks[0];
  const peak = metrics.series.reduce(
    (best, point) => (point.total > best.total ? point : best),
    metrics.series[0] ?? { at: metrics.since, total: 0 }
  );

  return (
    <div className="grid grid-cols-2 gap-px bg-border md:grid-cols-3 lg:grid-cols-6">
      <StatTile
        label="Completed"
        value={totals.completed.toLocaleString()}
        hint={`of runs listed in the last ${range}`}
        tone={totals.completed > 0 ? "success" : undefined}
      />
      <StatTile
        label="Failed"
        value={totals.failed.toLocaleString()}
        hint={finished === 0 ? "no finished runs" : `of ${finished.toLocaleString()} finished, listed in the last ${range}`}
        tone={totals.failed > 0 ? "error" : undefined}
      />
      <StatTile
        label="Canceled"
        value={totals.canceled.toLocaleString()}
        hint={
          totals["pending-version"] > 0
            ? `plus ${totals["pending-version"].toLocaleString()} pending version`
            : `of runs listed in the last ${range}`
        }
      />
      <StatTile
        label="Success rate"
        value={finished === 0 ? "n/a" : `${Math.round((totals.completed / finished) * 100)}%`}
        hint={`completed of finished, listed in the last ${range}`}
      />
      <StatTile
        label="Busiest task"
        value={busiest === undefined ? "none" : busiest.taskId}
        hint={busiest === undefined ? `no runs listed in the last ${range}` : `${busiest.runs.toLocaleString()} runs listed`}
      />
      <StatTile
        label={`Peak ${bucketLabel(metrics.bucketMs)} bucket`}
        value={peak.total.toLocaleString()}
        hint={peak.total === 0 ? "no runs yet" : `from ${formatClockTime(peak.at)}`}
      />
    </div>
  );
}

/* ------------------------------------------------------------- task durations */

function TaskDurations({ metrics, range }: { metrics: RunsMetrics; range: MetricsRange }) {
  const rows = metrics.tasks.slice(0, TASK_ROWS);
  const max = Math.max(...rows.map((task) => task.p95 ?? 0), 1);

  return (
    <section className="border border-border p-3">
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Duration per task
        </h3>
        <div className="ml-auto flex gap-3 text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 bg-status-active" /> p50
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 bg-status-warning" /> p95
          </span>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          No run listed in the last {range} has finished.
        </p>
      ) : (
        // The five columns need more width than a phone has, so the table
        // scrolls inside the card rather than pushing the page sideways.
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-xs">
          <thead>
            <tr className="border-b border-dashed border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
              <th className="py-1.5 pr-3 font-medium">Task</th>
              <th className="py-1.5 pr-3 font-medium">p50 and p95</th>
              <th className="py-1.5 pr-3 text-right font-medium">p50 / p95</th>
              <th className="py-1.5 pr-3 text-right font-medium">Runs</th>
              <th className="py-1.5 text-right font-medium">Sampled</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((task) => (
              <tr key={task.taskId} className="border-b border-border/50 last:border-b-0">
                <td className="max-w-48 truncate py-1.5 pr-3 font-mono text-[11px]" title={task.taskId}>
                  {task.taskId}
                </td>
                <td className="py-1.5 pr-3">
                  <LatencyBars p50={task.p50} p95={task.p95} max={max} />
                </td>
                <td className="whitespace-nowrap py-1.5 pr-3 text-right font-mono tabular-nums text-muted-foreground">
                  {task.p50 === undefined || task.p95 === undefined
                    ? "not sampled"
                    : `${formatDuration(task.p50)} / ${formatDuration(task.p95)}`}
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums">
                  {task.runs.toLocaleString()}
                </td>
                <td className="py-1.5 text-right tabular-nums text-muted-foreground">
                  {task.sampled.toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
          </table>
        </div>
      )}

      <p className="mt-2 text-[11px] text-muted-foreground">
        Durations sample finished runs listed in the last {range}: a run listed before
        it, or still running, is not in them.
      </p>
      {metrics.tasks.length > rows.length && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          Showing the {rows.length} busiest of {metrics.tasks.length} tasks.
        </p>
      )}
      {metrics.truncated && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          At least one task finished more than {metrics.sampleCap.toLocaleString()} runs listed
          in this range, so its percentiles come from the newest listed{" "}
          {metrics.sampleCap.toLocaleString()}. Run counts stay exact.
        </p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------- queue depth */

function QueueRow({
  queue,
  since,
  until,
}: {
  queue: QueueDepthSeries;
  since: number;
  until: number;
}) {
  const latest = queue.points[queue.points.length - 1];
  // One scale for both lines, so pending and executing compare inside a queue.
  const max = Math.max(
    1,
    ...queue.points.map((point) => Math.max(point.pending, point.executing))
  );

  return (
    <div className="border-b border-border/50 py-2 last:border-b-0">
      <div className="flex items-baseline gap-2">
        <span className="truncate font-mono text-[11px]" title={queue.name}>
          {queue.name}
        </span>
        <span className="text-[10px] text-muted-foreground">
          {queue.shards} {queue.shards === 1 ? "shard" : "shards"}
        </span>
        {queue.points.length === 0 && (
          <span className="ml-auto text-[10px] text-muted-foreground">
            no depth samples in this range
          </span>
        )}
      </div>
      <div className="mt-1 space-y-1">
        {(
          [
            { key: "pending", label: "pending", tone: "active" as const },
            { key: "executing", label: "executing", tone: "success" as const },
          ] as const
        ).map((line) => (
          <div key={line.key} className="flex items-center gap-3">
            <span className="w-16 shrink-0 text-[10px] text-muted-foreground">{line.label}</span>
            <Sparkline
              points={queue.points.map((point) => ({ at: point.at, value: point[line.key] }))}
              since={since}
              until={until}
              max={max}
              tone={line.tone}
              height={18}
              ariaLabel={`${queue.name} ${line.label} depth over the selected range`}
              className="flex-1"
            />
            <span className="w-10 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
              {latest === undefined ? "0" : latest[line.key].toLocaleString()}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function QueueDepth({
  queues,
  since,
  until,
  range,
}: {
  queues: QueueDepthSeries[];
  since: number;
  until: number;
  range: MetricsRange;
}) {
  return (
    <section className="border border-border p-3">
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        Queue depth
      </h3>
      <p className="mb-2 text-[11px] text-muted-foreground">
        Shards sample as they dispatch, so a quiet stretch leaves no point and the
        rightmost number is the newest sample, not a live reading.
      </p>
      {queues.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          No queue reported depth in the last {range}.
        </p>
      ) : (
        <div>
          {queues.map((queue) => (
            <QueueRow key={queue.name} queue={queue} since={since} until={until} />
          ))}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------ alert activity */

function ActivityIcon({ status }: { status: AlertActivityRow["status"] }) {
  if (status === "sent") {
    return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-success" />;
  }
  if (status === "failed") {
    return <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning" />;
  }
  return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-error" />;
}

function AlertActivity({ rows }: { rows: AlertActivityRow[] }) {
  return (
    <section className="border border-border p-3">
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Alert activity
        </h3>
        <Link to="/alerts" className="ml-auto text-[11px] text-muted-foreground hover:underline">
          All alerts
        </Link>
      </div>
      {rows.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          No alert has been delivered yet.
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.seq} className="flex gap-2">
              <ActivityIcon status={row.status} />
              <div className="min-w-0">
                <div className="truncate font-mono text-[11px]">{row.eventType}</div>
                <div className="truncate text-[11px] text-muted-foreground" title={row.detail}>
                  {row.kind} to {row.channel}
                  {row.status === "sent" ? "" : `, ${row.status}`}
                </div>
              </div>
              <RelativeTime
                timestamp={row.at}
                className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground"
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* -------------------------------------------------------------------- page */

export function MetricsPage() {
  const [range, setRange] = useQueryState("mrange", metricsRangeParser);
  const { current } = useEnvironments();

  const runsState = usePoll(() => api.metrics.runs(range), [range], POLL_MS);
  const queuesState = usePoll(() => api.metrics.queues(range), [range], POLL_MS);
  const liveState = usePoll(
    async () => {
      const [running, waiting] = await Promise.all([
        api.runs.list({ status: "running", limit: PROBE_LIMIT }),
        api.runs.list({ status: "waiting", limit: PROBE_LIMIT }),
      ]);
      return { running: running.length, waiting: waiting.length };
    },
    [],
    POLL_MS
  );
  const activityState = usePoll(() => api.alerts.activity(ACTIVITY_ROWS), [], POLL_MS);

  const metrics = runsState.data;
  const queueMetrics = queuesState.data;
  const activity =
    activityState.data === undefined
      ? undefined
      : [...activityState.data].sort((a, b) => b.seq - a.seq).slice(0, ACTIVITY_ROWS);
  const errors = [runsState.error, queuesState.error, liveState.error, activityState.error].filter(
    (message): message is string => message !== undefined
  );

  return (
    <>
      <PageHeader>
        <PageTitle title="Metrics" subtitle={current?.name} />
        <RangeControl range={range} onChange={(next) => void setRange(next)} />
      </PageHeader>

      <LiveStrip
        range={range}
        metrics={metrics}
        queueCount={queueMetrics?.queues.length}
        live={liveState.data}
      />

      <PageMain className="space-y-4">
        {errors.length > 0 && (
          <p className="text-sm text-status-error">Failed to load metrics: {errors[0]}</p>
        )}

        <section className="border border-border p-3">
          <div className="mb-2 flex flex-wrap items-baseline gap-3">
            <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Runs by status, last {range}
            </h3>
            <ChartLegend series={RUN_SERIES} className="ml-auto" />
          </div>
          {metrics === undefined ? (
            <Skeleton className="h-[220px] w-full" />
          ) : (
            <StackedAreaChart
              series={RUN_SERIES}
              points={toAreaPoints(metrics)}
              height={220}
              unitLabel={`runs per ${bucketLabel(metrics.bucketMs)}`}
              emptyNote={`No runs listed in the last ${range} yet`}
              formatBucket={formatClockTime}
              formatTooltip={(at) =>
                `${formatClockTime(at)} to ${formatClockTime(at + metrics.bucketMs)}`
              }
              ariaLabel={`Runs listed over the last ${range}, stacked by their status now`}
            />
          )}
          <p className="mt-2 text-[11px] text-muted-foreground">
            Each run counts once, in the bucket it was listed in, by its status now. A run
            is listed when it first appears in the runs list: within moments of being
            triggered, or when it starts if it was delayed or waited in a queue.
          </p>
        </section>

        {metrics === undefined ? (
          <div className="grid grid-cols-2 gap-px bg-border md:grid-cols-3 lg:grid-cols-6">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i.toString()} className="bg-background p-3">
                <Skeleton className="h-10 w-full" />
              </div>
            ))}
          </div>
        ) : (
          <StatTiles metrics={metrics} range={range} />
        )}

        {metrics !== undefined && totalRuns(metrics) === 0 && metrics.tasks.length === 0 && (
          <EmptyState
            icon={Activity}
            title={`No runs listed in the last ${range}`}
            description="Trigger a task and this page fills in on the next poll. The charts keep their frame so the shape of the range stays readable."
          />
        )}

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {metrics === undefined ? (
            <Skeleton className="h-64 w-full" />
          ) : (
            <TaskDurations metrics={metrics} range={range} />
          )}

          <div className="space-y-4">
            {queueMetrics === undefined ? (
              <Skeleton className="h-40 w-full" />
            ) : queueMetrics.queues.length === 0 && queuesState.error === undefined ? (
              <section className="border border-border p-3">
                <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Queue depth
                </h3>
                <EmptyState
                  icon={Layers}
                  title="No queues registered"
                  description="Register a task and its queue reports depth here."
                  className="py-6"
                />
              </section>
            ) : (
              <QueueDepth
                queues={queueMetrics.queues}
                since={queueMetrics.since}
                until={queueMetrics.until}
                range={range}
              />
            )}

            {activity === undefined ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <AlertActivity rows={activity} />
            )}
          </div>
        </div>
      </PageMain>
    </>
  );
}
