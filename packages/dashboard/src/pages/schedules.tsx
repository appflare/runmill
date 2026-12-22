/**
 * Schedules: what recurs in this environment, when it next fires, and what its
 * last firing produced.
 *
 * Two kinds share the list. Code-defined schedules are declared in the
 * deployment's config and are few. Dynamic schedules are created at runtime by
 * the customer's app, one per thing its users schedule, and can number in the
 * tens of thousands, so the list is read one page at a time through the
 * route's cursor and filtered by the route, never fetched whole. The route
 * returns the code-defined schedules first.
 *
 * The listing reports the specification and the armed state, not tick
 * history, so the last run column is looked up per row on the page. A
 * dynamic schedule's own object records its last tick, which is one cheap
 * read. A code-defined schedule's does not, so its last run is read from the
 * run index by schedule origin, newest row first, over a one day window: the
 * index refuses a window that spans more than 500 of its objects, which a
 * week on the default four shards already does.
 *
 * A dynamic schedule can be paused, resumed, deleted and opened in a detail
 * sheet. Creating and editing stay in the customer's code, which owns them.
 *
 * Code-defined schedules the deployed code no longer defines, which a
 * reconcile deactivated, come with the first page and sit in a collapsed
 * group of their own below the list.
 */
import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useQueryStates } from "nuqs";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { JsonPanel } from "@/components/shared/json-panel";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { SideSheet } from "@/components/shared/side-sheet";
import { StatusChip } from "@/components/shared/status-chip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  api,
  decodeSuperjson,
  type DynamicScheduleDetail,
  type RunListRow,
  type ScheduleInfo,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import {
  ANY,
  ownerFilterParser,
  scheduleSheetParsers,
  taskFilterParser,
} from "@/lib/url-state";
import { formatAbsoluteTime, formatDuration, formatRelativeTime } from "@/lib/utils";
import { may, useRole } from "@/lib/role";

const POLL_MS = 15_000;

/** Rows per page. Each row also costs one last-run lookup, so it stays modest. */
const PAGE_SIZE = 50;

/**
 * How far back the run index lookups read. A daily schedule still lands in
 * it, and it stays under the index's 500-object ceiling up to 19 shards.
 */
const LAST_RUN_WINDOW = "24h";

/** Where the runs a schedule produced are listed. */
function runsLink(schedule: ScheduleInfo): string {
  return `/runs?schedule=${encodeURIComponent(schedule.key)}`;
}

