/**
 * One batch: how far it has got, and the runs it created.
 *
 * A batch moves through two distinct phases and this page shows both with the
 * same component. While it is creating, the interesting number is how many
 * child runs exist out of the members that were streamed in; once every child
 * exists, it is how many have settled and how they ended. `BatchProgress` from
 * the batch object carries both, so the bar switches vocabulary at the moment
 * creation finishes rather than pretending the two phases are one.
 *
 * Three shapes can come back, told apart by `source`:
 *
 * - `object`: the batch object is still there, so progress is live.
 * - `directory`: retention has pruned the object. The row it left behind holds
 *   the final counters; the per-member outcomes are gone. The member runs still
 *   list for as long as their own retention keeps them.
 * - `index`: neither the object nor a directory row answered: the object was
 *   pruned and its row was never written or was trimmed from the directory, or
 *   a read of either failed. Its headline is counted from the member index
 *   rows in the window.
 */
import { ArrowLeft, Boxes, ListFilter } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import {
  OperationProgress,
  type ProgressSegment,
} from "@/components/shared/operation-progress";
import { RunId } from "@/components/shared/run-id";
import { Chip, StatusChip, batchStatusStyle } from "@/components/shared/status-chip";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";
import { shortBatchId } from "./batches";

/** Member runs asked for per read. */
const RUN_LIMIT = 200;

/** Foreground refresh cadence while the batch is still moving. */
const POLL_MS = 2_000;

/** Cadence once the batch has settled, which is to say: never again. */
const IDLE_MS = 3_600_000;

const format = (n: number) => n.toLocaleString("en-US");

