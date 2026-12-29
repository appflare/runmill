/**
 * Who a request to the handler is, and what each route asks of it.
 *
 * `authenticate()` turns the credentials a request carries into at most one
 * principal (an identity with a role) and at most one grant (a public token:
 * a capability for one resource). `ROUTES` declares, for every route the
 * handler serves, the lowest role that passes it or the grant that does, and
 * `authorizeRoute()` is the one place the handler checks it.
 *
 * Today's credentials are the env key (`RUNMILL_API_KEY`, unless
 * `auth.envKey` is `false`), keys (`rmk_`) with a role, app grants and an
 * optional expiry, public tokens, keyless open mode, the browser and CLI
 * sessions a login with a key, a Cloudflare proof or Cloudflare Access
 * creates, the host app's `authorize`, and tokens from an identity provider
 * (`jwt`).
 */
import { isRole, roleMeets, type Role } from "@runmill/engine";
import { isPublicTokenShaped, verifyPublicToken } from "./public-tokens";
import { tokenFrom, unverifiedIssuer, verifyJwt, type CompiledJwt } from "./jwt";
import { secretsEqual } from "./secret-compare";
import {
  BROWSER_PREFIX,
  CLI_PREFIX,
  cliChecksumOk,
  KEY_PREFIX,
  LINK_PREFIX,
  SessionStoreUnavailable,
  SignInRoleUnavailable,
  type LoginKind,
  type AuthorizeResult,
  type ResolvedSession,
  type SessionStore,
} from "./sessions";

export { roleMeets, type Role };

export interface Principal {
  /**
   * Stable, and namespaced by what produced it: `"env-key"`, `"key:<id>"`,
   * `"cloudflare"`, `"access:<sub>"`, `"authorize:<id>"`, `"jwt:<iss>#<sub>"`,
   * `"internal:<caller>"` or `"open"`.
   */
  id: string;
  /** What a person would be shown for this principal: a key's name, an email, or the name a Cloudflare login declared. */
  name?: string;
  role: Role;
  /** What authenticated this request. */
  source: "internal" | "env-key" | "key" | "open" | "session" | "cli-session" | "authorize" | "jwt";
  /** For a session or a CLI session: how it began. */
  login?: LoginKind;
  /**
   * For `authorize`: whether the app read a cookie (the default) or a header
   * the caller set. For `jwt`: `"cookie"` when the browser's cookie is what
   * carried the token (a cookie, or a header a proxy fills from one), and
   * `"header"` for a token the caller sent itself.
   */
  via?: "cookie" | "header";
  /**
   * The apps this principal may register, take passes for and read whole,
   * or `"*"` for every app: a key's grants, and every app for the env key
   * and open mode. An admin holds every grant whatever this says (see
   * {@link holdsApp}).
   */
  apps?: readonly string[] | "*";
  /** For a key, or a `jwt` token: when it expires, which caps how long a socket opened with it stays open. */
  expiresAt?: number;
}

/**
 * Whether a principal holds the grant for `app`: an admin always, and a
 * principal of at least `operator` whose grants name it. A grant on a
 * viewer counts for nothing: registering an app is the most powerful write
 * in the API.
 */
export function holdsApp(p: Principal | undefined, app: string): boolean {
  if (p === undefined || app === "") return false;
  if (roleMeets(p.role, "admin")) return true;
  if (!roleMeets(p.role, "operator")) return false;
  return p.apps === "*" || (p.apps?.includes(app) ?? false);
}

/**
 * Whether a principal came from a credential the browser attaches by itself,
 * so a page on another site could make a request with it: the session
 * cookie, an `authorize` answer that didn't say it read a header, or a `jwt`
 * token from a cookie or a header a proxy fills from one. Open mode is
 * ambient too, and keeps its own cross-site check.
 */
export const isAmbientPrincipal = (p: Principal | undefined): boolean =>
  p?.source === "session" || ((p?.source === "authorize" || p?.source === "jwt") && p.via !== "header");

/** A public token: a capability for one resource, not an identity. */
export interface Grant {
  /** `run:<id>`, `tag:<tag>`, `trigger:<taskId>`, `waitpoint:<id>` or `runner:<app>`. */
  scope: string;
  env: string;
  /** JWT NumericDate in seconds since the Unix epoch. */
  exp: number;
}

/**
 * The outcome of {@link authenticate}. `refused` is a credential that was
 * presented and not accepted, which no route lets through; a request that
 * presents nothing gets neither a principal nor a grant.
 */
