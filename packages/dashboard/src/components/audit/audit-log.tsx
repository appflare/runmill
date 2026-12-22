/**
 * Settings → Audit log: who did what in this environment, newest first,
 * filtered by actor, action, target and time, and paged by `seq`. Operators
 * and admins read it; an IP address, recorded only with `audit.ip`, shows
 * to admins only. Nothing here deletes an entry: retention is the only way
 * one goes.
 */
import { ScrollText } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type AuditEntry, type AuditQuery } from "@/lib/api";
import { actionLabel, actorLabel, detailText, targetLink } from "@/lib/audit";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

const PAGE = 50;
const WINDOWS = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "all", label: "Everything kept" },
] as const;

export function AuditLog() {
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [target, setTarget] = useState("");
  const [since, setSince] = useState<(typeof WINDOWS)[number]["value"]>("7d");
  const [applied, setApplied] = useState<AuditQuery>({ since: "7d" });
  const [entries, setEntries] = useState<AuditEntry[] | undefined>(undefined);
  const [next, setNext] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const load = async (query: AuditQuery, before?: number) => {
    setBusy(true);
    setError(undefined);
    try {
      const page = await api.audit.list({ ...query, limit: PAGE, ...(before === undefined ? {} : { before }) });
      setEntries((prev) => (before === undefined ? page.entries : [...(prev ?? []), ...page.entries]));
      setNext(page.next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load(applied);
  }, [applied]);

  const apply = () =>
    setApplied({
      ...(actor.trim() === "" ? {} : { actor: actor.trim() }),
      ...(action.trim() === "" ? {} : { action: action.trim() }),
      ...(target.trim() === "" ? {} : { target: target.trim() }),
      ...(since === "all" ? {} : { since }),
    });

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">Audit log</h3>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Who did what in this environment: sign-ins, keys, cancels and replays, bulk actions, schedule and queue
        changes, app registrations. Triggers and waitpoint completions by keys and tokens are recorded on each run
        instead. Entries are kept for the configured retention (90 days by default) and are never edited.
      </p>
      <form
        className="flex max-w-4xl flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <Input
          className="min-w-0 flex-1 basis-40"
          placeholder="Actor id, such as key:k_… or access:…"
          aria-label="Actor"
          value={actor}
          onChange={(e) => setActor(e.target.value)}
        />
        <Input
          className="min-w-0 flex-1 basis-36"
          placeholder="Action, such as run.cancel or run."
          aria-label="Action"
          value={action}
          onChange={(e) => setAction(e.target.value)}
        />
        <Input
          className="min-w-0 flex-1 basis-40"
          placeholder="Target, such as run:run_…"
          aria-label="Target"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
        <Select value={since} onValueChange={(v) => setSince(v as typeof since)}>
          <SelectTrigger className="h-9 w-[11rem]" aria-label="Time">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {WINDOWS.map((w) => (
              <SelectItem key={w.value} value={w.value}>
                {w.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="submit" variant="outline" size="sm" className="h-9" disabled={busy}>
          Filter
        </Button>
      </form>
      {error && <p className="text-sm text-status-error">{error}</p>}
      {entries === undefined ? (
        <Skeleton className="h-24 w-full" />
      ) : entries.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          title={next === undefined ? "No entries" : "No entries in this stretch"}
          description={
            next === undefined
              ? "Nothing matches these filters in the time chosen."
              : "The log read as far as one request goes without a match. Load older entries to look further back."
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                <th className="py-2 pr-4 font-medium">When</th>
                <th className="py-2 pr-4 font-medium">Who</th>
                <th className="py-2 pr-4 font-medium">What</th>
                <th className="py-2 pr-4 font-medium">Target</th>
                <th className="py-2 pr-4 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const link = targetLink(entry.target);
                return (
                  <tr key={entry.seq} className="border-b border-border/60 align-top">
                    <td className="whitespace-nowrap py-2 pr-4" title={formatAbsoluteTime(entry.at)}>
                      {formatRelativeTime(entry.at)}
                    </td>
                    <td className="py-2 pr-4" title={entry.actor.id}>
                      {actorLabel(entry.actor)}
                    </td>
                    <td className="py-2 pr-4">
                      {actionLabel(entry.action)}
                      {entry.count !== undefined && (
                        <span
                          className="ml-1 text-xs text-muted-foreground"
                          title={entry.last === undefined ? undefined : `latest ${formatAbsoluteTime(entry.last)}`}
                        >
                          ×{entry.count}
                        </span>
                      )}
                      <span className="ml-2 font-mono text-[10px] text-muted-foreground">{entry.action}</span>
                    </td>
                    <td className="max-w-[16rem] break-all py-2 pr-4 font-mono text-xs">
                      {link === undefined ? (
                        `${entry.target.kind}:${entry.target.id}`
                      ) : (
                        <Link to={link} className="text-status-active hover:underline">
                          {entry.target.id}
                        </Link>
                      )}
                    </td>
                    <td className="max-w-[20rem] break-words py-2 pr-4 font-mono text-[11px] text-muted-foreground">
                      {detailText(entry.detail)}
                      {entry.ip !== undefined && <div>ip={entry.ip}</div>}
                      {entry.ray !== undefined && <div title="cf-ray, to find the request in Cloudflare's logs">ray={entry.ray}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {next !== undefined && (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(applied, next)}>
          Load older
        </Button>
      )}
    </section>
  );
}
