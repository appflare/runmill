/**
 * Run detail: a trace waterfall beside a keyboard driven inspector.
 *
 * The left half is one shared time axis from the trigger to the finish, with a
 * queue lead-in, a bar per attempt, the steps, waits, and child runs inside it,
 * and the run's log lines interleaved under whichever span was covering them.
 * The right half inspects whatever is selected: the run by default, a span once
 * one is clicked, on three tabs bound to keys 1, 2, and 3.
 *
 * Data arrives three ways. The HTTP snapshot and the trace endpoint load
 * together, the run WebSocket pushes status, metadata, and stream frames, and a
 * meaningful transition on that socket schedules a debounced refetch of the
 * pair, because the socket carries no spans. A visible tab polls as a fallback
 * while the run is still moving.
 */
import {
  AlertCircle,
  ArrowLeft,
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  GitCompareArrows,
  RotateCcw,
  X,
} from "lucide-react";
import { useQueryStates } from "nuqs";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { CodeVersion, RunCodeVersions, RunDriftRecord } from "@runmill/engine";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  isRunId,
  REAUTH_CLOSE_CODE,
  RunSubscription,
  SubscriptionClosedError,
  type RunSubscriptionState,
} from "runmill/client";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { RunActivity } from "@/components/audit/run-activity";
import { EmptyState } from "@/components/shared/empty-state";
import { JsonEditor } from "@/components/shared/json-editor";
import { JsonPanel } from "@/components/shared/json-panel";
import { RelativeTime } from "@/components/shared/relative-time";
import { RunId } from "@/components/shared/run-id";
import { Kbd } from "@/components/shared/kbd";
import { LifecycleStrip } from "@/components/shared/lifecycle-strip";
import { SideSheet } from "@/components/shared/side-sheet";
import { StackTrace } from "@/components/shared/stack-trace";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  api,
  ApiError,
  authStore,
  decodeSuperjson,
  issuePath,
  scopedToken,
  usingFallbackKey,
  type LogLine,
  type PayloadIssue,
  type RunAttemptRecord,
  type RunDetail,
  type RunListRow,
  type RunStatus,
  type RunTrace,
  type SerializedError,
  type TraceSpan,
  type TraceSpanKind,
  type TraceSpanStatus,
} from "@/lib/api";
import { baseUrl } from "@/lib/base";
import { useEnvironments } from "@/lib/environments";
import {
  attemptIndex,
  billedMs,
  buildTree,
  flattenSpans,
  interleaveLogs,
  isOpen,
  ROOT_SPAN_ID,
  spanEnd,
  traceBounds,
  type TraceRow,
} from "@/lib/trace";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import { usePoll } from "@/lib/use-poll";
import { HIDDEN_FOR_ROLE, isRedacted, may, useRole } from "@/lib/role";
import { LOG_MODES, runDetailParsers, type InspectorTab } from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatClockTime, formatDuration } from "@/lib/utils";

/** Fallback cadence while the run is live and the tab is visible. */
const POLL_MS = 5000;

/** How long a socket transition waits before it pulls a fresh trace. */
const REFETCH_DEBOUNCE_MS = 400;

/** Log lines requested with the trace. The engine caps this further. */
const LOG_LIMIT = 500;

/** How far back the prev and next arrows look, matching the runs list default. */
const NEIGHBOR_RANGE = "24h";
const NEIGHBOR_LIMIT = 100;

/**
 * Width of the waterfall's label gutter, shared by rows and the axis.
 *
 * It is a custom property rather than a number because the gutter has to shrink
 * on a narrow screen: at 260px it would leave a 360px phone about 20px of bar,
 * which is no waterfall at all. The section below sets the value per breakpoint
 * and every row reads it, so the axis and the bars stay in register.
 */
const LABEL_WIDTH = "var(--label-w)";

/** The breakpoint ladder for that gutter. Desktop keeps the original 260px. */
const LABEL_WIDTH_CLASS = "[--label-w:140px] sm:[--label-w:200px] lg:[--label-w:260px]";

/** Width of the duration gutter at the end of each row. */
const DURATION_CLASS = "w-14 shrink-0 sm:w-20";

const TERMINAL: readonly RunStatus[] = ["completed", "failed", "canceled"];

const TABS: { id: InspectorTab; label: string; key: string }[] = [
  { id: "overview", label: "Overview", key: "1" },
  { id: "detail", label: "Detail", key: "2" },
  { id: "context", label: "Context", key: "3" },
];

const SPAN_KIND_LABEL: Record<TraceSpanKind, string> = {
  queue: "queue time",
  attempt: "attempt",
  "retry-gap": "retry backoff",
  dispatch: "dispatch to app",
  interrupted: "interrupted pass",
  step: "step",
  wait: "wait",
  child: "child run",
};

const EMPTY_LIVE: RunSubscriptionState = { streams: {} };
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_LIVE;

/** True while the document is hidden, and false where there is no document. */
function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Internal token ids: spawned children and auto-numbered step tokens. */
function isUserToken(tokenId: string): boolean {
  return !tokenId.startsWith("$child:") && !/^[0-9a-f]{8}#\d+$/.test(tokenId);
}

/* ------------------------------------------------------------ span visuals */

/** Fill classes and hatching for one waterfall bar. */
function spanVisual(span: TraceSpan): { className: string; style?: CSSProperties } {
  if (span.kind === "wait") {
    return {
      className: "border border-status-warning/40",
      style: {
        backgroundImage:
          "repeating-linear-gradient(45deg, hsl(var(--status-warning) / 0.45) 0 3px, transparent 3px 7px)",
      },
    };
  }
  if (span.kind === "retry-gap") {
    return {
      className: "border border-dashed border-muted-foreground/40",
      style: {
        backgroundImage:
          "repeating-linear-gradient(45deg, hsl(var(--muted-foreground) / 0.3) 0 3px, transparent 3px 7px)",
      },
    };
  }
  if (span.kind === "queue") {
    return { className: "bg-muted-foreground/25 border border-muted-foreground/30" };
  }
  if (span.kind === "interrupted") {
    // The pass died somewhere along this bar, not at its end.
    return {
      className: "border border-dashed border-status-error/60",
      style: {
        backgroundImage:
          "repeating-linear-gradient(45deg, hsl(var(--status-error) / 0.4) 0 3px, transparent 3px 7px)",
      },
    };
  }
  if (span.kind === "dispatch" && span.status !== "failed") {
    // The engine waiting on the app to answer: a cold start shows here.
    return { className: "bg-status-active/25 border border-dashed border-status-active/50" };
  }
  if (span.status === "failed") return { className: "bg-status-error/70" };
  if (span.status === "canceled") return { className: "bg-muted-foreground/40" };
  if (span.status === "running") return { className: "bg-status-active/70" };
  if (span.status === "waiting") return { className: "bg-status-warning/60" };
  if (span.kind === "child") {
    return { className: "bg-status-active/40 border border-status-active/60" };
  }
  if (span.kind === "attempt") return { className: "bg-foreground/25" };
  return { className: "bg-status-success/60" };
}

const SPAN_LEGEND: { label: string; swatch?: string; hatch?: "warning" | "muted" | "error" }[] = [
  { label: "queue time", swatch: "bg-muted-foreground/25" },
  { label: "step", swatch: "bg-status-success/60" },
  { label: "child run", swatch: "bg-status-active/40" },
  { label: "failed", swatch: "bg-status-error/70" },
  { label: "parked wait (billed 0ms)", hatch: "warning" },
  { label: "retry backoff", hatch: "muted" },
  { label: "dispatch to app", swatch: "bg-status-active/25 border border-dashed border-status-active/50" },
  { label: "interrupted pass", hatch: "error" },
];

function LegendSwatch({ swatch, hatch }: { swatch?: string; hatch?: "warning" | "muted" | "error" }) {
  if (hatch !== undefined) {
    const color =
      hatch === "warning" ? "--status-warning" : hatch === "error" ? "--status-error" : "--muted-foreground";
    return (
      <span
        className="inline-block h-2.5 w-4 border border-border"
        style={{
          backgroundImage: `repeating-linear-gradient(45deg, hsl(var(${color}) / 0.45) 0 3px, transparent 3px 7px)`,
        }}
      />
    );
  }
  return <span className={cn("inline-block h-2.5 w-4", swatch)} />;
}