export type Authentication =
  | { refused: true; clearCookie?: boolean }
  | {
      refused?: false;
      /** A session that couldn't be checked: the sign-in hub can't be reached (503). */
      unavailable?: boolean;
      /** The host app's `authorize`, or a `jwt` method's `role()`, threw or answered something that isn't an answer (500). */
      failed?: boolean;
      /** What failed, when it was a `jwt` method's `role()`. */
      failedBy?: "jwt";
      /** A `jwt` token that couldn't be checked (503): its issuer's keys couldn't be fetched, or its `role()` couldn't ask. What the answer says. */
      jwtUnavailable?: string;
      /** A valid `jwt` token whose identity has no Runmill role (403): who it is. */
      noRole?: string;
      principal?: Principal;
      grant?: Grant;
      /** The session or CLI session the principal came from. */
      session?: ResolvedSession;
      /** The request carried a session cookie that resolved to nothing: the response clears it. */
      clearCookie?: boolean;
    };

const REFUSED: Authentication = { refused: true };
const ENV_KEY: Principal = { id: "env-key", role: "admin", source: "env-key", apps: "*" };
const OPEN: Principal = { id: "open", name: "open mode", role: "admin", source: "open", apps: "*" };

export interface AuthenticateInput {
  req: Request;
  url: URL;
  /** The environment this deployment serves; a grant for another is refused. */
  envName: string;
  /** Whether keyless open mode applies to this request (configuration and its host). */
  open: boolean;
  /** The env key, when it authenticates: undefined with `auth.envKey: false`. */
  apiKey: string | undefined;
  /** The secret public tokens are verified with, if there is one. */
  signingSecret: string | undefined;
  /** The environment's sessions. Without it a session is refused, as it was before sessions. */
  sessions?: SessionStore;
  /** Every value the request holds under the mount's session cookie. */
  cookie?: readonly string[];
  /** The host app's `authorize`, bound to this request's env, when one is configured. */
  authorize?: (req: Request) => AuthorizeResult | null | Promise<AuthorizeResult | null>;
  /** The `jwt` methods, checked when they were loaded. */
  jwt?: readonly CompiledJwt[];
}

/**
 * Resolve a request's credentials, in this order:
 *
 * 1. Open mode, when it applies: an admin, and nothing the request presents
 *    is checked.
 * 2. `Authorization: Bearer <value>`, the scheme in any case. The value alone
 *    decides: a Runmill public token is a grant, the env key is an admin,
 *    and anything else is refused. `?token=` is not consulted. An
 *    `Authorization` value that is empty, repeated (two headers, which
 *    `Headers` joins with a comma), or a bare token without a scheme is
 *    refused too. Another scheme (`Basic`, which a browser sends by itself
 *    to a site behind HTTP authentication) is left alone.
 *    An admin key (`rmk_`) is the key's principal. A CLI session (`rmc_`)
 *    is the principal it signed in as. A browser
 *    session (`rms_`) or a sign-in link (`rml_`) is refused: a session is
 *    accepted only as its cookie, and a link only by `POST /api/auth/login`.
 *    A JWT whose unverified `iss` is the issuer of a `jwt` method that
 *    reads `Authorization` is verified by that method: invalid is refused,
 *    and no keys to verify it with is `jwtUnavailable` (503).
 *    A value no Runmill method recognizes goes to `authorize`, and counts
 *    only when the app answers `via: "header"`, saying it read that header.
 * 3. `?token=`, with no `Bearer`: a grant only, never the env key.
 * 4. The mount's session cookie. Two values under its name are no session,
 *    and nothing is looked up; one that resolves to nothing is ignored, and
 *    the response clears it.
 * 5. `authorize`, the host app's own answer.
 * 6. A `jwt` method that reads a cookie or another header, when the request
 *    carries a token there. One whose issuer no method reading that place
 *    names, or that doesn't verify, is refused.
 * 7. Nothing.
 *
 * A session that can't be checked because the sign-in hub can't be reached
 * is `unavailable` (503), never a fall-through to the next step; so is a
 * token whose issuer's keys can't be fetched (`jwtUnavailable`). An
 * `authorize` that throws is `failed` (500): it lets nobody in.
 */
