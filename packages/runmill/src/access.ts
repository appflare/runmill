/**
 * Cloudflare Access's login paths (design §4.3): an Access self-hosted
 * application covers only `{mount}/auth/access`, the CLI route under it
 * included, and a verified assertion there becomes a Runmill session.
 * Everywhere else under the mount, an assertion is ignored.
 *
 * - `GET {mount}/auth/access` signs a browser in, on a top-level navigation
 *   only, and redirects to `return` when it is a path under the mount.
 * - `POST {mount}/auth/access/cli` returns a CLI session to a client outside
 *   a browser (`cloudflared access token`), and refuses anything a browser
 *   sends.
 *
 * Both read the `Cf-Access-Jwt-Assertion` header Access attaches, never the
 * `CF_Authorization` cookie, and verify it with the `jwt` method's rules:
 * RS256, the team's issuer, a configured audience tag, and the team's
 * published keys.
 */
import { sessionActor, type AuditTrail } from "./audit";
import type { AuthRowInput, Role } from "@runmill/engine";
import { jwtKeysUnavailable, sessionsUnavailable } from "./auth";
import { AccessRoles, AccessRolesUnavailable } from "./access-roles";
import { verifyJwt, type AccessResolution, type CompiledAccess } from "./jwt";
import {
  ACCESS_BASIS,
  accessSessionGroup,
  BROWSER_PREFIX,
  hashSecret,
  newCliSecret,
  newSecret,
  sessionNow,
  SessionStoreUnavailable,
  setCookieHeader,
  type SessionCookie,
  type SessionLifetimes,
  type SessionStore,
  type StoredPrincipal,
} from "./sessions";

