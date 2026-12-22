/**
 * The sign-in routes: how to sign in (`GET /api/auth/methods`), who a request
 * is (`GET /api/auth/me`), logging in with one explicit credential or a
 * sign-in link (`POST /api/auth/login`), logging out (`POST /api/auth/logout`)
 * and the session list (`GET /api/sessions`, `DELETE /api/sessions/:id`).
 *
 * A login takes exactly one input: an explicit credential as the `Bearer`
 * (the env key, or a CLI session), or a sign-in link in the body. A session
 * cookie on the request plays no part, except that a login that sets a cookie
 * ends the session the old one named. Links and CLI sessions are minted only
 * for an explicit credential, never for a cookie, so a script on the host's
 * origin can't turn an open tab into a credential it keeps.
 */
import type { AuthRecord, AuthRowInput } from "@runmill/engine";
import { readAuthorization, roleMeets, sessionsUnavailable, type Authentication, type Principal } from "./auth";
import { isPublicTokenShaped } from "./public-tokens";
import { secretsEqual } from "./secret-compare";
import {
  CLI_PREFIX,
  cliChecksumOk,
  cookieWouldBeDropped,
  crossSiteCookieRequest,
  crossSiteRefused,
  envKeyHash,
  hashSecret,
  LINK_PREFIX,
  newCliSecret,
  newSecret,
  BROWSER_PREFIX,
  sessionNow,
  SessionStoreUnavailable,
  setCookieHeader,
  type ResolvedSession,
  type SessionBasis,
  type SessionCookie,
  type SessionLifetimes,
  type SessionStore,
  type StoredPrincipal,
} from "./sessions";