export async function authenticate(input: AuthenticateInput): Promise<Authentication> {
  if (input.open) return { principal: OPEN };
  const header = readAuthorization(input.req.headers.get("Authorization"));
  if (header === "malformed") return REFUSED;
  if (header !== undefined) {
    // The env key is compared with everything after the scheme before the
    // one-token rule applies, so a key that holds a space or a comma (a
    // generated passphrase) keeps working as it did.
    if (input.apiKey !== undefined && (await secretsEqual(header.bearer, input.apiKey))) {
      return { principal: ENV_KEY };
    }
    if (!header.oneToken) return REFUSED;
    if (header.bearer.startsWith(KEY_PREFIX)) return keyOf(header.bearer, input);
    if (header.bearer.startsWith(CLI_PREFIX)) return sessionOf(header.bearer, "cli", input);
    if (header.bearer.startsWith(BROWSER_PREFIX) || header.bearer.startsWith(LINK_PREFIX)) return REFUSED;
    if (isPublicTokenShaped(header.bearer)) return grantOf(header.bearer, input);
    // A token from an identity provider that reads Authorization: its
    // issuer picks the method, whose keys alone verify it.
    const iss = unverifiedIssuer(header.bearer);
    const method =
      iss === undefined ? undefined : input.jwt?.find((j) => j.source.kind === "authorization" && j.issuer === iss);
    if (method !== undefined) return jwtOf(header.bearer, method);
    // Nothing of Runmill's: the host app may know it, if it says it read it.
    const app = await authorizeOf(input);
    if (app.refused) return app;
    return app.principal?.via === "header" || app.failed ? app : REFUSED;
  }
  const token = input.url.searchParams.get("token");
  if (token !== null) return grantOf(token, input);
  const cookie = input.cookie ?? [];
  // A browser holds one `__Host-` cookie of a name per host, so two values
  // mean something put one there that Runmill didn't.
  let clearCookie = cookie.length > 1;
  if (cookie.length === 1) {
    const found = await sessionOf(cookie[0]!, "browser", input);
    if (!found.refused) return found;
    clearCookie = true;
  }
  const app = await authorizeOf(input);
  if (app.refused) return app;
  const found = app.principal !== undefined || app.failed ? app : await ambientJwtOf(input);
  return clearCookie ? { ...found, clearCookie: true } : found;
}

/**
 * The principal a `jwt` method that reads a cookie or another header finds
 * there, the first place that holds a token. A token whose unverified issuer
 * no method reading that place names is refused: a value there is meant for
 * one of them.
 */
async function ambientJwtOf(input: AuthenticateInput): Promise<Authentication> {
  const methods = input.jwt?.filter((j) => j.source.kind !== "authorization") ?? [];
  const tried = new Set<string>();
  for (const method of methods) {
    const place = method.source.kind === "cookie" ? `c:${method.source.name}` : `h:${(method.source as { name: string }).name}`;
    if (tried.has(place)) continue;
    tried.add(place);
    const token = tokenFrom(input.req, method.source);
    if (token === undefined) continue;
    const iss = token === "" ? undefined : unverifiedIssuer(token);
    const chosen = methods.find(
      (j) =>
        j.issuer === iss &&
        j.source.kind === method.source.kind &&
        (j.source as { name: string }).name === (method.source as { name: string }).name
    );
    if (chosen === undefined) return REFUSED;
    return jwtOf(token, chosen);
  }
  return {};
}

/** The principal a `jwt` token is, by the method that verifies it. */
async function jwtOf(token: string, method: CompiledJwt): Promise<Authentication> {
  const verdict = await verifyJwt(token, method);
  if ("unavailable" in verdict) return { jwtUnavailable: verdict.unavailable };
  if ("failed" in verdict) return { failed: true, failedBy: "jwt" };
  if ("noRole" in verdict) return { noRole: verdict.name };
  if ("refused" in verdict) return REFUSED;
  const ambient = method.source.kind === "cookie" || method.source.ambient;
  return {
    principal: {
      id: `jwt:${method.issuer}#${verdict.id}`,
      ...(verdict.name === undefined ? {} : { name: verdict.name }),
      role: verdict.role,
      source: "jwt",
      via: ambient ? "cookie" : "header",
      expiresAt: verdict.exp,
    },
  };
}

/**
 * The principal the host app's `authorize` says the request is: nothing for
 * `null` (or no `authorize`), and `failed` for a throw or an answer that
 * isn't one, `undefined` included, which is logged and lets nobody in.
 */