function logLevelClass(level: string): string {
  if (level === "error") return "text-status-error";
  if (level === "warn" || level === "warning") return "text-status-warning";
  if (level === "debug") return "text-muted-foreground/70";
  return "text-status-active";
}

function logDotClass(level: string): string {
  if (level === "error") return "bg-status-error";
  if (level === "warn" || level === "warning") return "bg-status-warning";
  if (level === "debug") return "bg-muted-foreground/50";
  return "bg-status-active";
}

/* ----------------------------------------------------------- trace sources */

function attemptSpanStatus(record: RunAttemptRecord, status: RunStatus): TraceSpanStatus {
  if (record.error !== undefined) {
    return record.error.name === "RunCanceled" ? "canceled" : "failed";
  }
  if (record.endedAt !== undefined) return "completed";
  return status === "waiting" ? "waiting" : "running";
}

/**
 * A trace assembled from the run snapshot alone, for a deployment whose trace
 * endpoint is unreachable. It reproduces the lifecycle framing the engine would
 * have sent, so the waterfall degrades to queue and attempt bars rather than to
 * an error page.
 */
function fallbackTrace(run: RunDetail, logs: LogLine[]): RunTrace {
  const spans: TraceSpan[] = [];
  if (run.dequeuedAt !== undefined) {
    spans.push({
      id: "queue",
      kind: "queue",
      name: "queued",
      startedAt: run.createdAt,
      endedAt: run.dequeuedAt,
      status: "completed",
    });
  }
  const attempts = [...run.attempts].sort((a, b) => a.attempt - b.attempt);
  for (const record of attempts) {
    spans.push({
      id: `attempt:${record.attempt}`,
      kind: "attempt",
      name: `attempt ${record.attempt}`,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      attempt: record.attempt,
      status: attemptSpanStatus(record, run.status),
      error: record.error,
    });
  }
  for (let i = 1; i < attempts.length; i++) {
    const previous = attempts[i - 1];
    const next = attempts[i];
    if (previous?.endedAt === undefined || next === undefined) continue;
    if (next.startedAt <= previous.endedAt) continue;
    spans.push({
      id: `retry-gap:${next.attempt}`,
      kind: "retry-gap",
      name: `retry backoff before attempt ${next.attempt}`,
      startedAt: previous.endedAt,
      endedAt: next.startedAt,
      attempt: next.attempt,
      status: "completed",
    });
  }
  for (const cut of run.interrupted ?? []) {
    spans.push({
      id: `interrupted:${cut.pass}`,
      parentId: `attempt:${cut.attempt}`,
      kind: "interrupted",
      name: `pass ${cut.pass} interrupted`,
      startedAt: cut.startedAt,
      endedAt: cut.foundAt,
      attempt: cut.attempt,
      status: "failed",
      meta: { pass: cut.pass },
    });
  }
  if (attempts.length === 0 && run.startedAt !== undefined) {
    spans.push({
      id: "attempt:1",
      kind: "attempt",
      name: "attempt 1",
      startedAt: run.startedAt,
      endedAt: run.finishedAt,
      attempt: 1,
      status: TERMINAL.includes(run.status)
        ? (run.status as TraceSpanStatus)
        : run.status === "waiting"
          ? "waiting"
          : "running",
    });
  }
  return {
    run: {
      // The snapshot's id is the same run id the trace header would carry.
      id: run.id as RunTrace["run"]["id"],
      taskId: run.taskId,
      status: run.status,
      createdAt: run.createdAt,
      dequeuedAt: run.dequeuedAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    },
    spans,
    logs,
    children: [],
    // The snapshot carries the same history; the trace copy only labels spans,
    // and this framing has no spans of its own worth labelling.
    versions: run.version?.history ?? [],
    // Framing drawn from the snapshot drops no rows, because it holds none.
    truncated: false,
  };
}

interface RunData {
  detail: RunDetail;
  logs: LogLine[];
  /** Undefined when the trace endpoint could not answer. */
  trace?: RunTrace;
}

/* ------------------------------------------------------------------- page */