export interface AuthRouteContext {
  req: Request;
  url: URL;
  envName: string;
  isProduction: boolean;
  openMode: boolean;
  apiKey: string | undefined;
  /** Whether a signing secret exists, so public tokens can be minted. */
  signing: boolean;
  publicMountUrl: string;
  allowedOrigins: readonly string[];
  lifetimes: SessionLifetimes;
  sessions: SessionStore;
  /** The mount's session cookie: known on a login, and on any request that carries cookies. */
  cookie: SessionCookie | undefined;
  /** Values the request holds under the session cookie. */
  cookieValues: readonly string[];
  auth: Authentication | undefined;
  /** `Set-Cookie` values for the response. */
  setCookies: string[];
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/** What `me` and a login say about a principal. */
function principalView(p: Principal): Record<string, unknown> {
  return {
    id: p.id,
    ...(p.name === undefined ? {} : { name: p.name }),
    role: p.role,
    source: p.source,
    ...(p.login === undefined ? {} : { login: p.login }),
  };
}

/** `GET /api/auth/methods`: what the sign-in screen offers. Public, and makes no hub call. */
export function authMethods(ctx: AuthRouteContext): Response {
  const methods: string[] = [];
  if (ctx.apiKey !== undefined) methods.push("key");
  return json({
    environment: ctx.envName,
    isProduction: ctx.isProduction,
    open: ctx.openMode,
    methods,
    signing: ctx.signing,
    mount: ctx.publicMountUrl,
    login: `npx runmill login --url ${ctx.publicMountUrl}`,
  });
}

/** `GET /api/auth/me`: the principal or grant this request is. */
export function authMe(ctx: AuthRouteContext): Response {
  const auth = ctx.auth;
  if (auth === undefined || auth.refused) return json({ error: "unauthorized" }, 401);
  return json({
    ...(auth.principal === undefined ? {} : { principal: principalView(auth.principal) }),
    ...(auth.session === undefined
      ? {}
      : { session: { id: auth.session.id, kind: auth.session.kind, expiresAt: auth.session.expiresAt } }),
    ...(auth.grant === undefined ? {} : { grant: { scope: auth.grant.scope, exp: auth.grant.exp } }),
  });
}

type Output = "cookie" | "link" | "cli";
const OUTPUTS: readonly Output[] = ["cookie", "link", "cli"];

/** `POST /api/auth/login`. */
export async function authLogin(ctx: AuthRouteContext): Promise<Response> {
  let body: { link?: unknown; want?: unknown; name?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  const header = readAuthorization(ctx.req.headers.get("Authorization"));
  if (header === "malformed") return json({ error: "unauthorized" }, 401);
  const link = body.link;
  if ((header !== undefined) === (link !== undefined)) {
    return json(
      { error: "send exactly one of: an API key or a CLI session as the Bearer, or { link } from runmill login" },
      400
    );
  }
  const want = body.want === undefined ? ["cookie"] : body.want;
  if (
    !Array.isArray(want) ||
    want.length === 0 ||
    want.some((w) => !OUTPUTS.includes(w as Output)) ||
    new Set(want).size !== want.length
  ) {
    return json({ error: 'want must list one or more of "cookie", "link", "cli"' }, 400);
  }
  const wants = new Set(want as Output[]);
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 200)) {
    return json({ error: "name must be a string of at most 200 characters" }, 400);
  }
  // Login CSRF: a page on another site must not sign the browser in.
  if (wants.has("cookie") && crossSiteCookieRequest(ctx.req, ctx.url, ctx.publicMountUrl, ctx.allowedOrigins)) {
    return crossSiteRefused(ctx.url, ctx.publicMountUrl, { publicOnly: true });
  }
  // A browser on plain http away from loopback drops the `Secure` cookie, so
  // a session made for it would never be used: none is made, and a link is
  // left unspent.
  if (wants.has("cookie") && cookieWouldBeDropped(ctx.req.headers.get("Origin"), ctx.cookie!)) {
    return json(
      {
        error:
          `sessions need https or localhost: a browser at ${new URL(ctx.req.headers.get("Origin")!).origin} ` +
          `drops the Secure session cookie, so no session was created. Open the dashboard over https or on localhost, ` +
          `or send the key as the Bearer on each request`,
      },
      400
    );
  }
  try {
    if (link !== undefined) return await exchangeLink(ctx, link, wants);
    return await loginWithBearer(ctx, header!.bearer, wants, body.name as string | undefined);
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
}

/** The session the request's cookie names, which a login that sets a new cookie ends. */
async function replacedSession(ctx: AuthRouteContext): Promise<string | undefined> {
  const value = ctx.cookieValues.length === 1 ? ctx.cookieValues[0]! : undefined;
  return value?.startsWith(BROWSER_PREFIX) ? hashSecret(value) : undefined;
}

async function exchangeLink(ctx: AuthRouteContext, link: unknown, wants: Set<Output>): Promise<Response> {
  if (wants.size !== 1 || !wants.has("cookie")) {
    return json({ error: "a sign-in link signs a browser in: want only \"cookie\"" }, 400);
  }
  if (typeof link !== "string" || !link.startsWith(LINK_PREFIX)) {
    return json({ error: "link must be the rml_ value from the sign-in link" }, 400);
  }
  const secret = newSecret(BROWSER_PREFIX);
  const now = sessionNow();
  const record = await ctx.sessions.exchange(
    link,
    {
      hash: await hashSecret(secret),
      expiresAt: now + ctx.lifetimes.browser,
      ...userAgent(ctx.req),
    },
    await replacedSession(ctx)
  );
  // An unknown, spent or expired link, or one minted with an env key the
  // Worker no longer has: no cookie is set, and the browser's current
  // session, if any, is left alone.
  if (record === undefined) {
    return json({ error: "this sign-in link is unknown, used or expired; run runmill login again" }, 401);
  }
  ctx.setCookies.push(setCookieHeader(ctx.cookie!, secret, record.expiresAt - now));
  let principal: StoredPrincipal;
  try {
    principal = JSON.parse(record.principal) as StoredPrincipal;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }
  return json({
    principal: principalView({ ...principal, source: "session" }),
    session: { id: record.id, kind: "browser", expiresAt: record.expiresAt },
  });
}

async function loginWithBearer(
  ctx: AuthRouteContext,
  bearer: string,
  wants: Set<Output>,
  name: string | undefined
): Promise<Response> {
  let principal: StoredPrincipal;
  let basis: SessionBasis;
  let group: string;
  let fromCli: ResolvedSession | undefined;
  if (ctx.apiKey !== undefined && (await secretsEqual(bearer, ctx.apiKey))) {
    principal = { id: "env-key", ...(name === undefined ? {} : { name }), role: "admin", login: "env-key" };
    basis = { kind: "env-key", keyHash: await envKeyHash(ctx.apiKey) };
    group = "env-key";
  } else if (bearer.startsWith(CLI_PREFIX)) {
    // A CLI session mints links and cookies but never another CLI session,
    // so its absolute expiry holds.
    if (wants.has("cli")) return json({ error: "a CLI session can't create another CLI session" }, 400);
    fromCli = cliChecksumOk(bearer) ? await ctx.sessions.resolve(bearer, "cli") : undefined;
    if (fromCli === undefined) return json({ error: "unauthorized" }, 401);
    ({ principal, basis, group } = fromCli);
  } else if (isPublicTokenShaped(bearer)) {
    return json({ error: "a public token is a capability for one resource and can't sign in" }, 400);
  } else {
    return json({ error: "unauthorized" }, 401);
  }

  const now = sessionNow();
  const ua = userAgent(ctx.req);
  const stored = JSON.stringify(principal);
  const basisJson = JSON.stringify(basis);
  const rows: AuthRowInput[] = [];
  const secrets: Partial<Record<Output, string>> = {};
  const add = async (output: Output, row: Omit<AuthRowInput, "hash" | "principal" | "group" | "basis">) => {
    const secret = output === "cli" ? newCliSecret() : newSecret(output === "link" ? LINK_PREFIX : BROWSER_PREFIX);
    secrets[output] = secret;
    rows.push({ ...row, hash: await hashSecret(secret), principal: stored, group, basis: basisJson });
  };
  // A browser session from a CLI session never outlives it.
  const cap = (ms: number) => Math.min(now + ms, fromCli?.expiresAt ?? Infinity);
  if (wants.has("cookie")) await add("cookie", { kind: "browser", expiresAt: cap(ctx.lifetimes.browser), ...ua });
  // Nor does one a link from a CLI session signs in, which the hub caps by
  // the link's `sessionUntil`.
  if (wants.has("link")) {
    await add("link", {
      kind: "link",
      expiresAt: cap(ctx.lifetimes.link),
      ...(fromCli === undefined ? {} : { sessionUntil: fromCli.expiresAt }),
    });
  }
  if (wants.has("cli")) {
    await add("cli", { kind: "cli", expiresAt: now + ctx.lifetimes.cliAbsolute, idleMs: ctx.lifetimes.cliIdle, ...ua });
  }
  const ids = await ctx.sessions.create(rows, wants.has("cookie") ? await replacedSession(ctx) : undefined);
  const idOf = (kind: AuthRowInput["kind"]) => ids[rows.findIndex((r) => r.kind === kind)]!;
  const expiryOf = (kind: AuthRowInput["kind"]) => rows.find((r) => r.kind === kind)!.expiresAt;
  const response: Record<string, unknown> = {
    principal: principalView({ ...principal, source: wants.has("cookie") ? "session" : "cli-session" }),
  };
  if (secrets.cookie !== undefined) {
    ctx.setCookies.push(setCookieHeader(ctx.cookie!, secrets.cookie, expiryOf("browser") - now));
    response.session = { id: idOf("browser"), kind: "browser", expiresAt: expiryOf("browser") };
  }
  if (secrets.link !== undefined) {
    // The fragment never reaches the server, a referrer, or a log.
    response.link = `${ctx.publicMountUrl}/login#${secrets.link}`;
    response.linkExpiresAt = expiryOf("link");
  }
  if (secrets.cli !== undefined) {
    response.cli = { token: secrets.cli, id: idOf("cli"), expiresAt: expiryOf("cli") };
  }
  return json(response);
}

function userAgent(req: Request): { userAgent?: string } {
  const ua = req.headers.get("User-Agent");
  return ua === null || ua === "" ? {} : { userAgent: ua.slice(0, 300) };
}

/** `POST /api/auth/logout`: end this session, or with `{ all: true }` every session of its principal's group. */
export async function authLogout(ctx: AuthRouteContext): Promise<Response> {
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (session === undefined) {
    return json({ error: "this request carries no session to end: sign out ends a session or a CLI session" }, 400);
  }
  let body: { all?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  if (body.all !== undefined && typeof body.all !== "boolean") return json({ error: "all must be a boolean" }, 400);
  let ended: number;
  try {
    ended = await ctx.sessions.revoke(body.all === true ? { group: session.group } : { hash: session.hash });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if (session.kind === "browser" && ctx.cookie !== undefined) ctx.setCookies.push(setCookieHeader(ctx.cookie, undefined));
  return json({ ended });
}

/** A session row as the session list shows it. */
function sessionView(r: AuthRecord, current: string | undefined): Record<string, unknown> {
  let principal: Record<string, unknown> = {};
  try {
    const p = JSON.parse(r.principal) as StoredPrincipal;
    principal = { id: p.id, ...(p.name === undefined ? {} : { name: p.name }), role: p.role, login: p.login };
  } catch {
    // A row whose principal can't be read is still listed, so it can be revoked.
  }
  return {
    id: r.id,
    kind: r.kind,
    principal,
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
    expiresAt: r.expiresAt,
    ...(r.idleUntil === undefined ? {} : { idleUntil: r.idleUntil }),
    ...(r.userAgent === undefined ? {} : { userAgent: r.userAgent }),
    current: r.id === current,
  };
}

/** `GET /api/sessions`: every session for an admin, else the caller's own. */
export async function listSessions(ctx: AuthRouteContext, principal: Principal): Promise<Response> {
  const own = roleMeets(principal.role, "admin") ? undefined : principal.id;
  const current = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session?.id : undefined;
  try {
    const rows = await ctx.sessions.list(own);
    return json({ sessions: rows.map((r) => sessionView(r, current)) });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
}

/** `DELETE /api/sessions/:id`: an admin ends any session, anyone else only their own. */
export async function deleteSession(ctx: AuthRouteContext, principal: Principal, id: string): Promise<Response> {
  const own = roleMeets(principal.role, "admin") ? undefined : principal.id;
  let ended: number;
  try {
    ended = await ctx.sessions.revoke({ id, ...(own === undefined ? {} : { principal: own }) });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if (ended === 0) return json({ error: `unknown session "${id}"` }, 404);
  const current = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (current?.id === id && current.kind === "browser" && ctx.cookie !== undefined) {
    ctx.setCookies.push(setCookieHeader(ctx.cookie, undefined));
  }
  return json({ ended });
}