export function BatchPage() {
  const { batchId = "" } = useParams<{ batchId: string }>();
  const navigate = useNavigate();
  const [pollMs, setPollMs] = useState(POLL_MS);

  const detailState = usePoll(() => api.batches.get(batchId, RUN_LIMIT), [batchId], pollMs);
  const detail = detailState.data;
  const row = detail?.batch;
  const progress = detail?.progress;
  const settled = row?.status === "settled" || row?.status === "canceled";
  const wantedPollMs = settled ? IDLE_MS : POLL_MS;
  if (pollMs !== wantedPollMs) setPollMs(wantedPollMs);

  if (detailState.error !== undefined && detail === undefined) {
    return (
      <>
        <PageHeader>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            onClick={() => navigate("/batches")}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </Button>
          <PageTitle title="Batch" subtitle={batchId} />
        </PageHeader>
        <EmptyState
          icon={Boxes}
          title="This batch could not be read"
          description={detailState.error}
        />
      </>
    );
  }

  // While children are still being enqueued the honest denominator is the
  // members the batch holds and the honest numerator is the runs that exist.
  // Once creation is done the question changes to how the members ended, so the
  // bar changes with it rather than mixing the two.
  const creating = progress !== undefined && progress.created < (progress.total ?? 0);
  const segments: ProgressSegment[] =
    row === undefined
      ? []
      : creating
        ? [
            {
              key: "created",
              label: "Created",
              count: progress!.created,
              className: "bg-status-active",
            },
          ]
        : [
            {
              key: "succeeded",
              label: "Succeeded",
              count: row.succeeded,
              className: "bg-status-success",
            },
            { key: "failed", label: "Failed", count: row.failed, className: "bg-status-error" },
            {
              key: "canceled",
              label: "Canceled",
              count: row.canceled,
              className: "bg-muted-foreground",
            },
          ];

  return (
    <>
      <PageHeader>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={() => navigate("/batches")}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </Button>
        <PageTitle title="Batch" subtitle={shortBatchId(batchId)} copy={batchId} />
        {row !== undefined && (
          <Chip style={batchStatusStyle(row.status)} live={!settled} />
        )}
        <Button variant="outline" size="sm" className="h-7 px-2 text-xs" asChild>
          <Link to={`/runs?batch=${encodeURIComponent(batchId)}`}>
            <ListFilter className="h-3.5 w-3.5" />
            Open in Runs
          </Link>
        </Button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-auto px-3 py-4 sm:px-6">
        {row === undefined ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-2 w-full" />
            <Skeleton className="h-4 w-72" />
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-4 border border-border p-4">
              <OperationProgress
                total={row.total}
                segments={segments}
                pendingLabel={creating ? "not created" : "running"}
                live={!settled}
                caption={
                  detail?.source === "directory"
                    ? "Retention has removed this batch's object. These are the final counters it left in the directory; the per-member outcomes are gone."
                    : detail?.source === "index"
                      ? "Neither this batch's object nor its directory row could be read, so these numbers are counted from the member runs still in the index."
                      : creating
                        ? "The batch object enqueues its children a chunk per alarm tick, so a large batch fills in over several ticks rather than in one call."
                        : progress?.canceling === true
                          ? "A cancellation is unwinding this batch: members that never started are recorded as canceled, and members already running are canceled through the ordinary run path."
                          : undefined
                }
              />

              <dl className="grid grid-cols-2 gap-x-8 gap-y-1.5 text-[11px] sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Tasks</dt>
                  <dd className="font-mono">
                    {row.tasks.join(", ") || "-"}
                    {row.moreTasks && <span className="text-muted-foreground"> +more</span>}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Parent run</dt>
                  <dd>
                    {row.parentRunId === undefined ? (
                      <span className="text-muted-foreground">none, started outside a run</span>
                    ) : (
                      <RunId
                        id={row.parentRunId}
                        to={`/runs/${encodeURIComponent(row.parentRunId)}`}
                      />
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Created</dt>
                  <dd title={formatAbsoluteTime(row.createdAt)}>
                    {formatRelativeTime(row.createdAt)}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Settled</dt>
                  <dd
                    title={
                      row.settledAt === undefined
                        ? undefined
                        : formatAbsoluteTime(row.settledAt)
                    }
                  >
                    {row.settledAt === undefined ? "-" : formatRelativeTime(row.settledAt)}
                  </dd>
                </div>
                {progress !== undefined && (
                  <>
                    <div>
                      <dt className="text-muted-foreground">Members streamed</dt>
                      <dd className="font-mono tabular-nums">
                        {format(progress.appended)}
                        {progress.sealed ? " (sealed)" : " (still streaming)"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Child runs created</dt>
                      <dd className="font-mono tabular-nums">{format(progress.created)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Parent woken</dt>
                      <dd>
                        {progress.parentRunId === undefined
                          ? "nobody waiting"
                          : progress.notified
                            ? "yes"
                            : `retrying (${format(progress.notifyAttempts)} attempts)`}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Source</dt>
                      <dd className="font-mono">{detail?.source}</dd>
                    </div>
                  </>
                )}
              </dl>
            </div>

            <h3 className="mt-6 flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Member runs
              <span className="font-mono tabular-nums">{detail?.runs.length ?? 0}</span>
            </h3>

            {detail === undefined || detail.runs.length === 0 ? (
              <EmptyState
                icon={Boxes}
                title="No member run in the index yet"
                description="A member writes its index row as it starts and again as it settles, so a batch whose children have only just been enqueued lists nothing here for a moment. The counters above come from the batch itself and are already right."
              />
            ) : (
              <table className="mt-2 w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Run</th>
                    <th className="py-2 pr-4 font-medium">Task</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Error</th>
                    <th className="py-2 text-right font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.runs.map((member) => (
                    <tr key={member.runId} className="border-b border-border/60">
                      <td className="py-1.5 pr-4">
                        <RunId
                          id={member.runId}
                          to={`/runs/${encodeURIComponent(member.runId)}`}
                          className="text-[11px]"
                        />
                      </td>
                      <td className="py-1.5 pr-4 text-xs">{member.taskId}</td>
                      <td className="py-1.5 pr-4">
                        <StatusChip status={member.status} />
                      </td>
                      <td className="py-1.5 pr-4 text-[11px] text-status-error">
                        {member.errorName ?? ""}
                      </td>
                      <td
                        className="py-1.5 text-right text-[11px] text-muted-foreground"
                        title={formatAbsoluteTime(member.updatedAt)}
                      >
                        {formatRelativeTime(member.updatedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <p className="py-4 text-[11px] text-muted-foreground">
              The newest {RUN_LIMIT} member runs. A batch has no size limit, so a large one
              lists a page here and its full member set through the runs list filter above.
            </p>
          </>
        )}
      </div>
    </>
  );
}
