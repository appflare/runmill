/**
 * Batches: the runs one `batch.triggerAndWait` or `batch.trigger` call created
 * together.
 *
 * A batch is an object of its own, and the environment keeps a directory of
 * them at `${env}:batchdir:hub`. This list reads that directory, which is one
 * row per batch rather than a grouping over the run index, so it has no time
 * window: the newest batches are the newest batches whenever they ran.
 *
 * Two things follow from a directory written on status changes rather than on
 * every tick. A row's counters are as of the batch's last transition, so a
 * batch still creating children reads behind its own object; open it for live
 * numbers. And a batch whose directory writes all failed, or whose row was
 * trimmed past the newest 2,000, does not appear here at all, though it still
 * opens by id.
 */
import { Boxes, RefreshCw } from "lucide-react";
import { useQueryState } from "nuqs";
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { RunId } from "@/components/shared/run-id";
import { Chip, batchStatusStyle } from "@/components/shared/status-chip";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type BatchDirectoryRow, type BatchDirectoryStatus } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { ANY, BATCH_STATUSES, batchStatusFilterParser } from "@/lib/url-state";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

/** Batches asked for per sweep. The route caps a larger ask at 500. */
const LIST_LIMIT = 100;

/** One directory read of one table, so this can be brisk. */
const POLL_MS = 8_000;

/** A batch in one of these is still moving, so its chip pulses. */
const LIVE_STATUSES: readonly BatchDirectoryStatus[] = ["creating", "running"];

const format = (n: number) => n.toLocaleString("en-US");

/** Head and tail of a batch id, matching how the runs list shortens run ids. */
export function shortBatchId(batchId: string): string {
  return batchId.length <= 18 ? batchId : `${batchId.slice(0, 6)}…${batchId.slice(-8)}`;
}

/**
 * The member mix as one thin bar: what succeeded, what failed, what was
 * canceled, and what has not settled yet. It uses the run status palette rather
 * than a scale of its own, because a green segment here and a completed chip on
 * the runs list mean the same thing.
 */
export function MemberMix({ row }: { row: BatchDirectoryRow }) {
  if (row.total === 0) {
    return <span className="text-[11px] text-muted-foreground">no members</span>;
  }
  const width = (n: number) => `${Math.min(100, (n / row.total) * 100)}%`;
  return (
    <span className="flex items-center gap-2">
      <span
        className="flex h-1.5 w-24 shrink-0 overflow-hidden bg-muted"
        role="img"
        aria-label={`${format(row.succeeded)} succeeded, ${format(row.failed)} failed, ${format(row.canceled)} canceled of ${format(row.total)}`}
      >
        <span className="h-full bg-status-success" style={{ width: width(row.succeeded) }} />
        <span className="h-full bg-status-error" style={{ width: width(row.failed) }} />
        <span className="h-full bg-muted-foreground" style={{ width: width(row.canceled) }} />
      </span>
      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
        {format(row.settled)}/{format(row.total)}
      </span>
    </span>
  );
}

function BatchCard({ row }: { row: BatchDirectoryRow }) {
  return (
    <RecordCard
      to={`/batches/${encodeURIComponent(row.batchId)}`}
      title={<RunId id={row.batchId} short={shortBatchId} className="text-sm" />}
      trailing={
        <Chip style={batchStatusStyle(row.status)} live={LIVE_STATUSES.includes(row.status)} />
      }
      subtitle={
        <span className="truncate text-xs text-muted-foreground">
          {row.tasks.join(", ")}
          {row.moreTasks && " +more"}
        </span>
      }
      fields={[
        { label: "Members", value: format(row.total) },
        { label: "Created", value: formatRelativeTime(row.createdAt) },
        {
          label: "Settled",
          value: row.settledAt === undefined ? "not yet" : formatRelativeTime(row.settledAt),
        },
        { label: "Outcome mix", value: <MemberMix row={row} />, wide: true },
      ]}
    />
  );
}

