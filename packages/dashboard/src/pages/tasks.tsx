/**
 * Tasks: the deployed registry, and the one place to start a run by hand.
 *
 * The registry endpoint reports what this deployment registers, so the list is
 * a picture of the code that is live rather than of anything stored. Triggering
 * opens a side sheet beside the row, matching the run page's replay flow: the
 * payload is free JSON, the options mirror the fields the trigger route reads,
 * and a task with a schema answers 400 with issues that render against the
 * fields they name. The registry reports `hasSchema`, so the sheet says which
 * of the two a task is before anything is submitted.
 */
import { CalendarClock, ListChecks, Play, RefreshCw } from "lucide-react";
import { useQueryStates } from "nuqs";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { JsonEditor } from "@/components/shared/json-editor";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { SideSheet } from "@/components/shared/side-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ApiError,
  api,
  issuePath,
  type PayloadIssue,
  type TaskInfo,
  type TriggerOptions,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { may, useRole } from "@/lib/role";
import { searchParser, triggerTaskParser } from "@/lib/url-state";

/** The registry only changes on deploy, so this is a slow poll. */
const POLL_MS = 60_000;

function KindIcon({ kind }: { kind: TaskInfo["kind"] }) {
  return kind === "schedule" ? (
    <CalendarClock className="h-3.5 w-3.5 shrink-0 text-status-warning" />
  ) : (
    <Play className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  );
}

function TaskCard({ task, onTrigger }: { task: TaskInfo; onTrigger: (() => void) | undefined }) {
  return (
    <RecordCard
      title={
        <span className="flex items-center gap-1.5">
          <KindIcon kind={task.kind} />
          <span className="truncate text-sm font-medium">{task.id}</span>
        </span>
      }
      trailing={
        <Badge
          variant={task.kind === "schedule" ? "outline" : "secondary"}
          className="h-5 px-1.5 text-[10px] uppercase text-muted-foreground"
        >
          {task.kind}
        </Badge>
      }
      fields={[
        { label: "Queue", value: task.queue, wide: true },
        ...(task.app !== undefined ? [{ label: "App", value: task.app, wide: true }] : []),
      ]}
      actions={
        <>
          <Button variant="outline" size="sm" className="tap h-9 px-3 text-xs" asChild>
            <Link to={`/runs?task=${encodeURIComponent(task.id)}`}>View runs</Link>
          </Button>
          {onTrigger !== undefined && (
            <Button variant="outline" size="sm" className="tap h-9 px-3 text-xs" onClick={onTrigger}>
              Trigger
            </Button>
          )}
        </>
      }
    />
  );
}

function TaskRow({ task, onTrigger }: { task: TaskInfo; onTrigger: (() => void) | undefined }) {
  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-4">
        <span className="flex items-center gap-1.5">
          <KindIcon kind={task.kind} />
          <span className="text-xs font-medium">{task.id}</span>
        </span>
      </td>
      <td className="py-1.5 pr-4">
        <Badge
          variant={task.kind === "schedule" ? "outline" : "secondary"}
          className="h-5 px-1.5 text-[10px] uppercase text-muted-foreground"
        >
          {task.kind}
        </Badge>
      </td>
      <td className="py-1.5 pr-4">
        <Link
          to={`/queues?q=${encodeURIComponent(task.queue)}`}
          className="font-mono text-xs text-muted-foreground hover:underline"
        >
          {task.queue}
        </Link>
        {task.app !== undefined && (
          <Badge variant="outline" className="ml-2 h-5 px-1.5 font-mono text-[10px]" title="Served by this app">
            {task.app}
          </Badge>
        )}
      </td>
      <td className="py-1.5 text-right">
        <span className="flex items-center justify-end gap-1">
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" asChild>
            <Link to={`/runs?task=${encodeURIComponent(task.id)}`}>View runs</Link>
          </Button>
          {onTrigger !== undefined && (
            <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={onTrigger}>
              Trigger
            </Button>
          )}
        </span>
      </td>
    </tr>
  );
}

