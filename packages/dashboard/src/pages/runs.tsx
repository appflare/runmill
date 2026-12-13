/**
 * The runs list: a dense table over one page of index-plane rows.
 *
 * Every filter lives in the query string (see `lib/url-state.ts`) so a link
 * reproduces the view. Filters the run index can answer are pushed into the
 * request; the rest run over the fetched page and say so, because a filter
 * that quietly means something narrower than it looks is worse than one that
 * admits its scope. Parentage, the concurrency key, and the schedule origin
 * are index columns as of engine storage v11, so those three filters are
 * server side and only runs recorded since then can match them. The
 * idempotency key is still not indexed and stays disabled.
 *
 * Storage v12 puts the run's tags and attempt count on the row, so those two
 * columns read straight off the listing. A tag chip sets the single-tag
 * filter, which is answered by the tag object rather than by the index.
 *
 * Storage v14 adds the batch key to the row, so the batch filter is server
 * side like the other three, and the batches page links here with it set.
 *
 * Cancel and Replay over a selection, and over everything the current filter
 * matches, both post one `POST /api/bulk` and confirm in the side sheet. The
 * dashboard runs no loop of its own: an action of any size is one object with
 * an alarm. A filter action resolves its true matched total while the sheet is
 * open and touches nothing until the one confirm click releases it.
 */
import {
  Ban,
  CalendarClock,
  ChevronDown,
  Columns3,
  FileText,
  GitCompareArrows,
  ListFilter,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Wand2,
} from "lucide-react";
import { useQueryStates } from "nuqs";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { isBatchId, isRunId } from "runmill/client";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { CreatedFilter } from "@/components/shared/created-filter";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard, type CardField } from "@/components/shared/record-card";
import { RunId } from "@/components/shared/run-id";
import { SideSheet } from "@/components/shared/side-sheet";
import { StatusChip, StatusDot, statusStyle } from "@/components/shared/status-chip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  ApiError,
  type BulkFilter,
  type BulkKind,
  type RunListRow,
  type RunStatus,
} from "@/lib/api";
import { rangeLabel, resolveCreated } from "@/lib/created";
import { useMediaQuery } from "@/lib/use-media-query";
import { usePoll } from "@/lib/use-poll";
import { rowPatch } from "@/lib/runs-window";
import { useRunsWindow } from "@/lib/use-runs-window";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import { useAutoLoad, useVirtualRows } from "@/lib/use-virtual-rows";
import { ANY, RUN_STATUSES, runsListParsers } from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatDuration, formatRelativeTime } from "@/lib/utils";

/** Rows fetched per request. Scrolling near the foot widens the window. */
const PAGE_SIZE = 100;

/** How much the window grows per scroll to the foot. */
const LOAD_STEP = 300;

/**
 * Ceiling on the window. Rows are virtually mounted, so the ceiling protects
 * the poll (which refetches the whole window) rather than the DOM.
 */
const MAX_ROWS = 10_000;

/** Expected height of one table row or card, until it is measured. */
const ROW_ESTIMATE = 34;
const CARD_ESTIMATE = 120;

/** Foreground refresh cadence. A hidden tab polls nothing (see `useRunsWindow`). */
const POLL_MS = 12_000;

/** A run in one of these statuses is still moving, so its dot pulses. */
const LIVE_STATUSES: readonly RunStatus[] = ["running", "waiting"];

/**
 * Optional columns, in table order. The three identity columns are locked on.
 *
 * `DEFAULT_HIDDEN_COLUMNS` names `concurrencyKey` and `batch`. The lane is on
 * the index row as of engine storage v11 and has a column here; tags and the
 * attempt count arrived with v12; the batch key with v14, hidden because most
 * runs carry none; the code version of the latest pass with v23 and its tag
 * with v24.
 */
const COLUMNS: { id: string; label: string; locked?: boolean }[] = [
  { id: "id", label: "Run", locked: true },
  { id: "task", label: "Task", locked: true },
  { id: "status", label: "Status", locked: true },
  { id: "version", label: "Version" },
  { id: "created", label: "Created" },
  { id: "queueTime", label: "Queue time" },
  { id: "duration", label: "Duration" },
  { id: "attempts", label: "Attempts" },
  { id: "queue", label: "Queue" },
  { id: "concurrencyKey", label: "Lane" },
  { id: "batch", label: "Batch" },
  { id: "tags", label: "Tags" },
  { id: "error", label: "Error" },
  { id: "updated", label: "Updated" },
];

const TERMINAL: readonly RunStatus[] = ["completed", "failed", "canceled"];

/** The filter state of this page, as the URL parsers produce it. */
interface RunsFilters {
  status: RunStatus[];
  task: string;
  queue: string;
  tag: string;
  range: string;
  from: string;
  to: string;
  root: boolean;
  drifted: boolean;
  version: string;
  runid: string;
  schedule: string;
  batch: string;
  ckey: string;
  ikey: string;
}

/** What "apply to everything matching this filter" would actually sweep. */
interface FilterPlan {
  /** True when anything at all narrows the list. */
  active: boolean;
  /** The `filter` body `POST /api/bulk` accepts. */
  filter: BulkFilter;
  /**
   * Controls that narrow this page but cannot be sent. A bulk action resolves
   * its targets by walking the run index, so it answers exactly the filters the
   * index is keyed by. Anything else here would silently widen the action to
   * everything the rest of the filter matches, which is the one mistake a bulk
   * action must not make quietly, so the affordance is refused instead.
   */
  unsupported: string[];
}

/**
 * Translate this page's URL filter state into the ingress filter shape.
 *
 * The names differ on purpose and the ingress rejects unknown fields, so the
 * mapping is spelled out rather than spread: `task` becomes `taskId`, `ckey`
 * becomes `concurrencyKey`, `schedule` becomes `scheduleKey`, `batch` becomes
 * `batchKey`, `root` becomes `rootOnly`, `version` becomes `codeVersion`,
 * `drifted` keeps its name, and the listed window becomes a
 * `since` timestamp plus, when the window has a closed end, an `until`. An
 * open end is left off, so the action sweeps up to a little past now, which is
 * where a run on a virtual clock ahead of ours writes its index row.
 */
