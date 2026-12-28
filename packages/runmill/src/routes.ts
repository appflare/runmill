/**
 * Every route the handler serves, and what each asks of a request: the
 * lowest role that passes it, or the grant that does. The handler checks
 * requests against this table (see `authorizeRoute` in `auth.ts`), and the
 * dashboard reads the same table, through `requiredRole`, to hide what a
 * role can't do. Nothing here imports anything, so a browser bundle can
 * take it.
 */
import type { Role } from "@runmill/engine";

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

/**
 * What a route asks of a request:
 *
 * - `public`: nothing, and the request is not authenticated (the dashboard's
 *   pages and assets, which hold no data).
 * - `ticket`: a pass ticket, which the run object checks. The handler does
 *   not authenticate these requests.
 * - `login`: the route checks the credential it is given itself
 *   (`POST /api/auth/login`, and Cloudflare Access's login paths), so it is
 *   not authenticated beforehand.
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
  /**
   * The actions a call that succeeds records in the environment's audit log
   * (design §8.1). Some record only sometimes: a trigger, batch trigger or
   * waitpoint completion only for a person (never a key, the env key or a
   * public token, which are on the run alone), a token mint only from a CLI
   * session or past an hour, an app registration only when the manifest
   * changed.
   *
   * Every route but a `GET` declares this: the actions it records, or
   * `{ none }` with the reason it records none. A test walks the table and
   * fails on a write that says neither, so a new route can't miss the log
   * by being left out of it.
   */
  audit?: readonly string[] | { readonly none: string };
}

const decode = (s: string | undefined) => decodeURIComponent(s!);

/**
 * Every route the handler serves, in the order it matches them, with what
 * each needs (design §5.2). A role names the lowest one that passes. Grants
 * are checked exactly: a `run:` token passes the routes of its own run only.
 */