export function TasksPage() {
  const role = useRole();
  const [state, setState] = useQueryStates({ q: searchParser, trigger: triggerTaskParser });
  const tasksState = usePoll(() => api.tasks.list(), [], POLL_MS);

  const fetched = tasksState.data;
  const needle = state.q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      fetched === undefined
        ? undefined
        : needle === ""
          ? fetched
          : fetched.filter(
              (t) =>
                t.id.toLowerCase().includes(needle) || t.queue.toLowerCase().includes(needle)
            ),
    [fetched, needle]
  );

  // A `?trigger=` naming a task this deployment does not register opens
  // nothing, so a stale link degrades to the plain list.
  const triggering = (fetched ?? []).find((t) => t.id === state.trigger);

  return (
    <>
      <PageHeader>
        <PageTitle title="Tasks" />
        {rows !== undefined && fetched !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length === fetched.length ? rows.length : `${rows.length} of ${fetched.length}`}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={tasksState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-6">
        <Input
          value={state.q}
          onChange={(e) => void setState({ q: e.target.value === "" ? null : e.target.value })}
          placeholder="Filter tasks"
          aria-label="Filter tasks by id or queue"
          className="h-7 w-full text-xs sm:w-[220px]"
        />
        <span className="text-[11px] text-muted-foreground">
          The registry of this deployment. A task missing here is not deployed.
        </span>
      </div>

      {tasksState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {tasksState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(6)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-44" />
                <Skeleton className="h-5 w-16" />
                <Skeleton className="h-4 w-24" />
                <Skeleton className="ml-auto h-7 w-32" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={ListChecks}
            title={needle === "" ? "No tasks registered" : "No task matches that name"}
            description={
              needle === ""
                ? "Pass your tasks to createRunmill to see them here."
                : `Nothing in this deployment is named like "${state.q.trim()}".`
            }
          />
        ) : (
          <>
            <CardList>
              {rows.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  onTrigger={
                    may(role, "POST", `/api/tasks/${encodeURIComponent(task.id)}/trigger`)
                      ? () => void setState({ trigger: task.id })
                      : undefined
                  }
                />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Kind</th>
                  <th className="py-2 pr-4 font-medium">Queue</th>
                  <th className="py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {rows.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    onTrigger={
                    may(role, "POST", `/api/tasks/${encodeURIComponent(task.id)}/trigger`)
                      ? () => void setState({ trigger: task.id })
                      : undefined
                  }
                  />
                ))}
              </tbody>
            </table>

            <p className="py-4 text-[11px] text-muted-foreground">
              A schedule is a task with a recurrence, so it can be triggered by hand from here
              like any other. The registry reports whether a task declares a payload schema, and
              the trigger sheet says so before you submit.
            </p>
          </>
        )}
      </div>

      <TriggerSheet
        task={triggering}
        onOpenChange={(open) => {
          if (!open) void setState({ trigger: null });
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------ trigger sheet */

/** Parse the comma separated tags box into the array the route expects. */
function parseTags(raw: string): string[] {
  return raw
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "");
}

function OptionField({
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
  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className="h-7 font-mono text-xs"
      />
      <span className="mt-1 block text-[10px] text-muted-foreground">{caption}</span>
    </label>
  );
}

interface TriggerResult {
  runId: string;
  deduplicated: boolean;
}

function TriggerSheet({
  task,
  onOpenChange,
}: {
  task: TaskInfo | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const [payload, setPayload] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [delay, setDelay] = useState("");
  const [tags, setTags] = useState("");
  const [concurrencyKey, setConcurrencyKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [parseError, setParseError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [issues, setIssues] = useState<PayloadIssue[] | undefined>(undefined);
  const [result, setResult] = useState<TriggerResult | undefined>(undefined);

  const taskId = task?.id;

  // Each task opens its own blank sheet rather than inheriting the last one's
  // payload, which would be an easy way to trigger the wrong thing.
  useEffect(() => {
    if (taskId === undefined) return;
    setPayload("");
    setIdempotencyKey("");
    setDelay("");
    setTags("");
    setConcurrencyKey("");
    setParseError(undefined);
    setError(undefined);
    setIssues(undefined);
    setResult(undefined);
    setBusy(false);
  }, [taskId]);

  if (task === undefined) return null;

  const submit = async () => {
    let body: unknown;
    try {
      body = payload.trim() === "" ? undefined : JSON.parse(payload);
    } catch (err) {
      setParseError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const opts: TriggerOptions = {};
    if (idempotencyKey.trim() !== "") opts.idempotencyKey = idempotencyKey.trim();
    if (delay.trim() !== "") opts.delay = delay.trim();
    if (concurrencyKey.trim() !== "") opts.concurrencyKey = concurrencyKey.trim();
    const parsedTags = parseTags(tags);
    if (parsedTags.length > 0) opts.tags = parsedTags;

    setBusy(true);
    setParseError(undefined);
    setError(undefined);
    setIssues(undefined);
    try {
      setResult(await api.tasks.trigger(task.id, body, opts));
    } catch (err) {
      // A schema rejection is the case worth rendering field by field; any
      // other failure is a single line.
      if (err instanceof ApiError && err.issues !== undefined) setIssues(err.issues);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SideSheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onOpenChange(false);
      }}
      title="Trigger task"
      description={`${task.id} / ${task.queue}`}
      icon={<Play className="h-4 w-4 text-muted-foreground" />}
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {result === undefined ? "Cancel" : "Close"}
          </Button>
          {result === undefined ? (
            <Button size="sm" className="h-8 text-xs" disabled={busy} onClick={() => void submit()}>
              {busy ? "Queueing..." : "Trigger run"}
            </Button>
          ) : (
            <Button size="sm" className="h-8 text-xs" asChild>
              <Link to={`/runs/${result.runId}`} onClick={() => onOpenChange(false)}>
                Open run
              </Link>
            </Button>
          )}
        </>
      }
    >
      {result !== undefined && (
        <div className="shrink-0 border border-status-success/30 bg-status-success/10 px-3 py-2 text-xs">
          <div className="text-status-success">
            {result.deduplicated
              ? "An earlier run holds this idempotency key, so no new run started."
              : "Run queued."}
          </div>
          <Link
            to={`/runs/${result.runId}`}
            onClick={() => onOpenChange(false)}
            className="mt-1 block break-all font-mono text-[11px] hover:underline"
          >
            {result.runId}
          </Link>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Payload
          </span>
          <span className="ml-auto font-mono text-[10px] text-muted-foreground">JSON</span>
        </div>
        <JsonEditor
          value={payload}
          onChange={setPayload}
          ariaLabel="Trigger payload"
          placeholder={'{\n  "orderId": "ord_123"\n}'}
          className="min-h-40 flex-1"
        />
        <p className="mt-1 text-[11px] text-muted-foreground">
          Left empty, the task is triggered with no payload.{" "}
          {task?.hasSchema === true
            ? "Payload is validated against the task schema on submit."
            : "This task defines no schema; the payload is passed through as-is."}
        </p>
      </div>

      <div className="grid shrink-0 gap-3 sm:grid-cols-2">
        <OptionField
          label="Idempotency key"
          value={idempotencyKey}
          placeholder="inv-2026-08-8812"
          caption="A repeat of the same key returns the first run instead of starting another."
          onChange={setIdempotencyKey}
        />
        <OptionField
          label="Delay"
          value={delay}
          placeholder="30s"
          caption="Duration to hold the run before it is queued."
          onChange={setDelay}
        />
        <OptionField
          label="Concurrency key"
          value={concurrencyKey}
          placeholder="acct_8812"
          caption="Fairness lane the run dispatches through."
          onChange={setConcurrencyKey}
        />
        <OptionField
          label="Tags"
          value={tags}
          placeholder="manual, backfill"
          caption="Comma separated. Tags are filterable on the runs list."
          onChange={setTags}
        />
      </div>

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

      {error !== undefined && (
        <p className="shrink-0 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </SideSheet>
  );
}
