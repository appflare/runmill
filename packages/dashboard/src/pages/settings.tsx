/**
 * Settings: who this page is signed in as, signing out, and the sessions of
 * this environment.
 *
 * A session is what `runmill login` or a pasted key turns into: a browser
 * session (the cookie this page holds) or a CLI session. **Sign out** ends this
 * page's session; **Sign out everywhere** ends every session that began the
 * same way (for the env key, everyone who signed in with it). An admin sees
 * every session and can end any of them; anyone else sees their own.
 */
import { LogOut, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  api,
  fallbackKeySource,
  insecureOrigin,
  keyLastsUntilReload,
  signOut,
  usingFallbackKey,
  type AuthMe,
  type SessionRow,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

const POLL_MS = 30_000;

export function SettingsPage() {
  const me = usePoll(() => api.auth.me(), [], POLL_MS);
  const sessions = usePoll(() => api.sessions.list(), [], POLL_MS);
  const [error, setError] = useState<string | undefined>(undefined);
  // The command palette sends a failed sign out here.
  const location = useLocation();
  const [signOutError, setSignOutError] = useState<string | undefined>(
    (location.state as { signOutError?: string } | null)?.signOutError
  );

  const signOutHere = async (opts: { everywhere?: boolean } = {}) => {
    setSignOutError(undefined);
    const result = await signOut(opts);
    if (!result.ok) setSignOutError(result.error);
  };

  const revoke = async (row: SessionRow) => {
    setError(undefined);
    try {
      await api.sessions.revoke(row.id);
      if (row.current) {
        const result = await signOut();
        if (!result.ok) setError(result.error);
      } else sessions.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const session = me.data?.session;

  return (
    <>
      <PageHeader>
        <PageTitle title="Settings" />
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={sessions.refresh} title="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>
      <div className="flex-1 space-y-8 overflow-auto p-3 sm:p-6">
        <section className="max-w-2xl space-y-3">
          <h3 className="text-sm font-semibold">Signed in</h3>
          {me.data === undefined ? (
            <Skeleton className="h-10 w-full" />
          ) : (
            <SignedInAs me={me.data} />
          )}
          {session !== undefined && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void signOutHere()}>
                <LogOut className="mr-2 h-3.5 w-3.5" />
                Sign out
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void signOutHere({ everywhere: true })}
                title="End every session that began the same way, in every browser and CLI"
              >
                Sign out everywhere
              </Button>
            </div>
          )}
          {signOutError && <p className="text-sm text-status-error">{signOutError}</p>}
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">Sessions</h3>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Browser sessions last 24 hours from sign-in. CLI sessions from <code>runmill login</code> end
            after 7 days unused, or 30 days at most. Ending one takes effect everywhere within a minute.
          </p>
          {error && <p className="text-sm text-status-error">{error}</p>}
          {sessions.data === undefined ? (
            sessions.error ? (
              <p className="text-sm text-status-error">{sessions.error}</p>
            ) : (
              <Skeleton className="h-24 w-full" />
            )
          ) : sessions.data.length === 0 ? (
            <EmptyState
              icon={LogOut}
              title="No sessions"
              description="A session appears when someone signs in with runmill login or by pasting an API key."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Who</th>
                    <th className="py-2 pr-4 font-medium">Kind</th>
                    <th className="py-2 pr-4 font-medium">Signed in</th>
                    <th className="py-2 pr-4 font-medium">Last seen</th>
                    <th className="py-2 pr-4 font-medium">Ends</th>
                    <th className="py-2 pr-4 font-medium">Client</th>
                    <th className="py-2 text-right font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {sessions.data.map((row) => (
                    <tr key={row.id} className="border-b border-border/60">
                      <td className="py-2 pr-4">
                        {describePrincipal(row.principal)}
                        {row.current && <span className="ml-2 text-xs text-muted-foreground">(this page)</span>}
                      </td>
                      <td className="py-2 pr-4">{row.kind === "cli" ? "CLI" : "browser"}</td>
                      <td className="py-2 pr-4" title={formatAbsoluteTime(row.createdAt)}>
                        {formatRelativeTime(row.createdAt)}
                      </td>
                      <td className="py-2 pr-4" title={formatAbsoluteTime(row.lastSeenAt)}>
                        {formatRelativeTime(row.lastSeenAt)}
                      </td>
                      <td className="py-2 pr-4" title={formatAbsoluteTime(endsAt(row))}>
                        {formatRelativeTime(endsAt(row))}
                      </td>
                      <td className="max-w-[16rem] truncate py-2 pr-4 text-xs text-muted-foreground" title={row.userAgent}>
                        {row.userAgent ?? ""}
                      </td>
                      <td className="py-2 text-right">
                        <Button variant="ghost" size="sm" className="h-7" onClick={() => void revoke(row)}>
                          End
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function SignedInAs({ me }: { me: AuthMe }) {
  const p = me.principal;
  if (p === undefined) return <p className="text-sm text-muted-foreground">Not signed in.</p>;
  if (p.source === "open") {
    return (
      <p className="text-sm text-muted-foreground">
        Open mode: this local environment has no API key, so every request is an admin and there is nothing
        to sign in to.
      </p>
    );
  }
  return (
    <p className="text-sm">
      {describePrincipal(p)} ({p.role})
      {me.session !== undefined && (
        <span className="text-muted-foreground">, until {formatAbsoluteTime(me.session.expiresAt)}</span>
      )}
      {usingFallbackKey() && <span className="block text-xs text-muted-foreground">{fallbackKeyNote()}</span>}
    </p>
  );
}

/** Why this page is using a key from memory, and how long it lasts. */
function fallbackKeyNote(): string {
  const why = insecureOrigin()
    ? "sessions need https or localhost, so it can't hold one at this address"
    : keyLastsUntilReload()
      ? "this browser did not keep the session cookie"
      : "the server could not exchange it for a session yet";
  if (fallbackKeySource() === "pasted") {
    return `This page is using the key you pasted, from memory: ${why}. Reloading the page signs you out, and you paste the key again.`;
  }
  return keyLastsUntilReload()
    ? `This page is using its saved key: ${why}.`
    : `This page is using its saved key: ${why}. It tries again on the next load.`;
}

function describePrincipal(p: { id?: string; name?: string; login?: string }): string {
  const how = p.login === "env-key" || p.id === "env-key" ? "the env key" : (p.id ?? "unknown");
  return p.name === undefined ? how : `${p.name}, with ${how}`;
}

function endsAt(row: SessionRow): number {
  return row.idleUntil === undefined ? row.expiresAt : Math.min(row.expiresAt, row.idleUntil);
}