function buildBulkFilter(filters: RunsFilters): FilterPlan {
  const window = resolveCreated(filters.range, filters.from, filters.to);
  const filter: BulkFilter = { since: window.sinceMs };
  if (window.untilMs !== undefined) filter.until = window.untilMs;
  const unsupported: string[] = [];
  let active = false;

  // The index filters by one status. Two or more are matched over the fetched
  // page here, and there is no way to say "either of these" to the resolver.
  if (filters.status.length === 1) {
    filter.status = filters.status[0];
    active = true;
  } else if (filters.status.length > 1) {
    unsupported.push("more than one status");
    active = true;
  }
  if (filters.task !== ANY) {
    filter.taskId = filters.task;
    active = true;
  }
  if (filters.root) {
    filter.rootOnly = true;
    active = true;
  }
  if (filters.drifted) {
    filter.drifted = true;
    active = true;
  }
  const version = filters.version.trim();
  if (version !== "") {
    filter.codeVersion = version;
    active = true;
  }
  const ckey = filters.ckey.trim();
  if (ckey !== "") {
    filter.concurrencyKey = ckey;
    active = true;
  }
  if (filters.schedule !== "") {
    filter.scheduleKey = filters.schedule;
    active = true;
  }
  const batch = filters.batch.trim();
  if (batch !== "") {
    active = true;
    if (isBatchId(batch)) filter.batchKey = batch;
    else unsupported.push("a malformed batch id");
  }

  // The queue name is on the index row but is not one of its keys, the tag
  // filter is answered by the tag object rather than the index, the run id
  // filter is an exact match over the fetched page, and the idempotency key is
  // not indexed at all.
  if (filters.queue !== ANY) {
    unsupported.push("queue");
    active = true;
  }
  if (filters.tag !== ANY && filters.tag !== "") {
    unsupported.push("tag");
    active = true;
  }
  if (filters.runid.trim() !== "") {
    unsupported.push("run id");
    active = true;
  }
  if (filters.ikey.trim() !== "") {
    unsupported.push("idempotency key");
    active = true;
  }

  return { active, filter, unsupported };
}

/** The head and tail treatment of a run id, for a batch id's longer prefix. */
function shortBatchId(batchId: string): string {
  return batchId.length <= 18 ? batchId : `${batchId.slice(0, 6)}…${batchId.slice(-8)}`;
}

/**
 * Compact label for a Worker version UUID or an app deployment id. Ids are
 * opaque, so this only shortens one for reading; the full id is in the title
 * and is what the filter matches.
 */
function shortVersion(id: string): string {
  return id.length <= 12 ? id : id.slice(0, 8);
}

/**
 * The code a run's latest pass ran on: the tag a deploy set, when it set one,
 * then the short id. With `onFilter` it narrows the list to that version.
 */