export interface AccessRouteContext {
  req: Request;
  url: URL;
  access: AccessResolution;
  /** The roles Access identities have here, from every configured source; set when Access is configured. */
  roles?: AccessRoles;
  /** The mount's public URL (§3.6), which `return` must stay under. */
  publicMountUrl: string;
  lifetimes: SessionLifetimes;
  sessions: SessionStore;
  cookie: SessionCookie;
  cookieValues: readonly string[];
  setCookies: string[];
  /**
   * Whether this deployment offers Cloudflare login (production, with
   * `RUNMILL_LOGIN_KV` bound), so the first admin Access signs in closes its
   * bootstrap.
   */
  closesBootstrap: boolean;
  /** The request's audit trail, which records the login. */
  audit: AuditTrail;
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The header Access attaches to every request it lets through, signed by the team. */
export const ASSERTION_HEADER = "Cf-Access-Jwt-Assertion";

/** What a request is refused for when Access isn't configured, or is configured wrongly. */
function notConfigured(access: AccessResolution): Response | undefined {
  if ("off" in access) {
    return json(
      {
        error:
          "Cloudflare Access is not configured for this mount: set RUNMILL_ACCESS_TEAM_DOMAIN and RUNMILL_ACCESS_AUD " +
          "(runmill access setup prints them), or auth.cloudflareAccess",
      },
      404
    );
  }
  if ("error" in access) return json({ error: access.error }, 500);
  return undefined;
}

type AssertionOutcome =
  | { ok: true; sub: string; email: string; role: Role; exp: number; accessToken?: string }
  | { response: Response };

const noRole = (name: string) =>
  json({ error: "forbidden", why: "no-role", hint: `signed in as ${name}, who has no Runmill role` }, 403);

/**
 * The identity the request's Access assertion is, with its role. A missing
 * or invalid assertion is a 401, an identity with no role a 403 that names
 * its email, and keys or a shared role source that can't be read a 503.
 */
async function assertion(req: Request, access: CompiledAccess, roles: AccessRoles): Promise<AssertionOutcome> {
  const token = req.headers.get(ASSERTION_HEADER);
  if (token === null || token === "") {
    return {
      response: json(
        {
          error:
            `no ${ASSERTION_HEADER} header: this path must be behind a Cloudflare Access application of ${access.team}.cloudflareaccess.com, ` +
            "which covers {mount}/auth/access (runmill access setup creates one)",
        },
        401
      ),
    };
  }
  const verdict = await verifyJwt(token, access.jwt);
  if ("unavailable" in verdict) return { response: jwtKeysUnavailable() };
  if ("refused" in verdict || "failed" in verdict) {
    return { response: json({ error: "the Cloudflare Access assertion is not valid for this application" }, 401) };
  }
  // Only an identity with an email has a role: an Access service token has none.
  const email = verdict.claims.email;
  if (typeof email !== "string" || email === "") return { response: noRole("noRole" in verdict ? verdict.name : verdict.id) };
  if (!roles.shared) {
    if ("noRole" in verdict) return { response: noRole(verdict.name) };
    return { ok: true, sub: verdict.id, email, role: verdict.role, exp: verdict.exp };
  }
  // Groups and the role table name instances: asked now, with the token
  // that just verified, and again at every recheck.
  const id = `access:${verdict.id}`;
  let external;
  try {
    external = await roles.external({ id, email }, token);
  } catch (err) {
    if (err instanceof AccessRolesUnavailable) return { response: json({ error: err.message }, 503) };
    throw err;
  }
  if ("gone" in external) {
    return { response: json({ error: "Cloudflare Access no longer accepts this sign-in; sign in again" }, 401) };
  }
  const role = roles.combine(email, external);
  if (role === undefined) return { response: noRole(email) };
  const accessToken = await roles.seal({ id }, token);
  return { ok: true, sub: verdict.id, email, role, exp: verdict.exp, ...(accessToken === undefined ? {} : { accessToken }) };
}

/** What an Access login stores as its principal. */
const accessPrincipal = (a: { sub: string; email: string; role: Role; accessToken?: string }): StoredPrincipal => ({
  id: `access:${a.sub}`,
  name: a.email,
  role: a.role,
  login: "access",
  email: a.email,
  ...(a.accessToken === undefined ? {} : { accessToken: a.accessToken }),
});

/** Whether this login closes the Cloudflare-login bootstrap: an admin, where one may be open. */
async function closeFor(ctx: AccessRouteContext, principal: StoredPrincipal): Promise<{ by: string; reason: "access" } | undefined> {
  if (!ctx.closesBootstrap || principal.role !== "admin") return undefined;
  // The isolate knows a closed bootstrap for good; an open one is closed in
  // the same write that creates the session.
  return (await ctx.sessions.bootstrap()) === "open"
    ? { by: JSON.stringify({ id: principal.id, name: principal.name }), reason: "access" }
    : undefined;
}

/**
 * Where a login sends the browser: `raw` when it is a path at or under the
 * mount, else the mount itself. `raw` must start with exactly one `/` and
 * hold no `\` or control character; it is resolved against the mount's
 * public URL, so `..` is resolved first, and the result must keep the
 * mount's origin and a path that starts with exactly one `/`: a path that
 * normalizes to `//host` (through `..`, `x/..` or `%2e` segments) would be a
 * protocol-relative `Location` on a root mount, where every path is under the
 * mount. The redirect is built from the parsed path and query.
 */
/** Record an Access login, and the bootstrap closure it made in the same write. */
function noteLogin(ctx: AccessRouteContext, principal: StoredPrincipal, kind: "browser" | "cli", id: string, closed: boolean): void {
  const actor = sessionActor(principal, kind, id);
  ctx.audit.note({ action: "session.login", target: { kind: "session", id }, detail: { method: "access" }, actor });
  if (closed) {
    ctx.audit.note({
      action: "auth.bootstrap-close",
      target: { kind: "auth", id: "cloudflare-login" },
      detail: { reason: "access" },
      actor,
    });
  }
}

export function safeReturn(raw: string | null, publicMountUrl: string): string {
  const mount = new URL(`${publicMountUrl}/`);
  const home = mount.pathname;
  if (raw === null || raw === "" || !raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(raw)) {
    return home;
  }
  let target: URL;
  try {
    target = new URL(raw, mount);
  } catch {
    return home;
  }
  if (target.origin !== mount.origin) return home;
  if (!target.pathname.startsWith("/") || target.pathname.startsWith("//")) return home;
  const base = home.replace(/\/$/, "");
  if (base !== "" && target.pathname !== base && !target.pathname.startsWith(`${base}/`)) return home;
  return `${target.pathname}${target.search}`;
}

/**
 * `GET {mount}/auth/access`: sign a browser in with its Access identity and
 * redirect it to `return`.
 *
 * Only a top-level navigation signs in: when `Sec-Fetch-Mode` or
 * `Sec-Fetch-Dest` is present it must be `navigate` or `document`, so a
 * `fetch()` or a frame from a script on the origin can't mint a session
 * without a page load the person sees. The session lasts until the earlier
 * of the browser lifetime (24 hours by default) and the assertion's `exp`.
 */
export async function accessLogin(ctx: AccessRouteContext): Promise<Response> {
  const refused = notConfigured(ctx.access);
  if (refused !== undefined) return refused;
  const access = (ctx.access as { access: CompiledAccess }).access;
  const mode = ctx.req.headers.get("Sec-Fetch-Mode");
  const dest = ctx.req.headers.get("Sec-Fetch-Dest");
  if ((mode !== null && mode !== "navigate") || (dest !== null && dest !== "document")) {
    return json(
      { error: "Cloudflare Access sign-in happens on a page load: open this URL in the browser's address bar, not with fetch or in a frame" },
      403
    );
  }
  const who = await assertion(ctx.req, access, ctx.roles ?? new AccessRoles(access));
  if ("response" in who) return who.response;
  const now = sessionNow();
  const expiresAt = Math.min(now + ctx.lifetimes.browser, who.exp);
  if (expiresAt <= now) return json({ error: "the Cloudflare Access assertion has expired; sign in again" }, 401);
  const principal = accessPrincipal(who);
  const secret = newSecret(BROWSER_PREFIX);
  const ua = ctx.req.headers.get("User-Agent");
  const row: AuthRowInput = {
    hash: await hashSecret(secret),
    kind: "browser",
    expiresAt,
    principal: JSON.stringify(principal),
    group: accessSessionGroup(who.sub),
    basis: ACCESS_BASIS,
    ...(ua === null || ua === "" ? {} : { userAgent: ua.slice(0, 300) }),
  };
  // The session the browser held is replaced, and ends.
  const old = ctx.cookieValues.length === 1 && ctx.cookieValues[0]!.startsWith(BROWSER_PREFIX) ? ctx.cookieValues[0]! : undefined;
  try {
    const close = await closeFor(ctx, principal);
    const created = await ctx.sessions.create([row], {
      ...(old === undefined ? {} : { end: await hashSecret(old) }),
      ...(close === undefined ? {} : { close }),
    });
    if ("refused" in created) return json({ error: "unauthorized" }, 401);
    noteLogin(ctx, principal, "browser", created.ids[0]!, created.closed === true);
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  ctx.setCookies.push(setCookieHeader(ctx.cookie, secret, expiresAt - now));
  return new Response(null, {
    status: 302,
    headers: { Location: safeReturn(ctx.url.searchParams.get("return"), ctx.publicMountUrl), "Cache-Control": "no-store" },
  });
}

/** Whether a request carries something a browser sends: `Origin`, `Referer`, a `Sec-Fetch-*` header, or Access's cookie. */
function browserSent(req: Request): string | undefined {
  if (req.headers.has("Origin")) return "Origin";
  if (req.headers.has("Referer")) return "Referer";
  for (const [name] of req.headers) if (name.toLowerCase().startsWith("sec-fetch-")) return name;
  const cookie = req.headers.get("Cookie");
  if (cookie !== null && cookie.split(";").some((part) => part.trim().split("=")[0]!.trim().toLowerCase() === "cf_authorization")) {
    return "the CF_Authorization cookie";
  }
  return undefined;
}

/**
 * `POST {mount}/auth/access/cli`: a CLI session for the Access identity the
 * request's assertion is, which expires with the assertion, at its `exp`.
 *
 * Access attaches an assertion for a browser's `CF_Authorization` cookie
 * too, so a script on the host's origin could otherwise turn that cookie into
 * a bearer it keeps. The route refuses, with 403, anything a browser sends:
 * `Origin` or `Referer`, any `Sec-Fetch-*` header, or the `CF_Authorization`
 * cookie. Browsers send `Origin` on every POST and the `Sec-Fetch-*` headers
 * on every request, and a script can't remove either.
 *
 * The CLI sends the token `cloudflared access token` prints as the
 * `cf-access-token` header, which is how Access reads a command-line
 * client's token. The route doesn't require that header: any client can
 * set it, so it proves nothing, and Cloudflare documents forwarding the
 * assertion to the origin, not that header. The body is ignored.
 */
export async function accessCli(ctx: AccessRouteContext): Promise<Response> {
  const refused = notConfigured(ctx.access);
  if (refused !== undefined) return refused;
  const access = (ctx.access as { access: CompiledAccess }).access;
  const sent = browserSent(ctx.req);
  if (sent !== undefined) {
    return json(
      {
        error:
          `refused: this request carries ${sent}, which a browser sends. This route signs in the CLI only ` +
          "(runmill login, through cloudflared); a browser signs in at {mount}/auth/access",
      },
      403
    );
  }
  const who = await assertion(ctx.req, access, ctx.roles ?? new AccessRoles(access));
  if ("response" in who) return who.response;
  const now = sessionNow();
  // However long CLI sessions otherwise last, this one ends with the
  // assertion.
  const expiresAt = Math.min(now + ctx.lifetimes.cliAbsolute, who.exp);
  if (expiresAt <= now) return json({ error: "the Cloudflare Access assertion has expired; sign in again" }, 401);
  const principal = accessPrincipal(who);
  const secret = newCliSecret();
  const ua = ctx.req.headers.get("User-Agent");
  const row: AuthRowInput = {
    hash: await hashSecret(secret),
    kind: "cli",
    expiresAt,
    principal: JSON.stringify(principal),
    group: accessSessionGroup(who.sub),
    basis: ACCESS_BASIS,
    ...(ua === null || ua === "" ? {} : { userAgent: ua.slice(0, 300) }),
  };
  let ids: string[];
  try {
    const close = await closeFor(ctx, principal);
    const created = await ctx.sessions.create([row], close === undefined ? {} : { close });
    if ("refused" in created) return json({ error: "unauthorized" }, 401);
    ids = created.ids;
    noteLogin(ctx, principal, "cli", ids[0]!, created.closed === true);
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  return json({
    principal: { id: principal.id, name: principal.name, role: principal.role, source: "cli-session", login: "access" },
    cli: { token: secret, id: ids[0], expiresAt },
  });
}