function cadence(schedule: { cron?: string; everyMs?: number }): string {
  if (schedule.cron !== undefined && schedule.cron !== "") return schedule.cron;
  if (schedule.everyMs !== undefined) return `every ${formatDuration(schedule.everyMs)}`;
  return "";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ------------------------------------------------------------ row changes */

/**
 * What an action on this page did to a row, held until the list catches up.
 * A poll that started before the action may still answer with the old row,
 * so a change is applied over every page fetched before it was made and
 * dropped once a fetch that started after it lands.
 */
type RowChange =
  | { at: number; deleted: true }
  | { at: number; deleted?: false; patch: RowPatch };

/** The fields an action can change. Identity and kind never do. */
type RowPatch = Partial<Omit<ScheduleInfo, "kind" | "id" | "key" | "taskId">>;

/** The fields of a dynamic schedule's detail that its list row also carries. */
function rowPatch(detail: DynamicScheduleDetail): RowPatch {
  return {
    active: detail.active,
    nextTick: detail.nextTick,
    cron: detail.cron,
    everyMs: detail.everyMs,
    timezone: detail.timezone,
    externalId: detail.externalId,
    updatedAt: detail.updatedAt,
  };
}

/* ----------------------------------------------------------------- badges */

/**
 * Which kind a row is. Dynamic rows are usually the many, so theirs is the
 * quiet badge and the few code-defined rows carry the marked one.
 */
function KindBadge({ kind }: { kind: ScheduleInfo["kind"] }) {
  return kind === "dynamic" ? (
    <Badge
      variant="outline"
      className="h-5 border-dashed px-1.5 text-[10px] font-normal uppercase text-muted-foreground"
      title="Created at runtime by your app"
    >
      dynamic
    </Badge>
  ) : (
    <Badge
      variant="outline"
      className="h-5 border-foreground/30 px-1.5 text-[10px] uppercase text-foreground"
      title="Declared in your runmill config"
    >
      code
    </Badge>
  );
}

/**
 * Armed or not. A dynamic schedule that is not active was paused; a
 * code-defined one is inactive until this environment reconciles it.
 */
function StateBadge({ schedule }: { schedule: Pick<ScheduleInfo, "kind" | "active"> }) {
  if (schedule.active) {
    return (
      <Badge
        variant="outline"
        className="h-5 border-status-success/30 bg-status-success/10 px-1.5 text-[10px] uppercase text-status-success"
      >
        {schedule.kind === "dynamic" ? "active" : "armed"}
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="h-5 px-1.5 text-[10px] uppercase text-muted-foreground">
      {schedule.kind === "dynamic" ? "paused" : "inactive"}
    </Badge>
  );
}

function NextRun({ schedule }: { schedule: ScheduleInfo }) {
  if (!schedule.active || schedule.nextTick === undefined) {
    return <span className="text-muted-foreground">not scheduled</span>;
  }
  return (
    <span title={formatAbsoluteTime(schedule.nextTick)}>
      {formatRelativeTime(schedule.nextTick)}
    </span>
  );
}

function Recurrence({ schedule }: { schedule: ScheduleInfo }) {
  const spec = cadence(schedule);
  return (
    <span className="flex flex-col">
      <span className="font-mono text-xs">
        {spec === "" ? <span className="text-muted-foreground">not recorded</span> : spec}
      </span>
      <span className="text-[10px] text-muted-foreground">{schedule.timezone ?? "UTC"}</span>
    </span>
  );
}

/**
 * A row's last run: the run itself for a code-defined schedule, found in the
 * run index, or the last tick's time for a dynamic one, from its object.
 * Absent while the lookup is in flight or when it failed.
 */
interface LastRunInfo {
  run?: RunListRow;
  at?: number;
}

/** One row's last run. Undefined when the lookup failed, so one row cannot blank the column. */
async function lastRunOf(s: ScheduleInfo): Promise<LastRunInfo | undefined> {
  if (s.kind === "dynamic") {
    const detail = await api.schedules.get(s.taskId ?? "", s.id).catch(() => undefined);
    return detail === undefined ? undefined : { at: detail.lastScheduledAt };
  }
  const runs = await api.runs
    .list({ scheduleKey: s.key, since: LAST_RUN_WINDOW, limit: 1 })
    .catch(() => undefined);
  return runs === undefined ? undefined : { run: runs[0] };
}

function LastRun({
  schedule,
  info,
  compact = false,
}: {
  schedule: ScheduleInfo;
  info: LastRunInfo | undefined;
  compact?: boolean;
}) {
  if (info === undefined) return <span className="text-muted-foreground">-</span>;
  const run = info.run;
  if (run === undefined) {
    if (info.at !== undefined) {
      return <span title={formatAbsoluteTime(info.at)}>{formatRelativeTime(info.at)}</span>;
    }
    return (
      <span className="text-muted-foreground">
        {schedule.kind === "dynamic" ? "not fired yet" : `none in ${LAST_RUN_WINDOW}`}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-2">
      <StatusChip status={run.status} />
      {compact ? (
        formatRelativeTime(run.createdAt)
      ) : (
        <Link
          to={`/runs/${run.runId}`}
          className="text-muted-foreground hover:underline"
          title={formatAbsoluteTime(run.createdAt)}
        >
          {formatRelativeTime(run.createdAt)}
        </Link>
      )}
    </span>
  );
}

/* ---------------------------------------------------------------- actions */

/**
 * The buttons a row offers, held apart from how the row is drawn so the table
 * row and the card share one set of requests and one piece of state. Every
 * outcome is reported up through `onChange`, so the detail sheet and the list
 * stay in step.
 */
function useScheduleActions(
  schedule: ScheduleInfo,
  onChange: (key: string, change: RowChange) => void
) {
  const [busy, setBusy] = useState<"kick" | "pause" | "resume" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const act = async (which: "kick" | "pause" | "resume") => {
    setBusy(which);
    setError(undefined);
    try {
      if (which === "kick") {
        // The kick route answers with the object's armed state only, so it is
        // merged into the row rather than replacing it.
        const state = await api.schedules.kick(schedule.key);
        onChange(schedule.key, {
          at: Date.now(),
          patch: { active: state.active, nextTick: state.nextTick },
        });
      } else {
        const taskId = schedule.taskId ?? "";
        const detail =
          which === "pause"
            ? await api.schedules.pause(taskId, schedule.id)
            : await api.schedules.resume(taskId, schedule.id);
        onChange(schedule.key, { at: Date.now(), patch: rowPatch(detail) });
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(undefined);
    }
  };

  return { busy, error, act };
}

function KickButton({
  busy,
  onKick,
  label,
  className,
}: {
  busy: boolean;
  onKick: () => void;
  /** Names the schedule for a screen reader, where "Kick" alone is ambiguous. */
  label: string;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>
          <Button
            variant="outline"
            size="sm"
            className={className ?? "h-7 px-2 text-xs"}
            disabled={busy}
            onClick={onKick}
            aria-label={label}
          >
            <Zap className="h-3 w-3" />
            Kick
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        <span className="text-xs">
          Runs the tick now and re-arms the alarm, the same recovery the alert watchdog performs.
          A schedule whose next tick is still ahead re-arms without producing a run.
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/** Kick for every row; pause or resume, details and delete for a dynamic one. */
function RowActions({
  schedule,
  busy,
  onAct,
  onOpen,
  onDelete,
  size = "row",
}: {
  schedule: ScheduleInfo;
  busy: "kick" | "pause" | "resume" | undefined;
  onAct: (which: "kick" | "pause" | "resume") => void;
  onOpen: () => void;
  onDelete: () => void;
  size?: "row" | "card";
}) {
  const cls = size === "card" ? "tap h-9 px-3 text-xs" : "h-7 px-2 text-xs";
  const iconCls = size === "card" ? "tap h-9 w-9 p-0" : "h-7 w-7 p-0";
  const dynamic = schedule.kind === "dynamic";
  // Pausing, resuming and kicking are an operator's; deleting a schedule
  // changes its definition, an admin's.
  const role = useRole();
  const task = encodeURIComponent(schedule.taskId ?? "x");
  const id = encodeURIComponent(schedule.id);
  const canToggle = may(role, "POST", `/api/schedules/${task}/${id}/pause`);
  const canKick = may(role, "POST", `/api/schedules/${encodeURIComponent(schedule.key)}/kick`);
  const canDelete = may(role, "DELETE", `/api/schedules/${task}/${id}`);
  return (
    <>
      {dynamic && canToggle && (
        <Button
          variant="outline"
          size="sm"
          className={cls}
          disabled={busy !== undefined}
          onClick={() => onAct(schedule.active ? "pause" : "resume")}
          aria-label={`${schedule.active ? "Pause" : "Resume"} schedule ${schedule.id}`}
        >
          {schedule.active ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
          {busy === "pause" ? "Pausing..." : busy === "resume" ? "Resuming..." : schedule.active ? "Pause" : "Resume"}
        </Button>
      )}
      {canKick && (
        <KickButton
          busy={busy !== undefined}
          onKick={() => onAct("kick")}
          label={`Kick schedule ${schedule.id}`}
          className={cls}
        />
      )}
      {dynamic && (
        <>
          {size === "card" && (
            <Button variant="outline" size="sm" className={cls} onClick={onOpen}>
              Details
            </Button>
          )}
          {canDelete && (
            <Button
              variant="ghost"
              size="sm"
              className={`${iconCls} text-muted-foreground hover:text-destructive`}
              disabled={busy !== undefined}
              onClick={onDelete}
              aria-label={`Delete schedule ${schedule.id}`}
              title="Delete schedule"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </>
      )}
    </>
  );
}

/** An owner label that filters the list to that owner when clicked. */
function OwnerButton({
  owner,
  onFilter,
}: {
  owner: string | undefined;
  onFilter: (owner: string) => void;
}) {
  if (owner === undefined) return <span className="text-muted-foreground">-</span>;
  return (
    <button
      type="button"
      className="max-w-[180px] truncate font-mono text-xs hover:underline"
      title={`Show the schedules owned by ${owner}`}
      aria-label={`Show the schedules owned by ${owner}`}
      onClick={() => onFilter(owner)}
    >
      {owner}
    </button>
  );
}

/* ------------------------------------------------------------- list rows */

interface RowProps {
  schedule: ScheduleInfo;
  lastRun: LastRunInfo | undefined;
  onChange: (key: string, change: RowChange) => void;
  onOpen: (schedule: ScheduleInfo) => void;
  onDelete: (schedule: ScheduleInfo) => void;
  onOwner: (owner: string) => void;
}

function ScheduleIdent({ schedule, onOpen }: { schedule: ScheduleInfo; onOpen: () => void }) {
  return schedule.kind === "dynamic" ? (
    <button
      type="button"
      onClick={onOpen}
      className="max-w-[240px] truncate text-left font-mono text-xs hover:underline"
      title={`Open schedule ${schedule.id}`}
    >
      {schedule.id}
    </button>
  ) : (
    <Link
      to={runsLink(schedule)}
      className="font-mono text-xs hover:underline"
      title="Runs this schedule produced"
    >
      {schedule.id}
    </Link>
  );
}

function ScheduleCard({ schedule, lastRun, onChange, onOpen, onDelete, onOwner }: RowProps) {
  const { busy, error, act } = useScheduleActions(schedule, onChange);
  const spec = cadence(schedule);

  return (
    <RecordCard
      to={schedule.kind === "code" ? runsLink(schedule) : undefined}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <KindBadge kind={schedule.kind} />
          <span className="truncate font-mono text-sm">{schedule.id}</span>
        </span>
      }
      trailing={<StateBadge schedule={schedule} />}
      subtitle={
        <span className="truncate text-xs text-muted-foreground">
          {schedule.taskId ?? "task unknown"}
        </span>
      }
      fields={[
        ...(schedule.kind === "dynamic"
          ? [{ label: "Owner", value: schedule.externalId ?? "-" }]
          : []),
        { label: "Recurrence", value: spec === "" ? "not recorded" : spec },
        { label: "Timezone", value: schedule.timezone ?? "UTC" },
        { label: "Next run", value: <NextRun schedule={schedule} /> },
        { label: "Last run", value: <LastRun schedule={schedule} info={lastRun} compact /> },
      ]}
      actions={
        <>
          <RowActions
            schedule={schedule}
            busy={busy}
            onAct={(which) => void act(which)}
            onOpen={() => onOpen(schedule)}
            onDelete={() => onDelete(schedule)}
            size="card"
          />
          {schedule.kind === "dynamic" && schedule.externalId !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              className="tap h-9 px-3 text-xs"
              onClick={() => onOwner(schedule.externalId!)}
            >
              Owner's schedules
            </Button>
          )}
          {error !== undefined && (
            <span role="alert" className="text-[11px] text-destructive">
              {error}
            </span>
          )}
        </>
      }
    />
  );
}

function ScheduleRow({ schedule, lastRun, onChange, onOpen, onDelete, onOwner }: RowProps) {
  const { busy, error, act } = useScheduleActions(schedule, onChange);

  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-3">
        <KindBadge kind={schedule.kind} />
      </td>
      <td className="py-1.5 pr-4">
        <ScheduleIdent schedule={schedule} onOpen={() => onOpen(schedule)} />
      </td>
      <td className="py-1.5 pr-4 text-xs">
        {schedule.taskId === undefined ? (
          <span className="text-muted-foreground">unknown</span>
        ) : (
          <Link
            to={`/runs?task=${encodeURIComponent(schedule.taskId)}`}
            className="font-medium hover:underline"
          >
            {schedule.taskId}
          </Link>
        )}
      </td>
      <td className="py-1.5 pr-4 text-xs">
        {schedule.kind === "dynamic" ? (
          <OwnerButton owner={schedule.externalId} onFilter={onOwner} />
        ) : (
          <span className="text-muted-foreground">-</span>
        )}
      </td>
      <td className="py-1.5 pr-4">
        <Recurrence schedule={schedule} />
      </td>
      <td className="py-1.5 pr-4">
        <StateBadge schedule={schedule} />
      </td>
      <td className="py-1.5 pr-4 text-xs text-muted-foreground">
        <NextRun schedule={schedule} />
      </td>
      <td className="py-1.5 pr-4 text-xs">
        <LastRun schedule={schedule} info={lastRun} />
      </td>
      <td className="py-1.5 text-right">
        <span className="flex items-center justify-end gap-1.5">
          {error !== undefined && (
            <span
              role="alert"
              className="max-w-[220px] truncate text-[11px] text-destructive"
              title={error}
            >
              {error}
            </span>
          )}
          <RowActions
            schedule={schedule}
            busy={busy}
            onAct={(which) => void act(which)}
            onOpen={() => onOpen(schedule)}
            onDelete={() => onDelete(schedule)}
          />
        </span>
      </td>
    </tr>
  );
}

/**
 * Code-defined schedules a reconcile deactivated because the deployed code no
 * longer defines them, with the recurrence they had. Collapsed: they no longer
 * fire, and defining one again in the code brings it back to the list above.
 */
function RemovedSchedules({ schedules }: { schedules: ScheduleInfo[] }) {
  return (
    <details className="border-t border-border/60 py-3">
      <summary className="cursor-pointer text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Removed</span>{" "}
        <span className="font-mono tabular-nums">{schedules.length}</span>{" "}
        <span>removed from the code, no longer firing</span>
      </summary>
      <ul className="mt-2 divide-y divide-border/50" aria-label="Schedules removed from the code">
        {schedules.map((schedule) => {
          const spec = cadence(schedule);
          return (
            <li
              key={schedule.key}
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-1.5 text-xs"
            >
              <span className="font-mono font-medium">{schedule.id}</span>
              <span className="text-muted-foreground">
                task{" "}
                <Link
                  to={`/runs?task=${encodeURIComponent(schedule.taskId ?? schedule.id)}`}
                  className="text-foreground hover:underline"
                >
                  {schedule.taskId ?? schedule.id}
                </Link>
              </span>
              <span className="font-mono">
                {spec === "" ? <span className="text-muted-foreground">not recorded</span> : spec}
                <span className="ml-1.5 text-[10px] text-muted-foreground">
                  {schedule.timezone ?? "UTC"}
                </span>
              </span>
              <span className="text-muted-foreground">
                removed from the code{" "}
                {schedule.removedAt !== undefined && (
                  <span className="text-foreground" title={formatAbsoluteTime(schedule.removedAt)}>
                    {formatRelativeTime(schedule.removedAt)}
                  </span>
                )}
              </span>
              <Link to={runsLink(schedule)} className="text-muted-foreground hover:underline">
                runs
              </Link>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/* ---------------------------------------------------------------- filters */

/** The owner box commits on Enter or blur, like the runs page's key filters. */
function OwnerFilter({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  return (
    <span className="flex items-center gap-1">
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onChange(draft.trim());
        }}
        onBlur={() => onChange(draft.trim())}
        placeholder="Owner (externalId)"
        aria-label="Filter by owner (externalId), press Enter to apply"
        className="h-7 w-full font-mono text-xs sm:w-[200px]"
      />
      {value !== "" && (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          onClick={() => onChange("")}
          aria-label="Clear the owner filter"
          title="Clear the owner filter"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      )}
    </span>
  );
}

/* ----------------------------------------------------------------- delete */

function DeleteDialog({
  schedule,
  onClose,
  onDeleted,
  onCloseAutoFocus,
}: {
  schedule: ScheduleInfo | undefined;
  onClose: () => void;
  onDeleted: (schedule: ScheduleInfo) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // A fresh target starts without the last one's error.
  useEffect(() => setError(undefined), [schedule?.key]);

  const remove = async () => {
    if (schedule === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.schedules.delete(schedule.taskId ?? "", schedule.id);
      onDeleted(schedule);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={schedule !== undefined}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Delete this schedule?</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{schedule?.id}</span> of task{" "}
            <span className="font-mono">{schedule?.taskId}</span> stops firing and its stored
            payload is discarded. Runs it already created are untouched. This cannot be undone
            here; only your app can create it again.
          </DialogDescription>
        </DialogHeader>
        {error !== undefined && (
          <p role="alert" className="text-sm text-status-error">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Keep schedule
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? "Deleting..." : "Delete schedule"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ----------------------------------------------------------------- detail */

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-xs">{children}</dd>
    </div>
  );
}

function Time({ at, empty }: { at: number | undefined; empty: string }) {
  if (at === undefined) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <span title={formatAbsoluteTime(at)}>
      {formatRelativeTime(at)}
      <span className="ml-1.5 text-muted-foreground">{formatAbsoluteTime(at)}</span>
    </span>
  );
}

/**
 * One dynamic schedule in a right sheet, opened from its row and kept in the
 * URL so a pasted link opens it. It reads the schedule itself, which is the
 * only read that returns the payload, tags and concurrency key.
 */
function ScheduleSheet({
  taskId,
  id,
  change,
  onClose,
  onChange,
  onDelete,
  onOwner,
  onCloseAutoFocus,
}: {
  taskId: string;
  id: string;
  /** What an action on the list did to this schedule since the sheet last read it. */
  change: RowChange | undefined;
  onClose: () => void;
  onChange: (key: string, change: RowChange) => void;
  onDelete: (schedule: ScheduleInfo) => void;
  onOwner: (owner: string) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const state = usePoll(
    async () => ({ at: Date.now(), detail: await api.schedules.get(taskId, id) }),
    [taskId, id],
    POLL_MS
  );
  const key = `${taskId}::${id}`;
  const recentRuns = usePoll(
    () => api.runs.list({ scheduleKey: key, since: LAST_RUN_WINDOW, limit: 5 }),
    [key],
    30_000
  );

  const fetched = state.data;
  const detail: DynamicScheduleDetail | undefined =
    fetched === undefined
      ? undefined
      : change !== undefined && !change.deleted && change.at > fetched.at
        ? { ...fetched.detail, ...change.patch }
        : fetched.detail;
  const missing = state.error !== undefined && fetched === undefined;

  const { busy, error, act } = useScheduleActions(
    detail ?? { kind: "dynamic", id, key, taskId, active: false },
    onChange
  );

  const payload = useMemo(
    () => (fetched === undefined ? undefined : decodeSuperjson(fetched.detail.payloadSuperjson)),
    [fetched]
  );
  const payloadHidden = (fetched?.detail as { redacted?: string[] } | undefined)?.redacted?.includes("payload") === true;
  const role = useRole();
  const sheetPath = `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}`;
  const canToggle = may(role, "POST", `${sheetPath}/pause`);
  const canKick = may(role, "POST", `/api/schedules/${encodeURIComponent(key)}/kick`);
  const canDelete = may(role, "DELETE", sheetPath);

  return (
    <SideSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Schedule"
      description={`${taskId} / ${id}`}
      onCloseAutoFocus={onCloseAutoFocus}
      icon={<CalendarClock className="h-4 w-4 text-muted-foreground" />}
      footer={
        detail === undefined ? (
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            {error !== undefined && (
              <span role="alert" className="mr-auto truncate text-[11px] text-destructive" title={error}>
                {error}
              </span>
            )}
            {canDelete && (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 text-xs text-muted-foreground hover:text-destructive"
                disabled={busy !== undefined}
                onClick={() => onDelete(detail)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </Button>
            )}
            {canKick && (
              <KickButton
                busy={busy !== undefined}
                onKick={() => void act("kick")}
                label="Kick this schedule"
                className="h-8 px-3 text-xs"
              />
            )}
            {canToggle && (
            <Button
              size="sm"
              className="h-8 text-xs"
              disabled={busy !== undefined}
              onClick={() => void act(detail.active ? "pause" : "resume")}
            >
              {detail.active ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {busy === "pause"
                ? "Pausing..."
                : busy === "resume"
                  ? "Resuming..."
                  : detail.active
                    ? "Pause"
                    : "Resume"}
            </Button>
            )}
          </>
        )
      }
    >
      {missing ? (
        <EmptyState
          icon={CalendarClock}
          title="Schedule not found"
          description={state.error}
          className="py-8"
        />
      ) : detail === undefined ? (
        <div className="grid grid-cols-2 gap-3">
          {[...Array(8)].map((_, i) => (
            <Skeleton key={i.toString()} className="h-8 w-full" />
          ))}
        </div>
      ) : (
        <>
          {state.error !== undefined && (
            <div className="shrink-0 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {state.error}
            </div>
          )}
          <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-3">
            <Field label="Status">
              <span className="flex items-center gap-2">
                <KindBadge kind="dynamic" />
                <StateBadge schedule={detail} />
              </span>
            </Field>
            <Field label="Task">
              <Link to={`/runs?task=${encodeURIComponent(detail.taskId)}`} className="font-medium hover:underline">
                {detail.taskId}
              </Link>
            </Field>
            <Field label="Id">
              <span className="font-mono">{detail.id}</span>
            </Field>
            <Field label="Owner">
              {detail.externalId === undefined ? (
                <span className="text-muted-foreground">none</span>
              ) : (
                <OwnerButton owner={detail.externalId} onFilter={onOwner} />
              )}
            </Field>
            <Field label="Recurrence">
              <span className="font-mono">{cadence(detail) || "not recorded"}</span>
            </Field>
            <Field label="Timezone">{detail.timezone ?? "UTC"}</Field>
            <Field label="Next run">
              <Time
                at={detail.active ? detail.nextTick : undefined}
                empty={detail.active ? "not scheduled" : "paused"}
              />
            </Field>
            <Field label="Last run">
              <Time at={detail.lastScheduledAt} empty="has not fired yet" />
            </Field>
            <Field label="Concurrency key">
              {detail.concurrencyKey === undefined ? (
                <span className="text-muted-foreground">none</span>
              ) : (
                <span className="font-mono">{detail.concurrencyKey}</span>
              )}
            </Field>
            <Field label="Tags">
              {detail.tags.length === 0 ? (
                <span className="text-muted-foreground">none</span>
              ) : (
                <span className="flex flex-wrap gap-1">
                  {detail.tags.map((tag) => (
                    <Badge
                      key={tag}
                      variant="outline"
                      className="h-5 px-1.5 font-mono text-[10px] font-normal"
                    >
                      {tag}
                    </Badge>
                  ))}
                </span>
              )}
            </Field>
            <Field label="Created">
              <Time at={detail.createdAt} empty="unknown" />
            </Field>
            <Field label="Updated">
              <Time at={detail.updatedAt} empty="unknown" />
            </Field>
            <div className="col-span-2">
              <Field label="Key">
                <span className="font-mono">{detail.key}</span>
              </Field>
            </div>
          </dl>

          <JsonPanel title="Payload" data={payload} hidden={payloadHidden} className="shrink-0" />

          <section className="shrink-0" aria-label="Recent runs">
            <div className="mb-1.5 flex items-center justify-between">
              <h3 className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Recent runs, last {LAST_RUN_WINDOW}
              </h3>
              <Link
                to={runsLink(detail)}
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
              >
                All runs from this schedule
                <ExternalLink className="h-3 w-3" />
              </Link>
            </div>
            {recentRuns.data === undefined ? (
              recentRuns.error !== undefined ? (
                <p className="text-xs text-destructive">{recentRuns.error}</p>
              ) : (
                <Skeleton className="h-6 w-full" />
              )
            ) : recentRuns.data.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No run in the last {LAST_RUN_WINDOW}.
              </p>
            ) : (
              <ul className="divide-y divide-border/60 border-y border-border/60">
                {recentRuns.data.map((run) => (
                  <li key={run.runId} className="flex items-center gap-2 py-1.5 text-xs">
                    <StatusChip status={run.status} />
                    <Link to={`/runs/${run.runId}`} className="truncate font-mono hover:underline">
                      {run.runId}
                    </Link>
                    <span
                      className="ml-auto shrink-0 text-muted-foreground"
                      title={formatAbsoluteTime(run.createdAt)}
                    >
                      {formatRelativeTime(run.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </SideSheet>
  );
}

/* ------------------------------------------------------------------- page */

export function SchedulesPage() {
  const [filters, setFilters] = useQueryStates({
    task: taskFilterParser,
    owner: ownerFilterParser,
  });
  const [sheet, setSheet] = useQueryStates(scheduleSheetParsers);

  const task = filters.task === ANY ? undefined : filters.task;
  const owner = filters.owner === "" ? undefined : filters.owner;

  // Cursors of the pages walked so far on this filter, so Previous is a pop.
  // A filter change starts over at the first page.
  const filterKey = `${task ?? ""}\u0000${owner ?? ""}`;
  const [paging, setPaging] = useState<{ filterKey: string; cursors: (string | undefined)[] }>({
    filterKey,
    cursors: [undefined],
  });
  const cursors = paging.filterKey === filterKey ? paging.cursors : [undefined];
  const cursor = cursors[cursors.length - 1];
  const pageNumber = cursors.length;
  const requestKey = `${filterKey}\u0000${cursor ?? ""}`;

  const tasksState = usePoll(() => api.tasks.list(), [], 60_000);
  const schedulesState = usePoll(
    async () => ({
      requestKey,
      at: Date.now(),
      page: await api.schedules.list({ task, externalId: owner, cursor, limit: PAGE_SIZE }),
    }),
    [requestKey],
    POLL_MS
  );
  // The previous page or filter's answer stays in the poll until the new one
  // lands; it is not this view's, so the list shows as loading instead.
  const current =
    schedulesState.data?.requestKey === requestKey ? schedulesState.data : undefined;

  const [changes, setChanges] = useState<Map<string, RowChange>>(() => new Map());
  // A dynamic row's last run read again after an action on it, with when.
  const [lastRunAfter, setLastRunAfter] = useState<Map<string, { at: number; info: LastRunInfo }>>(
    () => new Map()
  );
  const recordChange = (key: string, change: RowChange) => {
    setChanges((prev) => new Map(prev).set(key, change));
    // A kick may have fired a tick, so that row's last run reads again.
    const row = current?.page.schedules.find((s) => s.key === key);
    if (row === undefined || change.deleted) return;
    if (row.kind === "code") {
      codeLastRuns.refresh();
      return;
    }
    const at = Date.now();
    void lastRunOf(row).then((info) => {
      if (info !== undefined) setLastRunAfter((prev) => new Map(prev).set(key, { at, info }));
    });
  };

  const rows = useMemo(() => {
    if (current === undefined) return undefined;
    const out: ScheduleInfo[] = [];
    for (const row of current.page.schedules) {
      const change = changes.get(row.key);
      if (change === undefined || change.at <= current.at) out.push(row);
      else if (!change.deleted) out.push({ ...row, ...change.patch });
    }
    return out;
  }, [current, changes]);

  // The lookups fan out over the page's rows, so their joined identities are
  // the cache key rather than the array identity a fresh poll always replaces.
  // A code-defined schedule's last run is one small run index read, polled
  // with the list. A dynamic schedule's is its last tick, which only its
  // object knows and whose read carries the whole payload, so it is read once
  // per page and again for a row after an action on it, never on a timer.
  const pageRows = current?.page.schedules ?? [];
  const codeRows = pageRows.filter((s) => s.kind === "code");
  const dynamicRows = pageRows.filter((s) => s.kind === "dynamic");
  const lookupAll = (rows: ScheduleInfo[]) => async () => ({
    at: Date.now(),
    byKey: new Map(await Promise.all(rows.map(async (s) => [s.key, await lastRunOf(s)] as const))),
  });
  const codeLastRuns = usePoll(
    lookupAll(codeRows),
    [JSON.stringify(codeRows.map((s) => s.key))],
    30_000
  );
  const dynamicLastRuns = usePoll(
    lookupAll(dynamicRows),
    [JSON.stringify(dynamicRows.map((s) => [s.key, s.taskId, s.id]))],
    null
  );
  const lastRunOfRow = (key: string) => {
    if (codeLastRuns.data?.byKey.has(key)) return codeLastRuns.data.byKey.get(key);
    const after = lastRunAfter.get(key);
    const loaded = dynamicLastRuns.data;
    // Whichever was read last.
    if (after !== undefined && (loaded === undefined || after.at >= loaded.at)) return after.info;
    return loaded?.byKey.get(key);
  };

  const refreshAll = () => {
    schedulesState.refresh();
    codeLastRuns.refresh();
    dynamicLastRuns.refresh();
  };

  const setTask = (next: string) => void setFilters({ task: next === ANY ? null : next });
  const setOwner = (next: string) => {
    void setFilters({ owner: next === "" ? null : next });
  };
  const filterByOwner = (next: string) => {
    void setSheet({ stask: null, sid: null });
    setOwner(next);
  };

  // Focus goes back to whatever opened the sheet or the confirmation, or to
  // the list when that is gone, as it is once its row is deleted.
  const listRef = useRef<HTMLDivElement>(null);
  const sheetOpener = useRef<HTMLElement | null>(null);
  const deleteOpener = useRef<HTMLElement | null>(null);
  const focused = () =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const returnFocusTo = (opener: { current: HTMLElement | null }) => (event: Event) => {
    event.preventDefault();
    const el = opener.current;
    (el?.isConnected === true ? el : listRef.current)?.focus();
  };

  const [toDelete, setToDelete] = useState<ScheduleInfo | undefined>(undefined);
  const askDelete = (schedule: ScheduleInfo) => {
    deleteOpener.current = focused();
    setToDelete(schedule);
  };
  const openSheet = (schedule: ScheduleInfo) => {
    sheetOpener.current = focused();
    void setSheet({ stask: schedule.taskId ?? null, sid: schedule.id });
  };
  const sheetOpen = sheet.stask !== null && sheet.sid !== null;

  const nextCursor = current?.page.cursor;
  const removed = current?.page.removed ?? [];
  const filtered = task !== undefined || owner !== undefined;

  const taskOptions = tasksState.data ?? [];
  const taskListed = task === undefined || taskOptions.some((t) => t.id === task);

  const rowProps = (schedule: ScheduleInfo) => ({
    schedule,
    lastRun: lastRunOfRow(schedule.key),
    onChange: recordChange,
    onOpen: openSheet,
    onDelete: askDelete,
    onOwner: filterByOwner,
  });

  return (
    <>
      <PageHeader>
        <PageTitle title="Schedules" />
        {rows !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {pageNumber > 1 || nextCursor !== undefined
              ? `page ${pageNumber}, ${rows.length} rows`
              : rows.length}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={refreshAll}
          title="Refresh"
          aria-label="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-6">
        <Select value={filters.task} onValueChange={setTask}>
          <SelectTrigger className="h-7 w-[150px] text-xs sm:w-[190px]" aria-label="Filter by task">
            <SelectValue placeholder="Task" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              All tasks
            </SelectItem>
            {taskOptions.map((t) => (
              <SelectItem key={t.id} value={t.id} className="text-xs">
                {t.id}
              </SelectItem>
            ))}
            {!taskListed && task !== undefined && (
              <SelectItem value={task} className="text-xs">
                {task}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        <OwnerFilter value={filters.owner} onChange={setOwner} />
        <span className="text-[11px] text-muted-foreground">
          {owner !== undefined
            ? "An owner filter lists dynamic schedules only: a schedule defined in code has no owner."
            : `A code-defined schedule's last run is read from the run index, over ${LAST_RUN_WINDOW}.`}
        </span>
      </div>

      {schedulesState.error !== undefined && (
        <div
          role="alert"
          className="mx-3 mt-4 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:mx-6"
        >
          {schedulesState.error}
        </div>
      )}

      <div
        ref={listRef}
        tabIndex={-1}
        aria-label="Schedules"
        className="min-h-0 flex-1 overflow-auto px-3 focus:outline-none sm:px-6"
      >
        {rows === undefined ? (
          schedulesState.error !== undefined && !schedulesState.loading ? null : (
            <div className="divide-y divide-border/50 border-t border-border" aria-busy="true">
              {[...Array(5)].map((_, i) => (
                <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                  <Skeleton className="h-5 w-14" />
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="ml-auto h-5 w-16" />
                  <Skeleton className="h-7 w-16" />
                </div>
              ))}
            </div>
          )
        ) : rows.length === 0 && pageNumber === 1 ? (
          <EmptyState
            icon={CalendarClock}
            title={filtered ? "No schedule matches these filters" : "No schedules"}
            description={
              filtered
                ? owner !== undefined
                  ? `No dynamic schedule${task === undefined ? "" : ` of task "${task}"`} is owned by "${owner}".`
                  : `Task "${task}" has no schedule in this environment.`
                : "Declare a schedule in your runmill config, or create one from your app with schedules.create, to see it here."
            }
            action={
              filtered ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() => void setFilters({ task: null, owner: null })}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <CardList>
              {rows.map((schedule) => (
                <ScheduleCard key={schedule.key} {...rowProps(schedule)} />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Kind</th>
                  <th className="py-2 pr-4 font-medium">Schedule</th>
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Owner</th>
                  <th className="py-2 pr-4 font-medium">Recurrence</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 font-medium">Next run</th>
                  <th className="py-2 pr-4 font-medium">Last run</th>
                  <th className="py-2 text-right font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((schedule) => (
                  <ScheduleRow key={schedule.key} {...rowProps(schedule)} />
                ))}
              </tbody>
            </table>

            {rows.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">
                Nothing left on this page.
              </p>
            )}

            <nav
              aria-label="Schedule pages"
              className="flex items-center gap-2 border-t border-border/60 py-3"
            >
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={pageNumber === 1}
                onClick={() =>
                  setPaging({ filterKey, cursors: cursors.slice(0, -1) })
                }
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Previous
              </Button>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                Page {pageNumber}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={nextCursor === undefined}
                onClick={() => setPaging({ filterKey, cursors: [...cursors, nextCursor] })}
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
              <span className="text-[11px] text-muted-foreground">
                {nextCursor === undefined
                  ? "End of the list"
                  : `${PAGE_SIZE} per page, code-defined schedules first`}
              </span>
            </nav>

            <p className="pb-4 text-[11px] text-muted-foreground">
              Code-defined schedules run in every environment by default. Use an{" "}
              <code className="font-mono">enabled</code> predicate to restrict one. A code-defined
              schedule reads as inactive until this environment reconciles it. Dynamic schedules
              are created, updated and removed by your app through{" "}
              <code className="font-mono">schedules.create</code>; this page can pause, resume and
              delete them.
            </p>
          </>
        )}
        {pageNumber === 1 && removed.length > 0 && <RemovedSchedules schedules={removed} />}
      </div>

      {sheetOpen && (
        <ScheduleSheet
          key={`${sheet.stask}::${sheet.sid}`}
          taskId={sheet.stask!}
          id={sheet.sid!}
          change={changes.get(`${sheet.stask}::${sheet.sid}`)}
          onClose={() => void setSheet({ stask: null, sid: null })}
          onChange={recordChange}
          onDelete={askDelete}
          onOwner={filterByOwner}
          onCloseAutoFocus={returnFocusTo(sheetOpener)}
        />
      )}

      <DeleteDialog
        schedule={toDelete}
        onClose={() => setToDelete(undefined)}
        onCloseAutoFocus={returnFocusTo(deleteOpener)}
        onDeleted={(schedule) => {
          recordChange(schedule.key, { at: Date.now(), deleted: true });
          setToDelete(undefined);
          if (sheet.stask === schedule.taskId && sheet.sid === schedule.id) {
            void setSheet({ stask: null, sid: null });
          }
          refreshAll();
        }}
      />
    </>
  );
}
