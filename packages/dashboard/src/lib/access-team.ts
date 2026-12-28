/**
 * Settings → Team: the account's Cloudflare Access role table, which every
 * instance on the account reads, as a super-admin (`*:admin`) reads and
 * edits it from this instance's dashboard.
 *
 * Only a super-admin sees the table: anyone else is answered 403, and an
 * instance that reads no table 404, and the section stays hidden for both.
 * The functions take the page's `request` (the same-origin fetch `api.ts`
 * makes), so they can be tested against the handler without a browser.
 */

/** A role an entry gives, lowest first. */
export type TeamRole = "viewer" | "operator" | "admin";

/** One entry of the table: an email or `*@domain`, and its role per instance or `*`. */
export interface TeamEntry {
  entry: string;
  roles: Record<string, TeamRole>;
  updatedAt?: number;
  updatedBy?: string;
}

/** A change to the table, as its log keeps it. */
export interface TeamLogEntry {
  at: number;
  by: string;
  /** The instance the change was made from. */
  from: string;
  entry: string;
  /** The roles set, or `null` for a removal. */
  roles: Record<string, TeamRole> | null;
}

/** What `GET /api/access/team` answers a super-admin. */
export interface TeamTable {
  instance: string;
  entries: TeamEntry[];
  truncated: boolean;
  log: TeamLogEntry[];
  /** The super-admin's own email. */
  you: string;
}

/** What reading the table came to: the table, hidden (not a super-admin, or no table here), or an error to show. */
export type TeamRead = { table: TeamTable } | { hidden: true } | { error: string };

type Request = (path: string, init?: RequestInit) => Promise<Response>;

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; hint?: string };
  return body.hint ?? body.error ?? `request failed (${res.status})`;
}

/** Read the table. A 403 or 404 hides the section; a 503 says it couldn't be read. */
export async function readTeam(request: Request): Promise<TeamRead> {
  let res: Response;
  try {
    res = await request("/api/access/team");
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) return { hidden: true };
  if (res.status === 503) return { error: "Couldn't read the account's role table. Try again in a moment." };
  if (!res.ok) return { error: await errorOf(res) };
  return { table: (await res.json()) as TeamTable };
}

const entryPath = (entry: string) => `/api/access/team/${encodeURIComponent(entry.trim())}`;

/** Set an entry's roles, replacing what it had. */
export async function setTeamEntry(
  request: Request,
  entry: string,
  roles: Record<string, TeamRole>
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await request(entryPath(entry), { method: "PUT", body: JSON.stringify({ roles }) });
    return res.ok ? { ok: true } : { ok: false, error: await errorOf(res) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Remove an entry. */
export async function removeTeamEntry(request: Request, entry: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await request(entryPath(entry), { method: "DELETE" });
    return res.ok ? { ok: true } : { ok: false, error: await errorOf(res) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** One row of the edit form: an instance name or `*`, and a role. */
export interface RoleRow {
  instance: string;
  role: TeamRole;
}

/**
 * The form's rows as the roles a PUT sends, or the reason they can't be:
 * every row needs an instance name or `*`, and no instance twice.
 */
export function rowsToRoles(rows: readonly RoleRow[]): { roles: Record<string, TeamRole> } | { error: string } {
  const roles: Record<string, TeamRole> = {};
  for (const row of rows) {
    const name = row.instance.trim().toLowerCase();
    if (name === "") return { error: "Give every row an instance name, or * for every instance." };
    if (name in roles) return { error: `${name} is listed twice.` };
    roles[name] = row.role;
  }
  if (Object.keys(roles).length === 0) return { error: "Give at least one instance a role, or remove the entry." };
  return { roles };
}

/** An entry's roles as rows, `*` first, then by instance name. */
export function rolesToRows(roles: Record<string, TeamRole>): RoleRow[] {
  return Object.entries(roles)
    .sort(([a], [b]) => (a === "*" ? -1 : b === "*" ? 1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([instance, role]) => ({ instance, role }));
}

/** An entry's roles in words: `*: admin, samarkand: viewer`. */
export const describeRoles = (roles: Record<string, TeamRole> | null): string =>
  roles === null
    ? "removed"
    : rolesToRows(roles)
        .map((r) => `${r.instance}: ${r.role}`)
        .join(", ");