function BatchRow({ row }: { row: BatchDirectoryRow }) {
  const navigate = useNavigate();
  const to = `/batches/${encodeURIComponent(row.batchId)}`;

  return (
    <tr
      onClick={() => navigate(to)}
      className="cursor-pointer border-b border-border/60 hover:bg-muted/50"
    >
      <td className="py-1.5 pr-4">
        <RunId id={row.batchId} to={to} short={shortBatchId} className="text-xs" />
      </td>
      <td className="py-1.5 pr-4">
        <span className="flex flex-wrap items-baseline gap-1.5">
          <span className="text-xs font-medium">{row.tasks.join(", ")}</span>
          {row.moreTasks && (
            <span
              className="text-[10px] text-muted-foreground"
              title="The batch runs more distinct tasks than the listing names. Open it to see them all."
            >
              +more
            </span>
          )}
        </span>
      </td>
      <td className="py-1.5 pr-4">
        <Chip style={batchStatusStyle(row.status)} live={LIVE_STATUSES.includes(row.status)} />
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
        {format(row.total)}
      </td>
      <td className="w-48 py-1.5 pr-4">
        <MemberMix row={row} />
      </td>
      <td
        className="py-1.5 pr-4 text-xs text-muted-foreground"
        title={formatAbsoluteTime(row.createdAt)}
      >
        {formatRelativeTime(row.createdAt)}
      </td>
      <td
        className="py-1.5 text-right text-xs text-muted-foreground"
        title={
          row.settledAt === undefined ? undefined : formatAbsoluteTime(row.settledAt)
        }
      >
        {row.settledAt === undefined ? "-" : formatRelativeTime(row.settledAt)}
      </td>
    </tr>
  );
}

export function BatchesPage() {
  const [status, setStatus] = useQueryState("status", batchStatusFilterParser);

  const listState = usePoll(() => api.batches.list(LIST_LIMIT), [], POLL_MS);
  const batches = listState.data;

  // The directory read takes no filters, so this one runs over the fetched
  // page, which is the whole directory up to the limit rather than a slice.
  const rows = useMemo(() => {
    if (batches === undefined) return undefined;
    return status === ANY ? batches : batches.filter((row) => row.status === status);
  }, [batches, status]);

  return (
    <>
      <PageHeader>
        <PageTitle title="Batches" />
        {rows !== undefined && batches !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length < batches.length ? `${rows.length} of ${batches.length}` : rows.length}
          </span>
        )}
        <Select value={status} onValueChange={(next) => void setStatus(next)}>
          <SelectTrigger className="h-7 w-[140px] text-xs" aria-label="Batch status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              All statuses
            </SelectItem>
            {BATCH_STATUSES.map((option) => (
              <SelectItem key={option} value={option} className="text-xs">
                {batchStatusStyle(option).label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={listState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      {listState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          Failed to list batches: {listState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(5)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-36" />
                <Skeleton className="h-4 w-44" />
                <Skeleton className="h-5 w-20" />
                <Skeleton className="ml-auto h-4 w-32" />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Boxes}
            title={
              batches !== undefined && batches.length > 0
                ? "No batch matches this status"
                : "No batch has run here"
            }
            description="A batch appears here when a task body calls batch.triggerAndWait or batch.trigger: the call mints one batch id, streams its members into an object of its own, and that object registers itself with the environment's batch directory when it is sealed."
          />
        ) : (
          <>
            <CardList>
              {rows.map((row) => (
                <BatchCard key={row.batchId} row={row} />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Batch</th>
                  <th className="py-2 pr-4 font-medium">Tasks</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 text-right font-medium">Members</th>
                  <th className="py-2 pr-4 font-medium">Outcome mix</th>
                  <th className="py-2 pr-4 font-medium">Created</th>
                  <th className="py-2 text-right font-medium">Settled</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <BatchRow key={row.batchId} row={row} />
                ))}
              </tbody>
            </table>

            <p className="py-4 text-[11px] text-muted-foreground">
              The newest {LIST_LIMIT} batches, from the environment's batch directory, which
              keeps the newest 2,000. Row counters are as of each batch's last status change, so
              a batch still creating children reads behind itself.
            </p>
          </>
        )}
      </div>
    </>
  );
}