function CodeVersionChip({
  run,
  onFilter,
}: {
  run: RunListRow;
  onFilter?: (version: string) => void;
}) {
  const id = run.codeVersion;
  if (id === undefined) return null;
  const title = run.codeTag === undefined ? id : `${run.codeTag} (${id})`;
  const label = (
    <>
      {run.codeTag !== undefined && <span className="text-foreground">{run.codeTag}</span>}
      <span>{shortVersion(id)}</span>
    </>
  );
  const className =
    "inline-flex max-w-[14rem] items-center gap-1 truncate font-mono text-[10px] text-muted-foreground";
  if (onFilter === undefined) {
    return (
      <span className={className} title={title}>
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      title={`${title}. Filter the list by this version.`}
      onClick={() => onFilter(id)}
      className={cn(className, "border border-border px-1 hover:bg-muted hover:text-foreground")}
    >
      {label}
    </button>
  );
}

/** Trigger to first execution. Undefined until the run has started. */
function queueTimeOf(run: RunListRow): number | undefined {
  if (run.startedAt === undefined) return undefined;
  return Math.max(0, run.startedAt - run.createdAt);
}

/** Execution wall time. A live run measures against now, a finished one against its end. */
function durationOf(run: RunListRow, now: number): number | undefined {
  if (run.startedAt === undefined) return undefined;
  const end =
    run.finishedAt ?? (TERMINAL.includes(run.status) ? run.updatedAt : now);
  return Math.max(0, end - run.startedAt);
}

/** Marks a control whose filtering happens here rather than in the query. */
function ClientFilterHint({ reason }: { reason: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-default border border-dashed border-border px-1 text-[9px] uppercase tracking-wider text-muted-foreground">
          client
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="text-xs">{reason}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The drift marker. Drift is the one finding on a run worth seeing without
 * opening it: a run that took a different path through its recorded steps on a
 * later pass may have skipped work or repeated it, and an operator looking at
 * a deploy wants every such run in view at once.
 */
function DriftMark() {
  return (
    <Badge
      variant="outline"
      className="h-4 gap-0.5 border-status-warning/50 px-1 text-[9px] uppercase text-status-warning"
      title="A later pass of this run took a different path through its recorded steps, usually after a deploy changed the code. Open the run for the steps involved."
    >
      <GitCompareArrows className="h-2.5 w-2.5" />
      Drift
    </Badge>
  );
}

/** Schedule-triggered tasks get the calendar mark, everything else the play mark. */
function KindIcon({ kind }: { kind: "task" | "schedule" | undefined }) {
  return kind === "schedule" ? (
    <CalendarClock className="h-3.5 w-3.5 shrink-0 text-status-warning" />
  ) : (
    <Play className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  );
}

export function RunsPage() {
  const navigate = useNavigate();
  const [filters, setFilters] = useQueryStates(runsListParsers);
  // Bulk selection is transient and per person, so it stays out of the URL.
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [bulk, setBulk] = useState<BulkIntent | undefined>(undefined);

  const tasksState = usePoll(() => api.tasks.list(), [], 60_000);
  const queuesState = usePoll(() => api.queues.list(), [], 60_000);
  // The schedule picker offers the code-defined schedules, which are few, and
  // asks for nothing else. Dynamic schedules can number in the tens of
  // thousands, so they are reached from the schedules page, whose links set
  // the same `schedule` key this picker does.
  const schedulesState = usePoll(
    () => api.schedules.list({ kind: "code", limit: 500 }).then((page) => page.schedules),
    [],
    60_000
  );

  // Pushed into the request: the index buckets by time and filters by task id,
  // a single status, parentage, lane, schedule origin, and batch key, and the
  // tag object answers tag queries directly.
  const serverStatus = filters.status.length === 1 ? filters.status[0] : undefined;
  const serverTask = filters.task !== ANY ? filters.task : undefined;
  const serverTag = filters.tag !== ANY && filters.tag !== "" ? filters.tag : undefined;
  const serverCkey = filters.ckey.trim() === "" ? undefined : filters.ckey.trim();
  const serverSchedule = filters.schedule === "" ? undefined : filters.schedule;
  const serverVersion = filters.version.trim() === "" ? undefined : filters.version.trim();
  // A malformed batch id is answered with a 400, so only a well-formed one
  // reaches the request and the panel explains the rest.
  const serverBatch = isBatchId(filters.batch.trim()) ? filters.batch.trim() : undefined;

  // The listed window: a relative range or an absolute pair. Its `since` and
  // `until` are stable strings, so they can key the poll below.
  const created = resolveCreated(filters.range, filters.from, filters.to);

  // The rows on screen, by run id, for the poll: the virtualizer below knows
  // them, and the poll reads them when it runs.
  const onScreen = useRef<readonly string[]>([]);

  // The loaded window, read a page at a time from where it stopped, and kept
  // live by reading the first page and the unfinished rows on screen, never
  // the whole loaded range again (see `runs-window.ts`). A narrower or wider
  // query starts a fresh window.
  const runsState = useRunsWindow({
    fetchPage: ({ after, limit }) =>
      api.runs.page({
        status: serverStatus,
        task: serverTask,
        tag: serverTag,
        root: filters.root ? true : undefined,
        drifted: filters.drifted ? true : undefined,
        codeVersion: serverVersion,
        concurrencyKey: serverCkey,
        scheduleKey: serverSchedule,
        batch: serverBatch,
        since: created.since,
        until: created.until,
        after,
        limit,
        reads: 1,
      }),
    fetchRun: (runId) =>
      api.runs.get(runId).then(
        ({ run }) => rowPatch(run),
        (err: unknown) => {
          if (err instanceof ApiError && err.status === 404) return undefined;
          throw err;
        }
      ),
    onScreen: () => onScreen.current,
    firstLimit: PAGE_SIZE,
    intervalMs: POLL_MS,
    deps: [
      serverStatus,
      serverTask,
      serverTag,
      filters.root,
      filters.drifted,
      serverVersion,
      serverCkey,
      serverSchedule,
      serverBatch,
      created.since,
      created.until,
    ],
  });

  const fetched = runsState.data?.runs;
  const tail = runsState.data?.tail;
  const now = Date.now();

  // Left over for this page: two or more statuses (the index takes one) and
  // the queue name, which is on the row but is not an index key. A single
  // status is matched here too, for a row on screen the poll read by itself
  // that has since moved to another one.
  const rows = useMemo(() => {
    if (fetched === undefined) return undefined;
    return fetched.filter(
      (run) =>
        (filters.status.length === 0 || filters.status.includes(run.status)) &&
        (filters.queue === ANY || run.queue === filters.queue)
    );
  }, [fetched, filters.status, filters.queue]);

  const taskKind = useMemo(() => {
    const map = new Map<string, "task" | "schedule">();
    for (const task of tasksState.data ?? []) map.set(task.id, task.kind);
    return map;
  }, [tasksState.data]);

  // What "apply to everything matching this filter" would sweep, and whether
  // this page's filter can be expressed as one at all.
  const plan = useMemo(() => buildBulkFilter(filters), [filters]);

  const selectedIds = (rows ?? []).filter((r) => selected[r.runId] === true).map((r) => r.runId);
  const allChecked = rows !== undefined && rows.length > 0 && selectedIds.length === rows.length;
  const shows = (id: string) => !filters.hide.includes(id);
  const clientFiltered = rows !== undefined && fetched !== undefined && rows.length < fetched.length;

  useKeyboardShortcut("escape", () => setSelected({}), { enabled: selectedIds.length > 0 });

  const toggleColumn = (id: string) =>
    void setFilters({
      hide: filters.hide.includes(id)
        ? filters.hide.filter((h) => h !== id)
        : [...filters.hide, id],
    });

  // One list at a time: the table from `md` up, cards below it. Rendering only
  // the active shape, instead of CSS-hiding the other, is what lets the rows
  // be virtualized: a hidden list would measure every row at zero height.
  const wide = useMediaQuery("(min-width: 768px)");
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const virtual = useVirtualRows({
    scrollRef,
    listRef,
    count: rows?.length ?? 0,
    estimate: wide ? ROW_ESTIMATE : CARD_ESTIMATE,
  });

  onScreen.current = rows === undefined ? [] : virtual.indexes.flatMap((i) => (rows[i] ? [rows[i].runId] : []));

  // The window widens itself whenever the rendered slice nears the tail. A
  // read in flight keeps this from firing again until its rows arrive.
  const canLoadMore =
    fetched !== undefined && tail === "full" && runsState.loading === undefined && fetched.length < MAX_ROWS;
  useAutoLoad(virtual, rows?.length ?? 0, canLoadMore, () =>
    runsState.load("more", Math.min(LOAD_STEP, MAX_ROWS - (fetched?.length ?? 0)))
  );

  // The footer claims the end only when the window is read to its start.
  // Anything else is a read in flight or one still to make, and saying "end"
  // over a list that is still filling would be a lie.
  const atEnd = tail === "end";
  const atCap = tail === "full" && fetched !== undefined && fetched.length >= MAX_ROWS;
  // The read budget ran out before the window's start. The list shows what it
  // found and waits to be asked for more, rather than reading the rest of the
  // window on its own.
  const readingOlder = runsState.loading === "older";
  const readTo =
    tail === "cut" && !readingOlder && runsState.data?.next !== undefined
      ? Number(runsState.data.next.split(":")[0])
      : undefined;
  const loadOlder = () => runsState.load("older", PAGE_SIZE);

  // Whether "Clear filters" has anything to clear: any non-default control,
  // including a narrowed listed window.
  const filtersActive =
    filters.status.length > 0 ||
    filters.task !== ANY ||
    filters.queue !== ANY ||
    (filters.tag !== ANY && filters.tag !== "") ||
    filters.root ||
    filters.drifted ||
    filters.version.trim() !== "" ||
    filters.runid.trim() !== "" ||
    filters.schedule !== "" ||
    filters.batch.trim() !== "" ||
    filters.ckey.trim() !== "" ||
    filters.ikey.trim() !== "" ||
    filters.range !== "24h" ||
    filters.from !== "" ||
    filters.to !== "";

  const clearFilters = () =>
    void setFilters({
      status: [],
      task: ANY,
      queue: ANY,
      tag: ANY,
      root: false,
      drifted: false,
      version: "",
      runid: "",
      schedule: "",
      batch: "",
      ckey: "",
      ikey: "",
      range: "24h",
      from: "",
      to: "",
    });

  return (
    <>
      <PageHeader>
        <PageTitle title="Runs" />
        {fetched !== undefined && rows !== undefined && (
          // Rows loaded, not runs matching: the poll re-reads the first page
          // and the rows on screen, so a row further down whose run has since
          // left the filter is counted until it scrolls into view.
          <span
            className="font-mono text-xs tabular-nums text-muted-foreground"
            title="Rows loaded so far. Rows below the first page are re-read when they are on screen, so one whose run has since left the filter is counted until then."
          >
            {clientFiltered ? `${rows.length} of ${fetched.length} loaded` : `${rows.length} loaded`}
          </span>
        )}
        {runsState.data?.dropped !== undefined && (
          // A poll that could not read down to the loaded rows let them go,
          // and the list jumped back to the newest runs.
          <span
            className="text-xs text-muted-foreground"
            title="More runs entered the list since the last poll than one poll reads, so the list restarted from the newest runs. Scroll down to read the older ones again."
          >
            {runsState.data.dropped} older rows let go: too many new runs to keep the place
          </span>
        )}
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status="running" live />
          live
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={runsState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="shrink-0 border-b border-border px-3 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <StatusFilter
            value={filters.status}
            onChange={(status) => void setFilters({ status })}
          />
          {filters.status.length > 1 && (
            <ClientFilterHint reason="The run index filters by one status. Two or more are matched over the fetched page." />
          )}

          <Select
            value={filters.task}
            onValueChange={(task) => void setFilters({ task })}
          >
            <SelectTrigger className="h-7 w-[150px] text-xs sm:w-[190px]">
              <SelectValue placeholder="Task" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY} className="text-xs">
                All tasks
              </SelectItem>
              {(tasksState.data ?? []).map((task) => (
                <SelectItem key={task.id} value={task.id} className="text-xs">
                  {task.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filters.queue}
            onValueChange={(queue) => void setFilters({ queue })}
          >
            <SelectTrigger className="h-7 w-[120px] text-xs sm:w-[140px]">
              <SelectValue placeholder="Queue" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY} className="text-xs">
                All queues
              </SelectItem>
              {(queuesState.data ?? []).map((queue) => (
                <SelectItem key={queue.name} value={queue.name} className="text-xs">
                  {queue.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {filters.queue !== ANY && (
            <ClientFilterHint reason="The queue name is on the row but is not an index key, so it is matched over the fetched page." />
          )}

          <TagFilter value={filters.tag} onChange={(tag) => void setFilters({ tag })} />

          <CreatedFilter
            value={{ range: filters.range, from: filters.from, to: filters.to }}
            disabled={serverTag !== undefined}
            disabledReason="A tag query reads the tag object, which is not bucketed by time, so the window does not narrow it."
            onChange={(next) =>
              void setFilters({ range: next.range, from: next.from, to: next.to })
            }
          />

          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  variant={filters.root ? "secondary" : "outline"}
                  size="sm"
                  className="h-7 px-2 text-xs"
                  aria-pressed={filters.root}
                  onClick={() => void setFilters({ root: !filters.root })}
                >
                  Root runs only
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <span className="text-xs">
                Hides runs another run triggered. Parentage reached the index row in engine
                storage v11, so runs recorded before it never match.
              </span>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  variant={filters.drifted ? "secondary" : "outline"}
                  size="sm"
                  className="h-7 px-2 text-xs"
                  aria-pressed={filters.drifted}
                  onClick={() => void setFilters({ drifted: !filters.drifted })}
                >
                  <GitCompareArrows className="h-3.5 w-3.5" />
                  Drifted
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <span className="text-xs">
                Runs whose code took a different path through its recorded steps on a later
                pass, usually after a deploy. Drift is tracked from engine storage v23.
              </span>
            </TooltipContent>
          </Tooltip>

          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void setFilters({ morefilters: !filters.morefilters })}
          >
            <ListFilter className="h-3.5 w-3.5" />
            More filters
            <ChevronDown
              className={cn("h-3 w-3 transition-transform", filters.morefilters && "rotate-180")}
            />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2 text-xs"
            onClick={() => void setFilters({ colpicker: !filters.colpicker })}
          >
            <Columns3 className="h-3.5 w-3.5" />
            Columns
          </Button>
        </div>

        {filters.morefilters && (
          <MoreFilters
            runId={filters.runid}
            schedule={filters.schedule}
            batch={filters.batch}
            concurrencyKey={filters.ckey}
            version={filters.version}
            idempotencyKey={filters.ikey}
            schedules={schedulesState.data ?? []}
            onRunIdChange={(runid) => void setFilters({ runid })}
            onScheduleChange={(schedule) => void setFilters({ schedule })}
            onBatchChange={(batch) => void setFilters({ batch })}
            onConcurrencyKeyChange={(ckey) => void setFilters({ ckey })}
            onVersionChange={(version) => void setFilters({ version })}
            onJump={(id) => navigate(`/runs/${id}`)}
          />
        )}

        {filters.colpicker && (
          <div className="mt-2 flex flex-wrap gap-3 border border-border bg-muted/30 p-2">
            {COLUMNS.map((column) => (
              <label
                key={column.id}
                className={cn(
                  "flex items-center gap-1.5 text-xs",
                  column.locked === true && "opacity-50"
                )}
              >
                <input
                  type="checkbox"
                  checked={column.locked === true ? true : shows(column.id)}
                  disabled={column.locked === true}
                  onChange={() => toggleColumn(column.id)}
                />
                {column.label}
              </label>
            ))}
          </div>
        )}
      </div>

      {/* On a phone this is the last child of the page column, which parks it on
          the bottom edge over the home indicator, where a thumb already is. On a
          wide screen it goes back to sitting under the filters it describes. */}
      {(selectedIds.length > 0 || plan.active) && (
        <div className="safe-bottom order-last flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-secondary px-3 py-1.5 [--safe-pad:0.375rem] md:order-none md:border-b md:border-t-0 md:px-6">
          {selectedIds.length > 0 && (
            <>
              <span className="text-xs font-medium tabular-nums">
                {selectedIds.length} selected
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setBulk({ kind: "cancel", scope: "selection" })}
              >
                <Ban className="h-3.5 w-3.5" />
                Cancel
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setBulk({ kind: "replay", scope: "selection" })}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Replay
              </Button>
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setSelected({})}
              >
                Clear
              </button>
            </>
          )}

          {plan.active && (
            <div className="ml-auto flex items-center gap-2">
              <span className="text-[11px] text-muted-foreground">
                Or apply to every run matching this filter
              </span>
              {plan.unsupported.length > 0 ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="cursor-default border border-dashed border-border px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                      unavailable
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="text-xs">
                      A bulk action resolves its targets from the run index, which cannot answer{" "}
                      {plan.unsupported.join(", ")}. Narrow with filters the index is keyed by, or
                      select the runs by hand.
                    </span>
                  </TooltipContent>
                </Tooltip>
              ) : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setBulk({ kind: "cancel", scope: "filter" })}
                  >
                    <Ban className="h-3.5 w-3.5" />
                    Cancel all matching
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setBulk({ kind: "replay", scope: "filter" })}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Replay all matching
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {runsState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:mx-6">
          {runsState.error}
        </div>
      )}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(10)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-5 w-20" />
                <Skeleton className="ml-auto h-4 w-16" />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 && (readTo !== undefined || readingOlder) ? (
          <EmptyState
            icon={FileText}
            title="No runs found yet"
            description={
              readTo === undefined
                ? "Reading older runs…"
                : `Nothing matched in the runs listed since ${formatAbsoluteTime(readTo)}. Older runs in the window are not read yet.`
            }
            action={
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-3 text-xs"
                disabled={readTo === undefined}
                onClick={loadOlder}
              >
                Load more
              </Button>
            }
          />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={FileText}
            title="No runs found"
            description={
              (fetched?.length ?? 0) > 0
                ? "The filters applied on this page matched none of the runs in the window."
                : created.absolute
                  ? "No runs listed in the selected window."
                  : `No runs listed in the last ${created.label}.`
            }
            action={
              filtersActive ? (
                <Button variant="outline" size="sm" className="h-7 px-3 text-xs" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {/* Select-all lives in the table head on a wide screen. The card
                list has no head, so it gets the same control as a row of its
                own rather than losing bulk selection on a phone. */}
            {!wide && (
              <>
                <div className="flex items-center gap-2 border-b border-border py-2">
                  <input
                    type="checkbox"
                    aria-label="Select every loaded run"
                    className="size-5"
                    checked={allChecked}
                    onChange={() =>
                      setSelected(
                        allChecked ? {} : Object.fromEntries(rows.map((r) => [r.runId, true]))
                      )
                    }
                  />
                  <span className="text-xs text-muted-foreground">
                    {selectedIds.length === 0
                      ? "Select all loaded runs"
                      : `${selectedIds.length} selected`}
                  </span>
                </div>

                <CardList
                  listRef={(el) => {
                    listRef.current = el;
                  }}
                >
                  {virtual.padTop > 0 && (
                    <li aria-hidden style={{ height: virtual.padTop }} />
                  )}
                  {virtual.indexes.map((i) => {
                    const run = rows[i];
                    if (run === undefined) return null;
                    return (
                      <RunCard
                        key={run.runId}
                        run={run}
                        now={now}
                        kind={taskKind.get(run.taskId)}
                        shows={shows}
                        checked={selected[run.runId] === true}
                        onToggleSelect={() =>
                          setSelected((s) => ({ ...s, [run.runId]: s[run.runId] !== true }))
                        }
                        onTag={(tag) => void setFilters({ tag })}
                        measureRef={virtual.measure}
                        index={i}
                      />
                    );
                  })}
                  {virtual.padBottom > 0 && (
                    <li aria-hidden style={{ height: virtual.padBottom }} />
                  )}
                </CardList>
              </>
            )}

            {wide && (
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="w-8 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select every loaded run"
                      checked={allChecked}
                      onChange={() =>
                        setSelected(
                          allChecked
                            ? {}
                            : Object.fromEntries(rows.map((r) => [r.runId, true]))
                        )
                      }
                    />
                  </th>
                  <th className="py-2 pr-4 font-medium">Run</th>
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  {shows("version") && <th className="py-2 pr-4 font-medium">Version</th>}
                  {shows("created") && <th className="py-2 pr-4 font-medium">Created</th>}
                  {shows("queueTime") && (
                    <th className="py-2 pr-4 text-right font-medium">Queue time</th>
                  )}
                  {shows("duration") && (
                    <th className="py-2 pr-4 text-right font-medium">Duration</th>
                  )}
                  {shows("attempts") && (
                    <th className="py-2 pr-4 text-right font-medium">Attempts</th>
                  )}
                  {shows("queue") && <th className="py-2 pr-4 font-medium">Queue</th>}
                  {shows("concurrencyKey") && <th className="py-2 pr-4 font-medium">Lane</th>}
                  {shows("batch") && <th className="py-2 pr-4 font-medium">Batch</th>}
                  {shows("tags") && <th className="py-2 pr-4 font-medium">Tags</th>}
                  {shows("error") && <th className="py-2 pr-4 font-medium">Error</th>}
                  {shows("updated") && (
                    <th className="py-2 text-right font-medium">Updated</th>
                  )}
                </tr>
              </thead>
              <tbody
                ref={(el) => {
                  listRef.current = el;
                }}
              >
                {virtual.padTop > 0 && <tr aria-hidden style={{ height: virtual.padTop }} />}
                {virtual.indexes.map((i) => {
                  const run = rows[i];
                  if (run === undefined) return null;
                  const live = LIVE_STATUSES.includes(run.status);
                  const queueMs = queueTimeOf(run);
                  const durationMs = durationOf(run, now);
                  return (
                    <tr
                      key={run.runId}
                      ref={virtual.measure}
                      data-index={i}
                      onClick={() => navigate(`/runs/${run.runId}`)}
                      className="cursor-pointer border-b border-border/60 hover:bg-muted/50"
                    >
                      <td className="py-1.5" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${run.runId}`}
                          checked={selected[run.runId] === true}
                          onChange={() =>
                            setSelected((s) => ({ ...s, [run.runId]: s[run.runId] !== true }))
                          }
                        />
                      </td>
                      <td className="py-1.5 pr-4">
                        <RunId id={run.runId} to={`/runs/${run.runId}`} className="text-xs" />
                      </td>
                      <td className="py-1.5 pr-4">
                        <span className="flex items-center gap-1.5">
                          <KindIcon kind={taskKind.get(run.taskId)} />
                          <span className="text-xs font-medium">{run.taskId}</span>
                          {run.drifted === true && <DriftMark />}
                          {run.parentRunId === undefined ? (
                            <Badge
                              variant="outline"
                              className="h-4 px-1 text-[9px] uppercase"
                              title="No run triggered this one. A run recorded before engine storage v11 carries no parentage and reads as a root."
                            >
                              Root
                            </Badge>
                          ) : (
                            <span className="flex items-center gap-0.5 text-[10px] text-muted-foreground">
                              child of
                              <RunId
                                id={run.parentRunId}
                                to={`/runs/${run.parentRunId}`}
                                className="text-[10px]"
                                linkClassName="text-muted-foreground"
                              />
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-1.5 pr-4">
                        <StatusChip status={run.status} live={live} />
                      </td>
                      {shows("version") && (
                        <td className="py-1.5 pr-4" onClick={(e) => e.stopPropagation()}>
                          <CodeVersionChip
                            run={run}
                            onFilter={(version) => void setFilters({ version })}
                          />
                        </td>
                      )}
                      {shows("created") && (
                        <td
                          className="py-1.5 pr-4 text-xs text-muted-foreground"
                          title={`Created ${formatAbsoluteTime(run.createdAt)}; listed ${formatAbsoluteTime(run.listedAt)}, which orders the list`}
                        >
                          {formatRelativeTime(run.createdAt)}
                        </td>
                      )}
                      {shows("queueTime") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
                          {queueMs === undefined ? "" : formatDuration(queueMs)}
                        </td>
                      )}
                      {shows("duration") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
                          {durationMs === undefined ? "" : formatDuration(durationMs)}
                        </td>
                      )}
                      {shows("attempts") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
                          {run.attempts ?? ""}
                        </td>
                      )}
                      {shows("queue") && (
                        <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                          {run.queue ?? ""}
                        </td>
                      )}
                      {shows("concurrencyKey") && (
                        <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                          {run.concurrencyKey ?? ""}
                        </td>
                      )}
                      {shows("batch") && (
                        <td className="py-1.5 pr-4" onClick={(e) => e.stopPropagation()}>
                          {run.batchKey === undefined ? (
                            ""
                          ) : (
                            <RunId
                              id={run.batchKey}
                              to={`/runs?batch=${encodeURIComponent(run.batchKey)}`}
                              short={shortBatchId}
                              className="text-[10px]"
                              linkClassName="border border-border px-1 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            />
                          )}
                        </td>
                      )}
                      {shows("tags") && (
                        <td className="py-1.5 pr-4" onClick={(e) => e.stopPropagation()}>
                          <span className="flex flex-wrap items-center gap-1">
                            {(run.tags ?? []).map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                title={`Filter the list by ${tag}`}
                                onClick={() => void setFilters({ tag })}
                                className="border border-border px-1 font-mono text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                {tag}
                              </button>
                            ))}
                          </span>
                        </td>
                      )}
                      {shows("error") && (
                        <td className="py-1.5 pr-4 text-xs text-muted-foreground">
                          {run.status === "failed" ? (run.errorName ?? "") : ""}
                        </td>
                      )}
                      {shows("updated") && (
                        <td
                          className="py-1.5 text-right text-xs text-muted-foreground"
                          title={formatAbsoluteTime(run.updatedAt)}
                        >
                          {formatRelativeTime(run.updatedAt)}
                        </td>
                      )}
                    </tr>
                  );
                })}
                {virtual.padBottom > 0 && (
                  <tr aria-hidden style={{ height: virtual.padBottom }} />
                )}
              </tbody>
            </table>
            )}

            <div className="flex flex-col items-center gap-2 py-4">
              {atEnd || atCap ? (
                <>
                  <span className="text-[11px] text-muted-foreground">
                    {atCap
                      ? `Stopped at ${MAX_ROWS.toLocaleString()} rows. Narrow the window to see the rest.`
                      : created.absolute
                        ? "End of the selected window"
                        : `End of the ${created.label} window`}
                  </span>
                  {atEnd && filtersActive && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-3 text-xs"
                      onClick={clearFilters}
                    >
                      Clear filters
                    </Button>
                  )}
                </>
              ) : readTo !== undefined ? (
                <>
                  <span className="text-[11px] text-muted-foreground">
                    Read back to {formatAbsoluteTime(readTo)}
                  </span>
                  <Button variant="outline" size="sm" className="h-7 px-3 text-xs" onClick={loadOlder}>
                    Load more
                  </Button>
                </>
              ) : runsState.error !== undefined ? (
                // The wider read failed and the rows on screen are the last
                // good answer: say so instead of spinning over a request that
                // may keep failing. The poll still retries on its own.
                <>
                  <span className="text-[11px] text-muted-foreground">
                    Could not load more runs
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-3 text-xs"
                    onClick={runsState.refresh}
                  >
                    Try again
                  </Button>
                </>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Loading more runs…
                </span>
              )}
            </div>
          </>
        )}
      </div>

      <BulkSheet
        intent={bulk}
        runIds={selectedIds}
        filter={plan.filter}
        onClose={() => setBulk(undefined)}
        onStarted={(bulkId) => {
          setSelected({});
          setBulk(undefined);
          navigate(`/bulk/${encodeURIComponent(bulkId)}`);
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------- narrow rows */

/**
 * One run as a card, for widths that cannot hold the table.
 *
 * It reads the same `shows` predicate the columns do, so hiding Duration in the
 * column picker hides it here too and the control keeps meaning something on a
 * phone. The identity line and the status are always present, because those are
 * the three locked columns.
 */
function RunCard({
  run,
  now,
  kind,
  shows,
  checked,
  onToggleSelect,
  onTag,
  measureRef,
  index,
}: {
  run: RunListRow;
  now: number;
  kind: "task" | "schedule" | undefined;
  shows: (id: string) => boolean;
  checked: boolean;
  onToggleSelect: () => void;
  onTag: (tag: string) => void;
  measureRef?: (el: Element | null) => void;
  index?: number;
}) {
  const queueMs = queueTimeOf(run);
  const durationMs = durationOf(run, now);
  const fields: CardField[] = [];

  if (shows("version") && run.codeVersion !== undefined) {
    fields.push({ label: "Version", value: <CodeVersionChip run={run} /> });
  }
  if (shows("created")) {
    fields.push({ label: "Created", value: formatRelativeTime(run.createdAt) });
  }
  if (shows("duration")) {
    fields.push({
      label: "Duration",
      value: durationMs === undefined ? "" : formatDuration(durationMs),
    });
  }
  if (shows("queueTime")) {
    fields.push({
      label: "Queue time",
      value: queueMs === undefined ? "" : formatDuration(queueMs),
    });
  }
  if (shows("attempts")) fields.push({ label: "Attempts", value: run.attempts ?? "" });
  if (shows("queue")) fields.push({ label: "Queue", value: run.queue ?? "" });
  if (shows("concurrencyKey")) fields.push({ label: "Lane", value: run.concurrencyKey ?? "" });
  if (shows("batch") && run.batchKey !== undefined) {
    fields.push({
      label: "Batch",
      value: <RunId id={run.batchKey} short={shortBatchId} className="text-xs" />,
    });
  }
  if (shows("updated")) {
    fields.push({ label: "Updated", value: formatRelativeTime(run.updatedAt) });
  }
  if (shows("error") && run.status === "failed" && run.errorName !== undefined) {
    fields.push({ label: "Error", value: run.errorName, wide: true });
  }

  const tags = shows("tags") ? (run.tags ?? []) : [];

  return (
    <RecordCard
      to={`/runs/${run.runId}`}
      measureRef={measureRef}
      index={index}
      leading={
        <input
          type="checkbox"
          aria-label={`Select ${run.runId}`}
          className="size-5"
          checked={checked}
          onChange={onToggleSelect}
        />
      }
      title={
        <span className="flex items-center gap-1.5">
          <KindIcon kind={kind} />
          <span className="truncate text-sm font-medium">{run.taskId}</span>
          {run.drifted === true && <DriftMark />}
        </span>
      }
      trailing={<StatusChip status={run.status} live={LIVE_STATUSES.includes(run.status)} />}
      subtitle={
        <span className="flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-muted-foreground">
          <RunId id={run.runId} className="text-[11px]" />
          {run.parentRunId !== undefined && (
            <span className="flex items-center gap-1">
              child of <RunId id={run.parentRunId} className="text-[11px]" />
            </span>
          )}
        </span>
      }
      fields={fields}
      actions={
        tags.length === 0 ? undefined : (
          <>
            {tags.map((tag) => (
              <button
                key={tag}
                type="button"
                title={`Filter the list by ${tag}`}
                onClick={() => onTag(tag)}
                className="border border-border px-2 py-1 font-mono text-[10px] text-muted-foreground"
              >
                {tag}
              </button>
            ))}
          </>
        )
      }
    />
  );
}

/* --------------------------------------------------------------- filter bar */

function StatusFilter({
  value,
  onChange,
}: {
  value: RunStatus[];
  onChange: (next: RunStatus[]) => void;
}) {
  const label =
    value.length === 0
      ? "All statuses"
      : value.length === 1
        ? statusStyle(value[0] as RunStatus).label
        : `${value.length} statuses`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 w-[130px] justify-between px-2 text-xs sm:w-[150px]"
        >
          {label}
          <ChevronDown className="h-3 w-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[180px]">
        {RUN_STATUSES.map((status) => (
          <DropdownMenuCheckboxItem
            key={status}
            className="text-xs"
            checked={value.includes(status)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(checked) =>
              onChange(checked ? [...value, status] : value.filter((s) => s !== status))
            }
          >
            {statusStyle(status).label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-xs" onSelect={() => onChange([])}>
          Clear
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Free text, committed on Enter, because tags are open ended and unlisted. */
function TagFilter({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const applied = value === ANY ? "" : value;
  const [draft, setDraft] = useState(applied);
  useEffect(() => setDraft(applied), [applied]);

  return (
    <Input
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onChange(draft.trim() === "" ? ANY : draft.trim());
      }}
      onBlur={() => onChange(draft.trim() === "" ? ANY : draft.trim())}
      placeholder="Tag"
      aria-label="Filter by tag"
      className="h-7 w-[104px] text-xs sm:w-[140px]"
    />
  );
}

function MoreFilters({
  runId,
  schedule,
  batch,
  concurrencyKey,
  version,
  idempotencyKey,
  schedules,
  onRunIdChange,
  onScheduleChange,
  onBatchChange,
  onConcurrencyKeyChange,
  onVersionChange,
  onJump,
}: {
  runId: string;
  schedule: string;
  batch: string;
  concurrencyKey: string;
  version: string;
  idempotencyKey: string;
  schedules: { key: string }[];
  onRunIdChange: (next: string) => void;
  onScheduleChange: (next: string) => void;
  onBatchChange: (next: string) => void;
  onConcurrencyKeyChange: (next: string) => void;
  onVersionChange: (next: string) => void;
  onJump: (runId: string) => void;
}) {
  const trimmed = runId.trim();
  const valid = trimmed !== "" && isRunId(trimmed);

  return (
    <div className="mt-2 grid gap-2 border border-border bg-muted/30 p-2 sm:grid-cols-2 lg:grid-cols-4">
      <label className="block">
        <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
          Run id
        </span>
        <div className="flex gap-1">
          <Input
            value={runId}
            onChange={(e) => onRunIdChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && valid) onJump(trimmed);
            }}
            placeholder="run_01k3..."
            className="h-7 font-mono text-xs"
          />
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!valid}
            onClick={() => onJump(trimmed)}
          >
            Open
          </Button>
        </div>
        {trimmed !== "" && !valid && (
          <span className="mt-1 block text-[10px] text-destructive">Not a run id</span>
        )}
      </label>

      <label className="block">
        <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
          Schedule
        </span>
        <Select value={schedule === "" ? ANY : schedule} onValueChange={(v) => onScheduleChange(v === ANY ? "" : v)}>
          <SelectTrigger className="h-7 text-xs">
            <SelectValue placeholder="Any schedule" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              Any schedule
            </SelectItem>
            {schedules.map((s) => (
              <SelectItem key={s.key} value={s.key} className="text-xs">
                {s.key}
              </SelectItem>
            ))}
            {/* A dynamic schedule's key arrives from a link, not from this list. */}
            {schedule !== "" && !schedules.some((s) => s.key === schedule) && (
              <SelectItem value={schedule} className="font-mono text-xs">
                {schedule}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        <span className="mt-1 block text-[10px] text-muted-foreground">
          Matches the schedule that produced the run. Runs from before engine storage v11 carry
          no origin and never match.
        </span>
      </label>

      <BatchFilter value={batch} onChange={onBatchChange} />

      <KeyFilter
        label="Concurrency key"
        value={concurrencyKey}
        placeholder="acct_8812"
        caption="Exact lane, matched on the index row. Runs from before engine storage v11 carry no lane there."
        onChange={onConcurrencyKeyChange}
      />
      <KeyFilter
        label="Code version"
        value={version}
        placeholder="Worker version or deployment id"
        caption="Exact id the run's latest pass ran on. Runs from before engine storage v23, or without version metadata, carry none."
        onChange={onVersionChange}
      />
      <UnavailableFilter
        label="Idempotency key"
        value={idempotencyKey}
        placeholder="inv-2026-08-8812"
      />
    </div>
  );
}

/**
 * The batch key, which is a TypeID rather than free text. A half-typed id would
 * be answered with a 400, so only a well-formed one is committed to the query
 * and anything else stays in the box under a note saying why.
 */
function BatchFilter({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  const trimmed = draft.trim();
  const commit = () => {
    if (trimmed === "" || isBatchId(trimmed)) onChange(trimmed);
  };

  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        Batch
      </span>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        onBlur={commit}
        placeholder="batch_01k3..."
        aria-label="Filter by batch"
        className="h-7 font-mono text-xs"
      />
      {trimmed !== "" && !isBatchId(trimmed) ? (
        <span className="mt-1 block text-[10px] text-destructive">Not a batch id</span>
      ) : (
        <span className="mt-1 block text-[10px] text-muted-foreground">
          Exact batch, matched on the index row. Runs from before engine storage v14 carry no
          batch there.
        </span>
      )}
    </label>
  );
}

/** An exact-match key filter, committed on Enter or blur like the tag box. */
function KeyFilter({
  label,
  value,
  placeholder,
  caption,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  caption: string;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onChange(draft.trim());
        }}
        onBlur={() => onChange(draft.trim())}
        placeholder={placeholder}
        aria-label={`Filter by ${label.toLowerCase()}`}
        className="h-7 font-mono text-xs"
      />
      <span className="mt-1 block text-[10px] text-muted-foreground">{caption}</span>
    </label>
  );
}

/**
 * A filter whose field the run object keeps to itself. Shown rather than
 * dropped so the URL key stays meaningful and the gap is legible. The
 * idempotency key is the last one: it is stored on the run, not on the index
 * row, so a lookup by it needs the run id.
 */
function UnavailableFilter({
  label,
  value,
  placeholder,
}: {
  label: string;
  value: string;
  placeholder: string;
}) {
  return (
    <label className="block opacity-60">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <Input
        value={value}
        placeholder={placeholder}
        disabled
        readOnly
        className="h-7 font-mono text-xs"
      />
      <span className="mt-1 block text-[10px] text-muted-foreground">
        Stored on the run, not on the index row. Open the run by id to read it.
      </span>
    </label>
  );
}

/* ------------------------------------------------------------ bulk actions */

/** What the operator asked for, before it is posted. */
interface BulkIntent {
  kind: BulkKind;
  /**
   * `selection` acts on the checked rows and starts at once, because the
   * operator already chose the runs. `filter` posts the current filter instead,
   * and the action pauses holding its true matched count until it is confirmed
   * on its own page.
   */
  scope: "selection" | "filter";
}

const BULK_COPY: Record<BulkKind, { verb: string; description: string }> = {
  cancel: {
    verb: "Cancel",
    description:
      "Each target is stopped where it stands. A run that had already finished is skipped rather than failed: it was stopped, which is what was asked.",
  },
  replay: {
    verb: "Replay",
    description:
      "Each target starts a new run of the same task with the payload and tags it was triggered with. The originals are untouched.",
  },
};

/** The filter in words, so the sheet says what it is about to sweep. */
function describeFilter(filter: BulkFilter): string[] {
  const parts: string[] = [];
  if (filter.status !== undefined) parts.push(`status is ${filter.status}`);
  if (filter.taskId !== undefined) parts.push(`task is ${filter.taskId}`);
  if (filter.rootOnly === true) parts.push("no other run triggered it");
  if (filter.drifted === true) parts.push("its replay drifted");
  if (filter.codeVersion !== undefined) parts.push(`latest pass ran on ${filter.codeVersion}`);
  if (filter.concurrencyKey !== undefined) parts.push(`lane is ${filter.concurrencyKey}`);
  if (filter.scheduleKey !== undefined) parts.push(`schedule is ${filter.scheduleKey}`);
  if (filter.batchKey !== undefined) parts.push(`batch is ${filter.batchKey}`);
  if (filter.since !== undefined) {
    parts.push(`listed since ${formatAbsoluteTime(filter.since)}`);
  }
  if (filter.until !== undefined) {
    parts.push(`and before ${formatAbsoluteTime(filter.until)}`);
  }
  return parts;
}

/** What a pending filter action has resolved so far. */
interface PendingResolve {
  bulkId: string;
  matched: number;
  /** True while the index sweep is still counting. */
  resolving: boolean;
}

/**
 * One confirmation, in place.
 *
 * A selection posts on the confirm click and starts at once: the operator
 * picked the runs, so the click is the whole decision. A filter action starts
 * resolving the moment the sheet opens: the engine walks the run index into a
 * stable snapshot and pauses holding the true matched count, the sheet shows
 * that count ticking up, and the same single button releases it once the count
 * is final. Closing the sheet before confirming aborts the pending action, so
 * an abandoned sheet leaves nothing behind. Either way the action's page opens
 * next with live progress; there is no second confirmation there.
 */
function BulkSheet({
  intent,
  runIds,
  filter,
  onClose,
  onStarted,
}: {
  intent: BulkIntent | undefined;
  runIds: string[];
  filter: BulkFilter;
  onClose: () => void;
  onStarted: (bulkId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [pending, setPending] = useState<PendingResolve | undefined>(undefined);
  const confirmedRef = useRef(false);

  // Each opening starts from a clean sheet.
  useEffect(() => {
    if (intent !== undefined) {
      setBusy(false);
      setError(undefined);
      setName("");
      setPending(undefined);
      confirmedRef.current = false;
    }
  }, [intent]);

  // A filter action resolves while the sheet is open, and the effect's cleanup
  // aborts it unless the confirm went through, so closing the sheet is the
  // same as never having asked. The filter is captured when the sheet opens;
  // the URL cannot change underneath an open sheet.
  // biome-ignore lint: the intent is the lifetime of the pending action
  useEffect(() => {
    if (intent === undefined || intent.scope !== "filter") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let startedId: string | undefined;
    void (async () => {
      try {
        const { bulkId } = await api.bulk.startFilter(intent.kind, filter);
        startedId = bulkId;
        if (cancelled) {
          void api.bulk.abort(bulkId).catch(() => undefined);
          return;
        }
        setPending({ bulkId, matched: 0, resolving: true });
        const poll = async () => {
          try {
            const detail = await api.bulk.get(bulkId, { limit: 1 });
            if (cancelled) return;
            const record = detail.bulk;
            setPending({
              bulkId,
              matched: record.matched,
              resolving: record.status === "resolving",
            });
            if (record.status === "resolving") timer = setTimeout(() => void poll(), 1000);
          } catch (err) {
            if (!cancelled) setError(err instanceof Error ? err.message : String(err));
          }
        };
        void poll();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (startedId !== undefined && !confirmedRef.current) {
        void api.bulk.abort(startedId).catch(() => undefined);
      }
    };
  }, [intent]);

  if (intent === undefined) return null;
  const copy = BULK_COPY[intent.kind];
  const selection = intent.scope === "selection";
  const resolved = pending !== undefined && !pending.resolving;

  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (selection) {
        const label = name.trim() === "" ? undefined : name.trim();
        const { bulkId } = await api.bulk.start(intent.kind, runIds, label);
        onStarted(bulkId);
      } else {
        if (pending === undefined) return;
        confirmedRef.current = true;
        await api.bulk.confirm(pending.bulkId);
        onStarted(pending.bulkId);
      }
    } catch (err) {
      confirmedRef.current = false;
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <SideSheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`${copy.verb} ${selection ? "selected runs" : "everything matching this filter"}`}
      description={
        selection
          ? `${runIds.length} selected`
          : "The count is resolved from the index, not guessed"
      }
      icon={
        intent.kind === "cancel" ? (
          <Ban className="h-4 w-4 text-muted-foreground" />
        ) : (
          <RotateCcw className="h-4 w-4 text-muted-foreground" />
        )
      }
      footer={
        <>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant={intent.kind === "cancel" ? "destructive" : "default"}
            size="sm"
            className="h-8 text-xs"
            disabled={busy || (selection ? runIds.length === 0 : !resolved)}
            onClick={() => void confirm()}
          >
            {busy
              ? "Starting..."
              : selection
                ? `${copy.verb} ${runIds.length.toLocaleString()} ${runIds.length === 1 ? "run" : "runs"}`
                : resolved
                  ? `${copy.verb} ${pending.matched.toLocaleString()} ${pending.matched === 1 ? "run" : "runs"}`
                  : "Resolving..."}
          </Button>
        </>
      }
    >
      <p className="text-xs text-muted-foreground">{copy.description}</p>

      {selection ? (
        <p className="text-xs text-muted-foreground">
          The action starts on the click: you picked the runs, so the button is the whole
          confirmation. Its page opens next, with live progress and one row per target.
        </p>
      ) : (
        <>
          <div className="border border-border">
            <p className="border-b border-border px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
              Runs where
            </p>
            <ul className="px-2 py-1">
              {describeFilter(filter).map((part) => (
                <li key={part} className="font-mono text-[11px]">
                  {part}
                </li>
              ))}
            </ul>
          </div>
          <div className="flex items-start gap-2 border border-border bg-muted/30 px-3 py-2">
            <Wand2
              className={cn(
                "mt-0.5 h-3.5 w-3.5 shrink-0",
                resolved ? "text-status-success" : "animate-pulse text-status-warning"
              )}
            />
            <p className="text-xs">
              {pending === undefined ? (
                error === undefined ? (
                  "Counting matches from the run index..."
                ) : (
                  "The count could not be started."
                )
              ) : pending.resolving ? (
                <>
                  Counting matches from the run index:{" "}
                  <span className="font-mono tabular-nums">
                    {pending.matched.toLocaleString()}
                  </span>{" "}
                  so far. Nothing is touched while it counts.
                </>
              ) : (
                <>
                  <span className="font-mono tabular-nums">
                    {pending.matched.toLocaleString()}
                  </span>{" "}
                  {pending.matched === 1 ? "run matches" : "runs match"} this filter, counted
                  rather than estimated. Nothing has been touched; the button releases the
                  action, and closing this sheet discards it.
                </>
              )}
            </p>
          </div>
        </>
      )}

      {selection && (
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">Name (optional)</span>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`${copy.verb} ${runIds.length} runs`}
            className="h-8 text-xs"
          />
        </label>
      )}

      {error !== undefined && <p className="text-xs text-status-error">{error}</p>}

      {selection && (
        <div className="min-h-0 flex-1 overflow-auto border border-border">
          {runIds.map((runId) => (
            <div
              key={runId}
              className="flex items-center gap-2 border-b border-border/60 px-2 py-1 last:border-b-0"
            >
              <RunId id={runId} className="text-[11px]" />
            </div>
          ))}
        </div>
      )}
    </SideSheet>
  );
}
