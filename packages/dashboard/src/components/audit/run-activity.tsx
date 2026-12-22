/**
 * A run's activity: who started it, who canceled it, who completed each
 * waitpoint it took, and what the audit log adds for the run (a replay of
 * it, by whom). The run's own fields say the first three; the log, read with
 * `GET /api/audit?target=run:<id>`, which a viewer may read, says the rest.
 */
import { Link } from "react-router-dom";
import { RelativeTime } from "@/components/shared/relative-time";
import { api, type RunDetail } from "@/lib/api";
import { actorLabel, cancelerLine, initiatorLine, runEntryLine, type ActivityLine } from "@/lib/audit";
import { usePoll } from "@/lib/use-poll";

export function RunActivity({ runId, detail }: { runId: string; detail: RunDetail | undefined }) {
  // Once per run and status: a replay or a cancel is what changes it.
  const log = usePoll(() => api.audit.list({ target: `run:${runId}`, limit: 50 }), [runId, detail?.status], null);
  const lines: ActivityLine[] = [];
  const started = initiatorLine(detail?.initiator);
  if (started !== undefined) lines.push({ ...started, at: detail?.createdAt });
  for (const step of detail?.steps ?? []) {
    if (step.kind !== "token" || step.completedBy === undefined) continue;
    lines.push({ text: `Waitpoint ${step.tokenId ?? step.id} completed by ${actorLabel(step.completedBy)}` });
  }
  const canceled = cancelerLine(detail?.canceledBy);
  if (canceled !== undefined) lines.push({ ...canceled, at: detail?.finishedAt });
  for (const entry of [...(log.data?.entries ?? [])].reverse()) {
    const line = runEntryLine(entry);
    if (line !== undefined) lines.push(line);
  }
  if (lines.length === 0) return null;
  return (
    <div className="shrink-0 border border-border">
      <div className="border-b border-border px-3 py-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
        Activity
      </div>
      {lines.map((line, i) => (
        <div key={i} className="flex items-baseline gap-2 border-b border-border/60 px-3 py-1.5 text-xs last:border-b-0">
          <span className="min-w-0 break-words">
            {line.text}
            {line.link !== undefined && (
              <>
                {" "}
                <Link to={line.link.to} className="font-mono text-status-active hover:underline">
                  {line.link.label}
                </Link>
              </>
            )}
          </span>
          {line.at !== undefined && (
            <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
              <RelativeTime timestamp={line.at} />
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
