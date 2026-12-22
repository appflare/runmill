/**
 * Settings: who this page is signed in as, signing out, Cloudflare sign-in,
 * admin keys, and the sessions of this environment.
 *
 * **Sign-in** shows whether `runmill login` can still sign in with Cloudflare
 * credentials, and closes it for good. **API keys** creates admin keys, each
 * shown once, lists them, and revokes them; the first one closes Cloudflare
 * sign-in. Both say first that closing ends every Cloudflare session, this
 * page's own included.
 *
 * A session is what `runmill login` or a pasted key turns into: a browser
 * session (the cookie this page holds) or a CLI session. **Sign out** ends this
 * page's session; **Sign out everywhere** ends every session that began the
 * same way (for the env key, everyone who signed in with it). An admin sees
 * every session and can end any of them; anyone else sees their own.
 */
import { KeyRound, LogOut, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { CopyButton } from "@/components/shared/run-id";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  closeCloudflareSignIn,
  closingWarning,
  createAdminKey,
  lastKeyWarning,
  revokeAdminKey,
  type CreatedKey,
  type KeyRow,
} from "@/lib/admin-keys";
import {
  api,
  authChanged,
  fallbackKeySource,
  insecureOrigin,
  keyDeps,
  keyLastsUntilReload,
  signOut,
  usingFallbackKey,
  type AuthMe,
  type AuthMethods,
  type SessionRow,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

const POLL_MS = 30_000;

export function SettingsPage() {
  const me = usePoll(() => api.auth.me(), [], POLL_MS);
  const methods = usePoll(() => api.auth.methods(), [], POLL_MS);
  const sessions = usePoll(() => api.sessions.list(), [], POLL_MS);
  const admin = me.data?.principal?.role === "admin";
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
          {session === undefined && me.data?.principal?.source === "authorize" && methods.data?.logoutUrl !== undefined && (
            // Signed in by the host app's own session, which only the app ends.
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" asChild>
                <a href={methods.data.logoutUrl}>
                  <LogOut className="mr-2 h-3.5 w-3.5" />
                  Sign out
                </a>
              </Button>
            </div>
          )}
          {signOutError && <p className="text-sm text-status-error">{signOutError}</p>}
        </section>

        {admin && methods.data !== undefined && (
          <CloudflareSignIn
            methods={methods.data}
            me={me.data}
            onChange={() => {
              methods.refresh();
              sessions.refresh();
            }}
          />
        )}

        {admin && (
          <ApiKeys
            me={me.data}
            methods={methods.data}
            cloudflareOpen={methods.data?.cloudflareLogin === "open"}
            onChange={() => {
              methods.refresh();
              me.refresh();
              sessions.refresh();
            }}
          />
        )}

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">Sessions</h3>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Browser sessions last 24 hours from sign-in. CLI sessions from <code>runmill login</code> end
            after 7 days unused, or 30 days at most. Sessions a Cloudflare login began are shorter: 8 hours in a
            browser, and 1 day unused or 7 at most in the CLI. Ending one takes effect everywhere within a minute.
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

/** Settings → Sign-in: whether Cloudflare sign-in is open, and closing it for good. */
function CloudflareSignIn({ methods, me, onChange }: { methods: AuthMethods; me: AuthMe | undefined; onChange: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const state = methods.cloudflareLogin;
  if (state === undefined || state === "none") return null;

  const close = async () => {
    setBusy(true);
    setError(undefined);
    const result = await closeCloudflareSignIn(keyDeps());
    setBusy(false);
    setConfirming(false);
    if (!result.ok) setError(result.error);
    authChanged();
    onChange();
  };

  return (
    <section className="max-w-2xl space-y-3">
      <h3 className="text-sm font-semibold">Sign-in</h3>
      {state === "open" && (
        <>
          <p className="text-sm text-muted-foreground">
            Cloudflare sign-in is open: <code>runmill login</code> signs in as an admin with Cloudflare credentials
            that can write Workers KV in this Worker's account, since nobody can read the key the deploy
            generated. Any API token with that permission can do it, including tokens made for other projects. It
            closes for good when the first admin key is created, or here.
          </p>
          {confirming ? (
            <div className="space-y-2 border border-status-warning/40 bg-status-warning/10 p-3">
              <p className="text-sm">{closingWarning(me, "close")}</p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void close()}>
                  Close it for good
                </Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
              Close Cloudflare sign-in
            </Button>
          )}
        </>
      )}
      {state === "closed" && (
        <p className="text-sm text-muted-foreground">
          Cloudflare sign-in is closed for good. People sign in with an admin key, from <code>runmill login --key</code>{" "}
          or by pasting it.
        </p>
      )}
      {state === "unavailable" && (
        <p className="text-sm text-status-error">Could not tell whether Cloudflare sign-in is open; try again shortly.</p>
      )}
      {error && <p className="text-sm text-status-error">{error}</p>}
    </section>
  );
}

/** Settings → API keys: create an admin key (shown once), list, revoke. */
function ApiKeys({
  me,
  methods,
  cloudflareOpen,
  onChange,
}: {
  me: AuthMe | undefined;
  methods: AuthMethods | undefined;
  cloudflareOpen: boolean;
  onChange: () => void;
}) {
  const keys = usePoll(() => api.keys.list(), [], POLL_MS);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [created, setCreated] = useState<{ key: CreatedKey; note?: string } | undefined>(undefined);
  const [revoking, setRevoking] = useState<string | undefined>(undefined);

  const create = async () => {
    setBusy(true);
    setError(undefined);
    const result = await createAdminKey(keyDeps(), name, me);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setName("");
    setCreated({
      key: result.key,
      note: result.signedIn
        ? "Cloudflare sign-in is now closed, and this page has signed in again with the new key."
        : result.signInError !== undefined
          ? `Cloudflare sign-in is now closed and this page's session ended; sign in with the new key (${result.signInError}).`
          : result.key.closedCloudflareLogin
            ? "Cloudflare sign-in is now closed for good."
            : undefined,
    });
    keys.refresh();
    authChanged();
    onChange();
  };

  const revoke = async (row: KeyRow) => {
    setError(undefined);
    const result = await revokeAdminKey(keyDeps(), row.id);
    setRevoking(undefined);
    if (!result.ok) setError(result.error);
    keys.refresh();
    onChange();
  };

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">API keys</h3>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Admin keys sign in the CLI (<code>runmill login --key</code>), scripts and this dashboard. Each is shown
        once, and Runmill keeps only its hash. Revoking one ends it, and the sessions it began, everywhere within a
        minute.
      </p>
      <form
        className="flex max-w-2xl flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Input
          className="min-w-0 flex-1"
          placeholder="Name, such as laptop or ci"
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" size="sm" className="h-9" disabled={busy || name.trim() === ""}>
          <KeyRound className="mr-2 h-3.5 w-3.5" />
          Create admin key
        </Button>
      </form>
      {cloudflareOpen && <p className="max-w-2xl text-xs text-muted-foreground">{closingWarning(me, "create")}</p>}
      {error && <p className="text-sm text-status-error">{error}</p>}
      {created !== undefined && (
        <div className="max-w-2xl space-y-2 border border-border bg-muted p-3">
          <p className="text-sm">
            The key <span className="font-medium">{created.key.name}</span> is shown this once. Keep it in a password
            manager or a secret store.
          </p>
          <div className="group/id flex items-center gap-2 border border-border bg-background px-2 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{created.key.key}</code>
            <CopyButton value={created.key.key} />
          </div>
          {created.note && <p className="text-xs text-muted-foreground">{created.note}</p>}
          <Button variant="ghost" size="sm" onClick={() => setCreated(undefined)}>
            Done
          </Button>
        </div>
      )}
      {keys.data === undefined ? (
        keys.error ? (
          <p className="text-sm text-status-error">{keys.error}</p>
        ) : (
          <Skeleton className="h-16 w-full" />
        )
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                <th className="py-2 pr-4 font-medium">Name</th>
                <th className="py-2 pr-4 font-medium">ID</th>
                <th className="py-2 pr-4 font-medium">Created</th>
                <th className="py-2 pr-4 font-medium">By</th>
                <th className="py-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {keys.data.map((row) => (
                <tr key={row.id} className="border-b border-border/60">
                  <td className="py-2 pr-4">{row.name}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{row.id}</td>
                  <td className="py-2 pr-4" title={row.createdAt === undefined ? undefined : formatAbsoluteTime(row.createdAt)}>
                    {row.createdAt === undefined ? "" : formatRelativeTime(row.createdAt)}
                  </td>
                  <td className="py-2 pr-4 text-xs text-muted-foreground">
                    {row.revocable ? (row.createdBy?.name ?? row.createdBy?.id ?? "") : "the Worker's secret"}
                  </td>
                  <td className="py-2 text-right">
                    {!row.revocable ? (
                      <span className="text-xs text-muted-foreground">rotate in the Worker's secrets</span>
                    ) : revoking === row.id ? (
                      <span className="inline-flex flex-wrap items-center justify-end gap-1">
                        {lastKeyWarning(keys.data, row.id, methods) !== undefined && (
                          <span className="max-w-xs text-left text-xs text-status-warning">
                            {lastKeyWarning(keys.data, row.id, methods)}
                          </span>
                        )}
                        <Button variant="outline" size="sm" className="h-7" onClick={() => void revoke(row)}>
                          Revoke for good
                        </Button>
                        <Button variant="ghost" size="sm" className="h-7" onClick={() => setRevoking(undefined)}>
                          Cancel
                        </Button>
                      </span>
                    ) : (
                      <Button variant="ghost" size="sm" className="h-7" onClick={() => setRevoking(row.id)}>
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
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

function describePrincipal(p: { id?: string; name?: string; login?: string; source?: string }): string {
  const how =
    p.login === "env-key" || p.id === "env-key"
      ? "the env key"
      : p.login === "cloudflare" || p.id === "cloudflare"
        ? "a Cloudflare login"
        : p.login === "key" || p.source === "key" || p.id?.startsWith("key:")
          ? `the admin key ${p.id?.replace(/^key:/, "") ?? ""}`.trim()
          : (p.id ?? "unknown");
  // A Cloudflare login's name is whatever the CLI declared.
  const name = p.name !== undefined && (p.login === "cloudflare" || p.id === "cloudflare") ? `${p.name} (self-declared)` : p.name;
  return name === undefined ? how : `${name}, with ${how}`;
}

function endsAt(row: SessionRow): number {
  return row.idleUntil === undefined ? row.expiresAt : Math.min(row.expiresAt, row.idleUntil);
}
