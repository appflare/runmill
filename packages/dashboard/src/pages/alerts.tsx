/**
 * Alerts: where a rule stands, and what it has actually delivered.
 *
 * Three tables, in the order the question is usually asked. Groups first,
 * because an open group is the thing someone came here to ack or snooze.
 * Channels next, because a group that never delivered is usually a channel
 * problem, and the test button is the fastest way to find out. Activity last,
 * as the record both of them write into.
 */
import { AlertTriangle, BellOff, CheckCircle2, Inbox, Loader2, RefreshCw, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  api,
  type AlertActivityRow,
  type AlertChannelInfo,
  type AlertGroupRow,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { may, useRole } from "@/lib/role";
import { cn, formatAbsoluteTime, formatDuration, formatRelativeTime } from "@/lib/utils";

/** Durations the snooze buttons offer. The route accepts any duration string. */
const SNOOZE_OPTIONS = ["1h", "8h", "24h"];

type TestResult = { ok: boolean; error?: string };

function Section({
  title,
  caption,
  children,
}: {
  title: string;
  caption?: string;
  children: React.ReactNode;
}) {
  return (
    <section>
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          {title}
        </h3>
        {caption !== undefined && (
          <span className="text-[11px] text-muted-foreground">{caption}</span>
        )}
      </div>
      {children}
    </section>
  );
}

function TableHead({ columns }: { columns: Array<{ label: string; className?: string }> }) {
  return (
    <thead>
      <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
        {columns.map((column, i) => (
          <th
            key={column.label === "" ? `spacer-${i.toString()}` : column.label}
            className={cn("py-2 pr-4 font-medium", column.className)}
          >
            {column.label}
          </th>
        ))}
      </tr>
    </thead>
  );
}

function RowSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border/50 border-t border-border">
      {[...Array(rows)].map((_, i) => (
        <div key={i.toString()} className="flex items-center gap-4 py-2.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-24" />
          <Skeleton className="ml-auto h-5 w-16" />
        </div>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- channels */

function ChannelRow({ channel }: { channel: AlertChannelInfo }) {
  const canTest = may(useRole(), "POST", "/api/alerts/test");
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult | undefined>(undefined);

  const sendTest = async () => {
    setTesting(true);
    setResult(undefined);
    try {
      setResult(await api.alerts.test(channel.name));
    } catch (err) {
      setResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-4 font-mono text-xs">{channel.name}</td>
      <td className="py-1.5 pr-4">
        <Badge variant="secondary" className="h-5 px-1.5 text-[10px] text-muted-foreground">
          {channel.type}
        </Badge>
      </td>
      <td className="py-1.5 pr-4 text-xs">
        {result === undefined ? (
          ""
        ) : result.ok ? (
          <span className="text-status-success">delivered</span>
        ) : (
          <span className="text-destructive" title={result.error}>
            {result.error ?? "delivery failed"}
          </span>
        )}
      </td>
      <td className="py-1.5 text-right">
        {canTest && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={testing}
            onClick={() => void sendTest()}
          >
            {testing && <Loader2 className="h-3 w-3 animate-spin" />}
            Send test
          </Button>
        )}
      </td>
    </tr>
  );
}

function ChannelsSection() {
  const { data: channels, error } = usePoll(() => api.alerts.channels(), [], 30_000);

  return (
    <Section title="Channels" caption="Where a matching rule delivers.">
      {error !== undefined && (
        <p className="mb-2 text-xs text-destructive">Failed to load channels: {error}</p>
      )}
      {channels === undefined ? (
        <RowSkeleton rows={2} />
      ) : channels.length === 0 ? (
        !error && (
          <EmptyState
            icon={BellOff}
            title="No alert channels configured"
            action={
              <code className="font-mono text-xs text-muted-foreground">
                {"alerts: { channels: { ops: slack({...}) }, rules: [...] }"}
              </code>
            }
          />
        )
      ) : (
        <table className="w-full min-w-[560px] text-sm">
          <TableHead
            columns={[
              { label: "Channel" },
              { label: "Type" },
              { label: "Last test" },
              { label: "", className: "text-right" },
            ]}
          />
          <tbody>
            {channels.map((channel) => (
              <ChannelRow key={channel.name} channel={channel} />
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

/* ------------------------------------------------------------------ groups */

/**
 * Fields the rule groups on. A group created by an ack or snooze alone carries
 * no event, so fall back to the key, whose tail is the grouping key itself.
 */
function groupSummary(group: AlertGroupRow): string {
  const event = group.lastEvent;
  if (event?.type === "run.failed") {
    return [event.taskId, event.error?.name].filter(Boolean).join(" ");
  }
  if (event?.type === "schedule.missed" && event.scheduleId !== undefined) return event.scheduleId;
  if (event?.type === "queue.depth" && event.queue !== undefined) return event.queue;
  if (event?.type === "run.drifted") {
    // Grouped per task and kind, so the step ids name what this group is about.
    const steps = (event.stepIds ?? []).slice(0, 3).join(", ");
    return [event.taskId, event.kind === "reordered" ? "steps reordered" : "steps skipped", steps]
      .filter(Boolean)
      .join(" ");
  }
  if (event?.type === "task.missing" && event.taskId !== undefined) {
    return `${event.taskId} not served`;
  }
  return group.key.slice(group.key.indexOf(":") + 1);
}

function GroupState({ group }: { group: AlertGroupRow }) {
  const snoozed = group.snoozedUntil !== undefined && group.snoozedUntil > Date.now();
  if (snoozed && group.snoozedUntil !== undefined) {
    return (
      <span className="text-status-warning" title={formatAbsoluteTime(group.snoozedUntil)}>
        snoozed {formatRelativeTime(group.snoozedUntil)}
      </span>
    );
  }
  if (group.acked) return <span className="text-status-success">acked</span>;
  return <span className="text-muted-foreground">open</span>;
}

function GroupRow({ group: polled }: { group: AlertGroupRow }) {
  const canControl = may(useRole(), "POST", "/api/alerts/groups/x/ack");
  const [group, setGroup] = useState(polled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // A poll result supersedes the group an ack or snooze returned.
  useEffect(() => setGroup(polled), [polled]);

  const run = async (action: () => Promise<AlertGroupRow>) => {
    setBusy(true);
    setError(undefined);
    try {
      setGroup(await action());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-4">
        <div className="font-mono text-xs">
          {group.rule?.on ?? group.lastEvent?.type ?? "unknown"}
        </div>
        <div className="truncate text-[11px] text-muted-foreground" title={group.key}>
          {groupSummary(group)}
        </div>
      </td>
      <td className="py-1.5 pr-4">
        <span className="flex flex-wrap gap-1">
          {(group.rule?.channels ?? []).map((channel) => (
            <Badge
              key={channel}
              variant="secondary"
              className="h-5 px-1.5 text-[10px] text-muted-foreground"
            >
              {channel}
            </Badge>
          ))}
          {group.rule === undefined && (
            <span className="text-[11px] text-muted-foreground">rule no longer deployed</span>
          )}
        </span>
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
        {group.suppressed.toLocaleString()}
      </td>
      <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
        {formatDuration(Math.max(0, group.digestAt - group.windowStart))}
      </td>
      <td className="py-1.5 pr-4 text-xs">
        <GroupState group={group} />
      </td>
      <td className="py-1.5 text-right">
        <span className="flex items-center justify-end gap-1">
          {error !== undefined && (
            <span className="mr-auto truncate text-[11px] text-destructive" title={error}>
              {error}
            </span>
          )}
          {canControl && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={busy || group.acked}
            onClick={() => void run(() => api.alerts.ack(group.key))}
          >
            Ack
          </Button>
          )}
          {canControl && <span className="pl-1 text-[11px] text-muted-foreground">Snooze</span>}
          {canControl && SNOOZE_OPTIONS.map((duration) => (
            <Button
              key={duration}
              variant="ghost"
              size="sm"
              className="h-7 px-1.5 text-xs"
              disabled={busy}
              onClick={() => void run(() => api.alerts.snooze(group.key, duration))}
            >
              {duration}
            </Button>
          ))}
        </span>
      </td>
    </tr>
  );
}

function GroupsSection() {
  const { data: groups, error } = usePoll(() => api.alerts.groups(), [], 10_000);

  return (
    <Section
      title="Groups"
      caption="A throttled rule opens a group on its first occurrence and digests the rest."
    >
      {error !== undefined && (
        <p className="mb-2 text-xs text-destructive">Failed to load groups: {error}</p>
      )}
      {groups === undefined ? (
        <RowSkeleton />
      ) : groups.length === 0 ? (
        !error && (
          <EmptyState
            icon={ShieldCheck}
            title="No open alert groups"
            description="Nothing is throttled, acked, or snoozed in this environment right now."
          />
        )
      ) : (
        <table className="w-full min-w-[720px] text-sm">
          <TableHead
            columns={[
              { label: "Rule" },
              { label: "Channels" },
              { label: "Suppressed", className: "text-right" },
              { label: "Window", className: "text-right" },
              { label: "State" },
              { label: "", className: "text-right" },
            ]}
          />
          <tbody>
            {groups.map((group) => (
              <GroupRow key={group.key} group={group} />
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

/* ---------------------------------------------------------------- activity */

function ActivityIcon({ status }: { status: AlertActivityRow["status"] }) {
  if (status === "sent") return <CheckCircle2 className="h-3.5 w-3.5 text-status-success" />;
  if (status === "failed") return <AlertTriangle className="h-3.5 w-3.5 text-status-warning" />;
  return <XCircle className="h-3.5 w-3.5 text-destructive" />;
}

function ActivityRow({ row }: { row: AlertActivityRow }) {
  return (
    <tr className="border-b border-border/60">
      <td
        className="py-1.5 pr-4 text-xs text-muted-foreground"
        title={formatAbsoluteTime(row.at)}
      >
        {formatRelativeTime(row.at)}
      </td>
      <td className="py-1.5 pr-4">
        <Badge
          variant={row.kind === "alert" ? "default" : "secondary"}
          className="h-5 px-1.5 text-[10px] uppercase"
        >
          {row.kind}
        </Badge>
      </td>
      <td className="py-1.5 pr-4 font-mono text-xs">{row.eventType}</td>
      <td className="py-1.5 pr-4 text-xs text-muted-foreground">{row.channel}</td>
      <td className="py-1.5 pr-4 text-xs">
        <span
          className={cn(
            "flex items-center gap-1.5",
            row.status === "sent" ? "text-status-success" : "text-destructive"
          )}
        >
          <ActivityIcon status={row.status} />
          {row.status}
        </span>
      </td>
      <td className="max-w-0 py-1.5 text-xs">
        {row.detail === undefined || row.detail === "" ? (
          ""
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="block truncate text-muted-foreground">{row.detail}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-md break-words">{row.detail}</TooltipContent>
          </Tooltip>
        )}
      </td>
    </tr>
  );
}

function ActivitySection() {
  const { data, error } = usePoll(() => api.alerts.activity(100), [], 5_000);
  const rows = data === undefined ? undefined : [...data].sort((a, b) => b.seq - a.seq);

  return (
    <Section
      title="Activity"
      caption='The last 100 deliveries, newest first. "gave-up" marks the final attempt of one that never landed.'
    >
      {error !== undefined && (
        <p className="mb-2 text-xs text-destructive">Failed to load activity: {error}</p>
      )}
      {rows === undefined ? (
        <RowSkeleton rows={5} />
      ) : rows.length === 0 ? (
        !error && (
          <EmptyState
            icon={Inbox}
            title="No alert deliveries yet"
            description="A rule that matches an event writes its delivery here, test alerts included."
          />
        )
      ) : (
        <table className="w-full min-w-[760px] table-fixed text-sm">
          <colgroup>
            <col className="w-24" />
            <col className="w-20" />
            <col className="w-52" />
            <col className="w-32" />
            <col className="w-28" />
            <col />
          </colgroup>
          <TableHead
            columns={[
              { label: "When" },
              { label: "Kind" },
              { label: "Event" },
              { label: "Channel" },
              { label: "Status" },
              { label: "Detail" },
            ]}
          />
          <tbody>
            {rows.map((row) => (
              <ActivityRow key={row.seq} row={row} />
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

export function AlertsPage() {
  const [nonce, setNonce] = useState(0);

  return (
    <>
      <PageHeader>
        <PageTitle title="Alerts" />
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={() => setNonce((n) => n + 1)}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      {/* Remounting on refresh restarts all three polls at once, which is what
          the button means here: every section is a small independent read. */}
      <div key={nonce} className="min-h-0 flex-1 space-y-8 overflow-auto px-3 py-4 sm:px-6">
        <GroupsSection />
        <ChannelsSection />
        <ActivitySection />
      </div>
    </>
  );
}
