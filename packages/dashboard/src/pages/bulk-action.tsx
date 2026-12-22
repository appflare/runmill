/**
 * One bulk action: what it is doing, what it has done to each target, and the
 * two decisions an operator can still make about it.
 *
 * Everything here reads the action's own object rather than the directory, so
 * the counters are live while it drains. Polling stops the moment the action
 * reaches `completed` or `aborted`, because a finished action never changes
 * again.
 *
 * The confirmation gate is the point of the screen. A filter action resolves
 * its targets into a stable snapshot and then stops, holding the true matched
 * count, so the number on the Confirm button is the number of runs that will be
 * touched, counted rather than estimated.
 */
import { ArrowLeft, Ban, Check, ExternalLink, Loader2, RotateCcw, Wand2 } from "lucide-react";
import { useQueryState } from "nuqs";
import { useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { RunId } from "@/components/shared/run-id";
import {
  OperationProgress,
  type ProgressSegment,
} from "@/components/shared/operation-progress";
import { Chip, bulkStatusStyle } from "@/components/shared/status-chip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, type BulkFilter, type BulkMemberRow, type BulkOutcome } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { useAutoLoad, useVirtualRows } from "@/lib/use-virtual-rows";
import { ANY, bulkOutcomeFilterParser } from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";
import { shortBulkId } from "./bulk";
import { HIDDEN_FOR_ROLE, may, useRole } from "@/lib/role";

/** Targets fetched per page. The route caps a larger ask at 1,000. */
const PAGE_SIZE = 100;

/** Ceiling on the window. The route caps a member page here too. */
const MAX_ROWS = 1_000;

/** Expected height of one target row, until it is measured. */
const ROW_ESTIMATE = 34;

/**
 * Cadence once the action is finished, which is to say: never again. A
 * completed or aborted action is immutable, so the loop is parked rather than
 * left polling an object with nothing left to say.
 */
const IDLE_MS = 3_600_000;

/** Foreground refresh cadence while the action is still moving. */
const POLL_MS = 2_000;

const format = (n: number) => n.toLocaleString("en-US");

/** Why a target was skipped, in words rather than in the wire name. */
const SKIP_REASON: Record<string, string> = {
  "already-terminal": "already finished",
  "run-not-found": "no run object",
  aborted: "never reached",
};

/**
 * Colour on a target that succeeded. A cancel that reached a run before its
 * queue did is done, but the run does not read as canceled until the queue gets
 * there, and someone looking at the action deserves to be told which they have.
 */
const DONE_DETAIL: Record<string, string> = {
  "canceled-before-start": "cancel recorded, run not yet dispatched",
};

const OUTCOME_STYLE: Record<BulkOutcome, string> = {
  done: "bg-status-success/10 text-status-success",
  skipped: "bg-muted text-muted-foreground",
  failed: "bg-status-error/10 text-status-error",
};

/** One row of the filter an action resolved from, or nothing when a field is unset. */
function FilterRow({ filter }: { filter: BulkFilter }) {
  const parts: string[] = [];
  if (filter.status !== undefined) parts.push(`status ${filter.status}`);
  if (filter.taskId !== undefined) parts.push(`task ${filter.taskId}`);
  if (filter.rootOnly === true) parts.push("root runs only");
  if (filter.concurrencyKey !== undefined) parts.push(`lane ${filter.concurrencyKey}`);
  if (filter.scheduleKey !== undefined) parts.push(`schedule ${filter.scheduleKey}`);
  if (filter.batchKey !== undefined) parts.push(`batch ${filter.batchKey}`);
  return (
    <span className="font-mono text-[11px]">
      {parts.length === 0 ? "every run in the window" : parts.join(", ")}
    </span>
  );
}

function MemberRow({
  member,
  measureRef,
  index,
}: {
  member: BulkMemberRow;
  measureRef?: (el: Element | null) => void;
  index?: number;
}) {
  return (
    <tr ref={measureRef} data-index={index} className="border-b border-border/60">
      <td className="py-1.5 pr-4 font-mono text-[11px] tabular-nums text-muted-foreground">
        {member.ordinal}
      </td>
      <td className="py-1.5 pr-4">
        <RunId
          id={member.runId}
          to={`/runs/${encodeURIComponent(member.runId)}`}
          className="text-[11px]"
        />
      </td>
      <td className="py-1.5 pr-4 text-xs">{member.taskId ?? "-"}</td>
      <td className="py-1.5 pr-4">
        {member.outcome === undefined ? (
          <span className="text-[11px] text-muted-foreground">pending</span>
        ) : (
          <span
            className={cn(
              "px-1.5 py-0.5 text-[10px] uppercase tracking-wider",
              OUTCOME_STYLE[member.outcome]
            )}
          >
            {member.outcome}
          </span>
        )}
      </td>
      <td className="py-1.5 pr-4 text-[11px] text-muted-foreground">
        {member.reason !== undefined ? (
          <span title={member.reason}>{SKIP_REASON[member.reason] ?? member.reason}</span>
        ) : member.detail !== undefined ? (
          <span title={member.detail}>{DONE_DETAIL[member.detail] ?? member.detail}</span>
        ) : member.error !== undefined ? (
          <span className="text-status-error" title={member.error.message ?? HIDDEN_FOR_ROLE}>
            {member.error.name}: {member.error.message ?? HIDDEN_FOR_ROLE}
          </span>
        ) : (
          "-"
        )}
      </td>
      <td className="py-1.5 text-right">
        {member.createdRunId !== undefined ? (
          <span className="inline-flex items-center gap-1">
            <RunId
              id={member.createdRunId}
              to={`/runs/${encodeURIComponent(member.createdRunId)}`}
              className="text-[11px]"
            />
            <ExternalLink className="h-3 w-3" />
          </span>
        ) : (
          <span className="text-[11px] text-muted-foreground">-</span>
        )}
      </td>
    </tr>
  );
}

export function BulkActionPage() {
  const { bulkId = "" } = useParams<{ bulkId: string }>();
  const navigate = useNavigate();
  const role = useRole();
  const [outcomeFilter, setOutcomeFilter] = useQueryState("outcome", bulkOutcomeFilterParser);
  // A page window is a scroll position rather than a view worth sharing, so it
  // stays local, the way the runs list keeps its own.
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [abortOpen, setAbortOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>(undefined);

  // The cadence is part of the loop's cache key, so flipping it when the action
  // finishes retires the poll after one last read.
  const [pollMs, setPollMs] = useState(POLL_MS);
  // The page carries the limit it answered, so the footer can tell a wider
  // fetch in flight apart from the target list actually ending.
  const detailState = usePoll(
    () => api.bulk.get(bulkId, { limit }).then((d) => ({ d, limit })),
    [bulkId, limit],
    pollMs
  );
  const detail = detailState.data?.d;
  const loadedLimit = detailState.data?.limit;
  const record = detail?.bulk;
  const finished = record?.status === "completed" || record?.status === "aborted";
  const moving = record?.status === "resolving" || record?.status === "acting";
  const wantedPollMs = finished ? IDLE_MS : POLL_MS;
  if (pollMs !== wantedPollMs) setPollMs(wantedPollMs);

  const members = useMemo(() => {
    const rows = detail?.members ?? [];
    if (outcomeFilter === ANY) return rows;
    if (outcomeFilter === "pending") return rows.filter((m) => m.outcome === undefined);
    return rows.filter((m) => m.outcome === outcomeFilter);
  }, [detail?.members, outcomeFilter]);

  // The target table is windowed and grows itself as the foot scrolls into
  // view, like the runs list. The route caps a member page at MAX_ROWS, so
  // past that the note under the table explains where the rest live.
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const virtual = useVirtualRows({
    scrollRef,
    listRef,
    count: members.length,
    estimate: ROW_ESTIMATE,
  });
  const canLoadMore =
    detail?.cursor !== undefined && limit < MAX_ROWS && (detail?.members.length ?? 0) >= limit;
  useAutoLoad(virtual, members.length, canLoadMore, () =>
    setLimit((n) => Math.min(MAX_ROWS, n + PAGE_SIZE))
  );

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(undefined);
    try {
      await fn();
      detailState.refresh();
      setConfirmOpen(false);
      setAbortOpen(false);
    } catch (err) {
      setActionError(
        err instanceof ApiError || err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusy(false);
    }
  };

  if (detailState.error !== undefined && detail === undefined) {
    return (
      <>
        <PageHeader>
          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => navigate("/bulk")}>
            <ArrowLeft className="h-3.5 w-3.5" />
          </Button>
          <PageTitle title="Bulk action" subtitle={bulkId} />
        </PageHeader>
        <EmptyState
          icon={Wand2}
          title="This action could not be read"
          description={detailState.error}
        />
      </>
    );
  }

  const segments: ProgressSegment[] =
    record === undefined
      ? []
      : [
          { key: "done", label: "Done", count: record.done, className: "bg-status-success" },
          {
            key: "skipped",
            label: "Skipped",
            count: record.skipped,
            className: "bg-muted-foreground",
          },
          { key: "failed", label: "Failed", count: record.failed, className: "bg-status-error" },
        ];

  return (
    <>
      <PageHeader>
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => navigate("/bulk")}>
          <ArrowLeft className="h-3.5 w-3.5" />
        </Button>
        <PageTitle
          title={record?.displayName ?? "Bulk action"}
          subtitle={shortBulkId(bulkId)}
          copy={bulkId}
        />
        {record !== undefined && (
          <Chip style={bulkStatusStyle(record.status)} live={moving} />
        )}
        {record?.status === "awaiting-confirmation" && may(role, "POST", `/api/bulk/${bulkId}/confirm`) && (
          <Button
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setConfirmOpen(true)}
            disabled={busy}
          >
            <Check className="h-3.5 w-3.5" />
            Confirm {format(record.matched)}
          </Button>
        )}
        {record !== undefined && !finished && may(role, "POST", `/api/bulk/${bulkId}/abort`) && (
          <Button
            variant="destructive"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setAbortOpen(true)}
            disabled={busy}
          >
            <Ban className="h-3.5 w-3.5" />
            Abort
          </Button>
        )}
      </PageHeader>

      {actionError !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {actionError}
        </div>
      )}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto px-3 py-4 sm:px-6">
        {record === undefined ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-2 w-full" />
            <Skeleton className="h-4 w-72" />
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-4 border border-border p-4">
              <OperationProgress
                total={record.matched}
                segments={segments}
                pendingLabel="pending"
                live={record.status === "acting"}
                caption={
                  record.status === "resolving"
                    ? "Still resolving. The denominator grows until the sweep reaches the end of the window, and nothing has been touched yet."
                    : record.status === "awaiting-confirmation"
                      ? "Resolved and holding. This is the true matched count, and nothing is touched until you confirm."
                      : record.kind === "cancel"
                        ? "Skipped is not failure: a run that had already finished was stopped, which is what was asked."
                        : "Each done target started a new run of the same task with the payload and tags it was triggered with."
                }
              />

              {record.retrying !== undefined && record.status === "acting" && (
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border border-border px-3 py-2 text-[11px]">
                  <span className="text-muted-foreground">Waiting on</span>
                  <RunId
                    id={record.retrying.runId}
                    to={`/runs/${encodeURIComponent(record.retrying.runId)}`}
                    className="text-[11px]"
                  />
                  <span
                    className="text-muted-foreground"
                    title={formatAbsoluteTime(record.retrying.since)}
                  >
                    failing since {formatRelativeTime(record.retrying.since)}:
                  </span>
                  <span className="font-mono text-status-error">{record.retrying.error.message ?? HIDDEN_FOR_ROLE}</span>
                  <span className="basis-full text-muted-foreground">
                    The action retries on its own, a second to a minute apart, and records the target failed once it has been failing for four minutes.
                  </span>
                </div>
              )}

              <dl className="grid grid-cols-2 gap-x-8 gap-y-1.5 text-[11px] sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Kind</dt>
                  <dd className="font-mono">{record.kind}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Targets from</dt>
                  <dd className="font-mono">{record.source}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Created</dt>
                  <dd title={formatAbsoluteTime(record.createdAt)}>
                    {formatRelativeTime(record.createdAt)}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Finished</dt>
                  <dd
                    title={
                      record.finishedAt === undefined
                        ? undefined
                        : formatAbsoluteTime(record.finishedAt)
                    }
                  >
                    {record.finishedAt === undefined
                      ? "-"
                      : formatRelativeTime(record.finishedAt)}
                  </dd>
                </div>
                {record.filter !== undefined && (
                  <>
                    <div className="col-span-2">
                      <dt className="text-muted-foreground">Filter</dt>
                      <dd>
                        <FilterRow filter={record.filter} />
                      </dd>
                    </div>
                    <div className="col-span-2">
                      <dt className="text-muted-foreground">Window swept</dt>
                      <dd className="font-mono text-[11px]">
                        {record.resolvedSince === undefined || record.resolvedUntil === undefined
                          ? "-"
                          : `${formatAbsoluteTime(record.resolvedSince)} to ${formatAbsoluteTime(record.resolvedUntil)}`}
                      </dd>
                    </div>
                  </>
                )}
              </dl>
            </div>

            <div className="mt-6 flex items-center gap-2">
              <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Targets
              </h3>
              <Select
                value={outcomeFilter}
                onValueChange={(next) => void setOutcomeFilter(next)}
              >
                <SelectTrigger className="h-7 w-[130px] text-xs" aria-label="Target outcome">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY} className="text-xs">
                    All outcomes
                  </SelectItem>
                  <SelectItem value="done" className="text-xs">
                    Done
                  </SelectItem>
                  <SelectItem value="skipped" className="text-xs">
                    Skipped
                  </SelectItem>
                  <SelectItem value="failed" className="text-xs">
                    Failed
                  </SelectItem>
                  <SelectItem value="pending" className="text-xs">
                    Pending
                  </SelectItem>
                </SelectContent>
              </Select>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {members.length}
              </span>
            </div>

            {members.length === 0 ? (
              <EmptyState
                icon={record.kind === "cancel" ? Ban : RotateCcw}
                title={
                  record.status === "resolving"
                    ? "Still resolving targets"
                    : "No target matches this outcome"
                }
                description={
                  record.status === "resolving"
                    ? "The action walks the run index a slice per tick, so its targets arrive in batches. This fills in as the sweep runs."
                    : undefined
                }
              />
            ) : (
              <table className="mt-2 w-full min-w-[680px] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">#</th>
                    <th className="py-2 pr-4 font-medium">Run</th>
                    <th className="py-2 pr-4 font-medium">Task</th>
                    <th className="py-2 pr-4 font-medium">Outcome</th>
                    <th className="py-2 pr-4 font-medium">Detail</th>
                    <th className="py-2 text-right font-medium">Created run</th>
                  </tr>
                </thead>
                <tbody
                  ref={(el) => {
                    listRef.current = el;
                  }}
                >
                  {virtual.padTop > 0 && (
                    <tr aria-hidden style={{ height: virtual.padTop }} />
                  )}
                  {virtual.indexes.map((i) => {
                    const member = members[i];
                    if (member === undefined) return null;
                    return (
                      <MemberRow
                        key={member.ordinal}
                        member={member}
                        measureRef={virtual.measure}
                        index={i}
                      />
                    );
                  })}
                  {virtual.padBottom > 0 && (
                    <tr aria-hidden style={{ height: virtual.padBottom }} />
                  )}
                </tbody>
              </table>
            )}

            <div className="flex items-center gap-3 py-4">
              {loadedLimit !== limit ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Loading more targets…
                </span>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {detail?.cursor === undefined
                    ? "End of the target list"
                    : limit >= MAX_ROWS
                      ? `Stopped at ${format(MAX_ROWS)} rows. The rest are reachable through the runs list.`
                      : "Scroll for more"}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {record?.kind === "cancel" ? "Cancel" : "Replay"} {format(record?.matched ?? 0)}{" "}
              {record?.matched === 1 ? "run" : "runs"}?
            </DialogTitle>
            <DialogDescription>
              {record?.kind === "cancel"
                ? "Every target that is still live is stopped where it stands. A run that already finished is skipped rather than failed. This cannot be undone."
                : "Every target starts a new run of the same task with the payload and tags it was triggered with. The originals are untouched."}
            </DialogDescription>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            This count was resolved from the index, not estimated: it is exactly the set the
            action will work through, one chunk per tick.
          </p>
          {actionError !== undefined && (
            <p className="text-sm text-status-error">{actionError}</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={busy}>
              Not now
            </Button>
            <Button
              variant={record?.kind === "cancel" ? "destructive" : "default"}
              disabled={busy}
              onClick={() => void run(() => api.bulk.confirm(bulkId))}
            >
              {busy ? "Starting..." : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={abortOpen} onOpenChange={setAbortOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Abort this action?</DialogTitle>
            <DialogDescription>
              {record?.status === "acting"
                ? "The action stops issuing new operations at the next target. Whatever it already did is not undone: a run it canceled stays canceled and a replay it started keeps running. Everything it never reached is recorded as skipped."
                : "Nothing has been touched yet, so this discards the action outright. Every target it resolved is recorded as skipped."}
            </DialogDescription>
          </DialogHeader>
          {actionError !== undefined && (
            <p className="text-sm text-status-error">{actionError}</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAbortOpen(false)} disabled={busy}>
              Keep going
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void run(() => api.bulk.abort(bulkId))}
            >
              {busy ? "Aborting..." : "Abort"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