export function RunPage() {
  const { runId: rawRunId } = useParams<{ runId: string }>();
  // A hand-edited URL renders the not-found state instead of opening a socket.
  const runId = rawRunId !== undefined && isRunId(rawRunId) ? rawRunId : undefined;
  const navigate = useNavigate();
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [view, setView] = useQueryStates(runDetailParsers);
  const environments = useEnvironments();

  /* --------------------------------------------------------- live socket */

  const [sub, setSub] = useState<RunSubscription | null>(null);
  const [tokenAttempt, setTokenAttempt] = useState(0);
  // Bumped when the server closes the socket at its deadline, which reconnects.
  const [reauths, setReauths] = useState(0);
  // Create the subscription inside the effect so StrictMode cleanup can close it.
  useEffect(() => {
    if (runId === undefined) return;
    let cancelled = false;
    let opened: RunSubscription | undefined;
    void (async () => {
      // The upgrade carries the session cookie, like any same-origin request.
      // A page still on a stored key it could not exchange mints a
      // run-scoped token instead, since a key does not belong in a URL.
      const token = usingFallbackKey()
        ? await scopedToken(`run:${runId}`, { refresh: tokenAttempt > 0 }).catch(() => undefined)
        : undefined;
      if (cancelled) return;
      opened = new RunSubscription(runId, { baseUrl: baseUrl(), accessToken: token });
      setSub(opened);
    })();
    return () => {
      cancelled = true;
      opened?.close();
      setSub((cur) => (cur === opened ? null : cur));
    };
    // Signing in again reconnects, and so does the socket's deadline.
  }, [runId, tokenAttempt, reauths, auth.version]);

  const live = useSyncExternalStore(
    sub?.subscribe ?? noopSubscribe,
    sub?.getSnapshot ?? emptySnapshot
  );

  // A socket opened with a session must authenticate again every 15 minutes:
  // the server closes it with 4001, and reconnecting does that, with a fresh
  // snapshot. Any other failure retries once, with a fresh token on a page
  // that uses one.
  useEffect(() => {
    if (live.error instanceof SubscriptionClosedError && live.error.code === REAUTH_CLOSE_CODE) {
      setReauths((n) => n + 1);
    } else if (live.error !== undefined && tokenAttempt === 0) setTokenAttempt(1);
  }, [live.error, tokenAttempt]);

  /* ----------------------------------------------------------- http load */

  const [data, setData] = useState<RunData | undefined>(undefined);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const status = live.run?.status ?? data?.detail.status;
  const terminal = status !== undefined && TERMINAL.includes(status);

  useEffect(() => {
    setData(undefined);
    setNotFound(false);
    setLoadError(undefined);
  }, [runId]);

  useEffect(() => {
    if (runId === undefined) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      // The snapshot and the trace answer independently: a trace that fails
      // still leaves the snapshot to render.
      const [snapshot, trace] = await Promise.allSettled([
        api.runs.get(runId, true),
        api.runs.trace(runId, { logs: LOG_LIMIT }),
      ]);
      if (cancelled) return;
      if (snapshot.status === "rejected") {
        const err = snapshot.reason;
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
          return; // Stop polling after a 404 response.
        }
        setLoadError(err instanceof Error ? err.message : String(err));
      } else {
        setData({
          detail: snapshot.value.run,
          logs: snapshot.value.logs ?? [],
          // A redacted trace carries a count of its log lines, not the lines.
          trace: trace.status === "fulfilled" ? { ...trace.value, logs: trace.value.logs ?? [] } : undefined,
        });
        setNotFound(false);
        setLoadError(undefined);
      }
      // A hidden tab schedules nothing, and a terminal run needs nothing.
      if (!cancelled && !terminal && !documentHidden()) timer = setTimeout(load, POLL_MS);
    };
    void load();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [runId, terminal, tick, auth.version]);

  // Restart the loop on the first visible frame after a hidden stretch.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (!documentHidden()) refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [refresh]);

  // The socket carries no spans, so a meaningful transition pulls a fresh
  // trace. Keying on status and step count leaves log frames alone, and the
  // debounce collapses a burst of steps into one request.
  const signature =
    live.run === undefined
      ? undefined
      : `${live.run.id}:${live.run.status}:${live.run.steps.length}:${live.run.error?.name ?? ""}`;
  const lastSignature = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (signature === undefined) {
      lastSignature.current = undefined;
      return;
    }
    if (lastSignature.current === undefined) {
      lastSignature.current = signature; // The first snapshot repeats the load.
      return;
    }
    if (lastSignature.current === signature) return;
    lastSignature.current = signature;
    const timer = setTimeout(refresh, REFETCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [signature, refresh]);

  // A live run grows its own time axis, so the open bars reach the moving edge.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [terminal]);

  /* ---------------------------------------------------- neighbour window */

  const neighbours = usePoll(
    () => api.runs.list({ since: NEIGHBOR_RANGE, limit: NEIGHBOR_LIMIT }),
    [],
    60_000
  );
  const listWindow = neighbours.data ?? [];
  const windowIndex = runId === undefined ? -1 : listWindow.findIndex((r) => r.runId === runId);
  const previous = windowIndex > 0 ? listWindow[windowIndex - 1] : undefined;
  const next =
    windowIndex >= 0 && windowIndex < listWindow.length - 1
      ? listWindow[windowIndex + 1]
      : undefined;
  const listRow: RunListRow | undefined = windowIndex >= 0 ? listWindow[windowIndex] : undefined;

  const goRun = useCallback(
    (id: string) => {
      // A new run starts on its own overview with nothing expanded.
      void setView({ span: null, expand: [], replay: false });
      navigate(`/runs/${id}`);
    },
    [navigate, setView]
  );

  useKeyboardShortcut("[", () => {
    if (previous !== undefined) goRun(previous.runId);
  });
  useKeyboardShortcut("]", () => {
    if (next !== undefined) goRun(next.runId);
  });
  useKeyboardShortcut(
    TABS.map((t) => t.key),
    (e) => void setView({ tab: TABS.find((t) => t.key === e.key)?.id ?? "overview" })
  );

  /* --------------------------------------------------------- run actions */

  const role = useRole();
  const canCancel = runId !== undefined && may(role, "POST", `/api/runs/${runId}/cancel`);
  const canReplay = runId !== undefined && may(role, "POST", `/api/runs/${runId}/replay`);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>(undefined);

  const cancelRun = async () => {
    if (runId === undefined) return;
    setActionBusy(true);
    setActionError(undefined);
    try {
      await api.runs.cancel(runId);
      setConfirmCancel(false);
      refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  // Schema complaints about an edited payload belong beside the editor, so
  // they are held apart from the banner errors.
  const [replayIssues, setReplayIssues] = useState<PayloadIssue[] | undefined>(undefined);

  /**
   * Queue the run again. `payload` present means the sheet edited it, and the
   * value takes the trigger path: the task's schema validates it and a 400
   * comes back with the issues to render.
   */
  const replayRun = async (opts: { payload?: unknown } = {}) => {
    if (runId === undefined) return;
    setActionBusy(true);
    setActionError(undefined);
    setReplayIssues(undefined);
    try {
      const replayed = await api.runs.replay(runId, opts);
      void setView({ replay: false, span: null, expand: [] });
      navigate(`/runs/${replayed.runId}`);
    } catch (err) {
      if (err instanceof ApiError && err.issues !== undefined) setReplayIssues(err.issues);
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  /* ---------------------------------------------------------- composition */

  const trace = useMemo(() => {
    if (data === undefined) return undefined;
    return data.trace ?? fallbackTrace(data.detail, data.logs);
  }, [data]);

  const liveEdge = terminal ? (trace?.run.finishedAt ?? now) : now;
  const bounds = useMemo(
    () => (trace === undefined ? undefined : traceBounds(trace, liveEdge)),
    [trace, liveEdge]
  );

  const tree = useMemo(() => (trace === undefined ? [] : buildTree(trace.spans)), [trace]);
  const rows = useMemo(() => {
    if (trace === undefined) return [];
    const spanRows = flattenSpans(tree, view.expand);
    return interleaveLogs(spanRows, trace.logs, view.logs, liveEdge);
  }, [trace, tree, view.expand, view.logs, liveEdge]);

  const attempts = useMemo(() => attemptIndex(tree), [tree]);

  // An unknown span id in the URL reads as no selection, so a stale link opens
  // the run rather than an error.
  const selectedSpan =
    view.span === null || view.span === ROOT_SPAN_ID || trace === undefined
      ? undefined
      : trace.spans.find((s) => s.id === view.span);

  const selectSpan = (id: string) => {
    void setView({ span: id === ROOT_SPAN_ID ? null : id, tab: "overview" });
  };

  const toggleExpand = (id: string) =>
    void setView({
      expand: view.expand.includes(id)
        ? view.expand.filter((s) => s !== id)
        : [...view.expand, id],
    });

  /* -------------------------------------------------------------- render */

  if (runId === undefined || notFound) {
    return (
      <>
        <PageHeader>
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => navigate("/runs")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <PageTitle title="Run" subtitle={rawRunId} />
        </PageHeader>
        <div className="flex-1 overflow-auto p-3 sm:p-6">
          <EmptyState
            icon={AlertCircle}
            title="Run not found"
            description={
              rawRunId === undefined
                ? "No run id in the address."
                : `Nothing here answers to ${rawRunId}. Retention may have removed it.`
            }
            action={
              <Button variant="outline" onClick={() => navigate("/runs")}>
                Back to runs
              </Button>
            }
          />
        </div>
      </>
    );
  }

  const taskId = live.run?.taskId ?? data?.detail.taskId;

  if (trace === undefined || bounds === undefined || status === undefined || taskId === undefined) {
    return (
      <>
        <PageHeader>
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => navigate("/runs")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <PageTitle title="Run" subtitle={runId} copy={runId} />
        </PageHeader>
        <div className="flex-1 overflow-auto p-3 sm:p-6">
          {loadError !== undefined ? (
            <EmptyState icon={AlertCircle} title="Failed to load run" description={loadError} />
          ) : (
            <div className="space-y-4">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          )}
        </div>
      </>
    );
  }

  const detail = data?.detail;
  const tags = live.run?.tags ?? detail?.tags ?? [];
  const replayOf = live.run?.replayOf ?? detail?.replayOf;
  const billed = billedMs(trace, bounds, liveEdge);

  return (
    <>
      <PageHeader>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={() => navigate("/runs")}
          title="Back to runs"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <PageTitle title={taskId} subtitle={runId} copy={runId} />
        <div className="flex shrink-0 items-center gap-2">
          <StatusChip status={status} live={!terminal} />
          {/* Provenance is context, not an action. It yields the row to the two
              buttons when the row is only 360px wide; both facts are still on
              the Detail tab of the inspector. */}
          <span className="hidden items-center gap-2 lg:flex">
            {tags.slice(0, 3).map((tag) => (
              <Badge key={tag} variant="secondary" className="font-mono text-[10px]">
                {tag}
              </Badge>
            ))}
            {replayOf !== undefined && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                replay of
                <RunId
                  id={replayOf}
                  to={`/runs/${replayOf}`}
                  className="text-xs"
                  linkClassName="text-muted-foreground hover:text-foreground"
                />
              </span>
            )}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="hidden h-7 w-7 sm:inline-flex"
            disabled={previous === undefined}
            title="Previous run in the last 24h ( [ )"
            onClick={() => previous !== undefined && goRun(previous.runId)}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="hidden h-7 w-7 sm:inline-flex"
            disabled={next === undefined}
            title="Next run in the last 24h ( ] )"
            onClick={() => next !== undefined && goRun(next.runId)}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
          {!terminal && canCancel && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setActionError(undefined);
                setConfirmCancel(true);
              }}
            >
              <Ban className="h-3.5 w-3.5" />
              Cancel
            </Button>
          )}
          {canReplay && (
            <Button
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setActionError(undefined);
                void setView({ replay: true });
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Replay
            </Button>
          )}
        </div>
      </PageHeader>

      {actionError !== undefined && !confirmCancel && !view.replay && (
        <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:px-6">
          {actionError}
        </div>
      )}

      {detail?.status === "pending-version" && (
        <PendingVersionBanner taskId={detail.taskId} since={detail.pendingVersion?.since} />
      )}

      {detail?.drift !== undefined && detail.drift.length > 0 && (
        <DriftBanner drift={detail.drift} />
      )}

      {/*
        The same two panes at every width, turned through ninety degrees when
        there is no room to sit them side by side: the waterfall on top, the
        inspector under it with its own tabs and its own scroll. Both are always
        mounted, so a link carrying `?span=` and `?tab=` renders exactly what it
        renders on a desktop, and selecting a span still only writes the URL.
      */}
      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,45%)] overflow-hidden lg:grid-cols-[minmax(0,1fr)_420px] lg:grid-rows-none">
        {/* Trace */}
        <section
          className={cn(
            "flex min-h-0 flex-col overflow-hidden border-b border-border lg:border-b-0 lg:border-r",
            LABEL_WIDTH_CLASS
          )}
        >
          <LifecycleStrip
            run={trace.run}
            className="shrink-0 border-b border-border px-3 py-2.5 sm:px-4"
          />

          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 sm:px-4">
            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Trace
            </span>
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
              {formatDuration(bounds.total)} wall, {formatDuration(billed)} billed
            </span>

            {/* The engine caps stored spans, so a long run keeps only its newest. */}
            {trace.truncated && (
              <span className="text-[10px] text-muted-foreground">
                oldest spans dropped, showing the newest {trace.spans.length}
              </span>
            )}

            {/* Logs live in the trace, so their control lives in this toolbar. */}
            <span className="flex items-center border border-border">
              {LOG_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => void setView({ logs: mode })}
                  className={cn(
                    "px-1.5 py-0.5 font-mono text-[10px]",
                    view.logs === mode
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                  title={
                    mode === "all"
                      ? "Show every log line in the trace"
                      : mode === "errors"
                        ? "Only error lines"
                        : "Hide log lines"
                  }
                >
                  {mode === "all" ? "logs" : mode}
                </button>
              ))}
            </span>

            {/* Six swatches and their captions need a row of their own, which a
                phone cannot spare above the trace itself. The colours repeat in
                the span inspector, which is where a narrow screen reads them. */}
            <div className="ml-auto hidden flex-wrap items-center gap-x-3 gap-y-1 lg:flex">
              {SPAN_LEGEND.map((entry) => (
                <span
                  key={entry.label}
                  className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground"
                >
                  <LegendSwatch swatch={entry.swatch} hatch={entry.hatch} />
                  {entry.label}
                </span>
              ))}
            </div>
          </div>

          <TimeAxis total={bounds.total} />

          <div className="min-h-0 flex-1 overflow-auto">
            <RootRow
              taskId={trace.run.taskId}
              status={status}
              total={bounds.total}
              selected={selectedSpan === undefined}
              onSelect={() => selectSpan(ROOT_SPAN_ID)}
            />
            {rows.length === 0 && (
              <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                {TERMINAL.includes(trace.run.status)
                  ? "This run recorded no spans."
                  : "This run has not started yet, so it has no spans."}
              </p>
            )}
            {rows.map((row) => (
              <Row
                key={row.key}
                row={row}
                trace={trace}
                bounds={bounds}
                liveEdge={liveEdge}
                selectedId={view.span}
                expanded={view.expand}
                onSelect={selectSpan}
                onToggle={toggleExpand}
                onOpenRun={goRun}
              />
            ))}
          </div>
        </section>

        {/* Inspector */}
        <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1.5">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => void setView({ tab: tab.id })}
                className={cn(
                  "tap flex items-center justify-center gap-1.5 px-3 py-1 text-xs",
                  view.tab === tab.id
                    ? "bg-secondary font-medium text-secondary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {tab.label}
                <Kbd>{tab.key}</Kbd>
              </button>
            ))}
            {selectedSpan !== undefined && (
              <button
                type="button"
                onClick={() => void setView({ span: null })}
                className="ml-auto flex items-center gap-1 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                title="Back to the run"
              >
                <X className="h-3 w-3" />
                clear span
              </button>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {view.tab === "overview" &&
              (selectedSpan === undefined ? (
                <RunOverview
                  trace={trace}
                  detail={detail}
                  status={status}
                  output={live.run !== undefined ? live.run.output : decodeSuperjson(detail?.output)}
                  bounds={bounds}
                  billed={billed}
                />
              ) : (
                <SpanInspector
                  span={selectedSpan}
                  attempt={attempts.get(selectedSpan.id)}
                  start={bounds.start}
                  liveEdge={liveEdge}
                  attemptRecords={detail?.attempts ?? []}
                  onClear={() => void setView({ span: null })}
                  onRefresh={refresh}
                />
              ))}
            {view.tab === "detail" && (
              <div className="min-h-0 flex-1 overflow-auto p-3">
                <InspectorDetail
                  trace={trace}
                  detail={detail}
                  listRow={listRow}
                  environment={environments.current?.name}
                />
              </div>
            )}
            {view.tab === "context" && (
              <div className="flex min-h-0 flex-1 flex-col p-3">
                <JsonPanel title="Run context" data={runContext(trace, detail)} grow />
              </div>
            )}
          </div>
        </aside>
      </div>

      <ReplaySheet
        open={view.replay && canReplay}
        onOpenChange={(open) => {
          void setView({ replay: open });
          if (!open) {
            setReplayIssues(undefined);
            setActionError(undefined);
          }
        }}
        trace={trace}
        queue={detail?.queueName ?? listRow?.queue}
        payloadJson={detail?.payloadJson}
        payloadHidden={isRedacted(detail?.redacted, "payload")}
        busy={actionBusy}
        error={actionError}
        issues={replayIssues}
        onReplay={(opts) => void replayRun(opts)}
      />

      <Dialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel this run?</DialogTitle>
            <DialogDescription>
              A step already executing finishes, and its result is discarded. The run cannot be
              resumed afterwards, only replayed.
            </DialogDescription>
          </DialogHeader>
          {actionError !== undefined && <p className="text-sm text-status-error">{actionError}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmCancel(false)}>
              Keep running
            </Button>
            <Button variant="destructive" disabled={actionBusy} onClick={() => void cancelRun()}>
              {actionBusy ? "Canceling..." : "Cancel run"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ------------------------------------------------------------- waterfall */

function TimeAxis({ total }: { total: number }) {
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="flex shrink-0 border-b border-border">
      <div style={{ width: LABEL_WIDTH }} className="shrink-0" />
      <div className="relative h-5 flex-1">
        {ticks.map((tick) => (
          <span
            key={tick}
            className="absolute top-0 -translate-x-1/2 font-mono text-[10px] tabular-nums text-muted-foreground"
            style={{ left: `${tick * 100}%` }}
          >
            {formatDuration(total * tick)}
          </span>
        ))}
      </div>
      <div className={DURATION_CLASS} />
    </div>
  );
}

function RootRow({
  taskId,
  status,
  total,
  selected,
  onSelect,
}: {
  taskId: string;
  status: RunStatus;
  total: number;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full items-center border-b border-border py-1 text-left hover:bg-muted/40",
        selected && "bg-secondary"
      )}
    >
      <span className="flex shrink-0 items-center gap-1.5 px-2" style={{ width: LABEL_WIDTH }}>
        <span className="truncate font-mono text-[11px] font-medium">{taskId}</span>
        <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px] uppercase">
          run
        </Badge>
      </span>
      <span className="relative h-4 flex-1">
        <span
          className={cn(
            "absolute top-0 h-4 w-full",
            status === "failed"
              ? "bg-status-error/30"
              : status === "canceled"
                ? "bg-muted-foreground/20"
                : status === "completed"
                  ? "bg-foreground/15"
                  : "animate-pulse bg-status-active/30"
          )}
        />
      </span>
      <span className={cn(DURATION_CLASS, "pr-3 text-right font-mono text-[10px] tabular-nums text-muted-foreground")}>
        {formatDuration(total)}
      </span>
    </button>
  );
}

