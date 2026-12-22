/**
 * Tokens: the waitpoints something outside Runmill is expected to complete.
 *
 * The list comes from `GET /api/waitpoints`, the environment's waitpoint
 * directory. A token enters it when `wait.createToken` mints it or a run parks
 * on it, and leaves it when the completion is delivered, the wait times out, or
 * the row falls past the directory's cap. Those writes are best effort and off
 * the path that runs a task, so this is a view of what is outstanding rather
 * than a ledger, and the page says so. Completing a token posts to
 * `POST /api/waitpoints/:id/complete` and works for any id, listed or not.
 */
import { KeyRound, RefreshCw, Search } from "lucide-react";
import { useQueryState } from "nuqs";
import { useEffect, useState } from "react";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { JsonEditor } from "@/components/shared/json-editor";
import { CopyButton, RunId } from "@/components/shared/run-id";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, type WaitpointRow } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { may, useRole } from "@/lib/role";
import { tokenIdParser } from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

/** Rows asked for per sweep. The directory itself never holds more than 2,000. */
const LIST_LIMIT = 500;

/** Rows the engine keeps per environment, quoted in the caption. */
const DIRECTORY_CAP = 2000;

const POLL_MS = 20_000;

export function TokensPage() {
  // Completing a token is an operator's.
  const canComplete = may(useRole(), "POST", "/api/waitpoints/x/complete");
  const [tokenId, setTokenId] = useQueryState("token", tokenIdParser);

  const listState = usePoll(() => api.waitpoints.list(LIST_LIMIT), [], POLL_MS);
  const rows = listState.data;

  return (
    <>
      <PageHeader>
        <PageTitle title="Tokens" />
        {rows !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length}
          </span>
        )}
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

      <div className="min-h-0 flex-1 space-y-8 overflow-auto px-3 py-4 sm:px-6">
        {canComplete && (
          <CompleteSection
            tokenId={tokenId}
            onTokenIdChange={(next) => void setTokenId(next === "" ? null : next)}
            onCompleted={listState.refresh}
          />
        )}

        <section>
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Outstanding
            </h3>
            <span className="text-[11px] text-muted-foreground">
              Tokens minted or parked on, newest first. The directory keeps the newest{" "}
              {DIRECTORY_CAP.toLocaleString()} rows per environment and is written best effort, so
              a token can be missing from this list and still be completable by id above.
            </span>
          </div>

          {listState.error !== undefined && (
            <p className="mb-2 text-xs text-destructive">
              Failed to read the waitpoint directory: {listState.error}
            </p>
          )}

          {rows === undefined ? (
            <div className="divide-y divide-border/50 border-t border-border">
              {[...Array(3)].map((_, i) => (
                <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                  <Skeleton className="h-4 w-52" />
                  <Skeleton className="h-4 w-32" />
                  <Skeleton className="ml-auto h-7 w-20" />
                </div>
              ))}
            </div>
          ) : rows.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title="No token is waiting"
              description="A token shows up here when wait.createToken mints one or a run parks on wait.forToken, and leaves when it is completed or its wait times out."
            />
          ) : (
            <>
            <CardList>
              {rows.map((row) => (
                <TokenCard
                  key={row.tokenId}
                  row={row}
                  onComplete={canComplete ? () => void setTokenId(row.tokenId) : undefined}
                />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead>
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Token</th>
                  <th className="py-2 pr-4 font-medium">State</th>
                  <th className="py-2 pr-4 font-medium">Run</th>
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Age</th>
                  <th className="py-2 pr-4 font-medium">Times out</th>
                  <th className="py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <TokenRow key={row.tokenId} row={row} onComplete={canComplete ? () => void setTokenId(row.tokenId) : undefined} />
                ))}
              </tbody>
            </table>
            </>
          )}
        </section>
      </div>
    </>
  );
}

/* -------------------------------------------------------------- one token */

function TokenCard({ row, onComplete }: { row: WaitpointRow; onComplete: (() => void) | undefined }) {
  return (
    <RecordCard
      title={
        <span className="group/id flex items-start gap-1">
          <span className="break-all font-mono text-xs">{row.tokenId}</span>
          <CopyButton value={row.tokenId} className="mt-0.5" />
        </span>
      }
      trailing={<StateChip state={row.state} />}
      fields={[
        {
          label: "Run",
          value:
            row.runId === undefined ? (
              "none yet"
            ) : (
              <RunId id={row.runId} to={`/runs/${row.runId}`} />
            ),
        },
        { label: "Task", value: row.taskId ?? "-" },
        { label: "Age", value: formatRelativeTime(row.createdAt) },
        {
          label: "Times out",
          value: row.timeoutAt === undefined ? "never" : formatRelativeTime(row.timeoutAt),
        },
      ]}
      actions={
        onComplete === undefined ? undefined : (
          <Button
            variant="outline"
            size="sm"
            className="tap h-9 px-3 text-xs"
            onClick={onComplete}
          >
            Complete
          </Button>
        )
      }
    />
  );
}

