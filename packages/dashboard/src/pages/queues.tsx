/**
 * Queues: one dense row per queue, with the depth history beside the numbers.
 *
 * The list endpoint reports the queue as it stands right now, and the metrics
 * endpoint reports how it got there. The two arrive on different cadences and
 * mean different things, so the row keeps them apart: the counters are live,
 * the sparkline is a 24 hour trail of samples the shards took while they
 * dispatched.
 */
import { Layers, RefreshCw } from "lucide-react";
import { useQueryState } from "nuqs";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Sparkline } from "@/components/charts/sparkline";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type QueueDepthSeries, type QueueInfo } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { searchParser } from "@/lib/url-state";
import { cn } from "@/lib/utils";
import { may, useRole } from "@/lib/role";

/** The counters move with dispatch, so they refresh on the list cadence. */
const POLL_MS = 5_000;

/** Depth samples land on a 60 second grid, so the trail can lag well behind. */
const METRICS_POLL_MS = 60_000;

/** Render the rate limit window the way a queue config declares it. */
function formatWindow(ms: number): string {
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

/**
 * Pausing a queue, held apart from how the queue is drawn. The table row and
 * the card both post the same request and both show the same optimistic row,
 * so the two presentations cannot disagree about what happened.
 */
function useQueueToggle(queue: QueueInfo, onChanged: () => void) {
  const [row, setRow] = useState(queue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // A poll result supersedes the row a pause or resume returned.
  useEffect(() => setRow(queue), [queue]);

  const toggle = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setRow(row.paused ? await api.queues.resume(row.name) : await api.queues.pause(row.name));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Pausing and resuming is an operator's; a viewer sees the state only.
  const allowed = may(useRole(), "POST", `/api/queues/${encodeURIComponent(row.name)}/pause`);
  return { row, busy, error, toggle, allowed };
}

/** Paused and active read the same way in both presentations. */
function StateBadge({ paused }: { paused: boolean }) {
  return paused ? (
    <Badge
      variant="outline"
      className="h-5 border-status-warning/30 bg-status-warning/10 px-1.5 text-[10px] uppercase text-status-warning"
    >
      paused
    </Badge>
  ) : (
    <Badge
      variant="outline"
      className="h-5 border-status-success/30 bg-status-success/10 px-1.5 text-[10px] uppercase text-status-success"
    >
      active
    </Badge>
  );
}

function QueueCard({ queue, onChanged }: { queue: QueueInfo; onChanged: () => void }) {
  const { row, busy, error, toggle, allowed } = useQueueToggle(queue, onChanged);

  return (
    <RecordCard
      className={row.paused ? "bg-status-warning/5" : undefined}
      to={`/runs?queue=${encodeURIComponent(row.name)}`}
      title={<span className="truncate font-mono text-sm">{row.name}</span>}
      trailing={<StateBadge paused={row.paused} />}
      fields={[
        { label: "Pending", value: row.pending.toLocaleString() },
        { label: "Executing", value: row.executing.toLocaleString() },
        { label: "Parked", value: row.parked.toLocaleString() },
        { label: "Concurrency", value: row.concurrency.toLocaleString() },
        { label: "Shards", value: row.shards.toLocaleString() },
        {
          label: "Rate limit",
          value:
            row.rateLimit === undefined
              ? "none"
              : `${row.rateLimit.max} / ${formatWindow(row.rateLimit.per)}`,
        },
      ]}
      actions={
        <>
          {allowed && (
            <Button
              variant="outline"
              size="sm"
              className="tap h-9 px-3 text-xs"
              disabled={busy}
              onClick={() => void toggle()}
            >
              {row.paused ? "Resume" : "Pause"}
            </Button>
          )}
          {error !== undefined && (
            <span className="text-[11px] text-destructive">{error}</span>
          )}
        </>
      }
    />
  );
}

function QueueRow({
  queue,
  depth,
  since,
  until,
  onChanged,
}: {
  queue: QueueInfo;
  depth: QueueDepthSeries | undefined;
  since: number;
  until: number;
  onChanged: () => void;
}) {
  const { row, busy, error, toggle, allowed } = useQueueToggle(queue, onChanged);

  const points = depth?.points ?? [];
  const peak = Math.max(0, ...points.map((p) => p.pending));

  return (
    <tr className={cn("border-b border-border/60", row.paused && "bg-status-warning/5")}>
      <td className="py-1.5 pr-4">
        <Link
          to={`/runs?queue=${encodeURIComponent(row.name)}`}
          className="font-mono text-xs hover:underline"
          title={`Runs that dispatched through ${row.name}`}
        >
          {row.name}
        </Link>
      </td>
      <td className="w-40 py-1.5 pr-4">
        <Sparkline
          points={points.map((p) => ({ at: p.at, value: p.pending }))}
          since={since}
          until={until}
          tone={row.paused ? "warning" : "active"}
          height={18}
          ariaLabel={`${row.name} pending depth over the last 24 hours`}
          className="w-full"
        />
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
        {points.length === 0 ? "" : peak.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
        {row.pending.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
        {row.executing.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
        {row.parked.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
        {row.concurrency.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
        {row.rateLimit === undefined
          ? ""
          : `${row.rateLimit.max} / ${formatWindow(row.rateLimit.per)}`}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
        {row.shards.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4">
        <StateBadge paused={row.paused} />
      </td>
      <td className="py-1.5 text-right">
        <span className="flex items-center justify-end gap-2">
          {error !== undefined && (
            <span className="truncate text-[11px] text-destructive" title={error}>
              {error}
            </span>
          )}
          {allowed && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={busy}
              onClick={() => void toggle()}
            >
              {row.paused ? "Resume" : "Pause"}
            </Button>
          )}
        </span>
      </td>
    </tr>
  );
}

export function QueuesPage() {
  const [search, setSearch] = useQueryState("q", searchParser);
  const queuesState = usePoll(() => api.queues.list(), [], POLL_MS);
  const depthState = usePoll(() => api.metrics.queues("24h"), [], METRICS_POLL_MS);

  const fetched = queuesState.data;
  const needle = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      fetched === undefined
        ? undefined
        : needle === ""
          ? fetched
          : fetched.filter((q) => q.name.toLowerCase().includes(needle)),
    [fetched, needle]
  );

  const depth = useMemo(() => {
    const map = new Map<string, QueueDepthSeries>();
    for (const series of depthState.data?.queues ?? []) map.set(series.name, series);
    return map;
  }, [depthState.data]);

  // Without a metrics payload yet, the sparklines share an empty window and
  // draw their flat "no samples" rule rather than inventing a scale.
  const since = depthState.data?.since ?? 0;
  const until = depthState.data?.until ?? 1;

  return (
    <>
      <PageHeader>
        <PageTitle title="Queues" />
        {rows !== undefined && fetched !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length === fetched.length ? rows.length : `${rows.length} of ${fetched.length}`}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={queuesState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-6">
        <Input
          value={search}
          onChange={(e) => void setSearch(e.target.value === "" ? null : e.target.value)}
          placeholder="Filter queues"
          aria-label="Filter queues by name"
          className="h-7 w-full text-xs sm:w-[220px]"
        />
        <span className="text-[11px] text-muted-foreground">
          Counters are live. The trail is 24 hours of depth samples.
        </span>
      </div>

      {queuesState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {queuesState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(5)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-4 w-40" />
                <Skeleton className="ml-auto h-4 w-12" />
                <Skeleton className="h-4 w-12" />
                <Skeleton className="h-7 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Layers}
            title={needle === "" ? "No queues registered" : "No queue matches that name"}
            description={
              needle === ""
                ? "Declare a queue in your runmill config, or register a task to see its default queue here."
                : `Nothing in this environment is named like "${search.trim()}".`
            }
          />
        ) : (
          <>
            <CardList>
              {rows.map((queue) => (
                <QueueCard key={queue.name} queue={queue} onChanged={queuesState.refresh} />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Queue</th>
                  <th className="py-2 pr-4 font-medium">Depth (24h)</th>
                  <th className="py-2 pr-4 text-right font-medium">Peak</th>
                  <th className="py-2 pr-4 text-right font-medium">Pending</th>
                  <th className="py-2 pr-4 text-right font-medium">Executing</th>
                  <th className="py-2 pr-4 text-right font-medium">Parked</th>
                  <th className="py-2 pr-4 text-right font-medium">Concurrency</th>
                  <th className="py-2 pr-4 font-medium">Rate limit</th>
                  <th className="py-2 pr-4 text-right font-medium">Shards</th>
                  <th className="py-2 pr-4 font-medium">State</th>
                  <th className="py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {rows.map((queue) => (
                  <QueueRow
                    key={queue.name}
                    queue={queue}
                    depth={depth.get(queue.name)}
                    since={since}
                    until={until}
                    onChanged={queuesState.refresh}
                  />
                ))}
              </tbody>
            </table>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 py-4 text-[11px] text-muted-foreground">
              <span>
                A paused queue keeps accepting triggers and dispatches nothing. Runs already
                executing finish, and resuming drains everything already due.
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-default border border-dashed border-border px-1 uppercase tracking-wider">
                    parked
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  <span className="text-xs">
                    Runs holding no slot while they wait on a sleep, a token, or a child run.
                  </span>
                </TooltipContent>
              </Tooltip>
              {depthState.error !== undefined && (
                <span className="text-destructive">Depth history unavailable: {depthState.error}</span>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
