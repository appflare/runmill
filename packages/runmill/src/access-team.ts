/**
 * Settings → Team: the account's Access role table (issue #93), which every
 * instance on the account reads and a super-admin edits from any of them.
 *
 * - `GET /api/access/team`: every entry, and the table's recent changes.
 * - `PUT /api/access/team/:entry` `{ roles: { "<instance>" | "*": role } }`:
 *   set an email's (or `*@domain`'s) roles, replacing what it had.
 * - `DELETE /api/access/team/:entry`: remove an entry.
 *
 * A super-admin is a Cloudflare Access identity whose shared sources (its
 * identity-provider groups, or the table itself) give it `*:admin`, asked
 * afresh on every one of these requests, not from a cache. An instance admin
 * (an email list, a key, the env key) is an admin of this instance only, and
 * can't change who may do what on the others. Each change is logged with the
 * table and in this instance's audit log.
 */
import type { Role } from "@runmill/engine";
import type { Authentication } from "./auth";
import type { AuditTrail } from "./audit";
import {
  AccessRoles,
  AccessRolesUnavailable,
  listTable,
  tableEntryName,
  tableLog,
  tableRoles,
  writeTableEntry,
  type RoleTableKv,
} from "./access-roles";
import { sessionNow } from "./sessions";

export interface TeamRouteContext {
  req: Request;
  roles: AccessRoles | undefined;
  auth: Authentication | undefined;
  audit: AuditTrail;
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const notSuperAdmin = () =>
  json(
    {
      error: "forbidden",
      why: "not-super-admin",
      hint: "only a Cloudflare Access identity with *:admin (from its groups or this table) reads and edits the account's role table",
    },
    403
  );

/** The table and the super-admin editing it, or the answer that refuses the request. */
async function superAdmin(ctx: TeamRouteContext): Promise<{ kv: RoleTableKv; roles: AccessRoles; email: string } | Response> {
  const roles = ctx.roles;
  const kv = roles?.table;
  if (roles === undefined || kv === undefined) {
    return json(
      {
        error:
          "this instance reads no account role table: bind the account's role table namespace as RUNMILL_ACCESS_ROLES_KV " +
          "(runmill access setup --shared creates it), and set RUNMILL_INSTANCE",
      },
      404
    );
  }
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  const p = session?.principal;
  if (session?.basis.kind !== "access" || p?.email === undefined) return notSuperAdmin();
  let answer;
  try {
    answer = await roles.external({ id: p.id, email: p.email, ...(p.accessToken === undefined ? {} : { accessToken: p.accessToken }) });
  } catch (err) {
    if (err instanceof AccessRolesUnavailable) return json({ error: err.message }, 503);
    throw err;
  }
  if (!AccessRoles.superAdmin(answer)) return notSuperAdmin();
  return { kv, roles, email: p.email.trim().toLowerCase() };
}

/** `GET /api/access/team`. */
export async function getTeam(ctx: TeamRouteContext): Promise<Response> {
  const who = await superAdmin(ctx);
  if (who instanceof Response) return who;
  try {
    const [{ entries, truncated }, log] = await Promise.all([listTable(who.kv), tableLog(who.kv)]);
    return json({ instance: who.roles.access.instance, entries, truncated, log, you: who.email });
  } catch (err) {
    if (err instanceof AccessRolesUnavailable) return json({ error: err.message }, 503);
    throw err;
  }
}

/** `PUT /api/access/team/:entry` and `DELETE /api/access/team/:entry`. */
export async function setTeamEntry(ctx: TeamRouteContext, rawEntry: string, remove: boolean): Promise<Response> {
  const who = await superAdmin(ctx);
  if (who instanceof Response) return who;
  const entry = tableEntryName(rawEntry);
  if (entry === undefined) return json({ error: 'the entry must be an email, or "*@domain"' }, 400);
  let roles: Record<string, Role> | null = null;
  if (!remove) {
    let body: { roles?: unknown };
    try {
      const text = await ctx.req.text();
      body = JSON.parse(text);
    } catch {
      return json({ error: "request body is not valid JSON" }, 400);
    }
    const parsed = body !== null && typeof body === "object" && !Array.isArray(body) ? tableRoles(body.roles) : undefined;
    if (parsed === undefined || Object.keys(parsed).length === 0) {
      return json(
        {
          error:
            'roles must map instance names (lower case letters, digits, ".", "_", "-"), or "*" for every instance, ' +
            'to "viewer", "operator" or "admin", at most 100 of them; DELETE the entry to remove it',
        },
        400
      );
    }
    roles = parsed;
  }
  // A super-admin doesn't remove their own *:admin here: another one does,
  // so the table always keeps someone who can edit it.
  if (entry === who.email && roles?.["*"] !== "admin") {
    return json({ error: "you can't take away your own *:admin: ask another super-admin to make this change" }, 409);
  }
  const instance = who.roles.access.instance!;
  try {
    await writeTableEntry(who.kv, { entry, roles, by: who.email, from: instance, now: sessionNow() });
  } catch (err) {
    if (err instanceof AccessRolesUnavailable) return json({ error: err.message }, 503);
    throw err;
  }
  ctx.audit.note({
    action: roles === null ? "access.role-remove" : "access.role-set",
    target: { kind: "access-role", id: entry },
    detail:
      roles === null
        ? {}
        : {
            roles: Object.entries(roles)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([i, r]) => `${i}:${r}`)
              .join(","),
          },
  });
  return json(roles === null ? { entry, removed: true } : { entry, roles });
}