export const ROUTES = [
  // Minting needs an explicit credential: the route refuses a session
  // cookie, and the trigger route returns one no token.
  { id: "POST /api/tokens", methods: ["POST"], path: "/api/tokens", need: { role: "operator" }, audit: ["token.mint"] },
  {
    id: "POST /api/tasks/:id/trigger",
    methods: ["POST"],
    path: /^\/api\/tasks\/([^/]+)\/trigger$/,
    // `force` needs an admin, and parentage the grant of the parent run's
    // app; the route checks both itself.
    need: { role: "operator", grant: (m) => `trigger:${decode(m[1])}` },
    audit: ["run.trigger", "token.mint"],
  },
  {
    id: "POST /api/tasks/:id/batch-trigger",
    methods: ["POST"],
    path: /^\/api\/tasks\/([^/]+)\/batch-trigger$/,
    need: { role: "operator", grant: (m) => `trigger:${decode(m[1])}` },
    audit: ["batch.trigger"],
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
  {
    id: "POST /api/runs/:id/cancel",
    methods: ["POST"],
    path: /^\/api\/runs\/([^/]+)\/cancel$/,
    need: { role: "operator" },
    audit: ["run.cancel"],
  },
  {
    id: "POST /api/runs/:id/replay",
    methods: ["POST"],
    path: /^\/api\/runs\/([^/]+)\/replay$/,
    need: { role: "operator" },
    audit: ["run.replay"],
  },
  { id: "GET /api/waitpoints", methods: ["GET"], path: "/api/waitpoints", need: { role: "viewer" } },
  { id: "GET /api/waitpoints/:id", methods: ["GET"], path: /^\/api\/waitpoints\/([^/]+)$/, need: { role: "viewer" } },
  {
    id: "POST /api/waitpoints/:id/complete",
    methods: ["POST"],
    path: /^\/api\/waitpoints\/([^/]+)\/complete$/,
    need: { role: "operator", grant: (m) => `waitpoint:${decode(m[1])}` },
    audit: ["waitpoint.complete"],
  },
  { id: "GET /api/batches", methods: ["GET"], path: "/api/batches", need: { role: "viewer" } },
  {
    id: "GET /api/batches/:id/outcomes",
    methods: ["GET"],
    path: /^\/api\/batches\/([^/]+)\/outcomes$/,
    need: { role: "viewer" },
  },
  {
    id: "POST /api/batches/:id/kick",
    methods: ["POST"],
    path: /^\/api\/batches\/([^/]+)\/kick$/,
    need: { role: "operator" },
    audit: ["batch.kick"],
  },
  { id: "GET /api/batches/:id", methods: ["GET"], path: /^\/api\/batches\/([^/]+)$/, need: { role: "viewer" } },
  // A selection is an operator's; an action over a filter is an admin's,
  // which the route checks itself (design §5.1).
  { id: "POST /api/bulk", methods: ["POST"], path: "/api/bulk", need: { role: "operator" }, audit: ["bulk.create"] },
  { id: "GET /api/bulk", methods: ["GET"], path: "/api/bulk", need: { role: "viewer" } },
  // Only a filter action waits for confirmation, so confirming one is admin.
  {
    id: "POST /api/bulk/:id/confirm",
    methods: ["POST"],
    path: /^\/api\/bulk\/([^/]+)\/(confirm)$/,
    need: { role: "admin" },
    audit: ["bulk.confirm"],
  },
  {
    id: "POST /api/bulk/:id/abort|kick",
    methods: ["POST"],
    path: /^\/api\/bulk\/([^/]+)\/(abort|kick)$/,
    need: { role: "operator" },
    audit: ["bulk.abort", "bulk.kick"],
  },
  { id: "GET /api/bulk/:id", methods: ["GET"], path: /^\/api\/bulk\/([^/]+)$/, need: { role: "viewer" } },
  {
    id: "POST /api/alerts/test",
    methods: ["POST"],
    path: "/api/alerts/test",
    need: { role: "operator" },
    audit: ["alert.test"],
  },
  { id: "GET /api/alerts/activity", methods: ["GET"], path: "/api/alerts/activity", need: { role: "viewer" } },
  { id: "GET /api/alerts/groups", methods: ["GET"], path: "/api/alerts/groups", need: { role: "viewer" } },
  {
    id: "POST /api/alerts/groups/:key/ack|snooze",
    methods: ["POST"],
    path: /^\/api\/alerts\/groups\/([^/]+)\/(ack|snooze)$/,
    need: { role: "operator" },
    audit: ["alert.ack", "alert.snooze"],
  },
  { id: "GET /api/alerts/channels", methods: ["GET"], path: "/api/alerts/channels", need: { role: "viewer" } },
  { id: "GET /api/tasks", methods: ["GET"], path: "/api/tasks", need: { role: "viewer" } },
  // An admin, or an operator whose key is granted the manifest's app: the
  // route checks the grant itself (design §5.4).
  { id: "PUT /api/apps", methods: ["PUT"], path: "/api/apps", need: { role: "operator" }, audit: ["app.register"] },
  { id: "GET /api/apps", methods: ["GET"], path: "/api/apps", need: { role: "viewer" } },
  {
    id: "DELETE /api/apps/:name",
    methods: ["DELETE"],
    path: /^\/api\/apps\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["app.remove"],
  },
  // `runner:<app>`, or a principal granted `<app>`, which the route checks
  // itself: an operator without the grant is refused there.
  {
    id: "GET /api/connect",
    methods: ["GET"],
    path: "/api/connect",
    need: {
      role: "operator",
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
    // A pass's own calls, on its ticket: the runs it starts record it as
    // their parent, and the app's key is on the run that served them.
    audit: { none: "a pass's own calls, recorded on the runs they start (initiator: parent)" },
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
    audit: ["queue.pause", "queue.resume"],
  },
  {
    id: "POST /api/environments/:name/destroy",
    methods: ["POST"],
    path: /^\/api\/environments\/([^/]+)\/destroy$/,
    need: { role: "admin" },
    audit: ["environment.destroy"],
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
    audit: ["schedule.pause", "schedule.resume"],
  },
  { id: "GET /api/schedules/:task/:id", methods: ["GET"], path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/, need: { role: "viewer" } },
  {
    id: "DELETE /api/schedules/:task/:id",
    methods: ["DELETE"],
    path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["schedule.delete"],
  },
  {
    id: "PUT|PATCH /api/schedules/:task/:id",
    methods: ["PUT", "PATCH"],
    path: /^\/api\/schedules\/([^/]+)\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["schedule.update"],
  },
  {
    id: "POST /api/schedules/:id/kick",
    methods: ["POST"],
    path: /^\/api\/schedules\/([^/]+)\/kick$/,
    need: { role: "operator" },
    audit: ["schedule.kick"],
  },
  // The audit log. An operator reads all of it; a viewer, a single run's
  // entries (`target=run:<id>`), which the route checks itself.
  { id: "GET /api/audit", methods: ["GET"], path: "/api/audit", need: { role: "viewer" } },
  // Signing in. `methods` says how, to anyone; `me` says who a request is.
  { id: "GET /api/auth/methods", methods: ["GET"], path: "/api/auth/methods", need: { public: true } },
  { id: "GET /api/auth/me", methods: ["GET"], path: "/api/auth/me", need: { any: true } },
  {
    id: "POST /api/auth/login",
    methods: ["POST"],
    path: "/api/auth/login",
    need: { login: true },
    audit: ["session.login", "session.orphaned"],
  },
  // A session or CLI session ends itself; the route refuses anything else.
  {
    id: "POST /api/auth/logout",
    methods: ["POST"],
    path: "/api/auth/logout",
    need: { role: "viewer" },
    audit: ["session.logout"],
  },
  // An admin lists and ends any session, anyone else their own.
  { id: "GET /api/sessions", methods: ["GET"], path: "/api/sessions", need: { role: "viewer" } },
  {
    id: "DELETE /api/sessions/:id",
    methods: ["DELETE"],
    path: /^\/api\/sessions\/([^/]+)$/,
    need: { role: "viewer" },
    audit: ["session.revoke"],
  },
  // Closing the Cloudflare-login bootstrap, and keys, which only an admin
  // manages, whatever role the key it creates has.
  {
    id: "POST /api/auth/cloudflare/close",
    methods: ["POST"],
    path: "/api/auth/cloudflare/close",
    need: { role: "admin" },
    audit: ["auth.bootstrap-close"],
  },
  { id: "GET /api/keys", methods: ["GET"], path: "/api/keys", need: { role: "admin" } },
  {
    id: "POST /api/keys",
    methods: ["POST"],
    path: "/api/keys",
    need: { role: "admin" },
    audit: ["key.create", "auth.bootstrap-close"],
  },
  {
    id: "PATCH /api/keys/:id",
    methods: ["PATCH"],
    path: /^\/api\/keys\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["key.update"],
  },
  {
    id: "DELETE /api/keys/:id",
    methods: ["DELETE"],
    path: /^\/api\/keys\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["key.revoke"],
  },
  // The account's Access role table, which every instance reads: only a
  // super-admin (`*:admin` from Access groups or the table) reads or edits
  // it, which the routes check themselves, afresh, on top of admin here.
  { id: "GET /api/access/team", methods: ["GET"], path: "/api/access/team", need: { role: "admin" } },
  {
    id: "PUT /api/access/team/:entry",
    methods: ["PUT"],
    path: /^\/api\/access\/team\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["access.role-set"],
  },
  {
    id: "DELETE /api/access/team/:entry",
    methods: ["DELETE"],
    path: /^\/api\/access\/team\/([^/]+)$/,
    need: { role: "admin" },
    audit: ["access.role-remove"],
  },
  // Cloudflare Access's login paths, which an Access application covers:
  // each checks the assertion Access attaches itself, so neither is
  // authenticated beforehand. The page load signs a browser in; the CLI
  // route refuses anything a browser sends.
  {
    id: "GET {mount}/auth/access",
    methods: ["GET"],
    path: "/auth/access",
    need: { login: true },
    audit: ["session.login", "auth.bootstrap-close"],
  },
  {
    id: "POST {mount}/auth/access/cli",
    methods: ["POST"],
    path: "/auth/access/cli",
    need: { login: true },
    audit: ["session.login", "auth.bootstrap-close"],
  },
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
 * The lowest role a call of `method` on `path` (below the mount, such as
 * `/api/runs/run_x/cancel`) needs, or `undefined` for a route that no role
 * gates (the dashboard's pages, sign-in, pass routes) and a path no route
 * serves. The server checks regardless; this is for a UI to hide what the
 * signed-in role can't do. Some routes check more than this: an action over
 * a filter needs an admin, and so does `force` on a trigger.
 */
export function requiredRole(method: string, path: string): Role | undefined {
  const found = matchRoute(method.toUpperCase(), path);
  return found !== undefined && "role" in found.route.need ? found.route.need.role : undefined;
}

/** Whether `role` may call `method` on `path`, as far as the route table says. */
export function roleMayCall(role: Role, method: string, path: string): boolean {
  const need = requiredRole(method, path);
  return need === undefined || RANK[role] >= RANK[need];
}