async function authorizeOf(input: AuthenticateInput): Promise<Authentication> {
  if (input.authorize === undefined) return {};
  // A copy with the same method, URL and headers and no body, so the route
  // can still read its own.
  const copy = new Request(input.req.url, { method: input.req.method, headers: input.req.headers });
  let answer: AuthorizeResult | null;
  try {
    answer = await input.authorize(copy);
  } catch (err) {
    console.error("[runmill] auth.authorize threw; the request is refused", err);
    return { failed: true };
  }
  // Only `null` is "nobody the app knows"; `undefined` is a missing return,
  // refused below with any other answer that isn't one.
  if (answer === null) return {};
  if (
    answer === undefined ||
    typeof answer !== "object" ||
    typeof answer.id !== "string" ||
    answer.id === "" ||
    !isRole(answer.role) ||
    (answer.name !== undefined && typeof answer.name !== "string") ||
    (answer.via !== undefined && answer.via !== "cookie" && answer.via !== "header")
  ) {
    console.error(
      "[runmill] auth.authorize answered something that is not { id, role, name?, via? } with a role of viewer, operator or admin, or null; the request is refused"
    );
    return { failed: true };
  }
  return {
    principal: {
      id: `authorize:${answer.id}`,
      ...(answer.name === undefined ? {} : { name: answer.name }),
      role: answer.role,
      source: "authorize",
      via: answer.via ?? "cookie",
    },
  };
}


/** The principal a key is: unknown, revoked, expired or mistyped keys are refused. */
async function keyOf(secret: string, input: AuthenticateInput): Promise<Authentication> {
  if (input.sessions === undefined) return REFUSED;
  try {
    const key = await input.sessions.resolveKey(secret);
    if (key === undefined) return REFUSED;
    const apps = keyApps(key.role, key.apps);
    return {
      principal: {
        id: `key:${key.id}`,
        name: key.name,
        role: key.role,
        source: "key",
        ...(apps === undefined ? {} : { apps }),
        ...(key.expiresAt === undefined ? {} : { expiresAt: key.expiresAt }),
      },
    };
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return { unavailable: true };
    throw err;
  }
}

/** The principal a browser or CLI session signs in as. */
async function sessionOf(secret: string, kind: "browser" | "cli", input: AuthenticateInput): Promise<Authentication> {
  if (input.sessions === undefined) return REFUSED;
  if (kind === "cli" ? !cliChecksumOk(secret) : !secret.startsWith(BROWSER_PREFIX)) return REFUSED;
  let session: ResolvedSession | undefined;
  try {
    session = await input.sessions.resolve(secret, kind);
  } catch (err) {
    if (err instanceof SignInRoleUnavailable) return { jwtUnavailable: err.message };
    if (err instanceof SessionStoreUnavailable) return { unavailable: true };
    throw err;
  }
  if (session === undefined) return REFUSED;
  const { id, name, role, login } = session.principal;
  const apps = keyApps(role, session.principal.apps);
  return {
    principal: {
      id,
      ...(name === undefined ? {} : { name }),
      role,
      source: kind === "browser" ? "session" : "cli-session",
      login,
      ...(apps === undefined ? {} : { apps }),
    },
    session,
  };
}

/** The grants a key's principal holds: every app for an admin, its own for an operator, none for a viewer. */
export function keyApps(role: Role, apps: readonly string[] | "*" | undefined): readonly string[] | "*" | undefined {
  if (roleMeets(role, "admin")) return "*";
  if (!roleMeets(role, "operator")) return undefined;
  return apps;
}

async function grantOf(token: string, input: AuthenticateInput): Promise<Authentication> {
  if (input.signingSecret === undefined) return REFUSED;
  const claims = await verifyPublicToken(token, input.signingSecret);
  if (claims === undefined || claims.env !== input.envName) return REFUSED;
  return { grant: { scope: claims.scope, env: claims.env, exp: claims.exp } };
}

/** An HTTP authentication scheme, then at least one space and the rest. */
const SCHEME = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]+(\S[\s\S]*)$/;
/** A `Bearer` credential joined after another value, which is a second header. */
const JOINED_BEARER = /,[ \t]*bearer(?:[ \t]|$)/i;

/**
 * Read an `Authorization` value: `undefined` when there is none or it uses
 * a scheme other than `Bearer`, the bearer credential (everything after the
 * scheme, with whether it is exactly one token) when it is `Bearer`, and
 * `"malformed"` otherwise.
 */
export function readAuthorization(
  value: string | null
): { bearer: string; oneToken: boolean } | "malformed" | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return "malformed";
  const m = SCHEME.exec(trimmed);
  // One word with no scheme before it: a credential missing its scheme.
  if (m === null) return "malformed";
  if (m[1]!.toLowerCase() === "bearer") {
    return { bearer: m[2]!, oneToken: /^[^\s,]+$/.test(m[2]!) };
  }
  return JOINED_BEARER.test(trimmed) ? "malformed" : undefined;
}

export { matchRoute, ROUTES, type Requirement, type RouteDef, type RouteId } from "./routes";
import type { Requirement } from "./routes";