function Row({
  row,
  trace,
  bounds,
  liveEdge,
  selectedId,
  expanded,
  onSelect,
  onToggle,
  onOpenRun,
}: {
  row: TraceRow;
  trace: RunTrace;
  bounds: { start: number; total: number };
  liveEdge: number;
  selectedId: string | null;
  expanded: string[];
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  onOpenRun: (id: string) => void;
}) {
  if (row.type === "log") {
    return <LogRow log={row.log} depth={row.depth} start={bounds.start} total={bounds.total} />;
  }
  if (row.type === "child") {
    return <ChildSummaryRow span={row.span} depth={row.depth} trace={trace} onOpen={onOpenRun} />;
  }
  return (
    <SpanRow
      span={row.span}
      depth={row.depth}
      expandable={row.expandable}
      expanded={expanded.includes(row.span.id)}
      start={bounds.start}
      total={bounds.total}
      liveEdge={liveEdge}
      selected={selectedId === row.span.id}
      onSelect={() => onSelect(row.span.id)}
      onToggle={() => onToggle(row.span.id)}
    />
  );
}

function SpanRow({
  span,
  depth,
  expandable,
  expanded,
  start,
  total,
  liveEdge,
  selected,
  onSelect,
  onToggle,
}: {
  span: TraceSpan;
  depth: number;
  expandable: boolean;
  expanded: boolean;
  start: number;
  total: number;
  liveEdge: number;
  selected: boolean;
  onSelect: () => void;
  onToggle: () => void;
}) {
  const visual = spanVisual(span);
  const end = spanEnd(span, liveEdge);
  const left = ((span.startedAt - start) / total) * 100;
  const width = Math.max(((end - span.startedAt) / total) * 100, 0.4);
  const open = isOpen(span);
  const internal = span.meta?.internal === true;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full items-center border-b border-border/40 py-1 text-left hover:bg-muted/40",
        selected && "bg-secondary ring-1 ring-inset ring-foreground/20"
      )}
    >
      <span
        className="flex shrink-0 items-center gap-1 pr-2"
        style={{ width: LABEL_WIDTH, paddingLeft: 8 + (depth + 1) * 12 }}
      >
        {expandable && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="text-muted-foreground"
          >
            <ChevronRight
              className={cn("h-3 w-3 transition-transform", expanded && "rotate-90")}
            />
          </span>
        )}
        <span
          className={cn(
            "truncate font-mono text-[11px]",
            span.status === "failed" ? "text-status-error" : "text-foreground",
            (span.kind === "wait" ||
              span.kind === "retry-gap" ||
              span.kind === "queue" ||
              span.kind === "dispatch") &&
              "text-muted-foreground",
            internal && "italic text-muted-foreground"
          )}
          title={span.name}
        >
          {span.name}
        </span>
      </span>
      <span className="relative h-4 flex-1">
        <span
          className={cn("absolute top-0 h-4", visual.className, open && "animate-pulse")}
          style={{ left: `${left}%`, width: `${width}%`, ...visual.style }}
        />
      </span>
      <span className={cn(DURATION_CLASS, "pr-3 text-right font-mono text-[10px] tabular-nums text-muted-foreground")}>
        {formatDuration(end - span.startedAt)}
      </span>
    </button>
  );
}

