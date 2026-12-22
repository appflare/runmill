/**
 * Who a request to the handler is, and what each route asks of it.
 *
 * `authenticate()` turns the credentials a request carries into at most one
 * principal (an identity with a role) and at most one grant (a public token:
 * a capability for one resource). `ROUTES` declares, for every route the
 * handler serves, the lowest role that passes it or the grant that does, and
 * `authorizeRoute()` is the one place the handler checks it.
 *
 * Today's credentials are the env key (`RUNMILL_API_KEY`), admin keys
 * (`rmk_`), public tokens, keyless open mode, and the browser and CLI
 * sessions a login with a key or a Cloudflare proof creates; each principal
 * they produce is an admin.
 */
import { isPublicTokenShaped, verifyPublicToken } from "./public-tokens";
import { secretsEqual } from "./secret-compare";
import {
  BROWSER_PREFIX,
  CLI_PREFIX,
  cliChecksumOk,
  KEY_PREFIX,
  LINK_PREFIX,
  SessionStoreUnavailable,
  type LoginKind,
  type ResolvedSession,
  type SessionStore,
} from "./sessions";

export type Role = "viewer" | "operator" | "admin";

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

/** Whether `role` is at least `need`. */
export function roleMeets(role: Role, need: Role): boolean {
  return RANK[role] >= RANK[need];
}

export interface Principal {
  /**
   * Stable, and namespaced by what produced it: `"env-key"`, `"key:<id>"`,
   * `"cloudflare"` or `"open"`.
   */
  id: string;
  /** What a person would be shown for this principal: a key's name, or the name a Cloudflare login declared. */
  name?: string;
  role: Role;
  /** What authenticated this request. */
  source: "env-key" | "key" | "open" | "session" | "cli-session";
  /** For a session or a CLI session: how it began. */
  login?: LoginKind;
}

/**
 * Whether a principal came from a credential the browser attaches by itself,
 * the session cookie, so a page on another site could make a request with it.
 * Open mode is ambient too, and keeps its own cross-site check.
 */
export const isCookiePrincipal = (p: Principal | undefined): boolean => p?.source === "session";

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
      principal?: Principal;
      grant?: Grant;
      /** The session or CLI session the principal came from. */
      session?: ResolvedSession;
      /** The request carried a session cookie that resolved to nothing: the response clears it. */
      clearCookie?: boolean;
    };

const REFUSED: Authentication = { refused: true };
const ENV_KEY: Principal = { id: "env-key", role: "admin", source: "env-key" };
const OPEN: Principal = { id: "open", name: "open mode", role: "admin", source: "open" };

export interface AuthenticateInput {
  req: Request;
  url: URL;
  /** The environment this deployment serves; a grant for another is refused. */
  envName: string;
  /** Whether keyless open mode applies to this request (configuration and its host). */
  open: boolean;
  apiKey: string | undefined;
  /** The secret public tokens are verified with, if there is one. */
  signingSecret: string | undefined;
  /** The environment's sessions. Without it a session is refused, as it was before sessions. */
  sessions?: SessionStore;
  /** Every value the request holds under the mount's session cookie. */
  cookie?: readonly string[];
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
 * 3. `?token=`, with no `Bearer`: a grant only, never the env key.
 * 4. The mount's session cookie. Two values under its name are no session,
 *    and nothing is looked up; one that resolves to nothing is ignored, and
 *    the response clears it.
 * 5. Nothing.
 *
 * A session that can't be checked because the sign-in hub can't be reached
 * is `unavailable` (503), never a fall-through to the next step.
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
    return REFUSED;
  }
  const token = input.url.searchParams.get("token");
  if (token !== null) return grantOf(token, input);
  const cookie = input.cookie ?? [];
  // A browser holds one `__Host-` cookie of a name per host, so two values
  // mean something put one there that Runmill didn't.
  if (cookie.length > 1) return { clearCookie: true };
  if (cookie.length === 1) {
    const found = await sessionOf(cookie[0]!, "browser", input);
    return found.refused ? { clearCookie: true } : found;
  }
  return {};
}