/**
 * Check a route's requirement against a request's authentication. Returns
 * the refusal to answer with, or `undefined` when the request may proceed.
 * A credential that was refused, or none where one is needed, is a 401; so
 * is a grant that doesn't cover the route. A principal below the route's
 * role gets 403 with the role it has and the one the route needs.
 *
 * The grant scope is built before anything is checked, so a malformed path
 * fails the same way for every caller.
 */
export function authorizeRoute(
  need: Requirement,
  auth: Authentication,
  m: RegExpExecArray,
  url: URL
): Response | undefined {
  if (!("role" in need) && !("any" in need)) return undefined;
  const scope = "role" in need ? need.grant?.(m, url) : undefined;
  if (auth.refused) return unauthorized();
  if (auth.unavailable) return sessionsUnavailable();
  if (auth.jwtUnavailable !== undefined) return jwtUnavailable(auth.jwtUnavailable);
  if (auth.failed) return auth.failedBy === "jwt" ? jwtRoleFailed() : authorizeFailed();
  if (auth.noRole !== undefined) return noRunmillRole(auth.noRole);
  if ("any" in need) return auth.principal !== undefined || auth.grant !== undefined ? undefined : unauthorized();
  if (auth.principal !== undefined) {
    if (roleMeets(auth.principal.role, need.role)) return undefined;
    return Response.json({ error: "forbidden", role: auth.principal.role, need: need.role }, { status: 403 });
  }
  if (auth.grant !== undefined && scope !== undefined && auth.grant.scope === scope) return undefined;
  return unauthorized();
}

const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });

/** The answer when the host app's `authorize` failed: nobody is let in, and the app's error stays in its logs. */
export const authorizeFailed = () =>
  Response.json({ error: "the host app's authorize failed; see the Worker's logs" }, { status: 500 });

/** The answer when a `jwt` method's `role()` failed: nobody is let in. */
export const jwtRoleFailed = () =>
  Response.json({ error: "auth.jwt role() failed; see the Worker's logs" }, { status: 500 });

/**
 * The answer while a token can't be checked (its issuer's keys can't be
 * fetched, or its `role()` couldn't ask): an outage, not a wrong credential,
 * and never another method's answer.
 */
export const jwtUnavailable = (error: string) => Response.json({ error }, { status: 503 });

/** The answer for an identity that signed in and has no role here. */
export const noRunmillRole = (who: string) =>
  Response.json({ error: "forbidden", why: "no-role", hint: `signed in as ${who}, who has no Runmill role` }, { status: 403 });

/** The answer while the sign-in hub can't be reached: never a cached or a lesser principal. */
export const sessionsUnavailable = () =>
  Response.json(
    { error: "sessions are unavailable: could not reach this environment's sign-in store; try again shortly" },
    { status: 503 }
  );

/**
 * The URL a browser or the CLI uses for the mount: `RUNMILL_PUBLIC_URL`
 * followed by the mount path when it is set, otherwise the request's own
 * origin and the mount path, normalized by {@link normalizeMountUrl}.
 */
export function mountPublicUrl(vars: Record<string, unknown>, requestUrl: URL, basePath: string): string {
  const configured = vars.RUNMILL_PUBLIC_URL;
  if (typeof configured !== "string" || configured.length === 0) return normalizeMountUrl(`${requestUrl.origin}${basePath}`);
  return normalizeMountUrl(`${publicOrigin(configured)}${basePath}`);
}

// One entry: a Worker has one RUNMILL_PUBLIC_URL.
let checkedPublicUrl: { value: string; origin: string } | undefined;

/**
 * `RUNMILL_PUBLIC_URL` as the parsed URL's origin and path, without a
 * trailing slash, a query or a fragment, checked once, with an error that
 * names it. A path is kept: it is a prefix a proxy in front of the Worker
 * adds, such as `https://example.com/jobs`.
 */
function publicOrigin(value: string): string {
  if (checkedPublicUrl?.value === value) return checkedPublicUrl.origin;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(
      `RUNMILL_PUBLIC_URL is ${JSON.stringify(value)}, which is not an http(s) URL; set it to the Worker's public origin, such as https://jobs.example.com`
    );
  }
  const origin = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  checkedPublicUrl = { value, origin };
  return origin;
}

/**
 * A mount URL as origin and path: the scheme and host in lower case (as
 * `URL` spells them), no default port, no query or fragment, and no
 * trailing slash. Two mount URLs are the same mount when these are equal.
 */
export function normalizeMountUrl(value: string): string {
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