/** The one line an expanded child run contributes: what it is and where it is. */
function ChildSummaryRow({
  span,
  depth,
  trace,
  onOpen,
}: {
  span: TraceSpan;
  depth: number;
  trace: RunTrace;
  onOpen: (id: string) => void;
}) {
  const childRunId = span.childRunId;
  const ref = trace.children.find((c) => c.runId === childRunId);
  const [status, setStatus] = useState<RunStatus | undefined>(ref?.status);
  const [taskId, setTaskId] = useState<string | undefined>(ref?.taskId);
  const [failed, setFailed] = useState(false);

  // The trace leaves a child's status unset, because the run object never fans
  // out to read it. Expanding one row is a cheap enough place to ask.
  useEffect(() => {
    if (childRunId === undefined || status !== undefined) return;
    let cancelled = false;
    api.runs
      .get(childRunId)
      .then((res) => {
        if (cancelled) return;
        setStatus(res.run.status);
        setTaskId(res.run.taskId);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [childRunId, status]);

  if (childRunId === undefined) return null;

  return (
    <div
      className="flex w-full items-center border-b border-border/20 bg-muted/20 py-1"
      style={{ paddingLeft: 8 + (depth + 1) * 12 }}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-[10px] text-muted-foreground">
          {taskId ?? "task unknown"}
        </span>
        {status !== undefined ? (
          <StatusChip status={status} className="px-1 py-0 text-[9px]" />
        ) : (
          <span className="text-[10px] text-muted-foreground">
            {failed ? "status unavailable" : "resolving"}
          </span>
        )}
        {ref?.waited === true && (
          <span className="text-[10px] text-muted-foreground">awaited</span>
        )}
        <button
          type="button"
          onClick={() => onOpen(childRunId)}
          className="inline-flex items-center gap-1 font-mono text-[10px] text-status-active hover:underline"
        >
          open run
          <ExternalLink className="h-2.5 w-2.5" />
        </button>
      </span>
    </div>
  );
}

function LogRow({
  log,
  depth,
  start,
  total,
}: {
  log: LogLine;
  depth: number;
  start: number;
  total: number;
}) {
  const left = ((log.at - start) / total) * 100;
  return (
    <div className="flex w-full items-center border-b border-border/20 py-[1px] hover:bg-muted/30">
      <span
        className="flex shrink-0 items-center gap-1.5 pr-2"
        style={{ width: LABEL_WIDTH, paddingLeft: 8 + (depth + 1) * 12 }}
      >
        <span className={cn("h-1 w-1 shrink-0 rounded-full", logDotClass(log.level))} />
        <span
          className={cn("truncate font-mono text-[10px]", logLevelClass(log.level))}
          title={log.message}
        >
          {log.message}
        </span>
        {log.pass > 1 && (
          <span
            className="shrink-0 border border-border px-1 font-mono text-[8px] text-muted-foreground"
            title="Emitted during a replay pass"
          >
            p{log.pass}
          </span>
        )}
      </span>
      <span className="relative h-3 flex-1">
        <span
          className={cn(
            "absolute top-0.5 h-2 w-px",
            log.level === "error"
              ? "bg-status-error"
              : log.level === "warn"
                ? "bg-status-warning"
                : "bg-muted-foreground/60"
          )}
          style={{ left: `${left}%` }}
        />
      </span>
      <span className={cn(DURATION_CLASS, "pr-3 text-right font-mono text-[9px] tabular-nums text-muted-foreground/60")}>
        {formatDuration(Math.max(0, log.at - start))}
      </span>
    </div>
  );
}

/* ------------------------------------------------------------- inspector */

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[104px_minmax(0,1fr)] items-center gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0 sm:grid-cols-[130px_minmax(0,1fr)]">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="min-w-0 break-all">{children}</span>
    </div>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-xs tabular-nums">{children}</span>;
}

function Absent({ label }: { label: string }) {
  return <span className="text-xs text-muted-foreground">{label}</span>;
}

function RunOverview({
  trace,
  detail,
  status,
  output,
  bounds,
  billed,
}: {
  trace: RunTrace;
  detail: RunDetail | undefined;
  status: RunStatus;
  output: unknown;
  bounds: { total: number };
  billed: number;
}) {
  const attemptErrors = (detail?.attempts ?? []).filter((a) => a.error !== undefined);
  // The final error is the run's own; a run that died on its last attempt with
  // nothing recorded at the top falls back to that attempt's record.
  const error = detail?.error ?? attemptErrors[attemptErrors.length - 1]?.error;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
      <div className="shrink-0 border border-border">
        <InfoRow label="Status">
          <StatusChip status={status} />
        </InfoRow>
        <InfoRow label="Attempts">
          <Mono>{detail?.runAttempts ?? trace.spans.filter((s) => s.kind === "attempt").length}</Mono>
        </InfoRow>
        <InfoRow label="Wall clock">
          <Mono>{formatDuration(bounds.total)}</Mono>
        </InfoRow>
        <InfoRow label="Billed compute">
          <span className="font-mono text-xs tabular-nums text-status-success">
            {formatDuration(billed)}
          </span>
        </InfoRow>
      </div>

      <RunActivity runId={trace.run.id} detail={detail} />

      {error !== undefined && (
        <div className="shrink-0">
          <StackTrace error={error} />
        </div>
      )}

      {attemptErrors.length > 0 && (
        <div className="shrink-0 border border-border">
          <div className="border-b border-border px-3 py-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
            Per attempt
          </div>
          {attemptErrors.map((record) => (
            <div
              key={record.attempt}
              className="flex items-baseline gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0"
            >
              <span className="font-mono text-[10px] text-muted-foreground">#{record.attempt}</span>
              <span className="font-mono text-[11px] text-status-error">{record.error?.name}</span>
              <span className="truncate text-[11px] text-muted-foreground">
                {record.error?.message ?? (isRedacted(detail?.redacted, "attempts.error.message") ? HIDDEN_FOR_ROLE : undefined)}
              </span>
              <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                {formatDuration(Math.max(0, (record.endedAt ?? record.startedAt) - trace.run.createdAt))}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* The payload the task body received: spilled values are resolved by
          the snapshot, so this is the value and never a storage reference. */}
      <JsonPanel
        title="Payload"
        data={detail === undefined ? undefined : decodeSuperjson(detail.payloadJson)}
        hidden={isRedacted(detail?.redacted, "payload")}
        grow
        className="min-h-32"
      />

      <JsonPanel
        title="Output"
        data={status === "completed" ? output : undefined}
        hidden={isRedacted(detail?.redacted, "output")}
        grow
        className="min-h-40"
      />
    </div>
  );
}

function SpanInspector({
  span,
  attempt,
  start,
  liveEdge,
  attemptRecords,
  onClear,
  onRefresh,
}: {
  span: TraceSpan;
  attempt: number | undefined;
  start: number;
  liveEdge: number;
  attemptRecords: RunAttemptRecord[];
  onClear: () => void;
  onRefresh: () => void;
}) {
  const end = spanEnd(span, liveEdge);
  const open = isOpen(span);
  const parked =
    span.kind === "wait" || span.kind === "retry-gap" || span.kind === "queue" || span.kind === "dispatch";

  // A failed attempt bar carries the attempt record's error, so the inspector
  // always explains why that attempt died even when the span itself is bare.
  const error: SerializedError | undefined =
    span.error ??
    (span.status === "failed" && attempt !== undefined
      ? attemptRecords.find((a) => a.attempt === attempt)?.error
      : undefined);

  const properties: Record<string, unknown> = {
    id: span.id,
    kind: span.kind,
    status: span.status,
    startOffsetMs: span.startedAt - start,
    endOffsetMs: end - start,
    durationMs: end - span.startedAt,
    ...(span.parentId === undefined ? {} : { parentId: span.parentId }),
    ...(span.childRunId === undefined ? {} : { childRunId: span.childRunId }),
    ...(span.meta ?? {}),
  };

  const tokenId = typeof span.meta?.tokenId === "string" ? span.meta.tokenId : undefined;
  const completable = open && span.kind === "wait" && tokenId !== undefined && isUserToken(tokenId);
  const role = useRole();
  const canComplete = tokenId !== undefined && may(role, "POST", `/api/waitpoints/${encodeURIComponent(tokenId)}/complete`);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
      <div className="flex shrink-0 items-start gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
              {SPAN_KIND_LABEL[span.kind]}
            </Badge>
            <StatusChip status={span.status} className="px-1 py-0 text-[10px]" live={open} />
          </div>
          <div className="mt-1 break-all font-mono text-xs font-medium">{span.name}</div>
        </div>
        <button
          type="button"
          onClick={onClear}
          className="ml-auto shrink-0 text-[10px] text-muted-foreground hover:text-foreground"
        >
          back to run
        </button>
      </div>

      <div className="shrink-0 border border-border">
        <InfoRow label="Started">
          <Mono>
            {formatClockTime(span.startedAt)}
            <span className="ml-2 text-muted-foreground">
              +{formatDuration(Math.max(0, span.startedAt - start))}
            </span>
          </Mono>
        </InfoRow>
        <InfoRow label="Finished">
          <Mono>
            {open ? "in flight" : formatClockTime(end)}
            {!open && (
              <span className="ml-2 text-muted-foreground">
                +{formatDuration(Math.max(0, end - start))}
              </span>
            )}
          </Mono>
        </InfoRow>
        <InfoRow label="Duration">
          <Mono>{formatDuration(end - span.startedAt)}</Mono>
        </InfoRow>
        <InfoRow label="Attempt">
          {attempt === undefined ? <Absent label="not attempt scoped" /> : <Mono>{attempt}</Mono>}
        </InfoRow>
        {typeof span.meta?.codeVersion === "string" && (
          <InfoRow label="Code version">
            <Mono>{span.meta.codeVersion}</Mono>
          </InfoRow>
        )}
        {parked && (
          <InfoRow label="Billed">
            <span className="font-mono text-xs tabular-nums text-status-success">
              0ms parked
            </span>
          </InfoRow>
        )}
        {span.childRunId !== undefined && (
          <InfoRow label="Child run">
            <Link
              to={`/runs/${span.childRunId}`}
              className="font-mono text-xs text-status-active hover:underline"
            >
              {span.childRunId}
            </Link>
          </InfoRow>
        )}
      </div>

      {completable && tokenId !== undefined && canComplete && (
        <WaitpointAction tokenId={tokenId} onCompleted={onRefresh} />
      )}

      {error !== undefined && (
        <div className="shrink-0">
          <StackTrace error={error} />
        </div>
      )}

      {span.resultJson !== undefined && (
        <JsonPanel
          title="Result"
          data={decodeSuperjson(span.resultJson)}
          grow
          className="min-h-40"
        />
      )}
      <JsonPanel title="Properties" data={properties} grow className="min-h-40" />
    </div>
  );
}

/**
 * Completing a waitpoint by hand belongs to a parked wait span more than to any
 * list, because this is where someone reading a stuck run notices it.
 */
function WaitpointAction({ tokenId, onCompleted }: { tokenId: string; onCompleted: () => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const complete = async () => {
    let payload: unknown;
    try {
      payload = value.trim() === "" ? null : JSON.parse(value);
    } catch (err) {
      setError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.waitpoints.complete(tokenId, payload);
      setDone(true);
      onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="h-7 shrink-0 self-start text-xs"
        onClick={() => {
          setValue("");
          setError(undefined);
          setDone(false);
          setOpen(true);
        }}
      >
        Complete waitpoint
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Complete waitpoint</DialogTitle>
            <DialogDescription className="break-all font-mono text-xs">{tokenId}</DialogDescription>
          </DialogHeader>
          <JsonEditor
            value={value}
            onChange={setValue}
            placeholder='{"approved": true}'
            ariaLabel="Waitpoint result payload"
            className="min-h-32 w-full"
          />
          {error !== undefined && <p className="text-sm text-status-error">{error}</p>}
          {done && <p className="text-sm text-status-success">Waitpoint completed.</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {done ? "Close" : "Cancel"}
            </Button>
            <Button onClick={() => void complete()} disabled={busy || done}>
              {busy ? "Completing..." : "Complete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-5 w-5 shrink-0"
      title="Copy"
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setCopied(true);
      }}
    >
      {copied ? (
        <Check className="h-3 w-3 text-status-success" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </Button>
  );
}

/** A version as one short label: its tag when the deploy set one, else its id. */
function versionLabel(version: CodeVersion | undefined): string {
  if (version === undefined) return "unknown";
  return version.tag === undefined ? version.id : `${version.tag} (${version.id})`;
}

function VersionText({ version }: { version: CodeVersion | undefined }) {
  if (version === undefined) {
    return <span className="text-muted-foreground">unknown</span>;
  }
  return (
    <span className="font-mono" title={versionLabel(version)}>
      {version.tag ?? version.id}
    </span>
  );
}

/**
 * Where the run's code came from: the version its first pass ran on and, when
 * a deploy landed under it, the version its latest pass ran on. Every change
 * is listed under that, because a run parked across two deploys can have run
 * on three.
 */
function CodeVersionSummary({ versions }: { versions: RunCodeVersions | undefined }) {
  if (versions === undefined) {
    // Nothing reported: the Worker has no version metadata binding, or the
    // app set no deployment id.
    return <Absent label="not reported" />;
  }
  const changed = versions.history.length > 1;
  return (
    <span className="flex flex-col gap-0.5 text-xs">
      <span className="flex flex-wrap items-center gap-1">
        <VersionText version={versions.started} />
        {changed && (
          <>
            <span className="text-muted-foreground">→</span>
            <VersionText version={versions.latest} />
          </>
        )}
        {versions.latest?.source === "app" && (
          <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
            app
          </Badge>
        )}
      </span>
      {changed && (
        <span className="flex flex-col font-mono text-[10px] text-muted-foreground">
          {versions.history.map((change) => (
            <span key={change.pass} title={formatAbsoluteTime(change.at)}>
              pass {change.pass}: {versionLabel(change.version)}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/**
 * A run parked because nothing deployed serves its task. It is not failed and
 * not stuck on anything it can do itself, so the banner says what it waits
 * for: its queue checks for the task on its own, and a deploy or an app that
 * serves the task again puts it back in line.
 */
function PendingVersionBanner({ taskId, since }: { taskId: string; since: number | undefined }) {
  return (
    <div className="shrink-0 border-b border-status-pending/40 bg-status-pending/10 px-3 py-2 text-xs sm:px-6">
      <div className="flex items-start gap-2">
        <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-pending" />
        <span className="min-w-0">
          <span className="font-medium text-status-pending">Waiting for its task.</span>{" "}
          <span className="text-foreground">
            Nothing deployed serves <span className="font-mono">{taskId}</span>, so this run is
            parked
            {since !== undefined && (
              <>
                {" "}
                since <RelativeTime timestamp={since} />
              </>
            )}
            . It resumes when a deploy or an app serves the task again.
          </span>
        </span>
      </div>
    </div>
  );
}

/** Most step ids one finding names, as the engine caps them (`MAX_DRIFT_STEP_IDS`). */
const DRIFT_STEP_ID_CAP = 20;

const DRIFT_LABEL: Record<RunDriftRecord["kind"], string> = {
  reordered: "Steps reordered",
  missing: "Recorded steps skipped",
};

const DRIFT_EXPLAIN: Record<RunDriftRecord["kind"], string> = {
  reordered:
    "The code reached recorded steps in a different order than the pass that recorded them. Their results were replayed as stored, in the new order.",
  missing:
    "The code moved on to new work, or finished, without reaching steps or waits an earlier pass recorded. Their results were never read, and whatever came after them in the old code did not run.",
};

/**
 * Replay drift, above the trace where it cannot be missed. Drift does not fail
 * the run, which is exactly why it needs to be loud here: a run that replayed
 * against different code can look green while having skipped work.
 */
function DriftBanner({ drift }: { drift: RunDriftRecord[] }) {
  const deploys = drift.filter(
    (d) => d.version !== undefined && d.previousVersion !== undefined && d.version.id !== d.previousVersion.id
  ).length;
  return (
    <div className="shrink-0 border-b border-status-warning/40 bg-status-warning/10 px-3 py-2 text-xs sm:px-6">
      <details>
        <summary className="flex cursor-pointer list-none items-start gap-2">
          <GitCompareArrows className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning" />
          <span className="min-w-0">
            <span className="font-medium text-status-warning">Replay drift.</span>{" "}
            <span className="text-foreground">
              A later pass of this run took a different path through its recorded steps
              {deploys > 0 ? ", across a code version change" : ""}. The run kept going on the
              new path; check that nothing it skipped mattered.
            </span>{" "}
            <span className="text-muted-foreground underline underline-offset-2">
              {drift.length === 1 ? "1 finding" : `${drift.length} findings`}
            </span>
          </span>
        </summary>
        <div className="mt-2 flex flex-col gap-2 pl-5">
          {drift.map((finding) => {
            // The engine attributes a finding to the run's latest version
            // change up to its pass, so both sides match only when the run
            // had seen a single version by then. An unknown side says
            // nothing either way.
            const same =
              finding.version !== undefined && finding.version.id === finding.previousVersion?.id;
            return (
            <div key={`${finding.kind}:${finding.pass}:${finding.stepIds.join(",")}`}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{DRIFT_LABEL[finding.kind]}</span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  pass {finding.pass}
                  {finding.lastPass !== finding.pass ? `, again through pass ${finding.lastPass}` : ""}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {same ? (
                    <>same code version: {versionLabel(finding.version)}</>
                  ) : (
                    <>
                      {versionLabel(finding.previousVersion)} → {versionLabel(finding.version)}
                    </>
                  )}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap gap-1">
                {finding.stepIds.map((id) => (
                  <Badge key={id} variant="outline" className="h-4 px-1 font-mono text-[10px]">
                    {id}
                  </Badge>
                ))}
                {finding.count > finding.stepIds.length && (
                  // `count` is memo entries and `stepIds` distinct ids, so
                  // five sleeps are one id and five entries.
                  <span className="text-[10px] text-muted-foreground">
                    {finding.count} entries
                    {finding.stepIds.length >= DRIFT_STEP_ID_CAP
                      ? `, first ${DRIFT_STEP_ID_CAP} step ids shown`
                      : ""}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {DRIFT_EXPLAIN[finding.kind]}
                {same &&
                  " This run had run on no other code version by this pass, so look for a step id or branch that depends on time, randomness, or an outside read."}
              </p>
            </div>
            );
          })}
        </div>
      </details>
    </div>
  );
}

function InspectorDetail({
  trace,
  detail,
  listRow,
  environment,
}: {
  trace: RunTrace;
  detail: RunDetail | undefined;
  listRow: RunListRow | undefined;
  environment: string | undefined;
}) {
  return (
    <div className="border border-border">
      <InfoRow label="Run ID">
        <span className="flex items-center gap-1">
          <span className="min-w-0 break-all font-mono text-xs">{trace.run.id}</span>
          <CopyButton value={trace.run.id} />
        </span>
      </InfoRow>
      <InfoRow label="Task">
        <Link
          to={`/runs?task=${encodeURIComponent(trace.run.taskId)}`}
          className="font-mono text-xs text-status-active hover:underline"
        >
          {trace.run.taskId}
        </Link>
      </InfoRow>
      <InfoRow label="Queue">
        {(detail?.queueName ?? listRow?.queue) === undefined ? (
          <Absent label="started without a queue" />
        ) : (
          <Badge variant="outline" className="font-mono text-[10px]">
            {detail?.queueName ?? listRow?.queue}
          </Badge>
        )}
      </InfoRow>
      {(detail?.session ?? trace.run.app) !== undefined && (
        <InfoRow label="App">
          <span className="flex flex-wrap items-center gap-1">
            <Badge variant="outline" className="font-mono text-[10px]">
              {detail?.session?.app ?? trace.run.app}
            </Badge>
            {detail?.session !== undefined && (
              <Badge
                variant={
                  detail.session.state === "lost" || detail.session.state === "failed"
                    ? "destructive"
                    : "secondary"
                }
                className="h-5 px-1.5 text-[10px] uppercase"
                title={detail.session.error}
              >
                {detail.session.state}
              </Badge>
            )}
            {detail?.session?.instance !== undefined && (
              <span className="font-mono text-[10px] text-muted-foreground" title="Connected runner instance">
                {detail.session.instance}
              </span>
            )}
            {detail?.session?.region !== undefined && (
              <span className="font-mono text-[10px] text-muted-foreground">{detail.session.region}</span>
            )}
            {detail?.session?.deploymentId !== undefined && (
              <span
                className="max-w-[10rem] truncate font-mono text-[10px] text-muted-foreground"
                title={detail.session.deploymentId}
              >
                {detail.session.deploymentId}
              </span>
            )}
          </span>
        </InfoRow>
      )}
      <InfoRow label="Code version">
        <CodeVersionSummary versions={detail?.version} />
      </InfoRow>
      <InfoRow label="Concurrency key">
        {detail?.concurrencyKey === undefined ? (
          <Absent label="none" />
        ) : (
          <Mono>{detail.concurrencyKey}</Mono>
        )}
      </InfoRow>
      <InfoRow label="Idempotency key">
        {detail?.idempotencyKey === undefined ? (
          <Absent label="none" />
        ) : (
          <Mono>{detail.idempotencyKey}</Mono>
        )}
      </InfoRow>
      <InfoRow label="Tags">
        {(detail?.tags ?? []).length === 0 ? (
          <Absent label="none" />
        ) : (
          <span className="flex flex-wrap gap-1">
            {(detail?.tags ?? []).map((tag) => (
              <Badge key={tag} variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                {tag}
              </Badge>
            ))}
          </span>
        )}
      </InfoRow>
      <InfoRow label="Retry policy">
        {detail?.retry === undefined ? (
          // The policy lives on the task, so a task this deployment no longer
          // registers leaves nothing to report.
          <Absent label="task not in this deployment" />
        ) : (
          <Mono>
            {detail.retry.maxAttempts} attempts, {detail.retry.backoff} from{" "}
            {formatDuration(detail.retry.minDelayMs)} to {formatDuration(detail.retry.maxDelayMs)}
          </Mono>
        )}
      </InfoRow>
      <InfoRow label="Attempts">
        <Mono>{detail?.runAttempts ?? 1}</Mono>
      </InfoRow>
      <InfoRow label="Parent run">
        {detail?.parentRunId === undefined ? (
          <Absent label="none, this is a root run" />
        ) : (
          <Link
            to={`/runs/${detail.parentRunId}`}
            className="font-mono text-xs text-status-active hover:underline"
          >
            {detail.parentRunId}
          </Link>
        )}
      </InfoRow>
      <InfoRow label="Root run">
        {detail?.rootRunId === undefined ? (
          // Only a child whose parent never stamped a root.
          <Absent label="not recorded for this run" />
        ) : detail.rootRunId === trace.run.id ? (
          <Absent label="this run" />
        ) : (
          <Link
            to={`/runs/${detail.rootRunId}`}
            className="font-mono text-xs text-status-active hover:underline"
          >
            {detail.rootRunId}
          </Link>
        )}
      </InfoRow>
      <InfoRow label="Replay of">
        {detail?.replayOf === undefined ? (
          <Absent label="none" />
        ) : (
          <Link
            to={`/runs/${detail.replayOf}`}
            className="font-mono text-xs text-status-active hover:underline"
          >
            {detail.replayOf}
          </Link>
        )}
      </InfoRow>
      <InfoRow label="Environment">
        {environment === undefined ? <Absent label="resolving" /> : <Mono>{environment}</Mono>}
      </InfoRow>
      <InfoRow label="Triggered">
        <Mono>{formatAbsoluteTime(trace.run.createdAt)}</Mono>
      </InfoRow>
    </div>
  );
}

/**
 * Everything about the run that is worth reading as one document. The bulky
 * fields stay out: step results, stream chunks, and the output have their own
 * panels, and pasting them here would bury the rest.
 */
function runContext(trace: RunTrace, detail: RunDetail | undefined): unknown {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail?.metadata ?? {})) {
    metadata[key] = decodeSuperjson(value);
  }
  // A redacted run names its metadata keys, never their values.
  for (const key of detail?.metadataKeys ?? []) metadata[key] = HIDDEN_FOR_ROLE;
  return {
    run: {
      id: trace.run.id,
      taskId: trace.run.taskId,
      status: trace.run.status,
      createdAt: trace.run.createdAt,
      dequeuedAt: trace.run.dequeuedAt,
      startedAt: trace.run.startedAt,
      finishedAt: trace.run.finishedAt,
      runAttempts: detail?.runAttempts,
      queue: detail?.queueName,
      concurrencyKey: detail?.concurrencyKey,
      idempotencyKey: detail?.idempotencyKey,
      retry: detail?.retry,
      parentRunId: detail?.parentRunId,
      rootRunId: detail?.rootRunId,
      replayOf: detail?.replayOf,
      tags: detail?.tags ?? [],
      error: detail?.error,
    },
    attempts: detail?.attempts ?? [],
    metadata,
    steps: (detail?.steps ?? []).map((step) => ({
      key: step.key,
      id: step.id,
      kind: step.kind,
      seq: step.seq,
      status: step.status,
      attempts: step.attempts,
    })),
    streams: [...Object.keys(detail?.streams ?? {}), ...Object.keys(detail?.streamChunks ?? {})],
    ...(detail?.redacted === undefined ? {} : { redacted: detail.redacted }),
    trace: {
      spans: trace.spans.length,
      logs: trace.logCount ?? trace.logs.length,
      children: trace.children,
    },
  };
}

/* ------------------------------------------------------------ replay sheet */

/**
 * Replay as an editable form. The editor starts from the run's own payload,
 * and an untouched one is left out of the request so the engine reuses the
 * stored value byte for byte, including a spilled one. An edited payload takes
 * the trigger path instead, so the task's schema judges it and its complaints
 * land under the editor.
 *
 * The environment picker lists what `GET /api/environment` reports, which is
 * exactly one entry today because a deployment serves a single environment.
 * The control exists so the day the API can enumerate branch environments the
 * replay can aim at one; until then it is pinned and says why.
 */
function ReplaySheet({
  open,
  onOpenChange,
  trace,
  queue,
  payloadJson,
  payloadHidden,
  busy,
  error,
  issues,
  onReplay,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trace: RunTrace;
  queue: string | undefined;
  /** SuperJSON payload from the snapshot. Undefined while the run loads. */
  payloadJson: string | undefined;
  /**
   * The payload is withheld from this role: the run replays with the stored
   * one, and there is nothing to edit.
   */
  payloadHidden: boolean;
  busy: boolean;
  error: string | undefined;
  issues: PayloadIssue[] | undefined;
  onReplay: (opts: { payload?: unknown }) => void;
}) {
  const stored = useMemo(() => {
    if (payloadJson === undefined) return "";
    const value = decodeSuperjson(payloadJson);
    return value === undefined ? "" : JSON.stringify(value, null, 2);
  }, [payloadJson]);
  const [draft, setDraft] = useState(stored);
  const [parseError, setParseError] = useState<string | undefined>(undefined);
  const { current, environments } = useEnvironments();
  const [targetEnv, setTargetEnv] = useState<string | undefined>(undefined);

  // Each opening starts from the run's own payload again.
  useEffect(() => {
    if (open) {
      setDraft(stored);
      setParseError(undefined);
    }
  }, [open, stored]);

  const edited = draft !== stored;

  const submit = () => {
    if (!edited) {
      onReplay({});
      return;
    }
    let payload: unknown;
    try {
      payload = draft.trim() === "" ? null : JSON.parse(draft);
    } catch (err) {
      setParseError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setParseError(undefined);
    onReplay({ payload });
  };

  return (
    <SideSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Replay run"
      description={`${trace.run.taskId} / ${trace.run.id}`}
      icon={<RotateCcw className="h-4 w-4" />}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy} onClick={submit}>
            {busy ? "Queueing..." : edited ? "Replay with this payload" : "Replay run"}
          </Button>
        </>
      }
    >
      <div className="shrink-0 border border-border">
        <InfoRow label="Task">
          <Mono>{trace.run.taskId}</Mono>
        </InfoRow>
        <InfoRow label="Queue">
          {queue === undefined ? (
            <Absent label="the task's current queue" />
          ) : (
            <Mono>{queue}</Mono>
          )}
        </InfoRow>
        <InfoRow label="Replay of">
          <Mono>{trace.run.id}</Mono>
        </InfoRow>
      </div>

      <label className="flex shrink-0 flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">Environment</span>
        <Select
          value={targetEnv ?? current?.name ?? ""}
          onValueChange={setTargetEnv}
          disabled={environments.length <= 1}
        >
          <SelectTrigger className="h-8 text-xs" aria-label="Environment to replay into">
            <SelectValue placeholder="resolving" />
          </SelectTrigger>
          <SelectContent>
            {environments.map((e) => (
              <SelectItem key={e.name} value={e.name} className="text-xs">
                {e.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {environments.length <= 1 && (
          <span className="text-[10px] text-muted-foreground">
            This deployment serves only {current?.name ?? "one environment"}. Branch
            environments are separate deployments, each with a dashboard of its own.
          </span>
        )}
      </label>

      {payloadHidden ? (
        <p className="text-[11px] text-muted-foreground">
          The payload is {HIDDEN_FOR_ROLE}. The new run reuses the stored payload, and its data stays as
          hidden as this run's.
        </p>
      ) : (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Payload
          </span>
          <span className="ml-auto font-mono text-[10px] text-muted-foreground">
            {edited ? "edited" : "as recorded"}
          </span>
        </div>
        <JsonEditor
          value={draft}
          onChange={setDraft}
          ariaLabel="Replay payload"
          placeholder="null"
          className="min-h-32 flex-1"
        />
        <p className="mt-1 text-[11px] text-muted-foreground">
          {edited
            ? "The new run is queued with this payload, validated against the task's schema."
            : "Left as recorded, the new run reuses the stored payload without revalidating it."}
        </p>
      </div>
      )}

      {parseError !== undefined && (
        <p className="shrink-0 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {parseError}
        </p>
      )}

      {issues !== undefined && issues.length > 0 && (
        <div className="shrink-0 border border-destructive/30 bg-destructive/10">
          <div className="border-b border-destructive/30 px-3 py-1.5 text-[11px] uppercase tracking-wider text-destructive">
            Schema issues
          </div>
          {issues.map((issue, i) => (
            <div
              key={`${issuePath(issue)}:${issue.message}:${i.toString()}`}
              className="flex items-baseline gap-2 border-b border-destructive/20 px-3 py-1.5 text-xs last:border-b-0"
            >
              <span className="font-mono text-[11px] text-destructive">
                {issuePath(issue) === "" ? "payload" : issuePath(issue)}
              </span>
              <span className="text-muted-foreground">{issue.message}</span>
            </div>
          ))}
        </div>
      )}

      {error !== undefined && issues === undefined && (
        <p className="shrink-0 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </SideSheet>
  );
}
