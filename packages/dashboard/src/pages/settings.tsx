/**
 * Settings: who this page is signed in as, signing out, Cloudflare sign-in,
 * admin keys, and the sessions of this environment.
 *
 * **Sign-in** shows whether `runmill login` can still sign in with Cloudflare
 * credentials, and closes it for good. **API keys** creates keys with a role,
 * app grants and an expiry, each shown once, lists them, expires them (a
 * rotation) and revokes them; the first admin key closes Cloudflare sign-in.
 * Both say first that closing ends every Cloudflare session, this page's own
 * included.
 *
 * A session is what `runmill login` or a pasted key turns into: a browser
 * session (the cookie this page holds) or a CLI session. **Sign out** ends this
 * page's session; **Sign out everywhere** ends every session that began the
 * same way (for the env key, everyone who signed in with it). An admin sees
 * every session and can end any of them; anyone else sees their own.
 *
 * **Team**, for a super-admin (`*:admin` from Cloudflare Access groups or the
 * table itself) on an instance that reads the account's role table: who has
 * which role on which instance, editable from any instance, and the table's
 * recent changes. Hidden for everyone else.
 *
 * **Audit log**, for operators and admins, lists who did what in this
 * environment (see `components/audit/audit-log.tsx`).
 */
import { KeyRound, LogOut, Plus, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { CopyButton } from "@/components/shared/run-id";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  closeCloudflareSignIn,
  closingWarning,
  createKey,
  describeApps,
  expireKey,
  lastKeyWarning,
  parseAppsInput,
  revokeAdminKey,
  roleTakesApps,
  type CreatedKey,
  type KeyRole,
  type KeyRow,
} from "@/lib/admin-keys";
import {
  describeRoles,
  readTeam,
  removeTeamEntry,
  rolesToRows,
  rowsToRoles,
  setTeamEntry,
  type RoleRow,
  type TeamEntry,
  type TeamRole,
} from "@/lib/access-team";
import {
  api,
  authChanged,
  request,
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
import { roleMeets, type Role } from "@/lib/role";
import { AuditLog } from "@/components/audit/audit-log";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

const POLL_MS = 30_000;

export function SettingsPage() {
  const me = usePoll(() => api.auth.me(), [], POLL_MS);
  const methods = usePoll(() => api.auth.methods(), [], POLL_MS);
  const sessions = usePoll(() => api.sessions.list(), [], POLL_MS);
  const admin = me.data?.principal?.role === "admin";
  // The whole audit log is an operator's to read (a viewer sees a run's own entries on the run page).
  const role = me.data?.principal?.role as Role | undefined;
  const readsAudit = role !== undefined && roleMeets(role, "operator");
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
          {session === undefined &&
            (me.data?.principal?.source === "authorize" || me.data?.principal?.source === "jwt") &&
            methods.data?.logoutUrl !== undefined && (
            // Signed in by the host app's own session, or a token an identity
            // provider issued, which only they end.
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

        {admin && <Team />}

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

        {readsAudit && <AuditLog />}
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

/** How long a new key lasts, as the form offers it. */
const EXPIRY_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "never", label: "Never expires" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "365d", label: "1 year" },
];

/** Settings → API keys: create a key (shown once), list, expire, revoke. */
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
  const [role, setRole] = useState<KeyRole>("admin");
  const [apps, setApps] = useState("");
  const [expiry, setExpiry] = useState("never");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [created, setCreated] = useState<{ key: CreatedKey; note?: string } | undefined>(undefined);
  const [revoking, setRevoking] = useState<string | undefined>(undefined);
  const [expiring, setExpiring] = useState<string | undefined>(undefined);

  const create = async () => {
    setBusy(true);
    setError(undefined);
    const result = await createKey(
      keyDeps(),
      {
        name,
        role,
        ...(roleTakesApps(role) && parseAppsInput(apps) !== undefined ? { apps: parseAppsInput(apps) } : {}),
        ...(expiry === "never" ? {} : { expiresIn: expiry }),
      },
      me
    );
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setName("");
    setApps("");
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

  // A rotation: the new key works, so the old one stops in a day.
  const expireSoon = async (row: KeyRow) => {
    setError(undefined);
    const result = await expireKey(keyDeps(), row.id, "24h");
    setExpiring(undefined);
    if (!result.ok) setError(result.error);
    keys.refresh();
  };

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">API keys</h3>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Keys sign in the CLI (<code>runmill login --key</code>), scripts, apps and this dashboard, each with a role:
        a viewer looks, an operator also acts on runs, an admin manages everything. An operator key granted apps may
        register them, connect their runners, and read their runs whole. Each key is shown once, and Runmill keeps
        only its hash. Revoking or expiring one ends it, and the sessions it began, everywhere within a minute.
      </p>
      <form
        className="flex max-w-3xl flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Input
          className="min-w-0 flex-1 basis-48"
          placeholder="Name, such as laptop or ci"
          aria-label="Key name"
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Select value={role} onValueChange={(v) => setRole(v as KeyRole)}>
          <SelectTrigger className="h-9 w-[8.5rem]" aria-label="Role">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="viewer">Viewer</SelectItem>
            <SelectItem value="operator">Operator</SelectItem>
            <SelectItem value="admin">Admin</SelectItem>
          </SelectContent>
        </Select>
        {roleTakesApps(role) && (
          <Input
            className="min-w-0 basis-40"
            placeholder="Apps: billing, reports or *"
            aria-label="App grants"
            value={apps}
            onChange={(e) => setApps(e.target.value)}
          />
        )}
        <Select value={expiry} onValueChange={setExpiry}>
          <SelectTrigger className="h-9 w-[9.5rem]" aria-label="Expires">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {EXPIRY_CHOICES.map((c) => (
              <SelectItem key={c.value} value={c.value}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="submit" size="sm" className="h-9" disabled={busy || name.trim() === ""}>
          <KeyRound className="mr-2 h-3.5 w-3.5" />
          Create {role} key
        </Button>
      </form>
      {cloudflareOpen && role === "admin" && (
        <p className="max-w-2xl text-xs text-muted-foreground">{closingWarning(me, "create")}</p>
      )}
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
          <table className="w-full min-w-[52rem] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                <th className="py-2 pr-4 font-medium">Name</th>
                <th className="py-2 pr-4 font-medium">ID</th>
                <th className="py-2 pr-4 font-medium">Role</th>
                <th className="py-2 pr-4 font-medium">Apps</th>
                <th className="py-2 pr-4 font-medium">Expires</th>
                <th className="py-2 pr-4 font-medium">Last used</th>
                <th className="py-2 pr-4 font-medium">Created</th>
                <th className="py-2 pr-4 font-medium">By</th>
                <th className="py-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {keys.data.map((row) => (
                <tr key={row.id} className={`border-b border-border/60${row.expired ? " text-muted-foreground" : ""}`}>
                  <td className="py-2 pr-4">{row.name}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{row.id}</td>
                  <td className="py-2 pr-4">{row.role}</td>
                  <td className="py-2 pr-4 text-xs">{describeApps(row)}</td>
                  <td
                    className={`py-2 pr-4 text-xs${row.expired ? " text-status-error" : ""}`}
                    title={row.expiresAt === undefined ? undefined : formatAbsoluteTime(row.expiresAt)}
                  >
                    {row.expiresAt === undefined
                      ? row.revocable
                        ? "never"
                        : ""
                      : row.expired
                        ? "expired"
                        : formatRelativeTime(row.expiresAt)}
                  </td>
                  <td className="py-2 pr-4 text-xs" title={row.lastUsedAt === undefined ? undefined : formatAbsoluteTime(row.lastUsedAt)}>
                    {row.lastUsedAt === undefined ? (row.revocable ? "never" : "") : formatRelativeTime(row.lastUsedAt)}
                  </td>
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
                    ) : expiring === row.id ? (
                      <span className="inline-flex flex-wrap items-center justify-end gap-1">
                        <span className="max-w-xs text-left text-xs text-muted-foreground">
                          It stops working in 24 hours, and its sessions with it.
                        </span>
                        <Button variant="outline" size="sm" className="h-7" onClick={() => void expireSoon(row)}>
                          Expire in 24h
                        </Button>
                        <Button variant="ghost" size="sm" className="h-7" onClick={() => setExpiring(undefined)}>
                          Cancel
                        </Button>
                      </span>
                    ) : (
                      <span className="inline-flex items-center justify-end gap-1">
                        {!row.expired && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7"
                            title="For a rotation: once a new key works, the old one stops in 24 hours"
                            onClick={() => setExpiring(row.id)}
                          >
                            Expire
                          </Button>
                        )}
                        <Button variant="ghost" size="sm" className="h-7" onClick={() => setRevoking(row.id)}>
                          Revoke
                        </Button>
                      </span>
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

/** A fresh row for the edit form: this instance, as a viewer. */
const newRow = (instance: string): RoleRow => ({ instance, role: "viewer" });

/**
 * Settings → Team: the account's Access role table, for a super-admin. Read
 * only by an admin here (the route needs it), and shown only when it answers:
 * a 403 (not a super-admin) or a 404 (no table here) hides it.
 */
function Team() {
  const team = usePoll(() => readTeam(request), [], POLL_MS);
  const read = team.data;
  const [entry, setEntry] = useState("");
  const [rows, setRows] = useState<RoleRow[] | undefined>(undefined);
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const [removing, setRemoving] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  if (read === undefined || "hidden" in read) return null;
  if ("error" in read) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">Team</h3>
        <p className="text-sm text-status-error">{read.error}</p>
      </section>
    );
  }
  const table = read.table;
  const formRows = rows ?? [newRow(table.instance)];

  const reset = () => {
    setEntry("");
    setRows(undefined);
    setEditing(undefined);
  };

  const edit = (row: TeamEntry) => {
    setError(undefined);
    setEditing(row.entry);
    setEntry(row.entry);
    setRows(rolesToRows(row.roles));
  };

  const save = async () => {
    setError(undefined);
    const parsed = rowsToRoles(formRows);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    const result = await setTeamEntry(request, entry, parsed.roles);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    reset();
    team.refresh();
  };

  const remove = async (name: string) => {
    setError(undefined);
    const result = await removeTeamEntry(request, name);
    setRemoving(undefined);
    if (!result.ok) setError(result.error);
    team.refresh();
  };

  const setRow = (i: number, patch: Partial<RoleRow>) => setRows(formRows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">Team</h3>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Who has which role on which Runmill instance of this account, for everyone Cloudflare Access lets in.
        Every instance reads this one table, so a change made here reaches all of them within about a minute,
        and a session that loses its role ends then. <code>*</code> is every instance. Identity-provider groups,
        when an instance reads them, add to what this table gives. This instance is{" "}
        <span className="font-medium text-foreground">{table.instance}</span>.
      </p>
      <form
        className="max-w-3xl space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Input
          className="max-w-md"
          placeholder="Email, or *@example.com for a whole domain"
          aria-label="Email or domain"
          value={entry}
          disabled={editing !== undefined}
          onChange={(e) => setEntry(e.target.value)}
        />
        {formRows.map((row, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <Input
              className="w-48"
              placeholder="Instance, or *"
              aria-label="Instance"
              value={row.instance}
              onChange={(e) => setRow(i, { instance: e.target.value })}
            />
            <Select value={row.role} onValueChange={(v) => setRow(i, { role: v as TeamRole })}>
              <SelectTrigger className="h-9 w-[8.5rem]" aria-label="Role">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="viewer">Viewer</SelectItem>
                <SelectItem value="operator">Operator</SelectItem>
                <SelectItem value="admin">Admin</SelectItem>
              </SelectContent>
            </Select>
            {formRows.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 px-2"
                title="Remove this instance"
                onClick={() => setRows(formRows.filter((_, j) => j !== i))}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-9" onClick={() => setRows([...formRows, newRow("")])}>
            <Plus className="mr-2 h-3.5 w-3.5" />
            Another instance
          </Button>
          <Button type="submit" size="sm" className="h-9" disabled={busy || entry.trim() === ""}>
            {editing === undefined ? "Add" : `Save ${editing}`}
          </Button>
          {(editing !== undefined || rows !== undefined || entry !== "") && (
            <Button type="button" variant="ghost" size="sm" className="h-9" onClick={reset}>
              Cancel
            </Button>
          )}
        </div>
      </form>
      {error && <p className="text-sm text-status-error">{error}</p>}
      {table.truncated && (
        <p className="text-xs text-muted-foreground">Only the first {table.entries.length} entries are listed.</p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[44rem] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
              <th className="py-2 pr-4 font-medium">Who</th>
              <th className="py-2 pr-4 font-medium">Roles</th>
              <th className="py-2 pr-4 font-medium">Changed</th>
              <th className="py-2 pr-4 font-medium">By</th>
              <th className="py-2 text-right font-medium" />
            </tr>
          </thead>
          <tbody>
            {table.entries.map((row) => (
              <tr key={row.entry} className="border-b border-border/60">
                <td className="py-2 pr-4">
                  {row.entry}
                  {row.entry === table.you && <span className="ml-2 text-xs text-muted-foreground">(you)</span>}
                </td>
                <td className="py-2 pr-4 text-xs">{describeRoles(row.roles)}</td>
                <td className="py-2 pr-4" title={row.updatedAt === undefined ? undefined : formatAbsoluteTime(row.updatedAt)}>
                  {row.updatedAt === undefined ? "" : formatRelativeTime(row.updatedAt)}
                </td>
                <td className="py-2 pr-4 text-xs text-muted-foreground">{row.updatedBy ?? ""}</td>
                <td className="py-2 text-right">
                  {removing === row.entry ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-1">
                      <span className="max-w-xs text-left text-xs text-muted-foreground">
                        {row.entry === table.you
                          ? "This is your own entry: if it is what makes you a super-admin, you lose this page and your roles here."
                          : "Their sessions end on every instance within a minute, unless another role remains."}
                      </span>
                      <Button variant="outline" size="sm" className="h-7" onClick={() => void remove(row.entry)}>
                        Remove
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7" onClick={() => setRemoving(undefined)}>
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <span className="inline-flex items-center justify-end gap-1">
                      <Button variant="ghost" size="sm" className="h-7" onClick={() => edit(row)}>
                        Edit
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7" onClick={() => setRemoving(row.entry)}>
                        Remove
                      </Button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.log.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Recent changes</h4>
          <ul className="max-w-3xl space-y-1 text-xs">
            {table.log.map((l, i) => (
              <li key={`${l.at}-${i}`} className="text-muted-foreground">
                <span title={formatAbsoluteTime(l.at)}>{formatRelativeTime(l.at)}</span>:{" "}
                <span className="text-foreground">{l.by}</span>{" "}
                {l.roles === null ? (
                  <>
                    removed <span className="text-foreground">{l.entry}</span>
                  </>
                ) : (
                  <>
                    set <span className="text-foreground">{l.entry}</span> to {describeRoles(l.roles)}
                  </>
                )}
                , from {l.from}
              </li>
            ))}
          </ul>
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
        : p.login === "access"
          ? "Cloudflare Access"
          : p.source === "jwt"
            ? `a token from ${p.id?.replace(/^jwt:/, "").replace(/#.*$/, "") ?? "an identity provider"}`
            : p.login === "key" || p.source === "key" || p.id?.startsWith("key:")
              ? `the key ${p.id?.replace(/^key:/, "") ?? ""}`.trim()
              : (p.id ?? "unknown");
  // A Cloudflare login's name is whatever the CLI declared.
  const name = p.name !== undefined && (p.login === "cloudflare" || p.id === "cloudflare") ? `${p.name} (self-declared)` : p.name;
  return name === undefined ? how : `${name}, with ${how}`;
}

function endsAt(row: SessionRow): number {
  return row.idleUntil === undefined ? row.expiresAt : Math.min(row.expiresAt, row.idleUntil);
}