function TokenRow({ row, onComplete }: { row: WaitpointRow; onComplete: (() => void) | undefined }) {
  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-4">
        <RunId id={row.tokenId} short={(value) => value} className="text-xs" />
      </td>
      <td className="py-1.5 pr-4">
        <StateChip state={row.state} />
      </td>
      <td className="py-1.5 pr-4">
        {row.runId === undefined ? (
          <span
            className="text-xs text-muted-foreground"
            title="Minted outside a run. No run has parked on this token yet."
          >
            none yet
          </span>
        ) : (
          <RunId id={row.runId} to={`/runs/${row.runId}`} className="text-xs" />
        )}
      </td>
      <td className="py-1.5 pr-4 text-xs font-medium">{row.taskId ?? "-"}</td>
      <td className="py-1.5 pr-4 text-xs text-muted-foreground" title={formatAbsoluteTime(row.createdAt)}>
        {formatRelativeTime(row.createdAt)}
      </td>
      <td
        className="py-1.5 pr-4 text-xs text-muted-foreground"
        title={row.timeoutAt === undefined ? undefined : formatAbsoluteTime(row.timeoutAt)}
      >
        {row.timeoutAt === undefined ? "never" : formatRelativeTime(row.timeoutAt)}
      </td>
      <td className="py-1.5 text-right">
        {onComplete !== undefined && (
          <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={onComplete}>
            Complete
          </Button>
        )}
      </td>
    </tr>
  );
}

/**
 * Outstanding means nothing has completed the token yet. Buffered means the
 * completion arrived first and is held for the next run that parks on the id,
 * so nobody owes it anything.
 */
function StateChip({ state }: { state: WaitpointRow["state"] }) {
  const buffered = state === "buffered";
  return (
    <span
      title={
        buffered
          ? "Completed before any run waited. The first run to park on this id receives the result."
          : "Nothing has completed this token yet."
      }
      className={cn(
        "inline-flex items-center px-1.5 py-0.5 text-[10px] uppercase tracking-wider",
        buffered
          ? "bg-status-success/10 text-status-success"
          : "bg-status-warning/10 text-status-warning"
      )}
    >
      {buffered ? "Buffered" : "Outstanding"}
    </span>
  );
}

/* -------------------------------------------------------- completion form */

function CompleteSection({
  tokenId,
  onTokenIdChange,
  onCompleted,
}: {
  tokenId: string;
  onTokenIdChange: (next: string) => void;
  onCompleted: () => void;
}) {
  const [payload, setPayload] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [done, setDone] = useState(false);

  // Aiming at a different token clears the last outcome, so a stale "completed"
  // never sits above a fresh id.
  useEffect(() => {
    setDone(false);
    setError(undefined);
  }, [tokenId]);

  const complete = async () => {
    let body: unknown;
    try {
      body = payload.trim() === "" ? {} : JSON.parse(payload);
    } catch (err) {
      setError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.waitpoints.complete(tokenId.trim(), body);
      setDone(true);
      onCompleted();
    } catch (err) {
      // The route answers 404 when the token has already produced a result,
      // which is the one failure worth explaining rather than echoing.
      if (err instanceof ApiError && err.status === 404) {
        setError(
          "That token already produced a result, or its run is no longer waiting on it. A token completes once."
        );
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Complete a token
        </h3>
        <span className="text-[11px] text-muted-foreground">
          By id, whether or not it is listed below.
        </span>
      </div>

      <div className="border border-border p-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block min-w-[280px] flex-1">
            <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
              Token id
            </span>
            <div className="flex items-center gap-2">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <Input
                value={tokenId}
                onChange={(e) => onTokenIdChange(e.target.value)}
                placeholder="approval-8812"
                aria-label="Token id"
                className="h-7 font-mono text-xs"
              />
            </div>
          </label>
          <Button
            size="sm"
            className="h-7 px-3 text-xs"
            disabled={busy || tokenId.trim() === ""}
            onClick={() => void complete()}
          >
            {busy ? "Completing..." : "Complete"}
          </Button>
        </div>

        <div className="mt-3">
          <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
            Result payload
          </span>
          <JsonEditor
            value={payload}
            onChange={setPayload}
            ariaLabel="Completion payload"
            placeholder={'{\n  "approved": true\n}'}
            className="min-h-28 w-full"
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            The body is the value the waiting run receives from wait.forToken. Left empty it
            completes with an empty object. A completion for a token no run has parked on yet is
            buffered and delivered to the first run that waits on the id.
          </p>
        </div>

        {error !== undefined && (
          <p className="mt-3 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        {done && (
          <p className="mt-3 border border-status-success/30 bg-status-success/10 px-3 py-2 text-xs text-status-success">
            Completed. A run parked on this token resumes on its next pass.
          </p>
        )}
      </div>
    </section>
  );
}
