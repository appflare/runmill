/**
 * Runmill's sign-in path (design §4.2), for the `jwt` configuration with
 * `signIn`: a proxy (Cloudflare Access, through `cloudflareAccess()`) covers
 * only `{mount}/auth/sign-in`, the CLI route under it included, and a
 * verified token there becomes a Runmill session. Everywhere else under the
 * mount, that configuration's token is ignored, so WebSockets and machine
 * callers never meet the proxy.
 *
 * - `GET {mount}/auth/sign-in` signs a browser in, on a top-level navigation
 *   only, and redirects to `return` when it is a path under the mount.
 * - `POST {mount}/auth/sign-in/cli` returns a CLI session to a client outside
 *   a browser (`runmill login --access`, through `cloudflared`), and refuses
 *   anything a browser sends.
 *
 * The session keeps the token, sealed under the signing secret
 * (`sealed-token.ts`), and each recheck asks the configuration's `role()`
 * again with it: a role change applies within a minute, and `null` ends the
 * session.
 */
import { sessionActor, type AuditTrail } from "./audit";
import type { AuthRowInput } from "@runmill/engine";
import { jwtRoleFailed, jwtUnavailable, noRunmillRole, sessionsUnavailable } from "./auth";
import { tokenFrom, verifyJwt, type CompiledJwt } from "./jwt";
import { sealToken } from "./sealed-token";
import {
  BROWSER_PREFIX,
  hashSecret,
  jwtBasis,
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

export interface SignInRouteContext {
  req: Request;
  url: URL;
  /** The `jwt` configuration with `signIn`, when there is one. */
  method: CompiledJwt | undefined;
  /** The deployment's signing secret, which the session keeps the token sealed under. */
  secret: string | undefined;
  /** The mount's public URL (§3.6), which `return` must stay under. */
  publicMountUrl: string;
  lifetimes: SessionLifetimes;
  sessions: SessionStore;
  cookie: SessionCookie;
  cookieValues: readonly string[];
  setCookies: string[];
  /**
   * Whether this deployment offers Cloudflare login (production, with
   * `RUNMILL_LOGIN_KV` bound), so the first admin who signs in here closes
   * its bootstrap.
   */
  closesBootstrap: boolean;
  /** The request's audit trail, which records the login. */
  audit: AuditTrail;
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** What signing in needs that the deployment lacks, as a message; undefined when it has it all. */
export function signInMisconfigured(method: CompiledJwt | undefined, secret: string | undefined): string | undefined {
  if (method === undefined) return undefined;
  if (secret === undefined) {
    return (
      "signing in on this mount keeps the identity's token sealed under the signing secret, to ask role() again at each " +
      "recheck: set RUNMILL_SIGNING_KEY (or RUNMILL_API_KEY)"
    );
  }
  return undefined;
}

/** What a request is refused for when nothing signs in here, or the deployment can't. */
function notConfigured(ctx: SignInRouteContext): Response | undefined {
  if (ctx.method === undefined) {
    return json(
      { error: "nothing signs in on this mount's sign-in path: give auth.jwt a configuration with signIn, such as cloudflareAccess()" },
      404
    );
  }
  const wrong = signInMisconfigured(ctx.method, ctx.secret);
  return wrong === undefined ? undefined : json({ error: wrong }, 500);
}

/** The token the request carries where the configuration reads it, `Authorization` included. */
function signInToken(req: Request, method: CompiledJwt): string | undefined {
  if (method.source.kind !== "authorization") return tokenFrom(req, method.source);
  const raw = req.headers.get("Authorization")?.trim();
  if (raw === undefined || raw === "") return undefined;
  const m = /^bearer[ \t]+(\S+)$/i.exec(raw);
  return m === null ? "" : m[1];
}

/** Where the configuration reads its token, for a message. */
const placeOf = (method: CompiledJwt): string =>
  method.source.kind === "authorization" ? "Authorization" : method.source.kind === "cookie" ? `the ${method.source.name} cookie` : `the ${method.source.name} header`;

type SignInOutcome = { ok: true; principal: StoredPrincipal; exp: number } | { response: Response };

/**
 * The identity the request's token is, with its role. A missing or invalid
 * token is a 401, an identity with no role a 403 that names it, and keys or
 * a role that can't be asked for a 503.
 */
async function signedIn(ctx: SignInRouteContext, method: CompiledJwt, secret: string): Promise<SignInOutcome> {
  const token = signInToken(ctx.req, method);
  if (token === undefined || token === "") {
    return {
      response: json(
        { error: `no token in ${placeOf(method)}: this path must be behind ${method.signIn!.label}, which covers {mount}/auth/sign-in` },
        401
      ),
    };
  }
  const verdict = await verifyJwt(token, method);
  if ("unavailable" in verdict) return { response: jwtUnavailable(verdict.unavailable) };
  if ("failed" in verdict) return { response: jwtRoleFailed() };
  if ("refused" in verdict) return { response: json({ error: `the token is not valid for this mount's sign-in (${method.signIn!.label})` }, 401) };
  if ("noRole" in verdict) return { response: noRunmillRole(verdict.name) };
  const id = `jwt:${method.issuer}#${verdict.id}`;
  return {
    ok: true,
    exp: verdict.exp,
    principal: {
      id,
      ...(verdict.name === undefined ? {} : { name: verdict.name }),
      role: verdict.role,
      login: "jwt",
      token: await sealToken(secret, token, id),
    },
  };
}

/** Whether this login closes the Cloudflare-login bootstrap: an admin, where one may be open. */
async function closeFor(ctx: SignInRouteContext, principal: StoredPrincipal): Promise<{ by: string; reason: "jwt" } | undefined> {
  if (!ctx.closesBootstrap || principal.role !== "admin") return undefined;
  // The isolate knows a closed bootstrap for good; an open one is closed in
  // the same write that creates the session.
  return (await ctx.sessions.bootstrap()) === "open"
    ? { by: JSON.stringify({ id: principal.id, name: principal.name }), reason: "jwt" }
    : undefined;
}

/** Record a login, and the bootstrap closure it made in the same write. */
function noteLogin(ctx: SignInRouteContext, principal: StoredPrincipal, kind: "browser" | "cli", id: string, closed: boolean): void {
  const actor = sessionActor(principal, kind, id);
  ctx.audit.note({ action: "session.login", target: { kind: "session", id }, detail: { method: "jwt" }, actor });
  if (closed) {
    ctx.audit.note({
      action: "auth.bootstrap-close",
      target: { kind: "auth", id: "cloudflare-login" },
      detail: { reason: "jwt" },
      actor,
    });
  }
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

/** The session row a login stores. */
async function sessionRow(req: Request, principal: StoredPrincipal, kind: "browser" | "cli", secret: string, expiresAt: number, issuer: string): Promise<AuthRowInput> {
  const ua = req.headers.get("User-Agent");
  return {
    hash: await hashSecret(secret),
    kind,
    expiresAt,
    principal: JSON.stringify(principal),
    // Signing out everywhere ends every session this identity began.
    group: principal.id,
    basis: jwtBasis(issuer),
    ...(ua === null || ua === "" ? {} : { userAgent: ua.slice(0, 300) }),
  };
}

/**
 * `GET {mount}/auth/sign-in`: sign a browser in with the token the proxy
 * attached, and redirect it to `return`.
 *
 * Only a top-level navigation signs in: when `Sec-Fetch-Mode` or
 * `Sec-Fetch-Dest` is present it must be `navigate` or `document`, so a
 * `fetch()` or a frame from a script on the origin can't mint a session
 * without a page load the person sees. The session lasts until the earlier
 * of the browser lifetime (24 hours by default) and the token's `exp`.
 */
export async function signInBrowser(ctx: SignInRouteContext): Promise<Response> {
  const refused = notConfigured(ctx);
  if (refused !== undefined) return refused;
  const method = ctx.method!;
  const mode = ctx.req.headers.get("Sec-Fetch-Mode");
  const dest = ctx.req.headers.get("Sec-Fetch-Dest");
  if ((mode !== null && mode !== "navigate") || (dest !== null && dest !== "document")) {
    return json({ error: "signing in happens on a page load: open this URL in the browser's address bar, not with fetch or in a frame" }, 403);
  }
  const who = await signedIn(ctx, method, ctx.secret!);
  if ("response" in who) return who.response;
  const now = sessionNow();
  const expiresAt = Math.min(now + ctx.lifetimes.browser, who.exp);
  if (expiresAt <= now) return json({ error: "the token has expired; sign in again" }, 401);
  const secret = newSecret(BROWSER_PREFIX);
  const row = await sessionRow(ctx.req, who.principal, "browser", secret, expiresAt, method.issuer);
  // The session the browser held is replaced, and ends.
  const old = ctx.cookieValues.length === 1 && ctx.cookieValues[0]!.startsWith(BROWSER_PREFIX) ? ctx.cookieValues[0]! : undefined;
  try {
    const close = await closeFor(ctx, who.principal);
    const created = await ctx.sessions.create([row], {
      ...(old === undefined ? {} : { end: await hashSecret(old) }),
      ...(close === undefined ? {} : { close }),
    });
    if ("refused" in created) return json({ error: "unauthorized" }, 401);
    noteLogin(ctx, who.principal, "browser", created.ids[0]!, created.closed === true);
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

/**
 * Whether a request carries something a browser sends: `Origin`, `Referer`
 * or a `Sec-Fetch-*` header, or a cookie where the token isn't read from
 * one.
 */
function browserSent(req: Request, method: CompiledJwt): string | undefined {
  if (req.headers.has("Origin")) return "Origin";
  if (req.headers.has("Referer")) return "Referer";
  for (const [name] of req.headers) if (name.toLowerCase().startsWith("sec-fetch-")) return name;
  if (method.source.kind !== "cookie" && req.headers.has("Cookie")) return "a cookie";
  return undefined;
}

/**
 * `POST {mount}/auth/sign-in/cli`: a CLI session for the identity the
 * request's token is, which expires with the token, at its `exp`.
 *
 * A proxy attaches the token for a browser's cookie too (Access does, for
 * its `CF_Authorization` cookie), so a script on the host's origin could
 * otherwise turn that cookie into a bearer it keeps. The route refuses, with
 * 403, anything a browser sends: `Origin` or `Referer`, any `Sec-Fetch-*`
 * header, or a cookie. Browsers send `Origin` on every POST and the
 * `Sec-Fetch-*` headers on every request, and a script can't remove either.
 * The body is ignored.
 */
export async function signInCli(ctx: SignInRouteContext): Promise<Response> {
  const refused = notConfigured(ctx);
  if (refused !== undefined) return refused;
  const method = ctx.method!;
  const sent = browserSent(ctx.req, method);
  if (sent !== undefined) {
    return json(
      {
        error:
          `refused: this request carries ${sent}, which a browser sends. This route signs in the CLI only ` +
          "(runmill login); a browser signs in at {mount}/auth/sign-in",
      },
      403
    );
  }
  const who = await signedIn(ctx, method, ctx.secret!);
  if ("response" in who) return who.response;
  const now = sessionNow();
  // However long CLI sessions otherwise last, this one ends with the token.
  const expiresAt = Math.min(now + ctx.lifetimes.cliAbsolute, who.exp);
  if (expiresAt <= now) return json({ error: "the token has expired; sign in again" }, 401);
  const secret = newCliSecret();
  const row = await sessionRow(ctx.req, who.principal, "cli", secret, expiresAt, method.issuer);
  let ids: string[];
  try {
    const close = await closeFor(ctx, who.principal);
    const created = await ctx.sessions.create([row], close === undefined ? {} : { close });
    if ("refused" in created) return json({ error: "unauthorized" }, 401);
    ids = created.ids;
    noteLogin(ctx, who.principal, "cli", ids[0]!, created.closed === true);
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  const p = who.principal;
  return json({
    principal: { id: p.id, ...(p.name === undefined ? {} : { name: p.name }), role: p.role, source: "cli-session", login: "jwt" },
    cli: { token: secret, id: ids[0], expiresAt },
  });
}