/** The principal an admin key is: unknown, revoked or mistyped keys are refused. */
async function keyOf(secret: string, input: AuthenticateInput): Promise<Authentication> {
  if (input.sessions === undefined) return REFUSED;
  try {
    const key = await input.sessions.resolveKey(secret);
    if (key === undefined) return REFUSED;
    return { principal: { id: `key:${key.id}`, name: key.name, role: key.role, source: "key" } };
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
    if (err instanceof SessionStoreUnavailable) return { unavailable: true };
    throw err;
  }
  if (session === undefined) return REFUSED;
  const { id, name, role, login } = session.principal;
  return {
    principal: { id, ...(name === undefined ? {} : { name }), role, source: kind === "browser" ? "session" : "cli-session", login },
    session,
  };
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

/**
 * What a route asks of a request:
 *
 * - `public`: nothing, and the request is not authenticated (the dashboard's
 *   pages and assets, which hold no data).
 * - `ticket`: a pass ticket, which the run object checks. The handler does
 *   not authenticate these requests.
 * - `login`: the route checks the credential it is given itself
 *   (`POST /api/auth/login`), so it is not authenticated beforehand.
 * - `any`: any principal or grant.
 * - a role, the lowest a principal needs, and optionally the grant scope that
 *   passes instead, built from the route's match and the request's URL.
 */
export type Requirement =
  | { public: true }
  | { ticket: true }
  | { login: true }
  | { any: true }
  | { role: Role; grant?: (m: RegExpExecArray, url: URL) => string | undefined };

export interface RouteDef {
  /** `"<METHOD> <path>"`, the name the handler's dispatch uses. */
  id: string;
  methods: readonly string[];
  /** Matched against the path below the mount. */
  path: string | RegExp;
  need: Requirement;
}

const decode = (s: string | undefined) => decodeURIComponent(s!);

/**
 * Every route the handler serves, in the order it matches them, with what
 * each needs. A role names the lowest one that passes; every principal is an
 * admin today, so the lower roles take effect only once other credentials
 * exist. Grants are checked exactly: a `run:` token passes the routes of its
 * own run only.
 */
export const ROUTES = [
  // Minting needs an explicit credential: the route refuses a session
  // cookie, and the trigger route returns one no token.
  { id: "POST /api/tokens", methods: ["POST"], path: "/api/tokens", need: { role: "operator" } },
  {
    id: "POST /api/tasks/:id/trigger",
    methods: ["POST"],
    path: /^\/api\/tasks\/([^/]+)\/trigger$/,
    // `force` and parentage need an admin; the route checks that itself.
    need: { role: "operator", grant: (m) => `trigger:${decode(m[1])}` },
  },
  {
    id: "POST /api/tasks/:id/batch-trigger",
    methods: ["POST"],
    path: /^\/api\/tasks\/([^/]+)\/batch-trigger$/,
    need: { role: "operator", grant: (m) => `trigger:${decode(m[1])}` },
  },
  {
    id: "GET /api/runs",
    methods: ["GET"],
    path: "/api/runs",
    // A tag token lists its own tag only.
    need: {
      role: "viewer",
      grant: (_m, url) => {
        const tag = url.searchParams.get("tag");
        return tag === null ? undefined : `tag:${tag}`;
      },
    },
  },
  {
    id: "GET /api/tags/:tag/stream",
    methods: ["GET"],
    path: /^\/api\/tags\/([^/]+)\/stream$/,
    need: { role: "viewer", grant: (m) => `tag:${decode(m[1])}` },
  },
  {
    id: "GET /api/runs/:id",
    methods: ["GET"],
    path: /^\/api\/runs\/([^/]+)$/,
    need: { role: "viewer", grant: (m) => `run:${decode(m[1])}` },
  },
  {
    id: "GET /api/runs/:id/stream",
    methods: ["GET"],
    path: /^\/api\/runs\/([^/]+)(\/stream)$/,
    need: { role: "viewer", grant: (m) => `run:${decode(m[1])}` },
  },
  {
    id: "GET /api/runs/:id/trace",
    methods: ["GET"],
    path: /^\/api\/runs\/([^/]+)\/trace$/,
    need: { role: "viewer", grant: (m) => `run:${decode(m[1])}` },
  },
  { id: "POST /api/runs/:id/cancel", methods: ["POST"], path: /^\/api\/runs\/([^/]+)\/cancel$/, need: { role: "operator" } },
  { id: "POST /api/runs/:id/replay", methods: ["POST"], path: /^\/api\/runs\/([^/]+)\/replay$/, need: { role: "operator" } },
  { id: "GET /api/waitpoints", methods: ["GET"], path: "/api/waitpoints", need: { role: "viewer" } },
  { id: "GET /api/waitpoints/:id", methods: ["GET"], path: /^\/api\/waitpoints\/([^/]+)$/, need: { role: "viewer" } },
  {
    id: "POST /api/waitpoints/:id/complete",
    methods: ["POST"],
    path: /^\/api\/waitpoints\/([^/]+)\/complete$/,
    need: { role: "operator", grant: (m) => `waitpoint:${decode(m[1])}` },
  },
  { id: "GET /api/batches", methods: ["GET"], path: "/api/batches", need: { role: "viewer" } },
  {
    id: "GET /api/batches/:id/outcomes",
    methods: ["GET"],
    path: /^\/api\/batches\/([^/]+)\/outcomes$/,
    need: { role: "viewer" },
  },
  { id: "POST /api/batches/:id/kick", methods: ["POST"], path: /^\/api\/batches\/([^/]+)\/kick$/, need: { role: "operator" } },
  { id: "GET /api/batches/:id", methods: ["GET"], path: /^\/api\/batches\/([^/]+)$/, need: { role: "viewer" } },
  // An action over a filter needs an admin from P2 (design §5.1); until then
  // every principal is an admin, so the route does not check it yet.
  { id: "POST /api/bulk", methods: ["POST"], path: "/api/bulk", need: { role: "operator" } },
  { id: "GET /api/bulk", methods: ["GET"], path: "/api/bulk", need: { role: "viewer" } },
  // Only a filter action waits for confirmation, so confirming one is admin.
  { id: "POST /api/bulk/:id/confirm", methods: ["POST"], path: /^\/api\/bulk\/([^/]+)\/(confirm)$/, need: { role: "admin" } },
  {
    id: "POST /api/bulk/:id/abort|kick",
    methods: ["POST"],
    path: /^\/api\/bulk\/([^/]+)\/(abort|kick)$/,
    need: { role: "operator" },
  },
  { id: "GET /api/bulk/:id", methods: ["GET"], path: /^\/api\/bulk\/([^/]+)$/, need: { role: "viewer" } },
  { id: "POST /api/alerts/test", methods: ["POST"], path: "/api/alerts/test", need: { role: "operator" } },
  { id: "GET /api/alerts/activity", methods: ["GET"], path: "/api/alerts/activity", need: { role: "viewer" } },
  { id: "GET /api/alerts/groups", methods: ["GET"], path: "/api/alerts/groups", need: { role: "viewer" } },
  {
    id: "POST /api/alerts/groups/:key/ack|snooze",
    methods: ["POST"],
    path: /^\/api\/alerts\/groups\/([^/]+)\/(ack|snooze)$/,
    need: { role: "operator" },
  },
  { id: "GET /api/alerts/channels", methods: ["GET"], path: "/api/alerts/channels", need: { role: "viewer" } },
  { id: "GET /api/tasks", methods: ["GET"], path: "/api/tasks", need: { role: "viewer" } },
  { id: "PUT /api/apps", methods: ["PUT"], path: "/api/apps", need: { role: "admin" } },
  { id: "GET /api/apps", methods: ["GET"], path: "/api/apps", need: { role: "viewer" } },
  { id: "DELETE /api/apps/:name", methods: ["DELETE"], path: /^\/api\/apps\/([^/]+)$/, need: { role: "admin" } },
  {
    id: "GET /api/connect",
    methods: ["GET"],
    path: "/api/connect",
    need: {
      role: "admin",
      grant: (_m, url) => `runner:${url.searchParams.get("app") ?? ""}`,
    },
  },
  { id: "GET /api/runs/:id/execute", methods: ["GET"], path: /^\/api\/runs\/([^/]+)\/execute$/, need: { ticket: true } },
  { id: "GET /api/runners", methods: ["GET"], path: "/api/runners", need: { role: "viewer" } },
  {
    id: "POST /api/runs/:id/passes/:n/children|batches|starts",
    methods: ["POST"],
    path: /^\/api\/runs\/([^/]+)\/passes\/(\d+)\/(children|batches|starts)$/,
    need: { ticket: true },
  },
  {
    id: "GET /api/runs/:id/passes/:n/wait/:key",
    methods: ["GET"],
    path: /^\/api\/runs\/([^/]+)\/passes\/(\d+)\/wait\/([^/]+)$/,
    need: { ticket: true },
  },
  {
    id: "GET /api/runs/:id/passes/:n/batches/:id/outcomes",
    methods: ["GET"],
    path: /^\/api\/runs\/([^/]+)\/passes\/(\d+)\/batches\/([^/]+)\/outcomes$/,
    need: { ticket: true },
  },
  { id: "GET /api/environment", methods: ["GET"], path: "/api/environment", need: { role: "viewer" } },
  { id: "GET /api/preflight", methods: ["GET"], path: "/api/preflight", need: { role: "viewer" } },
  { id: "GET /api/queues", methods: ["GET"], path: "/api/queues", need: { role: "viewer" } },
  { id: "GET /api/metrics/runs", methods: ["GET"], path: "/api/metrics/runs", need: { role: "viewer" } },
  { id: "GET /api/metrics/queues", methods: ["GET"], path: "/api/metrics/queues", need: { role: "viewer" } },
  {
    id: "POST /api/queues/:name/pause|resume",
    methods: ["POST"],
    path: /^\/api\/queues\/([^/]+)\/(pause|resume)$/,
    need: { role: "operator" },
  },
  {
    id: "POST /api/environments/:name/destroy",
    methods: ["POST"],
    path: /^\/api\/environments\/([^/]+)\/destroy$/,
    need: { role: "admin" },
  },
  {
    id: "GET /api/environments/:name/destroy",
    methods: ["GET"],
    path: /^\/api\/environments\/([^/]+)\/destroy$/,
    need: { role: "viewer" },
  },
  { id: "GET /api/schedules", methods: ["GET"], path: "/api/schedules", need: { role: "viewer" } },
  {
    id: "POST /api/schedules/:task/:id/pause|resume",
    methods: ["POST"],
    path: /^\/api\/schedules\/([^/]+)\/([^/]+)\/(pause|resume)$/,
    need: { role: "operator" },
  },
  { id: "GET /api/schedules/:task/:id", methods: ["GET"], path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/, need: { role: "viewer" } },
  {
    id: "DELETE /api/schedules/:task/:id",
    methods: ["DELETE"],
    path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/,
    need: { role: "admin" },
  },
  {
    id: "PUT|PATCH /api/schedules/:task/:id",
    methods: ["PUT", "PATCH"],
    path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/,
    need: { role: "admin" },
  },
  { id: "POST /api/schedules/:id/kick", methods: ["POST"], path: /^\/api\/schedules\/([^/]+)\/kick$/, need: { role: "operator" } },
  // Signing in. `methods` says how, to anyone; `me` says who a request is.
  { id: "GET /api/auth/methods", methods: ["GET"], path: "/api/auth/methods", need: { public: true } },
  { id: "GET /api/auth/me", methods: ["GET"], path: "/api/auth/me", need: { any: true } },
  { id: "POST /api/auth/login", methods: ["POST"], path: "/api/auth/login", need: { login: true } },
  // A session or CLI session ends itself; the route refuses anything else.
  { id: "POST /api/auth/logout", methods: ["POST"], path: "/api/auth/logout", need: { role: "viewer" } },
  // An admin lists and ends any session, anyone else their own.
  { id: "GET /api/sessions", methods: ["GET"], path: "/api/sessions", need: { role: "viewer" } },
  { id: "DELETE /api/sessions/:id", methods: ["DELETE"], path: /^\/api\/sessions\/([^/]+)$/, need: { role: "viewer" } },
  // Closing the Cloudflare-login bootstrap, and admin keys. Every key is an
  // admin until lower roles arrive.
  { id: "POST /api/auth/cloudflare/close", methods: ["POST"], path: "/api/auth/cloudflare/close", need: { role: "admin" } },
  { id: "GET /api/keys", methods: ["GET"], path: "/api/keys", need: { role: "admin" } },
  { id: "POST /api/keys", methods: ["POST"], path: "/api/keys", need: { role: "admin" } },
  { id: "DELETE /api/keys/:id", methods: ["DELETE"], path: /^\/api\/keys\/([^/]+)$/, need: { role: "admin" } },
  // The page a sign-in link opens: the dashboard reads the link from the
  // fragment, which never reaches the server.
  { id: "GET {mount}/login", methods: ["GET"], path: "/login", need: { public: true } },
  // Everything else under the mount that is a GET is the dashboard, which
  // answers 404 itself for a path it does not serve.
  { id: "GET {mount}/*", methods: ["GET"], path: /^(?:\/.*)?$/, need: { public: true } },
] as const satisfies readonly RouteDef[];

export type RouteId = (typeof ROUTES)[number]["id"];

/** The first route that matches, with its match, or `undefined`. */
export function matchRoute(
  method: string,
  rest: string
): { route: (typeof ROUTES)[number]; m: RegExpExecArray } | undefined {
  for (const route of ROUTES) {
    if (!(route.methods as readonly string[]).includes(method)) continue;
    const m = typeof route.path === "string" ? exactMatch(route.path, rest) : route.path.exec(rest);
    if (m !== null) return { route, m };
  }
  return undefined;
}

/** A fixed path's match, shaped like a regular expression's. */
function exactMatch(path: string, rest: string): RegExpExecArray | null {
  if (path !== rest) return null;
  return Object.assign([rest], { index: 0, input: rest, groups: undefined }) as RegExpExecArray;
}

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
  if ("any" in need) return auth.principal !== undefined || auth.grant !== undefined ? undefined : unauthorized();
  if (auth.principal !== undefined) {
    if (roleMeets(auth.principal.role, need.role)) return undefined;
    return Response.json({ error: "forbidden", role: auth.principal.role, need: need.role }, { status: 403 });
  }
  if (auth.grant !== undefined && scope !== undefined && auth.grant.scope === scope) return undefined;
  return unauthorized();
}

const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });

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
