/**
 * HTTP handler for task triggers, run queries, waitpoint completion,
 * realtime subscriptions, alerts, schedules, and the embedded dashboard.
 * Mount it inside your Worker router. API routes accept `RUNMILL_API_KEY` as
 * a Bearer token or a public JWT scoped to the requested resource, a CLI
 * session from `runmill login` as a Bearer, and the dashboard's session
 * cookie. A `?token=` query parameter is read as a scoped JWT only, never as
 * the API key.
 */
import superjson from "superjson";
import {
  alertDOName,
  poolDOName,
  isBatchId,
  isBulkId,
  formatDuration,
  isFormatRefusal,
  isPayloadTooLarge,
  isMetricsRange,
  ReplayPayloadUnavailableError,
  isRunId,
  parseDuration,
  parseSince,
  retryDOCall,
  runDOName,
  scheduleDOName,
  tagDOName,
  tokenDOName,
  SOCKET_REAUTH_MS,
  BULK_MAX_SELECTION,
  EngineError,
  SCHEDULE_LIST_LIMIT_MAX,
  DEFAULT_BATCH_LIST_LIMIT,
  METRICS_RANGES,
  RUN_STATUSES,
  alertEventTask,
  effectiveDataRole,
  redactAlertActivity,
  redactAlertGroup,
  redactBatchOutcome,
  redactBulkMember,
  redactBulkRecord,
  redactRunSnapshot,
  redactTrace,
  redactBatchDetail,
  redactBatchDirectoryRow,
  redactBatchProgress,
  redactBulkDirectoryRow,
  redactIndexRow,
  redactPreflightReport,
  redactQueueInfo,
  redactAppRecord,
  redactRunnerInstance,
  redactQueuesMetrics,
  redactRunsMetrics,
  redactWaitpointRow,
  type BatchOutcomeRow,
  type BulkMemberRow,
  type BulkRecord,
  type Role,
  type RunHeader,
  type AlertActivityRow,
  type AlertGroupRow,
  type BulkFilter,
  type BulkKind,
  type LogLine,
  type MetricsRange,
  type RetiredSchedule,
  type RunId,
  type RunSnapshot,
  type RunStatus,
  actorsForGrant,
  cancelByActor,
  storedInitiatorText,
  AUDIT_LIST_MAX,
  type AuditQuery,
} from "@runmill/engine";
import {
  ENGINE_FORMAT_VERSION,
  HEADERS,
  IndexWindowTooWideError,
  MAX_QUERY_TARGETS,
  MAX_QUERY_TARGETS_LIMIT,
  MAX_LIST_LIMIT,
  MAX_TOKEN_ID_LENGTH,
  PREFLIGHT_PAGE_MAX,
  ReservedIdempotencyKeyError,
  validateRunLabels,
  isStepStart,
  type AppManifest,
  type BatchMemberSpec,
  type MemoEntry,
} from "@runmill/engine";
import {
  AppRegistrationError,
  appTaskHandle,
  checkAppUrl,
  listApps,
  listRunners,
  noticeApp,
  registerApp,
  removeApp,
  type AppIdentity,
} from "./apps";
import { configureSdk, sdkConfig } from "./config";
import { serveDashboard } from "./dashboard/serve";
import { SECURITY_HEADERS } from "./security-headers";
import { isLoopbackHost, keylessAccess, missingNamespaceMessage, resolveEnvInfo, runmillNamespace } from "./env";
import { DESTROY_CALLER, destroyEnvironment, destroyEnvironmentStatus } from "./environments";
import { allRegisteredTasks, getRegisteredTask } from "./registry";
import {
  envKeyOff,
  mintPublicToken,
  parseScopeString,
  signingSecret,
  signingSecretOrFallback,
  type PublicScope,
} from "./public-tokens";
import {
  authenticate,
  authorizeRoute,
  holdsApp,
  isAmbientPrincipal,
  matchRoute,
  mountPublicUrl,
  normalizeMountUrl,
  roleMeets,
  sessionsUnavailable,
  type Authentication,
  type Principal,
  type RouteId,
} from "./auth";
import { appOfTask, currentDataRole, roleSeesData } from "./data-roles";
import { accessCli, accessLogin } from "./access";
import { compileJwt, resolveAccess } from "./jwt";
import { AccessRoles, type RoleTableKv } from "./access-roles";
import { getTeam, setTeamEntry } from "./access-team";
import {
  actor,
  authLogin,
  authLogout,
  authMe,
  authMethods,
  closeCloudflareLogin,
  createKey,
  deleteSession,
  listKeys,
  listSessions,
  loginKvOf,
  revokeKey,
  updateKey,
  type AuthRouteContext,
} from "./auth-routes";
import {
  cookieValues,
  crossSiteCookieRequest,
  crossSiteRefused,
  resolveAuthOptions,
  sessionCookie,
  sessionNow,
  SessionStore,
  SessionStoreUnavailable,
  setCookieHeader,
  type AuthOptions,
  type Authorize,
} from "./sessions";
import { batches, batchOutcomesRaw, startBatch } from "./batches";
import { bulk, startBulk } from "./bulk";
import { metrics } from "./metrics";
import { preflight } from "./preflight";
import { queues } from "./queues";
import { runs, scheduleFilterKey } from "./runs";
import { waitpoints } from "./waitpoints";
import { allRegisteredSchedules, ScheduleHandle } from "./schedule";
import {
  ScheduleNotFoundError,
  schedules,
  type DynamicSchedule,
  type DynamicScheduleDetail,
} from "./dynamic-schedules";
import {
  EngineQueueUnknownError,
  parseTaskPayload,
  PayloadValidationError,
  routeStart,
  TaskDisabledError,
} from "./task";
import { queueNameOf } from "./queue";
import { actingAs } from "./runs";
import {
  AuditTrail,
  auditLog,
  isPerson,
  requestActor,
  resolveAudit,
  type ResolvedAudit,
} from "./audit";

export interface HandlerOptions {
  /**
   * Mount path. Defaults to `"/admin/runmill"`. Given, it is also the path a
   * token's completion URL points at; left out, that stays as it was.
   */
  basePath?: string;
  /**
   * Serve the embedded dashboard SPA at the mount path (default true). The
   * page holds no data and is served to anyone; the API behind it asks for a
   * credential, which the dashboard signs in with.
   */
  dashboard?: boolean;
  /**
   * Sign-in settings for this mount, over `createRunmill`'s, field by field:
   * `authorize`, `loginUrl` and `logoutUrl`, `jwt`, `cloudflareAccess`,
   * sessions and cross-site origins. A `jwt` configuration that breaks a rule
   * throws here.
   * `dataRole` is not one of them: each run is stamped inside the engine,
   * which reads `createRunmill`'s, so a handler's own would change nothing it
   * stamps. Nor is `envKey`, since the engine signs passes too. Passing
   * either throws.
   */
  auth?: Omit<AuthOptions, "dataRole" | "envKey" | "internal">;
}

/**
 * What the handler's optional third argument carries: the Worker's
 * `ExecutionContext` will do, and a mount that has a per-request `authorize`
 * (the Effect mount, from its `Authorizer`) passes that here, on every
 * request. One given here wins over the configured one.
 */
export interface RunmillRequestContext {
  waitUntil?(promise: Promise<unknown>): void;
  authorize?: Authorize<any>;
}

/** A public token lasting longer than this is recorded in the audit log, whoever mints it (design §8.1). */
const TOKEN_AUDIT_MS = 3_600_000;

/** Below admin, a public token lasts at most this long, from either route. */
export const PUBLIC_TOKEN_MAX_BELOW_ADMIN_MS = 24 * 3_600_000;

interface RunStub {
  getState(): Promise<RunSnapshot>;
  peekState(): Promise<RunSnapshot | undefined>;
  runHeader(): Promise<RunHeader | undefined>;
  logs(opts?: { limit?: number }): Promise<LogLine[]>;
  fetch(req: Request): Promise<Response>;
}

interface AlertHubStub {
  sendTestAlert(args: { env: string; channel: string }): Promise<{ ok: boolean; error?: string }>;
  alertActivity(args: { env: string; limit?: number }): Promise<AlertActivityRow[]>;
  listAlertGroups(args: { env: string }): Promise<AlertGroupRow[]>;
  ackAlert(args: { env: string; key: string }): Promise<{ ok: boolean; group?: AlertGroupRow }>;
  snoozeAlert(args: {
    env: string;
    key: string;
    until: number;
  }): Promise<{ ok: boolean; group?: AlertGroupRow }>;
  listRetiredSchedules(args: { env: string }): Promise<RetiredSchedule[]>;
}

const alertHub = (ns: DurableObjectNamespace, envName: string): AlertHubStub =>
  ns.get(ns.idFromName(alertDOName(envName))) as unknown as AlertHubStub;

/**
 * Longest child key the trigger route accepts. The executor's keys are a few
 * dozen characters; this only stops a request from deriving ids out of
 * arbitrary blobs.
 */
const MAX_CHILD_KEY_LENGTH = 256;

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

/**
 * The 403 for a principal below what an action needs: the role it has and
 * the one it needs, as the route table's refusal says it. `why` names a
 * `dataRole` when that is what it falls short of.
 */
const forbidden = (role: Role, need: Role, why?: "dataRole"): Response =>
  json({ error: "forbidden", role, need, ...(why === undefined ? {} : { why }) }, 403);

/** A 403 for a principal without the grant of `app`, which an admin, or a key granted it, holds. */
const forbiddenApp = (role: Role, app: string): Response =>
  json(
    {
      error: "forbidden",
      role,
      app,
      why: "app",
      hint: `this needs an admin, or a key of at least operator granted the app "${app}"`,
    },
    403
  );

/**
 * A 400 for a public token lifetime past the cap below admin, or one that
 * isn't a duration; undefined when it is fine. Admins choose any lifetime.
 */
function checkTokenLifetime(field: string, value: string | undefined, isAdmin: boolean): Response | undefined {
  if (value === undefined) return undefined;
  let ms: number;
  try {
    ms = parseDuration(value);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  if (!isAdmin && ms > PUBLIC_TOKEN_MAX_BELOW_ADMIN_MS) {
    return json({ error: `${field} is at most 24h below admin (got ${JSON.stringify(value)})` }, 400);
  }
  return undefined;
}

/**
 * Read the `range` parameter shared by the metrics routes. It is a small enum
 * rather than a free duration, so a typo is reported instead of silently
 * widening or narrowing the chart. A missing parameter takes the default.
 */
function readRange(url: URL): { range?: MetricsRange } | { error: string } {
  const raw = url.searchParams.get("range");
  if (raw === null || raw === "") return {};
  if (!isMetricsRange(raw)) {
    return { error: `range must be one of ${METRICS_RANGES.map((r) => `"${r}"`).join(", ")}` };
  }
  return { range: raw };
}

/**
 * Validate a `since` or `until` query parameter, a duration window or an
 * absolute datetime, before it reaches the SDK, so a typo answers 400 with
 * the parse error instead of surfacing as a 500.
 */
function readSince(
  url: URL,
  param: "since" | "until" = "since"
): { value?: string } | { error: string } {
  const raw = url.searchParams.get(param);
  if (raw === null || raw === "") return {};
  try {
    parseSince(raw);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return { value: raw };
}

/** Fields a bulk filter accepts, which are the runs query minus env and limit. */
const BULK_FILTER_FIELDS = [
  "since",
  "until",
  "status",
  "taskId",
  "rootOnly",
  "concurrencyKey",
  "scheduleKey",
  "batchKey",
  "drifted",
  "codeVersion",
] as const;

/**
 * Read the `filter` half of a bulk action body. An unknown field is rejected
 * rather than ignored: a caller who sends `task` where the query calls it
 * `taskId` would otherwise get an action that swept every run in the window,
 * which is the one mistake a bulk action must not make quietly.
 */
function readBulkFilter(raw: unknown): { filter: BulkFilter } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "filter must be an object" };
  }
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter(
    (key) => !(BULK_FILTER_FIELDS as readonly string[]).includes(key)
  );
  if (unknown.length > 0) {
    return {
      error: `filter has unknown fields: ${unknown.join(", ")}. Accepted: ${BULK_FILTER_FIELDS.join(", ")}`,
    };
  }
  const filter: BulkFilter = {};
  for (const key of ["since", "until"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { error: `filter.${key} must be an epoch timestamp in milliseconds` };
    }
    filter[key] = value;
  }
  if (filter.since !== undefined && filter.until !== undefined && filter.until < filter.since) {
    return { error: "filter.until must not be before filter.since" };
  }
  if (input.status !== undefined) {
    if (typeof input.status !== "string" || !RUN_STATUSES.includes(input.status as RunStatus)) {
      return { error: `filter.status must be one of ${RUN_STATUSES.join(", ")}` };
    }
    filter.status = input.status as RunStatus;
  }
  for (const key of ["taskId", "concurrencyKey", "scheduleKey", "codeVersion"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") {
      return { error: `filter.${key} must be a non-empty string` };
    }
    filter[key] = value;
  }
  if (input.rootOnly !== undefined) {
    if (typeof input.rootOnly !== "boolean") return { error: "filter.rootOnly must be a boolean" };
    filter.rootOnly = input.rootOnly;
  }
  if (input.drifted !== undefined) {
    if (typeof input.drifted !== "boolean") return { error: "filter.drifted must be a boolean" };
    filter.drifted = input.drifted;
  }
  if (input.batchKey !== undefined) {
    if (typeof input.batchKey !== "string" || !isBatchId(input.batchKey)) {
      return { error: `filter.batchKey must be a batch id (got "${String(input.batchKey)}")` };
    }
    filter.batchKey = input.batchKey;
  }
  return { filter };
}

/**
 * A schedule defined in code, as `GET /api/schedules` lists it: its
 * definition from the deployment and its state from its object.
 */
async function codeScheduleRow(
  handle: ScheduleHandle<unknown>,
  ns: DurableObjectNamespace,
  envName: string
): Promise<Record<string, unknown>> {
  const base = {
    kind: "code",
    id: handle.id,
    key: handle.id,
    taskId: handle.id,
    cron: handle.scheduleDef.cron,
    everyMs:
      handle.scheduleDef.every !== undefined ? parseDuration(handle.scheduleDef.every) : undefined,
    timezone: handle.scheduleDef.timezone,
  };
  const every = (ms: number | undefined) => (ms === undefined ? undefined : formatDuration(ms));
  try {
    const stub = ns.get(ns.idFromName(scheduleDOName(envName, handle.id))) as unknown as {
      scheduleState(): Promise<{ active: boolean; nextTick?: number; everyMs?: number }>;
    };
    const state = await stub.scheduleState();
    return {
      ...base,
      active: state.active,
      nextTick: state.nextTick,
      nextRunAt: state.nextTick,
      every: every(state.everyMs ?? base.everyMs),
      everyMs: state.everyMs ?? base.everyMs,
    };
  } catch (err) {
    // A version refusal is not "not configured yet". Reporting it as an
    // inactive schedule would hide a deployment skew behind a listing that
    // looks merely empty.
    if (isFormatRefusal(err)) throw err;
    // A schedule is inactive until this environment reconciles it.
    return { ...base, every: every(base.everyMs), active: false };
  }
}

/**
 * A code-defined schedule a reconcile retired because the code no longer
 * defines it, as `GET /api/schedules` lists it under `removed`.
 */
function retiredScheduleRow(r: RetiredSchedule): Record<string, unknown> {
  return {
    kind: "code",
    id: r.key,
    key: r.key,
    taskId: r.taskId,
    cron: r.cron,
    every: r.everyMs === undefined ? undefined : formatDuration(r.everyMs),
    everyMs: r.everyMs,
    timezone: r.timezone,
    active: false,
    removedAt: r.removedAt,
  };
}

/** Whether this isolate has logged a failed read of the removed schedules. */
let removedReadFailed = false;

/**
 * The `removed` of `GET /api/schedules`: what the alert hub remembers of
 * retired schedules, minus what the deployed code defines. Undefined when
 * the hub cannot answer, which a hub still on an older engine does on every
 * poll during a gradual deployment, so that is logged once per isolate.
 */
async function removedScheduleRows(
  ns: DurableObjectNamespace,
  envName: string,
  taskFilter: string | undefined
): Promise<Array<Record<string, unknown>> | undefined> {
  const defined = new Set(allRegisteredSchedules().map((h) => h.id));
  try {
    const retired = await alertHub(ns, envName).listRetiredSchedules({ env: envName });
    return retired
      .filter((r) => !defined.has(r.key) && (taskFilter === undefined || r.taskId === taskFilter))
      .map(retiredScheduleRow);
  } catch (err) {
    if (!removedReadFailed) {
      removedReadFailed = true;
      console.warn("[runmill] could not read the schedules removed from the code; logged once", err);
    }
    return undefined;
  }
}

/**
 * A dynamic schedule as `GET /api/schedules` lists it. `key` is the name its
 * object answers to, which is what `POST /api/schedules/:key/kick` takes.
 */
function dynamicScheduleRow(row: DynamicSchedule): Record<string, unknown> {
  return {
    kind: "dynamic",
    id: row.id,
    key: `${row.taskId}::${row.id}`,
    taskId: row.taskId,
    externalId: row.externalId,
    cron: row.cron,
    every: row.every,
    everyMs: row.everyMs,
    timezone: row.timezone,
    active: row.active,
    nextTick: row.nextRunAt?.getTime(),
    nextRunAt: row.nextRunAt?.getTime(),
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/**
 * One dynamic schedule with its payload, in both the JSON and SuperJSON
 * forms; `redacted`, without it, for a principal below its task's
 * `dataRole`. Both are built from named fields, so a field added to a
 * schedule later is shown only once it is named here.
 */
function dynamicScheduleDetail(schedule: DynamicScheduleDetail, redacted = false): Record<string, unknown> {
  if (redacted) {
    return {
      ...dynamicScheduleRow(schedule),
      tags: schedule.tags,
      concurrencyKey: schedule.concurrencyKey,
      lastScheduledAt: schedule.lastScheduledAt?.getTime(),
      ...(schedule.payloadMissing ? { payloadMissing: true } : {}),
      redacted: ["payload", "payloadSuperjson"],
    };
  }
  return {
    ...dynamicScheduleRow(schedule),
    payload: superjson.serialize(schedule.payload).json,
    payloadSuperjson: superjson.stringify(schedule.payload),
    tags: schedule.tags,
    concurrencyKey: schedule.concurrencyKey,
    lastScheduledAt: schedule.lastScheduledAt?.getTime(),
    ...(schedule.payloadMissing ? { payloadMissing: true } : {}),
  };
}

export function createRunmillHandler(opts: HandlerOptions = {}) {
  if (opts.auth !== undefined && "dataRole" in opts.auth) {
    throw new EngineError(
      "createRunmillHandler({ auth: { dataRole } }) is not supported: runs are stamped with createRunmill({ auth: { dataRole } }), " +
        "which the engine reads; set it there, or on each task"
    );
  }
  if (opts.auth !== undefined && "envKey" in opts.auth) {
    throw new EngineError(
      "createRunmillHandler({ auth: { envKey } }) is not supported: the engine signs passes too, so set it once, " +
        "with createRunmill({ auth: { envKey } })"
    );
  }
  if (opts.auth !== undefined && "internal" in opts.auth) {
    throw new EngineError(
      "createRunmillHandler({ auth: { internal } }) is not supported: calls through RunmillInternal reach no handler, " +
        "so set it with createRunmill({ auth: { internal: { role } } })"
    );
  }
  return serveRunmill(opts);
}

/**
 * The handler for calls through `RunmillInternal` (`runmill/worker`): the
 * same routes, at the mount path `createRunmillHandler` registered, with
 * `principal` as the caller. Not exported from the package: what makes a
 * call internal is which entrypoint ran, never anything in the request.
 */
export function createInternalHandler(
  basePath: string
): (req: Request, env: unknown, ctx: RunmillRequestContext | undefined, principal: Principal) => Promise<Response | undefined> {
  const serve = buildHandler({ basePath, dashboard: false });
  return (req, env, ctx, principal) => serve(req, env, ctx, principal);
}

function serveRunmill(opts: HandlerOptions) {
  const serve = buildHandler(opts);
  return (req: Request, env: unknown, ctx?: RunmillRequestContext): Promise<Response | undefined> =>
    serve(req, env, ctx, undefined);
}

/**
 * The routes, for a public mount (`internal` undefined: the request's
 * credentials decide who it is) or for `RunmillInternal` (`internal` is the
 * caller the entrypoint resolved, and the request's credentials are not
 * read).
 */
function buildHandler(opts: HandlerOptions) {
  // A jwt configuration that breaks a rule is refused now, with a message
  // that names it, rather than on the first request.
  compileJwt(opts.auth?.jwt);
  const basePath = (opts.basePath ?? "/admin/runmill").replace(/\/+$/, "");
  // Waitpoint URL builders use the registered mount path. A handler that
  // names none keeps the one another handler (or the default) registered.
  if (opts.basePath !== undefined) configureSdk({ basePath });
  // Read on the first request, after `createRunmill` has registered its own.
  let authOptions: ReturnType<typeof resolveAuthOptions> | undefined;

  // Read on the first request, as the sign-in settings are.
  let auditConfig: ResolvedAudit | undefined;

  const route = async (
    req: Request,
    env: unknown,
    setCookies: string[],
    reqCtx: RunmillRequestContext | undefined,
    audit: AuditTrail,
    internal: Principal | undefined
  ): Promise<Response | undefined> => {
    const url = new URL(req.url);
    if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      return undefined; // Let the caller handle routes outside this mount.
    }
    const vars = env as Record<string, unknown>;
    const envInfo = resolveEnvInfo(vars);
    const ns = runmillNamespace(vars);
    if (!ns) return json({ error: missingNamespaceMessage() }, 500);

    const rawKey = vars.RUNMILL_API_KEY;
    const configuredKey = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : undefined;
    // With `auth.envKey: false`, RUNMILL_API_KEY authenticates nothing and
    // signs nothing. It still counts as configured below, so turning it off
    // never turns keyless open mode on.
    const keyOff = envKeyOff();
    const apiKey = keyOff ? undefined : configuredKey;
    authOptions ??= resolveAuthOptions(opts.auth);
    // The host app's own sign-in: one the mount passes for this request (the
    // Effect mount's `Authorizer`), else the configured one. Either is a way
    // to sign in, so it ends open mode and lifts the production lock.
    const authorizeFn = reqCtx?.authorize ?? authOptions.authorize;
    // `runmill login`'s Cloudflare proof reads this namespace. Binding it is
    // a way to sign in, so it lifts the production lock and ends open mode,
    // as a key does.
    const loginKv = loginKvOf(vars);
    // Tokens from an identity provider, and Cloudflare Access (configured in
    // code or by the variables the deploy integrations set): ways to sign in
    // too, so either ends open mode and lifts the production lock. A
    // half-configured Access counts as configured, which only ever locks.
    let access = resolveAccess(authOptions.cloudflareAccess, vars);
    const accessOn = !("off" in access);
    const jwtOn = authOptions.jwt.length > 0;
    // Keyless non-production environments use open mode, on a loopback host
    // unless RUNMILL_OPEN=any-host. Production remains locked when no API
    // key is configured.
    const keyless =
      configuredKey === undefined && !keyOff && loginKv === undefined && authorizeFn === undefined && !accessOn && !jwtOn
        ? keylessAccess(vars, envInfo, url)
        : "locked";
    // A call through RunmillInternal has its principal already: open mode,
    // the production lock and the loopback rule are about HTTP callers.
    const openMode = internal === undefined && keyless === "open";
    const jwtSecret = signingSecret(vars);
    // Groups are read again at every recheck, with the identity's token,
    // which a session keeps sealed under the signing secret.
    if ("access" in access && access.access.claims !== undefined && jwtSecret === undefined) {
      access = {
        error:
          "Cloudflare Access reads roles from identity-provider groups, and a session keeps the identity's token sealed " +
          "under the signing secret to read them again: set RUNMILL_SIGNING_KEY (or RUNMILL_API_KEY)",
      };
    }
    const accessRoles =
      "access" in access
        ? new AccessRoles(access.access, {
            ...(access.access.table === undefined ? {} : { kv: vars[access.access.table] as RoleTableKv }),
            ...(jwtSecret === undefined ? {} : { secret: jwtSecret }),
          })
        : undefined;

    const rest = url.pathname.slice(basePath.length);

    // `auth.envKey: false` needs a signing secret of its own: otherwise the
    // env key, no longer a credential, would still be what signs public
    // tokens and passes (design §3.5). Refused like the production lock.
    if (keyOff && rest.startsWith("/api")) {
      const signing = vars.RUNMILL_SIGNING_KEY;
      if (typeof signing !== "string" || signing.length === 0 || signing === configuredKey) {
        return json(
          {
            error:
              "auth.envKey is false, so RUNMILL_API_KEY no longer signs anything: set RUNMILL_SIGNING_KEY " +
              "to a secret of its own, different from RUNMILL_API_KEY, for public tokens, completion URLs and the app protocol.",
          },
          500
        );
      }
    }

    // Explain a production configuration with no usable credentials. If a
    // signing key exists, scoped JWT routes still work and admin routes return
    // 401 below.
    if (
      internal === undefined &&
      configuredKey === undefined &&
      loginKv === undefined &&
      authorizeFn === undefined &&
      !accessOn &&
      !jwtOn &&
      envInfo.isProduction &&
      jwtSecret === undefined &&
      rest.startsWith("/api")
    ) {
      return json(
        {
          error:
            "RUNMILL_API_KEY is not set. The API is locked in production. " +
            "Set it with `wrangler secret put RUNMILL_API_KEY` or " +
            "`cf workers secrets update RUNMILL_API_KEY --worker <name>`. " +
            "For a local environment, name it instead with RUNMILL_ENV: in .dev.vars under Wrangler, " +
            "or with runmill/cf's `environment` option under cf, which drops variables its config does not declare. " +
            "A cf project without @cloudflare/vite-plugin runs on Wrangler's bundler, which passes the config " +
            "no mode: start it with `cf dev --mode development`. " +
            "Under Alchemy, spread runmill/alchemy's env() (runmill.env() in an Effect-native Worker) into the " +
            "Worker's env: it names the environment under alchemy dev and binds a generated key on a deploy. " +
            "Or sign people in with Cloudflare Access: `npx runmill access setup --url <mount> --admins you@example.com` " +
            "creates the Access application and prints the variables to set.",
        },
        403
      );
    }

    if (internal === undefined && keyless === "loopback-only" && jwtSecret === undefined && rest.startsWith("/api")) {
      return json(
        {
          error:
            `The "${envInfo.name}" environment has no RUNMILL_API_KEY and is open on localhost only, ` +
            `and this request came to ${url.hostname}. ` +
            "Give the Worker a key (under Alchemy, the `apiKey` option of runmill/alchemy's env()), " +
            "or set RUNMILL_OPEN=any-host for a dev server reached under another name.",
        },
        403
      );
    }

    // Open mode answers without a credential, so a browser page on another
    // site must not be able to change anything through it, nor open one of
    // its WebSockets, which have no CORS. The dashboard (same origin), the
    // CLI, apps and runners (no Origin) are unaffected.
    if (openMode && crossSiteBrowserWrite(req, url)) {
      return json(
        {
          error:
            "This keyless environment accepts changes from its own pages and from clients outside a browser only. " +
            "Give the Worker a RUNMILL_API_KEY to call it from another site.",
        },
        403
      );
    }

    // Every route declares what it needs (see `ROUTES`), and this is the one
    // place that checks it. The API key is never read from the query string:
    // URLs reach logs, referrers, and copied links. Pass routes and the
    // executor socket carry a pass ticket, which the run object checks.
    const matched = matchRoute(req.method, rest);
    // An app names itself on every call, and the registry follows it: a
    // deployment the engine has not seen has its manifest fetched before the
    // call is answered. Only a caller granted the app it names may do this
    // (an admin, or a key granted it), on any `/api` call but a token mint,
    // the pass routes included; a refused credential only means the app
    // isn't noticed.
    const identity: AppIdentity = {
      app: req.headers.get(HEADERS.app) ?? undefined,
      appUrl: req.headers.get(HEADERS.appUrl) ?? undefined,
      deploymentId: req.headers.get(HEADERS.appDeployment) ?? undefined,
      bypass: req.headers.get(HEADERS.appBypass) ?? undefined,
    };
    const notices = !!identity.appUrl && rest.startsWith("/api/") && matched?.route.id !== "POST /api/tokens";
    // The session cookie is looked for only on a request that carries a
    // cookie, so a request with a key or a token pays nothing for sessions.
    const sessions = new SessionStore(ns, envInfo.name, apiKey, {
      cloudflareLogin: envInfo.isProduction && loginKv !== undefined,
      // An Access session's identity is mapped through the current roles at
      // every recheck; with Access gone, or misconfigured, they end.
      ...(accessRoles === undefined ? {} : { access: accessRoles }),
    });
    // The sign-in routes read a key, a cookie or an Access assertion from
    // the request, and a call through RunmillInternal reads no credential:
    // they are not served there, as the dashboard isn't.
    if (internal !== undefined && matched !== undefined && "login" in matched.route.need) {
      return json({ error: "not found" }, 404);
    }
    const needsAuth = matched !== undefined && ("role" in matched.route.need || "any" in matched.route.need);
    const isLogin = matched?.route.id === "POST /api/auth/login" || matched?.route.id === "GET {mount}/auth/access";
    const wantsCookie = internal === undefined && (isLogin || ((needsAuth || notices) && req.headers.has("Cookie")));
    const publicMountUrl = wantsCookie ? mountPublicUrl(vars, url, basePath) : undefined;
    const cookie = publicMountUrl !== undefined ? await sessionCookie(url, publicMountUrl) : undefined;
    const cookieHeld = cookie === undefined ? [] : cookieValues(req, cookie.name);
    // Internal first (design §3.3): decided by the entrypoint that ran, so
    // nothing the request carries is read for it.
    const auth: Authentication | undefined =
      internal !== undefined
        ? { principal: internal }
        : needsAuth || notices
        ? await authenticate({
            req,
            url,
            envName: envInfo.name,
            open: openMode,
            apiKey,
            signingSecret: jwtSecret,
            sessions,
            cookie: cookieHeld,
            ...(authorizeFn === undefined ? {} : { authorize: (copy: Request) => authorizeFn(copy, env) }),
            jwt: authOptions.jwt,
          })
        : undefined;
    // A cookie that named no session is cleared, whatever the route answers.
    if (auth?.clearCookie && cookie !== undefined) setCookies.push(setCookieHeader(cookie, undefined));
    // What this request records goes to the environment's audit log once the
    // route has answered with success (see `answer`), as whoever it
    // authenticated as.
    auditConfig ??= resolveAudit(opts.auth?.audit);
    audit.bind({ ns, env: envInfo.name, req, actor: requestActor(auth), config: auditConfig });
    if (matched !== undefined) {
      const refusal = authorizeRoute(matched.route.need, auth ?? {}, matched.m, url);
      if (refusal) return refusal;
    }
    const principal = auth === undefined || auth.refused ? undefined : auth.principal;
    const grant = auth === undefined || auth.refused ? undefined : auth.grant;
    const isAdmin = principal !== undefined && roleMeets(principal.role, "admin");
    // A request an ambient credential authenticates (the session cookie, or
    // an `authorize` answer from a cookie) is refused when a page on another
    // site sent it: every write, and every WebSocket upgrade.
    if (
      isAmbientPrincipal(principal) &&
      crossSiteCookieRequest(req, url, publicMountUrl ?? mountPublicUrl(vars, url, basePath), authOptions.allowedOrigins)
    ) {
      return crossSiteRefused(url, publicMountUrl ?? mountPublicUrl(vars, url, basePath));
    }
    // The first admin the host app's `authorize`, or a `jwt` issuer, signs
    // in closes the Cloudflare-login bootstrap, before the request is
    // answered: the owner has a way in that isn't a KV write. After the
    // cross-site check, so a request refused there closes nothing. Once
    // closed, this isolate knows it for good and asks nothing more. (An
    // Access login closes it in the write that creates its session.)
    if (
      (principal?.source === "authorize" || principal?.source === "jwt") &&
      isAdmin &&
      envInfo.isProduction &&
      loginKv !== undefined
    ) {
      try {
        if ((await sessions.bootstrap()) === "open") {
          const closed = await sessions.closeBootstrap(actor(principal), principal.source);
          // Closed whatever the route answers next, so recorded now.
          if (closed.closed) {
            await audit.now({
              action: "auth.bootstrap-close",
              target: { kind: "auth", id: "cloudflare-login" },
              detail: { reason: principal.source, ended: closed.ended },
            });
          }
        }
      } catch (err) {
        if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
        throw err;
      }
    }
    // A URL with no app beside it would let what the URL answers name the
    // app: refused, so a manifest can only register the app the caller named
    // and was granted.
    if (notices && principal !== undefined && !identity.app) {
      return json({ error: `${HEADERS.appUrl} needs ${HEADERS.app} beside it, naming the app it serves` }, 400);
    }
    const noticed = notices && identity.app !== undefined && holdsApp(principal, identity.app);
    if (noticed) {
      try {
        const registered = await noticeApp(vars, identity);
        // The manifest changed whatever the route answers next.
        if (registered?.changed) {
          await audit.now({
            action: "app.register",
            target: { kind: "app", id: identity.app! },
            detail: { via: "headers" },
          });
        }
      } catch (err) {
        console.warn("[runmill] app registration on request failed", err);
      }
    }
    if (matched === undefined) return json({ error: "not found" }, 404);
    const routeId: RouteId = matched.route.id;
    const m = matched.m;

    // The sign-in routes.
    const authContext = (): AuthRouteContext => ({
      req,
      url,
      envName: envInfo.name,
      isProduction: envInfo.isProduction,
      openMode,
      apiKey,
      envKeyConfigured: configuredKey !== undefined,
      signing: jwtSecret !== undefined || openMode,
      publicMountUrl: publicMountUrl ?? mountPublicUrl(vars, url, basePath),
      ownMountUrl: normalizeMountUrl(`${url.origin}${basePath}`),
      loginKv,
      allowedOrigins: authOptions!.allowedOrigins,
      lifetimes: authOptions!.lifetimes,
      sessions,
      cookie,
      cookieValues: cookieHeld,
      auth,
      setCookies,
      authorize: authorizeFn !== undefined,
      jwt: jwtOn,
      access,
      audit,
      ...(authOptions!.loginUrl === undefined ? {} : { loginUrl: authOptions!.loginUrl }),
      ...(authOptions!.logoutUrl === undefined ? {} : { logoutUrl: authOptions!.logoutUrl }),
    });
    if (routeId === "GET {mount}/auth/access" || routeId === "POST {mount}/auth/access/cli") {
      const mountUrl = publicMountUrl ?? mountPublicUrl(vars, url, basePath);
      const accessContext = {
        req,
        url,
        access,
        ...(accessRoles === undefined ? {} : { roles: accessRoles }),
        publicMountUrl: mountUrl,
        lifetimes: authOptions.lifetimes,
        sessions,
        cookie: cookie ?? (await sessionCookie(url, mountUrl)),
        cookieValues: cookieHeld,
        setCookies,
        closesBootstrap: envInfo.isProduction && loginKv !== undefined,
        audit,
      };
      return routeId === "GET {mount}/auth/access" ? accessLogin(accessContext) : accessCli(accessContext);
    }
    if (routeId === "GET /api/auth/methods") return authMethods(authContext());
    if (routeId === "GET /api/auth/me") return authMe(authContext());
    if (routeId === "POST /api/auth/login") return authLogin(authContext());
    if (routeId === "POST /api/auth/logout") return authLogout(authContext());
    if (routeId === "GET /api/sessions") return listSessions(authContext(), principal!);
    if (routeId === "DELETE /api/sessions/:id") {
      return deleteSession(authContext(), principal!, decodeURIComponent(m[1]!));
    }
    if (routeId === "POST /api/auth/cloudflare/close") return closeCloudflareLogin(authContext(), principal!);
    if (routeId === "GET /api/keys") return listKeys(authContext());
    if (routeId === "POST /api/keys") return createKey(authContext(), principal!);
    if (routeId === "PATCH /api/keys/:id") return updateKey(authContext(), principal!, decodeURIComponent(m[1]!));
    if (routeId === "DELETE /api/keys/:id") return revokeKey(authContext(), principal!, decodeURIComponent(m[1]!));
    if (routeId === "GET /api/access/team" || routeId === "PUT /api/access/team/:entry" || routeId === "DELETE /api/access/team/:entry") {
      const team = { req, roles: accessRoles, auth, audit };
      if (routeId === "GET /api/access/team") return getTeam(team);
      let entry: string;
      try {
        entry = decodeURIComponent(m[1]!);
      } catch {
        return json({ error: 'the entry must be an email, or "*@domain"' }, 400);
      }
      return setTeamEntry(team, entry, routeId === "DELETE /api/access/team/:entry");
    }

    /**
     * When a live tail, or a runner's control socket, must authenticate
     * again: for a session, the earlier of its expiry and 15 minutes from
     * now, so a logout or an expired session reaches an open socket by then;
     * for a key, 15 minutes from now, so a revoked or expired key does too.
     * A token's live tail, and a socket opened with the env key or in open
     * mode, has none: neither can be revoked without a deploy, which closes
     * every socket anyway. (A runner's token has its expiry: see
     * `GET /api/connect`.)
     */
    const socketDeadline = (): Record<string, string> => {
      if (auth === undefined || auth.refused) return {};
      const reauth = sessionNow() + SOCKET_REAUTH_MS;
      if (auth.session !== undefined) return { [HEADERS.until]: String(Math.min(auth.session.expiresAt, reauth)) };
      // A key can be revoked, and the host app can drop someone, so their
      // sockets ask again too; a key that expires sooner, at its expiry.
      if (auth.principal?.source === "key" || auth.principal?.source === "authorize" || auth.principal?.source === "jwt") {
        return { [HEADERS.until]: String(Math.min(reauth, auth.principal.expiresAt ?? Infinity)) };
      }
      return {};
    };

    // Whether this request may see run data of `taskId` stamped `stamp`: an
    // admin always, a grant for the resource it names (the route checked
    // which), and a lower principal at the run's effective `dataRole`. This
    // is the role alone, for rows of several runs; an app grant reaches only
    // a run whose serving app it can name (`seesRunData`), or a task's own
    // future runs (`seesTaskData`).
    const seesData = async (taskId: string | undefined, stamp?: Role): Promise<boolean> => {
      if (isAdmin) return true;
      if (principal === undefined) return grant !== undefined;
      return roleSeesData(vars, envInfo.name, principal.role, taskId, stamp);
    };
    // Whether the principal holds the grant of the app that serves `taskId` now.
    const grantedTask = async (taskId: string): Promise<boolean> => {
      const app = await appOfTask(vars, envInfo.name, taskId);
      return app !== undefined && holdsApp(principal, app);
    };
    // The app a run belongs to, for a grant: the one that served it (from
    // its header), the one serving its task now for a run no pass has
    // reached, and none for a run no app ever served.
    const appOfRun = async (header: RunHeader): Promise<string | undefined> =>
      typeof header.servedBy === "string"
        ? header.servedBy
        : header.servedBy === null
          ? appOfTask(vars, envInfo.name, header.taskId)
          : undefined;
    const runHeaderOf = (runId: RunId): Promise<RunHeader | undefined> =>
      (ns.get(ns.idFromName(runDOName(envInfo.name, runId))) as unknown as RunStub).runHeader();
    // Whether the principal holds the grant of the app the run belongs to:
    // an app reads its own runs' outputs, and only those, whatever app
    // serves the task id now.
    const grantedRun = async (runId: RunId, header?: RunHeader): Promise<boolean> => {
      if (principal?.apps === undefined) return false;
      const h = header ?? (await runHeaderOf(runId));
      if (h === undefined) return false;
      const app = await appOfRun(h);
      return app !== undefined && holdsApp(principal, app);
    };
    // A run's data: the role, or the grant of the app the run belongs to.
    const seesRunData = async (runId: RunId, taskId: string, stamp?: Role, header?: RunHeader): Promise<boolean> =>
      (await seesData(taskId, stamp)) || (await grantedRun(runId, header));
    // What a task's next runs carry (a trigger's token, a dynamic
    // schedule's payload): the role, or the grant of the app serving it now.
    const seesTaskData = async (taskId: string): Promise<boolean> =>
      (await seesData(taskId)) || (principal?.apps !== undefined && (await grantedTask(taskId)));

    // Below admin, shapes that carry no run data still go through their
    // allowlists, so a field added to one later stays out until it is named.
    const shaped = <T>(value: T, project: (v: Record<string, unknown>) => Record<string, unknown>): unknown =>
      isAdmin ? value : project(value as unknown as Record<string, unknown>);
    const shapedRows = <T>(rows: T[], project: (v: Record<string, unknown>) => Record<string, unknown>): unknown[] =>
      isAdmin ? rows : rows.map((row) => project(row as unknown as Record<string, unknown>));

    // Why a principal below admin may not mint `scope`, or nothing when it
    // may. `run:` and `trigger:` read run data whole, so they need the
    // effective `dataRole`, which the grant of the task's app meets too; a
    // run with no object yet, or a task nobody serves, is a 404.
    // `runner:<app>` needs that app's grant. `tag:` and `waitpoint:` need
    // only the route's `operator`.
    const mintRefusal = async (scope: PublicScope, who: Principal): Promise<Response | undefined> => {
      if ("runner" in scope) return holdsApp(who, scope.runner) ? undefined : forbiddenApp(who.role, scope.runner);
      if ("run" in scope) {
        if (!isRunId(scope.run)) return json({ error: "run not found" }, 404);
        const stub = ns.get(ns.idFromName(runDOName(envInfo.name, scope.run))) as unknown as RunStub;
        const header = await stub.runHeader();
        if (header === undefined) return json({ error: "run not found" }, 404);
        const need = effectiveDataRole(header.dataRole, await currentDataRole(vars, envInfo.name, header.taskId));
        if (roleMeets(who.role, need) || (await grantedRun(scope.run, header))) return undefined;
        return forbidden(who.role, need, "dataRole");
      }
      if ("trigger" in scope) {
        const need = await currentDataRole(vars, envInfo.name, scope.trigger);
        if (need === undefined) return json({ error: `unknown task "${scope.trigger}"` }, 404);
        if (roleMeets(who.role, need) || (await grantedTask(scope.trigger))) return undefined;
        return forbidden(who.role, need, "dataRole");
      }
      return undefined;
    };

    /**
     * The entry for a public token mint. A person's names the scope whole.
     * A machine's (a key, the env key) names only its kind, and the task,
     * app or tag it is for, and folds into the same actor's entry from this
     * hour: a backend that mints a token per user session writes one entry
     * an hour per scope, not one per token, and never the run or waitpoint id
     * the scope names.
     */
    const mintNote = (scope: PublicScope, text: string, detail: Record<string, string | number>) => {
      if (isPerson(audit.actor)) return { action: "token.mint", target: { kind: "token", id: text }, detail };
      const kind = text.slice(0, text.indexOf(":"));
      // A tag token reads many runs, so which tag matters, and a tag names
      // no single run; a run's or a waitpoint's id is per action, and goes.
      const id =
        "trigger" in scope
          ? `trigger:${scope.trigger}`
          : "runner" in scope
            ? `runner:${scope.runner}`
            : "tag" in scope
              ? `tag:${scope.tag}`
              : `${kind}:`;
      return { action: "token.mint", target: { kind: "token", id }, detail: { ...detail, scope: kind }, fold: true as const };
    };

    // An alert group as this request may see it: whole, or without the
    // error message of its last event, judged by that event's task (an event
    // with no task is redacted below admin).
    const alertGroupView = async (group: AlertGroupRow): Promise<AlertGroupRow> =>
      isAdmin || (await seesData(alertEventTask(group.lastEvent))) ? group : redactAlertGroup(group);

    // POST /api/tokens mints a scoped JWT for a browser. WebSocket clients
    // need a credential in the query string, and only a scoped token belongs
    // there.
    if (routeId === "POST /api/tokens") {
      // A token outlives the tab that asked for it, so an ambient credential
      // (the session cookie, or a host app's cookie through `authorize`),
      // which a script on the host's origin can ride, may not mint one.
      if (isAmbientPrincipal(principal)) {
        return json(
          { error: "a browser session cannot mint public tokens; call this route with an API key" },
          403
        );
      }
      let body: { scope?: unknown; expiresIn?: unknown };
      try {
        body = JSON.parse(await req.text());
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      const scope = typeof body.scope === "string" ? parseScopeString(body.scope) : undefined;
      if (!scope) {
        return json(
          {
            error:
              'scope must be one of "run:<id>", "tag:<tag>", "trigger:<taskId>", "waitpoint:<id>", "runner:<app>"',
          },
          400
        );
      }
      const expiresIn = body.expiresIn;
      if (expiresIn !== undefined && typeof expiresIn !== "string") {
        return json({ error: "expiresIn must be a duration string" }, 400);
      }
      const capped = checkTokenLifetime("expiresIn", expiresIn, isAdmin);
      if (capped !== undefined) return capped;
      // Below admin, a token may read only what its minter may: a run or a
      // task the environment knows, at its effective `dataRole`.
      if (!isAdmin) {
        const refusal = await mintRefusal(scope, principal!);
        if (refusal !== undefined) return refusal;
      }
      // Only open mode signs with the shared placeholder secret. Anywhere
      // else a token signed with it would be no secret at all.
      const secret = openMode ? signingSecretOrFallback(vars) : jwtSecret;
      if (secret === undefined) {
        return json(
          { error: "Set RUNMILL_SIGNING_KEY or RUNMILL_API_KEY: public tokens are signed with one of them." },
          500
        );
      }
      const token = await mintPublicToken(scope, { secret, env: envInfo.name, expiresIn });
      // A token a CLI session mints, or one lasting over an hour, whoever
      // mints it (design §8.1). Never the token itself.
      const lifetimeMs = parseDuration(expiresIn ?? "15m");
      if (principal?.source === "cli-session" || lifetimeMs > TOKEN_AUDIT_MS) {
        audit.note(mintNote(scope, body.scope as string, { expiresInMs: lifetimeMs, route: "tokens" }));
      }
      return json({ token });
    }

    // A task the Worker registers, or one an app serves.
    const findTask = async (taskId: string) =>
      getRegisteredTask(taskId) ?? (await appTaskHandle(vars, taskId, noticed ? identity : {}));

    // POST /api/tasks/:id/trigger
    if (routeId === "POST /api/tasks/:id/trigger") {
      const taskId = decodeURIComponent(m[1]!);
      const task = await findTask(taskId);
      if (!task) return json({ error: `unknown task "${m[1]}"` }, 404);
      // Return 400 for malformed JSON instead of treating it as an empty payload.
      let body: {
        payload?: unknown;
        /** SuperJSON payload sent by `runmill/client`. */
        payloadSuperjson?: string;
        idempotencyKey?: string;
        delay?: string;
        tags?: string[];
        concurrencyKey?: string;
        queue?: string;
        publicTokenExpiresIn?: string;
        force?: boolean;
        /**
         * Parentage, sent by a task body running in an app: an admin's, or
         * a key's granted the app that serves the parent run's task.
         */
        parentRunId?: string;
        rootRunId?: string;
        /**
         * The call's key inside `parentRunId`, which the child's run id is
         * derived from, so an app pass that triggers again after a lost reply
         * reaches the same run. Only with `parentRunId`.
         */
        childKey?: string;
      };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      // `force` overrides the task's `enabled` predicate, an operator's
      // decision, so it needs the API key. A scoped token asking for it is
      // refused rather than quietly downgraded: the caller learns why the
      // run did not start the way it asked.
      if (body.force !== undefined && typeof body.force !== "boolean") {
        return json({ error: "`force` must be true or false" }, 400);
      }
      if (body.force === true && !isAdmin) {
        return json(
          { error: "force requires an admin; a trigger token or a lower role cannot override `enabled`" },
          403
        );
      }
      if (body.publicTokenExpiresIn !== undefined && typeof body.publicTokenExpiresIn !== "string") {
        return json({ error: "publicTokenExpiresIn must be a duration string" }, 400);
      }
      // Checked before anything starts, so a refused lifetime starts no run.
      const capped = checkTokenLifetime("publicTokenExpiresIn", body.publicTokenExpiresIn, isAdmin);
      if (capped !== undefined) return capped;
      // A tag, concurrency key or idempotency key the engine would refuse is
      // the caller's to fix: say so with the engine's own words, before the
      // queue object refuses it with an error this side cannot tell apart.
      try {
        validateRunLabels(body.tags, body.concurrencyKey, body.idempotencyKey);
      } catch (err) {
        if (err instanceof EngineError) return json({ error: err.message }, 400);
        throw err;
      }
      const payload =
        body.payloadSuperjson !== undefined ? superjson.parse(body.payloadSuperjson) : body.payload;
      // Parentage attaches the new run to another, so below admin it needs
      // the grant of the app that serves the parent run's task: one app's key
      // can't attach runs to another app's (design §5.4). A grant (a public
      // token) never passes parentage, as before.
      const parents = principal !== undefined && isRunId(body.parentRunId ?? "");
      // Below admin, the root is the parent's own, never the caller's word.
      let parentRoot: RunId | undefined;
      if (parents && !isAdmin) {
        const header = await runHeaderOf(body.parentRunId as RunId);
        // Judged by the app the parent run belongs to, as its data is.
        const parentApp = header === undefined ? undefined : await appOfRun(header);
        parentRoot = header?.rootRunId ?? (body.parentRunId as RunId);
        if (parentApp === undefined || !holdsApp(principal, parentApp)) {
          return json(
            {
              error: "forbidden",
              role: principal!.role,
              why: "app",
              hint:
                parentApp === undefined
                  ? "parentRunId names a run no app of this key's serves; only an admin attaches runs to it"
                  : `parentRunId names a run of app "${parentApp}", which this key isn't granted`,
            },
            403
          );
        }
      }
      const parentRunId = parents ? body.parentRunId : undefined;
      const childKey =
        parentRunId !== undefined &&
        typeof body.childKey === "string" &&
        body.childKey.length > 0 &&
        body.childKey.length <= MAX_CHILD_KEY_LENGTH
          ? body.childKey
          : undefined;
      try {
        const rootRunId =
          parentRunId === undefined
            ? undefined
            : !isAdmin
              ? parentRoot
              : isRunId(body.rootRunId ?? "")
                ? body.rootRunId
                : undefined;
        const child =
          parentRunId !== undefined && childKey !== undefined
            ? { parentRunId, rootRunId, key: childKey }
            : undefined;
        // The trigger's `token` reads the new run whole, so it goes only to
        // a caller who may read it, and is minted only when it will be
        // returned and there is a secret to sign it with: a trigger never
        // fails for the lack of one. An ambient credential gets none (see
        // POST /api/tokens). An admin's is minted as the run starts.
        const signs = jwtSecret !== undefined || openMode;
        const ambient = isAmbientPrincipal(principal);
        // Who started it, which the run keeps as its `initiator` on writes it
        // makes anyway (design §8.2).
        const initiator = audit.actor === undefined ? undefined : storedInitiatorText({ by: audit.actor });
        const run = await task[routeStart](
          payload,
          {
            env: vars,
            idempotencyKey: body.idempotencyKey,
            delay: body.delay,
            tags: body.tags,
            concurrencyKey: body.concurrencyKey,
            queue: body.queue,
            publicTokenExpiresIn: body.publicTokenExpiresIn,
            force: isAdmin && body.force === true,
            parentRunId,
            rootRunId,
          },
          child,
          { mint: isAdmin && !ambient && signs, ...(initiator === undefined ? {} : { initiator }) }
        );
        let followToken: string | undefined;
        if (isAdmin) {
          followToken = ambient || !signs ? undefined : run.publicAccessToken;
        } else if (!ambient && !run.deduplicated && jwtSecret !== undefined) {
          // A deduplicated trigger started nothing: the run it names may be
          // another caller's, whose idempotency key this one matched, so
          // nobody below admin gets a token for it. A trigger token is
          // exchanged for a run token with its own expiry; a lower role gets
          // one only at the task's `dataRole`.
          if (principal === undefined && grant !== undefined) {
            followToken = await mintPublicToken(
              { run: run.runId },
              { secret: jwtSecret, env: envInfo.name, expiresAt: grant.exp }
            );
          } else if (principal !== undefined && (await seesTaskData(task.id))) {
            followToken = await mintPublicToken(
              { run: run.runId },
              { secret: jwtSecret, env: envInfo.name, expiresIn: body.publicTokenExpiresIn }
            );
          }
        }
        // People's triggers go to the log too; a machine's, which can come
        // thousands a second, are on the run only.
        if (isPerson(audit.actor)) {
          audit.note({
            action: "run.trigger",
            target: { kind: "run", id: run.runId },
            detail: { task: task.id, ...(run.deduplicated ? { deduplicated: true } : {}) },
          });
        }
        // A trigger token's follow token adds no authority and ends with
        // the grant, so a grant's trigger records no mint: a public trigger
        // path makes no call to the log.
        if (followToken !== undefined && principal !== undefined) {
          const lifetimeMs = parseDuration(body.publicTokenExpiresIn ?? "15m");
          if (principal.source === "cli-session" || lifetimeMs > TOKEN_AUDIT_MS) {
            audit.note(mintNote({ run: run.runId }, `run:${run.runId}`, { expiresInMs: lifetimeMs, route: "trigger" }));
          }
        }
        return json({ runId: run.runId, deduplicated: run.deduplicated, token: followToken });
      } catch (err) {
        if (err instanceof TaskDisabledError) return json({ error: err.message }, 403);
        if (err instanceof PayloadValidationError) {
          return json({ error: err.message, issues: err.issues }, 400);
        }
        // `code` lets the SDK's HTTP client throw the same typed error.
        if (err instanceof EngineQueueUnknownError) return json({ error: err.message, code: "queue_unknown" }, 400);
        if (err instanceof ReservedIdempotencyKeyError) return json({ error: err.message }, 400);
        if (isPayloadTooLarge(err)) return json({ error: (err as Error).message }, 413);
        throw err;
      }
    }

    // POST /api/tasks/:id/batch-trigger starts one batch of the same task with
    // many payloads. Every payload runs the task's schema, and a single bad
    // one rejects the whole call with its position, because a batch that
    // silently dropped members would be worse than one that never started.
    if (routeId === "POST /api/tasks/:id/batch-trigger") {
      const taskId = decodeURIComponent(m[1]!);
      const task = await findTask(taskId);
      if (!task) return json({ error: `unknown task "${taskId}"` }, 404);
      // A disabled task refuses a batch for the same reason it refuses a single
      // trigger, and refuses it before any member reaches the batch object.
      if (task.def.enabled && !task.def.enabled(envInfo)) {
        return json(
          {
            error: `task "${taskId}" is disabled in environment "${envInfo.name}"`,
          },
          403
        );
      }
      let body: { payloads?: unknown; payloadsSuperjson?: string };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      const payloads =
        body.payloadsSuperjson !== undefined
          ? superjson.parse(body.payloadsSuperjson)
          : body.payloads;
      if (!Array.isArray(payloads)) {
        return json({ error: "body needs a payloads array" }, 400);
      }
      const schema = task.def.schema;
      const parsed: unknown[] = [];
      const issues: Array<{ index: number; issues: readonly unknown[] }> = [];
      for (let i = 0; i < payloads.length; i++) {
        if (!schema) {
          parsed.push(payloads[i]);
          continue;
        }
        try {
          parsed.push(await parseTaskPayload(schema, payloads[i], taskId));
        } catch (err) {
          if (err instanceof PayloadValidationError) issues.push({ index: i, issues: err.issues });
          else throw err;
        }
      }
      if (issues.length > 0) {
        return json(
          {
            error: `invalid payloads for task "${taskId}" at ${issues
              .map((issue) => issue.index)
              .join(", ")}`,
            issues,
          },
          400
        );
      }
      try {
        // Each member's run keeps who started the batch, on its member row.
        const initiator = audit.actor === undefined ? undefined : storedInitiatorText({ by: audit.actor });
        const started = await startBatch(
          parsed.map((payload) => ({
            taskId,
            payload: superjson.stringify(payload),
            ...(initiator === undefined ? {} : { options: { initiator } }),
          })),
          { env: vars }
        );
        if (isPerson(audit.actor)) {
          audit.note({
            action: "batch.trigger",
            target: { kind: "batch", id: started.batchId },
            detail: { task: taskId, total: started.total },
          });
        }
        return json(started);
      } catch (err) {
        if (err instanceof TaskDisabledError) return json({ error: err.message }, 403);
        throw err;
      }
    }

    // GET /api/runs?task=&status=&since=&until=&tag=&root=1&ckey=&schedule=&batch=&drifted=1&codeVersion=&limit=&after=
    //
    // `limit` is 100 by default and at most 1,000. Any window is accepted;
    // one request reads at most the read budget of index objects. `next` is
    // the cursor to pass back as `after` for the rows after this page: the
    // last row's `<listedAt>:<runId>` on a full page, or `<listedAt>`
    // alone, a bucket boundary, on a page the budget cut short. Runs are
    // listed newest listed first (`IndexRow.listedAt`, when each first
    // entered the listing), and `since`/`until` bound that time. A cursor in
    // any other form is refused.
    if (routeId === "GET /api/runs") {
      // `root=1` is a flag: any other value leaves parentage unfiltered.
      const rootOnly = url.searchParams.get("root") === "1" ? true : undefined;
      // `drifted` is a flag the same way. It reads `1` from the dashboard and
      // `true` from the typed client, which sends booleans as text.
      const driftedParam = url.searchParams.get("drifted");
      const drifted = driftedParam === "1" || driftedParam === "true" ? true : undefined;
      // A malformed batch id is rejected rather than passed down as a key
      // nothing can match, which would read as "this batch is empty".
      const batchParam = url.searchParams.get("batch") ?? undefined;
      if (batchParam !== undefined && !isBatchId(batchParam)) {
        return json({ error: `malformed batch id "${batchParam}"` }, 400);
      }
      const sinceRead = readSince(url);
      if ("error" in sinceRead) return json({ error: sinceRead.error }, 400);
      const untilRead = readSince(url, "until");
      if ("error" in untilRead) return json({ error: untilRead.error }, 400);
      const limitParam = url.searchParams.get("limit");
      const limit = limitParam === null ? 100 : Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        return json(
          { error: `limit must be a whole number from 1 to ${MAX_LIST_LIMIT}; page with after` },
          400
        );
      }
      const afterParam = url.searchParams.get("after");
      let after: { listedAt: number; runId?: RunId } | undefined;
      if (afterParam !== null) {
        const m = /^(\d+)(?::(.*))?$/.exec(afterParam);
        if (m === null || (m[2] !== undefined && !isRunId(m[2]))) {
          return json(
            {
              error:
                `malformed cursor "${afterParam}": pass a page's next as it came, ` +
                `<listedAt>:<runId> or <listedAt>, or list again without after`,
            },
            400
          );
        }
        after = { listedAt: Number(m[1]) };
        if (m[2] !== undefined) after.runId = m[2] as RunId;
      }
      // `schedule` is a schedule's key; `scheduleTask` with `scheduleId`
      // names a dynamic schedule. A filter that can match nothing is a 400.
      const scheduleTask = url.searchParams.get("scheduleTask") ?? undefined;
      const scheduleId = url.searchParams.get("scheduleId") ?? undefined;
      if ((scheduleTask === undefined) !== (scheduleId === undefined)) {
        return json({ error: "scheduleTask and scheduleId go together" }, 400);
      }
      const scheduleFilter = {
        task: url.searchParams.get("task") ?? undefined,
        scheduleKey: url.searchParams.get("schedule") ?? undefined,
        schedule:
          scheduleTask === undefined ? undefined : { task: scheduleTask, id: scheduleId! },
      };
      try {
        scheduleFilterKey(scheduleFilter);
      } catch (err) {
        return json({ error: (err as Error).message }, 400);
      }
      const page = await runs.list({
        env: vars,
        ...scheduleFilter,
        status: (url.searchParams.get("status") as RunStatus | null) ?? undefined,
        since: sinceRead.value ?? "24h",
        until: untilRead.value,
        tag: url.searchParams.get("tag") ?? undefined,
        rootOnly,
        concurrencyKey: url.searchParams.get("ckey") ?? undefined,
        batchKey: batchParam,
        drifted,
        codeVersion: url.searchParams.get("codeVersion") ?? undefined,
        limit,
        after,
      });
      const next = page.next;
      const listed = shapedRows(page.runs, redactIndexRow);
      return json(
        next === undefined
          ? { runs: listed }
          : { runs: listed, next: next.runId === undefined ? `${next.listedAt}` : `${next.listedAt}:${next.runId}` }
      );
    }

    // GET /api/tags/:tag/stream returns a live run list over WebSocket.
    if (routeId === "GET /api/tags/:tag/stream") {
      const tag = decodeURIComponent(m[1]!);
      const stub = ns.get(ns.idFromName(tagDOName(envInfo.name, tag))) as unknown as RunStub;
      // Put tag identity on the upgrade URL so clients may subscribe before
      // any run has used the tag.
      return stub.fetch(forwardedUpgrade(req, { env: envInfo.name, tag }, socketDeadline()));
    }

    // GET /api/runs/:id[?logs=1] and GET /api/runs/:id/stream
    if (routeId === "GET /api/runs/:id" || routeId === "GET /api/runs/:id/stream") {
      const runId = decodeURIComponent(m[1]!);
      if (!isRunId(runId)) return json({ error: "run not found" }, 404);
      const stub = ns.get(
        ns.idFromName(runDOName(envInfo.name, runId))
      ) as unknown as RunStub;
      if (m[2]) {
        // Forward the WebSocket upgrade, with the view the run object sends
        // it: whole for an admin or the run's token, which need no call, and
        // otherwise as the run's effective `dataRole` allows, read with a
        // light call. A run with no object yet refuses the upgrade anyway.
        // A token's socket gets the run whole but its actors by source only
        // (see `actorsForGrant`).
        let view = isAdmin ? "full" : principal === undefined ? "grant" : "redacted";
        if (view === "redacted") {
          const header = await stub.runHeader();
          if (header !== undefined && (await seesRunData(runId, header.taskId, header.dataRole, header))) view = "full";
        }
        return stub.fetch(forwardedUpgrade(req, {}, { ...socketDeadline(), [HEADERS.view]: view }));
      }
      try {
        // peekState, not getState: a run polled before it starts (delayed or
        // queued) has no object yet, and getState's throw would be logged as
        // an unhandled rejection in the engine Worker on every poll.
        const run = await stub.peekState();
        if (run === undefined) return json({ error: "run not found" }, 404);
        const wantsLogs = url.searchParams.get("logs") === "1";
        // The stamp rides on the read, so judging it costs no call of its own.
        if (!(await seesRunData(runId, run.taskId, run.dataRole))) {
          const redacted = redactRunSnapshot(run);
          if (!wantsLogs) return json({ run: redacted });
          const lines = await stub.logs();
          return json({ run: { ...redacted, redacted: [...redacted.redacted, "logs"] }, logCount: lines.length });
        }
        const logs = wantsLogs ? await stub.logs() : undefined;
        // A token's holder reads the run whole, but not who is behind it.
        return json({ run: principal === undefined ? actorsForGrant(run) : run, logs });
      } catch (err) {
        // A run object that refuses its own storage is not a missing run. It is
        // there, an older deployment just cannot read it, and reporting 404
        // here would present that skew as data loss.
        if (isFormatRefusal(err)) throw err;
        return json({ error: "run not found" }, 404);
      }
    }

    // GET /api/runs/:id/trace[?logs=<n>] returns the waterfall view: lifecycle
    // stamps, a flat span list, log lines, and child runs. A `run:<id>` token
    // reads its own run's trace, matching GET /api/runs/:id.
    if (routeId === "GET /api/runs/:id/trace") {
      const runId = decodeURIComponent(m[1]!);
      if (!isRunId(runId)) return json({ error: `malformed run id "${runId}"` }, 400);
      // A missing or unparsable limit falls back to the engine's own cap.
      const limit = Number(url.searchParams.get("logs"));
      const trace = await runs.trace(runId, {
        env: vars,
        logs: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      });
      if (!trace) return json({ error: "run not found" }, 404);
      if (!(await seesRunData(runId, trace.run.taskId, trace.run.dataRole))) return json({ trace: redactTrace(trace) });
      return json({ trace });
    }

    // POST /api/runs/:id/cancel stops a queued, running, or waiting run.
    if (routeId === "POST /api/runs/:id/cancel") {
      const runId = decodeURIComponent(m[1]!);
      if (!isRunId(runId)) return json({ canceled: false });
      // The run records who canceled it on the status write the cancel makes.
      const by = audit.actor === undefined ? undefined : cancelByActor(audit.actor);
      const { canceled } = await runs.cancel(runId, { env: vars, ...(by === undefined ? {} : { [actingAs]: by }) });
      if (canceled) audit.note({ action: "run.cancel", target: { kind: "run", id: runId } });
      return json({ canceled });
    }

    // POST /api/runs/:id/replay starts the same task again. An empty body
    // reuses the stored payload. A body of { payload } or { payloadSuperjson }
    // replaces it, taking the same validation the trigger route applies, so a
    // schema task answers 400 with its issue list.
    if (routeId === "POST /api/runs/:id/replay") {
      const runId = decodeURIComponent(m[1]!);
      if (!isRunId(runId)) return json({ error: "run not found" }, 404);
      let body: { payload?: unknown; payloadSuperjson?: string };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      const override =
        body.payloadSuperjson !== undefined
          ? { payload: superjson.parse(body.payloadSuperjson) }
          : "payload" in body
            ? { payload: body.payload }
            : {};
      try {
        const initiator = audit.actor === undefined ? undefined : storedInitiatorText({ by: audit.actor });
        const replayed = await runs.replay(runId, {
          env: vars,
          ...override,
          ...(initiator === undefined ? {} : { [actingAs]: initiator }),
        });
        if (!replayed) return json({ error: "run not found" }, 404);
        audit.note({
          action: "run.replay",
          target: { kind: "run", id: runId },
          detail: { runId: replayed.runId, payload: "payload" in override ? "replaced" : "stored" },
          // A key replaying the same run again within the hour folds into one entry.
          ...(isPerson(audit.actor) ? {} : { fold: true as const }),
        });
        return json({ runId: replayed.runId });
      } catch (err) {
        if (err instanceof PayloadValidationError) {
          return json({ error: err.message, issues: err.issues }, 400);
        }
        // The source's payload cannot be read: replaying it is not possible
        // in the state it is in, though one with a payload of its own is.
        if (err instanceof ReplayPayloadUnavailableError) return json({ error: err.message }, 409);
        throw err;
      }
    }

    // GET /api/waitpoints?limit= lists the environment's open waitpoint
    // tokens, newest first. Like the run and queue listings this is an
    // environment-wide view, so it takes the admin key rather than a
    // waitpoint-scoped public token, which is a credential for completing one
    // token and has no business enumerating the rest.
    if (routeId === "GET /api/waitpoints") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const rows = await waitpoints.list({
        env: vars,
        limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      });
      return json({ waitpoints: shapedRows(rows, redactWaitpointRow) });
    }

    // GET /api/waitpoints/:id reads one token's directory row. A 404 means the
    // directory does not list the id, which is what a completed, timed out, or
    // never registered token looks like; completion by id still works.
    if (routeId === "GET /api/waitpoints/:id") {
      const key = decodeURIComponent(m[1]!);
      const waitpoint = await waitpoints.get(key, { env: vars });
      if (!waitpoint) return json({ error: `unknown waitpoint "${key}"` }, 404);
      // The row's own state answers this, so the read stays one call and does
      // not wake the token object to ask it.
      return json({ waitpoint: shaped(waitpoint, redactWaitpointRow), buffered: waitpoint.state === "buffered" });
    }

    // POST /api/waitpoints/:id/complete uses the body as the result payload.
    // A JWT from wait.createToken may complete only its own waitpoint.
    // An empty request body completes the waitpoint with {}.
    if (routeId === "POST /api/waitpoints/:id/complete") {
      const key = decodeURIComponent(m[1]!);
      if (key.length > MAX_TOKEN_ID_LENGTH) {
        return json(
          { error: `invalid waitpoint token id of ${key.length} characters; expected at most ${MAX_TOKEN_ID_LENGTH}` },
          400
        );
      }
      let resultJson: string;
      try {
        const text = await req.text();
        // The SDK sends SuperJSON so a Date or Map survives the hop; a plain
        // JSON body is what a webhook or a curl sends.
        resultJson =
          req.headers.get("x-runmill-superjson") === "1"
            ? (superjson.parse(text), text)
            : superjson.stringify(text.trim() === "" ? {} : JSON.parse(text));
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      // Each wait it settles records who completed it, on the writes the
      // completion makes anyway.
      const completedBy = audit.actor === undefined ? undefined : JSON.stringify(audit.actor);
      const completed = await retryDOCall(() => {
        const dir = ns.get(ns.idFromName(tokenDOName(envInfo.name, key))) as unknown as {
          completeTokenById(args: { env: string; key: string; resultJson: string; completedBy?: string }): Promise<boolean>;
        };
        return dir.completeTokenById({ env: envInfo.name, key, resultJson, ...(completedBy === undefined ? {} : { completedBy }) });
      });
      if (completed && isPerson(audit.actor)) {
        audit.note({ action: "waitpoint.complete", target: { kind: "waitpoint", id: key } });
      }
      return json({ completed }, completed ? 200 : 404);
    }

    // GET /api/batches?limit= lists the environment's batches, newest first,
    // from the directory hub. The listing never touches member data and takes
    // no time range: the directory holds the newest batches whenever they ran.
    // Like the runs list and the metrics routes this is an environment-wide
    // view, so it takes the admin key rather than a resource-scoped public
    // token.
    if (routeId === "GET /api/batches") {
      const limit = Number(url.searchParams.get("limit") ?? DEFAULT_BATCH_LIST_LIMIT);
      const rows = await batches.list({
        env: vars,
        limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      });
      return json({ batches: shapedRows(rows, redactBatchDirectoryRow) });
    }

    // GET /api/batches/:id/outcomes?cursor=&limit= pages one batch's member
    // outcomes in ordinal order. A settled batch never changes, so a page read
    // once reads the same forever.
    if (routeId === "GET /api/batches/:id/outcomes") {
      const batchId = decodeURIComponent(m[1]!);
      if (!isBatchId(batchId)) return json({ error: `malformed batch id "${batchId}"` }, 400);
      const cursorParam = url.searchParams.get("cursor");
      const limitParam = url.searchParams.get("limit");
      const cursor = cursorParam === null ? undefined : Number(cursorParam);
      const limit = limitParam === null ? undefined : Number(limitParam);
      if (cursor !== undefined && (!Number.isFinite(cursor) || cursor < 0)) {
        return json({ error: "cursor must be a whole number of at least 0" }, 400);
      }
      // The outputs stay SuperJSON encoded on the wire, the way a run's output
      // does, so a browser client decodes Dates and Maps rather than receiving
      // whatever JSON.stringify made of them.
      const page = await batchOutcomesRaw(batchId, {
        env: vars,
        cursor,
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      });
      // Each member by its own stamp, written with its outcome; a row written
      // before stamps goes by its task's current setting.
      const outcomes = await Promise.all(
        page.outcomes.map(async (row: BatchOutcomeRow) =>
          (await seesData(row.taskId, row.dataRole)) ? row : redactBatchOutcome(row)
        )
      );
      return json({ ...page, outcomes });
    }

    // POST /api/batches/:id/kick runs the batch's tick now and re-arms its
    // alarm, answering with its live progress. This is the hand operated twin
    // of the reconcile the batch runs on its own: a batch stuck mid-create, or
    // sealed with members that never reported back, advances here without
    // waiting out the backoff, and a batch whose alarm was lost entirely (a
    // local `wrangler dev` restart does that to every persisted alarm) gets the
    // one touch it needs to arm a new one. Idempotent, so no confirmation.
    if (routeId === "POST /api/batches/:id/kick") {
      const batchId = decodeURIComponent(m[1]!);
      if (!isBatchId(batchId)) return json({ error: `malformed batch id "${batchId}"` }, 400);
      const progress = await batches.kick(batchId, { env: vars });
      if (!progress) return json({ error: `unknown batch "${batchId}"` }, 404);
      audit.note({ action: "batch.kick", target: { kind: "batch", id: batchId } });
      return json({ progress: shaped(progress, redactBatchProgress) });
    }

    // GET /api/batches/:id?limit=&since= returns one batch's headline, the
    // newest `limit` member runs (100 by default, at most 1,000; page the rest
    // with /api/runs?batch=), and, while the batch object is still
    // there, its live progress. `detail.source` says which of the three the
    // headline came from:
    //
    // - `object`: the batch's own object, live, with outcomes still pageable.
    // - `directory`: retention has pruned the object. The row it left behind
    //   holds the final counters; the member outcomes are gone, so
    //   `/outcomes` answers an empty page. The member runs still list while
    //   their own retention keeps them.
    // - `index`: neither the object nor a directory row answered (pruned,
    //   never written or trimmed from the directory, or a failed read). Its
    //   headline is counted from the member index rows inside `since`, which
    //   defaults to 24 hours and is ignored for the other two.
    if (routeId === "GET /api/batches/:id") {
      const batchId = decodeURIComponent(m[1]!);
      if (!isBatchId(batchId)) return json({ error: `malformed batch id "${batchId}"` }, 400);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        return json(
          { error: `limit must be a whole number from 1 to ${MAX_LIST_LIMIT}; page members with /api/runs?batch=` },
          400
        );
      }
      const sinceRead = readSince(url);
      if ("error" in sinceRead) return json({ error: sinceRead.error }, 400);
      const detail = await batches.get(batchId, { env: vars, since: sinceRead.value, runs: limit });
      if (!detail) return json({ error: `unknown batch "${batchId}"` }, 404);
      return json(shaped(detail, redactBatchDetail));
    }

    // POST /api/bulk starts one bulk action over runs that already exist,
    // either { kind, name?, runIds: [] } or { kind, name?, filter }. It returns
    // the id as soon as the action is recorded: resolving a filter and acting
    // on the targets both happen on the action's own alarm, so a set of any
    // size costs one short request. Environment wide, so admin only, like the
    // cancel and replay routes it drives.
    if (routeId === "POST /api/bulk") {
      let body: { kind?: unknown; name?: unknown; runIds?: unknown; filter?: unknown };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      if (body.kind !== "replay" && body.kind !== "cancel") {
        return json({ error: 'kind must be "replay" or "cancel"' }, 400);
      }
      const kind = body.kind as BulkKind;
      if (body.name !== undefined && (typeof body.name !== "string" || body.name === "")) {
        return json({ error: "name must be a non-empty string" }, 400);
      }
      const name = body.name as string | undefined;
      const hasIds = body.runIds !== undefined;
      const hasFilter = body.filter !== undefined;
      if (hasIds === hasFilter) {
        return json({ error: "body needs exactly one of runIds or filter" }, 400);
      }
      if (hasIds) {
        if (!Array.isArray(body.runIds)) return json({ error: "runIds must be an array" }, 400);
        if (body.runIds.length === 0) {
          return json({ error: "runIds must name at least one run" }, 400);
        }
        // The only bound on the whole path, and it bounds request parsing
        // rather than the action: a caller with more ids posts more actions,
        // and a filter action has no bound at all.
        if (body.runIds.length > BULK_MAX_SELECTION) {
          return json(
            {
              error:
                `runIds takes at most ${BULK_MAX_SELECTION} ids per request ` +
                `(got ${body.runIds.length}). Post several actions, or send a filter.`,
            },
            400
          );
        }
        for (let i = 0; i < body.runIds.length; i++) {
          const id = body.runIds[i];
          if (typeof id !== "string" || !isRunId(id)) {
            return json({ error: `runIds[${i}] is not a run id: "${String(id)}"` }, 400);
          }
        }
        const started = await startBulk(kind, body.runIds as RunId[], { env: vars, name });
        audit.note({
          action: "bulk.create",
          target: { kind: "bulk", id: started.bulkId },
          detail: { kind, select: "runIds", runs: body.runIds.length },
        });
        return json(started);
      }
      // Nothing bounds how many runs a filter resolves to, so an action over
      // one is an admin's: it can act on an environment's whole history.
      if (!isAdmin) return forbidden(principal?.role ?? "viewer", "admin");
      const parsed = readBulkFilter(body.filter);
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      const started = await startBulk(kind, { filter: parsed.filter }, { env: vars, name });
      audit.note({ action: "bulk.create", target: { kind: "bulk", id: started.bulkId }, detail: { kind, select: "filter" } });
      return json(started);
    }

    // GET /api/bulk?limit= lists the environment's bulk actions, newest first,
    // from the directory hub. The listing never touches member data.
    if (routeId === "GET /api/bulk") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const actions = await bulk.list({
        env: vars,
        limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      });
      return json({ actions: shapedRows(actions, redactBulkDirectoryRow) });
    }

    // POST /api/bulk/:id/confirm lets a filter action act on what it resolved,
    // /abort stops an action, and /kick runs its tick now. All three answer
    // with the action's fresh record.
    //
    // `kick` is the recovery surface, and `resolving` is the state that needs
    // it: resolving walks index shards across many ticks and keeps its place in
    // a cursor, so an action that lost its alarm mid resolve holds a cursor that
    // is still correct and has nothing left to advance it. It reads as busy and
    // never moves. Like the batch and schedule kicks it is idempotent, so it
    // takes no confirmation and is safe against a healthy action.
    if (routeId === "POST /api/bulk/:id/confirm" || routeId === "POST /api/bulk/:id/abort|kick") {
      const bulkId = decodeURIComponent(m[1]!);
      if (!isBulkId(bulkId)) return json({ error: `malformed bulk id "${bulkId}"` }, 400);
      const record =
        m[2] === "confirm"
          ? await bulk.confirm(bulkId, { env: vars })
          : m[2] === "abort"
            ? await bulk.abort(bulkId, { env: vars })
            : await bulk.kick(bulkId, { env: vars });
      if (!record) return json({ error: `unknown bulk action "${bulkId}"` }, 404);
      audit.note({ action: `bulk.${m[2]}`, target: { kind: "bulk", id: bulkId } });
      return json({ bulk: isAdmin ? record : redactBulkRecord(record) });
    }

    // GET /api/bulk/:id?cursor=&limit= returns one action's live record and a
    // page of its targets, each with its outcome and, for a replay, the run it
    // created. Counters come from the action's own object, so they are live
    // rather than as fresh as the last directory write.
    if (routeId === "GET /api/bulk/:id") {
      const bulkId = decodeURIComponent(m[1]!);
      if (!isBulkId(bulkId)) return json({ error: `malformed bulk id "${bulkId}"` }, 400);
      const cursorParam = url.searchParams.get("cursor");
      const limitParam = url.searchParams.get("limit");
      const cursor = cursorParam === null ? undefined : Number(cursorParam);
      const limit = limitParam === null ? undefined : Number(limitParam);
      if (cursor !== undefined && (!Number.isFinite(cursor) || cursor < 0)) {
        return json({ error: "cursor must be a whole number of at least 0" }, 400);
      }
      const detail = await bulk.get(bulkId, {
        env: vars,
        cursor,
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      });
      if (!detail) return json({ error: `unknown bulk action "${bulkId}"` }, 404);
      if (isAdmin) return json(detail);
      // Each member by its task's `dataRole`; one with no task yet is redacted.
      const members = await Promise.all(
        detail.members.map(async (row: BulkMemberRow) => ((await seesData(row.taskId)) ? row : redactBulkMember(row)))
      );
      return json({ ...detail, bulk: redactBulkRecord(detail.bulk as BulkRecord), members });
    }

    // POST /api/alerts/test sends a test alert from the dashboard.
    if (routeId === "POST /api/alerts/test") {
      const body = (await req.json().catch(() => ({}))) as { channel?: string };
      if (typeof body.channel !== "string" || body.channel === "") {
        return json({ error: "body needs a channel name" }, 400);
      }
      const result = await alertHub(ns, envInfo.name).sendTestAlert({
        env: envInfo.name,
        channel: body.channel,
      });
      audit.note({ action: "alert.test", target: { kind: "alert-channel", id: body.channel } });
      return json(result, result.ok ? 200 : 502);
    }

    // GET /api/alerts/activity?limit= lists recent deliveries, newest first.
    if (routeId === "GET /api/alerts/activity") {
      const activity = await alertHub(ns, envInfo.name).alertActivity({
        env: envInfo.name,
        limit: Number(url.searchParams.get("limit") ?? 100),
      });
      // A channel's answer can quote the alert, so below admin it goes.
      return json({ activity: isAdmin ? activity : activity.map(redactAlertActivity) });
    }

    // GET /api/alerts/groups lists open throttle, ack, and snooze groups.
    if (routeId === "GET /api/alerts/groups") {
      const groups = await alertHub(ns, envInfo.name).listAlertGroups({ env: envInfo.name });
      return json({ groups: await Promise.all(groups.map(alertGroupView)) });
    }

    // POST /api/alerts/groups/:key/ack and /snooze control one group. Group
    // keys contain colons, so they arrive URL-encoded in the path segment.
    if (routeId === "POST /api/alerts/groups/:key/ack|snooze") {
      const key = decodeURIComponent(m[1]!);
      const hub = alertHub(ns, envInfo.name);
      if (m[2] === "ack") {
        const acked = await hub.ackAlert({ env: envInfo.name, key });
        if (!acked.ok) return json({ error: `unknown alert group "${key}"` }, 404);
        audit.note({ action: "alert.ack", target: { kind: "alert-group", id: key } });
        return json({ group: acked.group === undefined ? undefined : await alertGroupView(acked.group) });
      }
      let body: { until?: unknown; for?: unknown };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      let until: number;
      if (typeof body.until === "number") {
        until = body.until;
        if (!Number.isFinite(until) || until <= Date.now()) {
          return json({ error: "until must be a future epoch timestamp in milliseconds" }, 400);
        }
      } else if (typeof body.for === "string") {
        try {
          until = Date.now() + parseDuration(body.for);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      } else {
        return json({ error: 'body needs { until: <epoch ms> } or { for: "2h" }' }, 400);
      }
      const snoozed = await hub.snoozeAlert({ env: envInfo.name, key, until });
      if (!snoozed.ok) return json({ error: `unknown alert group "${key}"` }, 404);
      audit.note({ action: "alert.snooze", target: { kind: "alert-group", id: key }, detail: { until } });
      return json({ group: snoozed.group === undefined ? undefined : await alertGroupView(snoozed.group) });
    }

    // GET /api/alerts/channels lists channel names and types without secrets.
    if (routeId === "GET /api/alerts/channels") {
      return json({ channels: sdkConfig().alertChannels });
    }

    // GET /api/tasks lists the deployed task registry: the tasks this Worker
    // registers and the tasks every registered app serves.
    if (routeId === "GET /api/tasks") {
      const tasks: Array<{ id: string; queue: string; kind: string; hasSchema: boolean; app?: string }> =
        allRegisteredTasks().map((handle) => ({
          id: handle.id,
          queue: queueNameOf(handle.def.queue, handle.id),
          kind: handle instanceof ScheduleHandle ? "schedule" : "task",
          // Whether a trigger validates its payload is a property of the
          // deployed task, so the registry answers it rather than the caller
          // discovering it from a 400.
          hasSchema: handle.def.schema !== undefined,
        }));
      for (const app of await listApps(vars)) {
        for (const task of app.tasks) {
          tasks.push({ id: task.id, queue: task.queue, kind: task.kind, hasSchema: task.hasSchema, app: app.app });
        }
      }
      return json({ tasks });
    }

    // Apps: processes that serve task code over HTTP. PUT registers a
    // manifest, which is what `serve()` sends on start and what the route's
    // own PUT does; GET lists; DELETE forgets an app whose tasks then park as
    // pending-version until something serves them again.
    if (routeId === "PUT /api/apps") {
      let body: { manifest?: AppManifest; bypassSecret?: string };
      try {
        body = JSON.parse(await req.text());
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      const manifest = body.manifest;
      if (
        !manifest ||
        manifest.version !== 1 ||
        !Array.isArray(manifest.tasks) ||
        typeof manifest.app !== "string" ||
        manifest.app === "" ||
        typeof manifest.url !== "string" ||
        manifest.url === ""
      ) {
        return json({ error: "body must carry a version 1 app manifest with an app name, url, and tasks" }, 400);
      }
      // An admin registers any app; anyone else only an app their key is
      // granted (design §5.4).
      if (!holdsApp(principal, manifest.app)) return forbiddenApp(principal!.role, manifest.app);
      try {
        const result = await registerApp(vars, manifest, body.bypassSecret);
        if (result.changed) {
          audit.note({
            action: "app.register",
            target: { kind: "app", id: manifest.app },
            detail: { via: "api", tasks: manifest.tasks.length },
          });
        }
        return json({ registered: true, changed: result.changed, app: manifest.app, tasks: manifest.tasks.length });
      } catch (err) {
        if (err instanceof AppRegistrationError) return json({ error: err.message }, 400);
        return json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
    }
    if (routeId === "GET /api/apps") {
      return json({ apps: shapedRows(await listApps(vars), redactAppRecord) });
    }
    if (routeId === "DELETE /api/apps/:name") {
      const removed = await removeApp(vars, decodeURIComponent(m[1]!));
      if (removed) audit.note({ action: "app.remove", target: { kind: "app", id: decodeURIComponent(m[1]!) } });
      return json({ removed }, removed ? 200 : 404);
    }

    // Connected runners. A runner opens one control socket here, scoped to
    // its app, and the pool hands it passes. Each pass then runs over a
    // socket straight to the run object, opened with the pass's own ticket.
    if (routeId === "GET /api/connect") {
      const app = url.searchParams.get("app") ?? "";
      if (app === "") return json({ error: "name the app this runner serves: ?app=<app>" }, 400);
      // A runner is a process with a key or a runner token, never a browser
      // tab: a script on the host's page must not register one and receive
      // the passes it would be handed.
      if (isAmbientPrincipal(principal)) {
        return json({ error: "a runner connects with an API key or a runner token, not a browser session" }, 403);
      }
      // The route passed a `runner:<app>` grant, or a principal: one that
      // must hold the app's grant.
      if (principal !== undefined && !holdsApp(principal, app)) return forbiddenApp(principal.role, app);
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "expected a websocket upgrade" }, 426);
      }
      // The pool binds the socket to the app authorized here, and closes it
      // with 4001 when the credential behind it expires: a grant at its
      // `exp`, a principal at its 15-minute deadline. The runner reconnects,
      // which mints a fresh grant with its key, so a revoked key's runners
      // are gone within a grant's lifetime.
      const until =
        principal === undefined && grant !== undefined ? { [HEADERS.until]: String(grant.exp * 1000) } : socketDeadline();
      const stub = ns.get(ns.idFromName(poolDOName(envInfo.name))) as unknown as RunStub;
      return stub.fetch(
        forwardedUpgrade(req, { env: envInfo.name, pool: "1" }, { ...until, [HEADERS.authorizedApp]: app })
      );
    }
    if (routeId === "GET /api/runs/:id/execute") {
      const runId = decodeURIComponent(m[1]!);
      if (!isRunId(runId)) return json({ error: "run not found" }, 404);
      if (!url.searchParams.get("ticket")) return json({ error: "missing pass ticket" }, 401);
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "expected a websocket upgrade" }, 426);
      }
      const stub = ns.get(ns.idFromName(runDOName(envInfo.name, runId))) as unknown as RunStub;
      // The ticket and pass are the client's own credential, which the run
      // object checks.
      const pass = url.searchParams.get("pass");
      return stub.fetch(
        forwardedUpgrade(req, { ticket: url.searchParams.get("ticket")!, ...(pass === null ? {} : { pass }) })
      );
    }
    if (routeId === "GET /api/runners") {
      return json({ runners: shapedRows(await listRunners(vars), redactRunnerInstance) });
    }

    // Pass routes: what an app pass needs an answer for, authenticated by
    // the per-pass ticket the engine issued. A ticket from a pass the engine
    // has replaced is refused with 409, which tells the app to stop.
    if (routeId === "POST /api/runs/:id/passes/:n/children|batches|starts") {
      const runId = decodeURIComponent(m[1]!);
      const pass = Number(m[2]);
      const ticket = req.headers.get(HEADERS.ticket);
      if (!ticket) return json({ error: "missing pass ticket" }, 401);
      if (!isRunId(runId)) return json({ error: "run not found" }, 404);
      let body: {
        items?: unknown[];
        batchId?: string;
        members?: BatchMemberSpec[];
        waitToken?: string;
        entry?: MemoEntry;
      };
      try {
        body = JSON.parse(await req.text());
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      const stub = ns.get(ns.idFromName(runDOName(envInfo.name, runId))) as unknown as {
        passSpawnChildren(args: { pass: number; ticket: string; items: unknown[] }): Promise<void>;
        passStartStep(args: { pass: number; ticket: string; entry: MemoEntry }): Promise<void>;
        passCreateBatch(args: {
          pass: number;
          ticket: string;
          batchId: string;
          members: BatchMemberSpec[];
          waitToken?: string;
        }): Promise<void>;
      };
      try {
        if (m[3] === "children") {
          await retryDOCall(() => stub.passSpawnChildren({ pass, ticket, items: body.items ?? [] }));
        } else if (m[3] === "starts") {
          const entry = body.entry;
          if (!isStepStart(entry)) return json({ error: "malformed step start" }, 400);
          await retryDOCall(() => stub.passStartStep({ pass, ticket, entry }));
        } else {
          if (!isBatchId(body.batchId ?? "")) return json({ error: "malformed batch id" }, 400);
          await retryDOCall(() =>
            stub.passCreateBatch({
              pass,
              ticket,
              batchId: body.batchId!,
              members: body.members ?? [],
              waitToken: body.waitToken,
            })
          );
        }
        return json({ ok: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A start another runner of the same pass took (see `passStartStep`)
        // is refused the way a stale ticket is: the app stops.
        if (message.includes("stale pass ticket") || message.includes("step start refused")) {
          return json({ error: message }, 409);
        }
        throw err;
      }
    }
    // A resident pass polling for a wait. The engine holds the call until the
    // token completes or the timeout passes, so the app neither spins nor
    // misses a completion by more than the time it takes to poll again.
    if (routeId === "GET /api/runs/:id/passes/:n/wait/:key") {
      const runId = decodeURIComponent(m[1]!);
      const pass = Number(m[2]);
      const key = decodeURIComponent(m[3]!);
      const ticket = req.headers.get(HEADERS.ticket);
      if (!ticket) return json({ error: "missing pass ticket" }, 401);
      if (!isRunId(runId)) return json({ error: "run not found" }, 404);
      const timeout = Number(url.searchParams.get("timeout"));
      const stub = ns.get(ns.idFromName(runDOName(envInfo.name, runId))) as unknown as {
        passAwaitWait(args: { pass: number; ticket: string; key: string; timeoutMs?: number }): Promise<unknown>;
      };
      try {
        return json(
          await retryDOCall(() =>
            stub.passAwaitWait({
              pass,
              ticket,
              key,
              timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
            })
          )
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("stale pass ticket")) return json({ state: "detach", error: message }, 409);
        throw err;
      }
    }
    if (routeId === "GET /api/runs/:id/passes/:n/batches/:id/outcomes") {
      const runId = decodeURIComponent(m[1]!);
      const pass = Number(m[2]);
      const batchId = decodeURIComponent(m[3]!);
      const ticket = req.headers.get(HEADERS.ticket);
      if (!ticket) return json({ error: "missing pass ticket" }, 401);
      if (!isRunId(runId) || !isBatchId(batchId)) return json({ error: "not found" }, 404);
      const stub = ns.get(ns.idFromName(runDOName(envInfo.name, runId))) as unknown as {
        passBatchOutcomes(args: {
          pass: number;
          ticket: string;
          batchId: string;
          cursor?: number;
          limit?: number;
        }): Promise<unknown>;
      };
      const cursor = url.searchParams.get("cursor");
      const limit = url.searchParams.get("limit");
      try {
        return json(
          await retryDOCall(() =>
            stub.passBatchOutcomes({
              pass,
              ticket,
              batchId,
              cursor: cursor === null ? undefined : Number(cursor),
              limit: limit === null ? undefined : Number(limit),
            })
          )
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("stale pass ticket")) return json({ error: message }, 409);
        throw err;
      }
    }

    // GET /api/environment names the environment this deployment serves. One
    // deployment serves exactly one environment, so there is nothing to
    // enumerate here; the dashboard reads it to label its environment switcher
    // without minting a throwaway token to read the `env` claim. Environment
    // wide, so it takes the admin key like the other environment wide reads.
    if (routeId === "GET /api/environment") {
      // `storageFormat` is the storage format this engine migrates objects
      // to: an upgrade that raises it cannot be rolled back past, so a deploy
      // can be checked for it.
      return json({
        name: envInfo.name,
        isProduction: envInfo.isProduction,
        storageFormat: ENGINE_FORMAT_VERSION,
      });
    }

    // GET /api/preflight?task=a&task=b&cursor=&limit= reports, per task, the
    // runs that have not settled, and of those the ones a change to the
    // task's body can break, before a deploy ships it. `task` may repeat or
    // hold a comma-separated list. One response reads one page of queue
    // shards; `next` in the body is the cursor for the rest. Environment
    // wide, so it takes the admin key.
    if (routeId === "GET /api/preflight") {
      const tasks = url.searchParams
        .getAll("task")
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter((value) => value !== "");
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > PREFLIGHT_PAGE_MAX)) {
        return json({ error: `limit must be a whole number from 1 to ${PREFLIGHT_PAGE_MAX}` }, 400);
      }
      const report = {
        ...(await preflight({
          env: vars,
          tasks: tasks.length > 0 ? tasks : undefined,
          cursor: url.searchParams.get("cursor") ?? undefined,
          limit,
        })),
        // The deployed engine's storage format, which `runmill preflight`
        // prints, so a deploy can be compared against it before it ships.
        storageFormat: ENGINE_FORMAT_VERSION,
      };
      return json(shaped(report, redactPreflightReport));
    }

    // GET /api/queues lists every known queue with its depth and limits.
    if (routeId === "GET /api/queues") {
      return json({ queues: shapedRows(await queues.list({ env: vars }), redactQueueInfo) });
    }

    // GET /api/metrics/runs?range=24h returns the runs-by-status series and
    // per-task duration percentiles. Like the unfiltered run list and the
    // queue list it feeds, this is an environment-wide view, so it takes the
    // admin key rather than a resource-scoped public token.
    if (routeId === "GET /api/metrics/runs") {
      const parsed = readRange(url);
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      return json({ metrics: shaped(await metrics.runs({ range: parsed.range, env: vars }), redactRunsMetrics) });
    }

    // GET /api/metrics/queues?range=24h returns each queue's depth series with
    // its shards summed. Admin only, for the same reason.
    if (routeId === "GET /api/metrics/queues") {
      const parsed = readRange(url);
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      return json({ metrics: shaped(await metrics.queues({ range: parsed.range, env: vars }), redactQueuesMetrics) });
    }

    // POST /api/queues/:name/pause and /resume return the queue's fresh stats.
    if (routeId === "POST /api/queues/:name/pause|resume") {
      const name = decodeURIComponent(m[1]!);
      const info =
        m[2] === "pause"
          ? await queues.pause(name, { env: vars })
          : await queues.resume(name, { env: vars });
      if (!info) return json({ error: `unknown queue "${name}"` }, 404);
      audit.note({ action: `queue.${m[2]}`, target: { kind: "queue", id: name } });
      return json({ queue: shaped(info, redactQueueInfo) });
    }

    // POST /api/environments/:name/destroy wipes the state of the environment
    // named in the path. Retiring a branch environment, which has no
    // deployment left to call from, is the point of the route, so production
    // may name any environment. Every other deployment shares the Durable
    // Object namespace with production and may name only its own. The body
    // must echo the name back, and a request aimed at production needs a
    // second acknowledgement.
    if (routeId === "POST /api/environments/:name/destroy") {
      const name = decodeURIComponent(m[1]!);
      let body: { confirm?: unknown; since?: unknown; full?: unknown; iKnowThisIsProduction?: unknown };
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      if (body.confirm !== name) {
        return json({ error: `body needs { "confirm": "${name}" } to match the path` }, 400);
      }
      if (name !== envInfo.name && !envInfo.isProduction) {
        return json(
          {
            error:
              `This deployment serves "${envInfo.name}" and may destroy only that environment. ` +
              `Destroy "${name}" from the production deployment.`,
          },
          403
        );
      }
      if (body.since !== undefined) {
        if (typeof body.since !== "string") {
          return json({ error: "since must be a duration or datetime string" }, 400);
        }
        try {
          parseSince(body.since);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      if (body.full !== undefined && typeof body.full !== "boolean") {
        return json({ error: "full must be true or false" }, 400);
      }
      if (envInfo.isProduction && name === envInfo.name && body.iKnowThisIsProduction !== true) {
        return json(
          {
            error:
              `"${name}" is this deployment's production environment. ` +
              'Add { "iKnowThisIsProduction": true } to destroy it.',
          },
          400
        );
      }
      // Recorded in this deployment's own log before the walk starts. A
      // deployment destroying its own environment keeps its log (and its
      // sign-in hub), so this entry, and every one before it, survives.
      await audit.now({
        action: "environment.destroy",
        target: { kind: "environment", id: name },
        detail: {
          ...(typeof body.since === "string" ? { since: body.since } : {}),
          ...(body.full === true ? { full: true } : {}),
          ...(name === envInfo.name ? { own: true } : {}),
        },
      });
      // The walk runs on its own object and its own alarm, so this returns
      // the handle rather than the result. 202 says exactly that: accepted,
      // not finished. `GET` on the same path is where the result appears.
      const handle = await destroyEnvironment(name, {
        confirm: name,
        since: body.since,
        full: body.full,
        env: vars,
        // The environment this handler serves, which it checked above.
        [DESTROY_CALLER]: envInfo.name,
      } as Parameters<typeof destroyEnvironment>[1]);
      return json(handle, 202);
    }

    // GET /api/environments/:name/destroy reports how far that walk has got:
    // the phase, the counts by kind, and a cursor while it is still running.
    // 404 means nobody ever asked to destroy this environment, which is a
    // different answer from a walk that found nothing.
    if (routeId === "GET /api/environments/:name/destroy") {
      const name = decodeURIComponent(m[1]!);
      const destroy = await destroyEnvironmentStatus(name, { env: vars });
      if (destroy === undefined) {
        return json({ error: `"${name}" has never been destroyed` }, 404);
      }
      return json({ destroy });
    }

    // GET /api/schedules?task=&externalId=&kind=&limit=&cursor= lists
    // schedules defined in code and schedules created at runtime together, one
    // page at a time. `kind` on each row tells them apart, and `kind=code` or
    // `kind=dynamic` asks for one of them only. Code-defined schedules come
    // first, in id order, and then the dynamic ones in task and id order. An
    // `externalId` filter returns dynamic schedules only, because a schedule
    // defined in code has no owner. `nextTick` and `nextRunAt` are the same
    // instant: the dashboard reads the first, the typed client the second.
    // The first page of a listing that includes code-defined schedules also
    // carries `removed`: the code-defined schedules a reconcile retired
    // because the deployed code no longer defines them, most recent first
    // (at most 100, which the alert hub remembers).
    if (routeId === "GET /api/schedules") {
      const limitParam = url.searchParams.get("limit");
      const limit = limitParam === null ? 100 : Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > SCHEDULE_LIST_LIMIT_MAX) {
        return json({ error: `limit must be a whole number from 1 to ${SCHEDULE_LIST_LIMIT_MAX}` }, 400);
      }
      const taskFilter = url.searchParams.get("task") ?? undefined;
      const externalId = url.searchParams.get("externalId") ?? undefined;
      if (externalId === "") return json({ error: "externalId must not be empty" }, 400);
      const kind = url.searchParams.get("kind") ?? undefined;
      if (kind !== undefined && kind !== "code" && kind !== "dynamic") {
        return json({ error: `kind must be "code" or "dynamic"` }, 400);
      }
      const cursor = url.searchParams.get("cursor") ?? undefined;
      if (cursor !== undefined && !/^[cd]\./.test(cursor)) {
        return json({ error: "cursor is not one this route returned" }, 400);
      }
      const wantCode = kind !== "dynamic" && externalId === undefined;
      const wantDynamic = kind !== "code";
      const rows: Array<Record<string, unknown>> = [];
      // Every response below spreads this in. A hub that cannot answer (one
      // still on an older engine during a gradual deployment) leaves
      // `removed` out rather than failing the listing.
      const first: { removed?: Array<Record<string, unknown>> } = {};
      // Read alongside the code-defined rows below.
      const removing = wantCode && cursor === undefined ? removedScheduleRows(ns, envInfo.name, taskFilter) : undefined;
      // Code-defined schedules: the deployment's own list, so they are paged
      // here by id, and each one's state is read from its object.
      if (wantCode && (cursor === undefined || cursor.startsWith("c."))) {
        const after = cursor === undefined ? undefined : cursor.slice(2);
        const code = allRegisteredSchedules()
          .filter((h) => taskFilter === undefined || h.id === taskFilter)
          .filter((h) => after === undefined || h.id > after)
          .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
        const page = code.slice(0, limit);
        const [pageRows, removed] = await Promise.all([
          Promise.all(page.map((handle) => codeScheduleRow(handle, ns, envInfo.name))),
          removing,
        ]);
        rows.push(...pageRows);
        if (removed !== undefined) first.removed = removed;
        if (code.length > limit) {
          return json({ schedules: rows, ...first, cursor: `c.${page[page.length - 1]!.id}` });
        }
      }
      if (!wantDynamic) return json({ schedules: rows, ...first });
      const left = limit - rows.length;
      const dynamicCursor = cursor?.startsWith("d.") && cursor.length > 2 ? cursor.slice(2) : undefined;
      let dynamic: Awaited<ReturnType<typeof schedules.list>>;
      try {
        // A page the code-defined rows filled points at the dynamic ones only
        // when there is one, so the last page is never followed by an empty one.
        dynamic = await schedules.list({
          env: vars,
          externalId,
          task: taskFilter,
          limit: left === 0 ? 1 : left,
          cursor: dynamicCursor,
        });
        if (left === 0) {
          return json({ schedules: rows, ...first, cursor: dynamic.schedules.length > 0 ? "d." : undefined });
        }
      } catch (err) {
        if (err instanceof EngineError) return json({ error: err.message }, 400);
        throw err;
      }
      for (const row of dynamic.schedules) rows.push(dynamicScheduleRow(row));
      return json({
        schedules: rows,
        ...first,
        cursor: dynamic.cursor === undefined ? undefined : `d.${dynamic.cursor}`,
      });
    }

    // One dynamic schedule: GET reads it with its payload, PUT creates or
    // updates it, DELETE deletes it, and POST .../pause and .../resume stop
    // and restart it. The path names the task and the schedule's `id`.
    if (routeId === "POST /api/schedules/:task/:id/pause|resume") {
      const taskId = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      const ref = { id, env: vars };
      const schedule =
        m[3] === "pause" ? await schedules.pause(taskId, ref) : await schedules.resume(taskId, ref);
      if (!schedule) return json({ error: `unknown schedule "${id}" of task "${taskId}"` }, 404);
      audit.note({ action: `schedule.${m[3]}`, target: { kind: "schedule", id: `${taskId}/${id}` } });
      return json({ schedule: dynamicScheduleDetail(schedule, !(await seesTaskData(taskId))) });
    }
    if (routeId === "GET /api/schedules/:task/:id") {
      const taskId = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      const schedule = await schedules.get(taskId, { id, env: vars });
      if (!schedule) return json({ error: `unknown schedule "${id}" of task "${taskId}"` }, 404);
      return json({ schedule: dynamicScheduleDetail(schedule, !(await seesTaskData(taskId))) });
    }
    if (routeId === "DELETE /api/schedules/:task/:id") {
      const taskId = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      const deleted = await schedules.delete(taskId, { id, env: vars });
      if (!deleted) return json({ error: `unknown schedule "${id}" of task "${taskId}"` }, 404);
      audit.note({ action: "schedule.delete", target: { kind: "schedule", id: `${taskId}/${id}` } });
      return json({ deleted });
    }
    // PUT replaces a dynamic schedule (creating it if need be); PATCH changes
    // the fields its body names and keeps the rest, where `null` clears
    // `externalId`, `timezone` and `concurrencyKey`, and answers 404 when
    // there is no such schedule.
    if (routeId === "PUT|PATCH /api/schedules/:task/:id") {
      const patch = req.method === "PATCH";
      const taskId = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      const task = await findTask(taskId);
      if (!task) return json({ error: `unknown task "${taskId}"` }, 404);
      let body: Record<string, unknown>;
      try {
        const text = await req.text();
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return json({ error: "request body is not valid JSON" }, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return json({ error: "request body must be a JSON object" }, 400);
      }
      const clearable = new Set(patch ? ["externalId", "timezone", "concurrencyKey"] : []);
      for (const key of ["externalId", "cron", "every", "timezone", "concurrencyKey"] as const) {
        if (body[key] === undefined || typeof body[key] === "string") continue;
        if (body[key] === null && clearable.has(key)) continue;
        return json({ error: `${key} must be a string${clearable.has(key) ? " or null" : ""}` }, 400);
      }
      if (body.active !== undefined && typeof body.active !== "boolean") {
        return json({ error: "active must be a boolean" }, 400);
      }
      if (
        body.tags !== undefined &&
        (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== "string"))
      ) {
        return json({ error: "tags must be an array of strings" }, 400);
      }
      let payload: unknown;
      try {
        payload =
          body.payloadSuperjson !== undefined ? superjson.parse(String(body.payloadSuperjson)) : body.payload;
      } catch {
        return json({ error: "payloadSuperjson is not valid SuperJSON" }, 400);
      }
      // A PATCH keeps the payload unless it names one: `"payload": null`
      // stores null, and SuperJSON for `undefined` is no payload at all.
      const hasPayload = ("payload" in body || body.payloadSuperjson !== undefined) && payload !== undefined;
      const fields = {
        externalId: body.externalId as string | undefined,
        cron: body.cron as string | undefined,
        every: body.every as string | undefined,
        timezone: body.timezone as string | undefined,
        active: body.active as boolean | undefined,
        tags: body.tags as string[] | undefined,
        concurrencyKey: body.concurrencyKey as string | undefined,
        env: vars,
      };
      try {
        const schedule = patch
          ? await schedules.update(task, {
              id,
              ...fields,
              externalId: body.externalId as string | null | undefined,
              timezone: body.timezone as string | null | undefined,
              concurrencyKey: body.concurrencyKey as string | null | undefined,
              ...(hasPayload ? { payload } : {}),
            })
          : await schedules.create(task, { id, payload, ...fields });
        audit.note({
          action: "schedule.update",
          target: { kind: "schedule", id: `${taskId}/${id}` },
          detail: { method: req.method },
        });
        return json({ schedule: dynamicScheduleDetail(schedule) });
      } catch (err) {
        if (err instanceof ScheduleNotFoundError) {
          return json({ error: `unknown schedule "${id}" of task "${taskId}"` }, 404);
        }
        if (err instanceof PayloadValidationError) {
          return json({ error: err.message, issues: err.issues }, 400);
        }
        if (isPayloadTooLarge(err)) return json({ error: (err as Error).message }, 413);
        if (err instanceof EngineError) return json({ error: err.message }, 400);
        throw err;
      }
    }

    // POST /api/schedules/:id/kick runs the schedule's tick now and re-arms
    // its alarm. This is the recovery the alert hub's watchdog performs, given
    // a hand operated surface: a schedule whose alarm was lost re-arms, and a
    // schedule whose next tick is still ahead re-arms without producing a run,
    // because the tick is what is due, not the button. Dynamic schedule keys
    // work here too, so the id is not checked against the static registry.
    if (routeId === "POST /api/schedules/:id/kick") {
      const id = decodeURIComponent(m[1]!);
      const stub = ns.get(ns.idFromName(scheduleDOName(envInfo.name, id))) as unknown as {
        kickSchedule(): Promise<{
          active: boolean;
          nextTick?: number;
          taskId?: string;
          cron?: string;
          everyMs?: number;
          timezone?: string;
        }>;
      };
      const state = await stub.kickSchedule();
      // A schedule this environment never configured reports no task, which is
      // the only way an unknown id differs from a deactivated one.
      if (state.taskId === undefined) return json({ error: `unknown schedule "${id}"` }, 404);
      // These fields only: the object's state also carries a dynamic
      // schedule's own id and stored payload, which must not replace the key
      // the caller named or leak out here.
      const { taskId, active, cron, everyMs, timezone, nextTick } = state;
      audit.note({ action: "schedule.kick", target: { kind: "schedule", id } });
      return json({ schedule: { id, taskId, active, cron, everyMs, timezone, nextTick } });
    }

    // GET /api/audit?target=&actor=&action=&since=&until=&before=&limit=
    // pages the environment's audit log, newest first, by `seq`: pass a
    // page's `next` back as `before`. An operator reads all of it; a viewer
    // the entries of one run (`target=run:<id>`), which is what the run page
    // shows. Nothing deletes an entry: retention is the only removal.
    if (routeId === "GET /api/audit") {
      const who = principal!;
      const target = url.searchParams.get("target") ?? undefined;
      const oneRun = target !== undefined && target.startsWith("run:") && isRunId(target.slice(4));
      if (!roleMeets(who.role, "operator")) {
        if (!oneRun) return forbidden(who.role, "operator");
        // A viewer reads the entries of a run they can open: one that
        // exists. Below its `dataRole` they still see who started and
        // canceled it, as the run's own redacted view says (who acted is
        // the audit trail's, not run data), and an entry carries no more.
        if ((await runHeaderOf(target!.slice(4) as RunId)) === undefined) return json({ error: "run not found" }, 404);
      }
      const query: AuditQuery = {};
      if (target !== undefined) query.target = target;
      const actorParam = url.searchParams.get("actor");
      if (actorParam !== null && actorParam !== "") query.actor = actorParam;
      const actionParam = url.searchParams.get("action");
      if (actionParam !== null && actionParam !== "") query.action = actionParam;
      for (const param of ["since", "until"] as const) {
        const read = readSince(url, param);
        if ("error" in read) return json({ error: read.error }, 400);
        if (read.value !== undefined) query[param] = parseSince(read.value);
      }
      for (const param of ["before", "limit"] as const) {
        const raw = url.searchParams.get(param);
        if (raw === null) continue;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || (param === "limit" && n > AUDIT_LIST_MAX)) {
          return json(
            { error: param === "limit" ? `limit must be a whole number from 1 to ${AUDIT_LIST_MAX}` : "before must be a page's next" },
            400
          );
        }
        query[param] = n;
      }
      const page = await auditLog(ns, envInfo.name).auditList({ env: envInfo.name, query });
      // An IP address, recorded only with `audit.ip`, is personal data: an admin's to read.
      const entries = isAdmin ? page.entries : page.entries.map(({ ip: _ip, ...entry }) => entry);
      return json(page.next === undefined ? { entries } : { entries, next: page.next });
    }

    // Everything else under the mount is the dashboard SPA (GET only), the
    // page a sign-in link opens included.
    if ((routeId === "GET {mount}/*" || routeId === "GET {mount}/login") && opts.dashboard !== false) {
      const page = serveDashboard(rest, basePath, url.searchParams.get("v"));
      if (page) return page;
    }

    return json({ error: "not found" }, 404);
  };

  /**
   * Answer every route in JSON, including the ones that fail.
   *
   * Without this an error nothing caught leaves the handler, and the Worker
   * runtime answers it: an HTML error page, to a caller that asked for and
   * parses JSON, with a status that says nothing about what happened. The two
   * failures worth telling apart both arrive here.
   *
   * A version refusal is a 409. It is not a broken request and not a broken
   * deployment: it is two deployments disagreeing, an older engine meeting
   * storage a newer one wrote and declining to touch it. Nothing is damaged,
   * the same request succeeds against the newer deployment, and the engine's
   * own message names the two versions and the fix, so it is passed through
   * whole. A 500 would send an operator looking for a bug, and a 404 would
   * send them looking for a run that is sitting right there.
   *
   * Everything else is a 500 with its message, which is the convention the
   * routes above already follow for the failures they catch by hand.
   */
  const answer = async (
    req: Request,
    env: unknown,
    setCookies: string[],
    reqCtx: RunmillRequestContext | undefined,
    internal: Principal | undefined
  ): Promise<Response | undefined> => {
    const audit = new AuditTrail();
    try {
      const res = await route(req, env, setCookies, reqCtx, audit, internal);
      // The action happened: what it noted is written now, and awaited, so
      // an isolate that ends early loses no entry (never `waitUntil`). A
      // write that fails goes to the Worker's log and the answer stands.
      await audit.flush(res !== undefined && res.status < 400);
      return res;
    } catch (err) {
      if (isFormatRefusal(err)) return json({ error: (err as Error).message }, 409);
      // A runs listing or metrics read over a window wider than one read of
      // the index may touch is the caller's to narrow, not a server fault.
      if (err instanceof IndexWindowTooWideError) {
        const ceiling = sdkConfig().index?.maxQueryTargets ?? MAX_QUERY_TARGETS;
        return json(
          {
            error:
              `${err.message} On the Workers Paid plan, index.maxQueryTargets ` +
              `(createRunmill({ index: { maxQueryTargets } })) raises the limit from ${ceiling} up to ` +
              `${MAX_QUERY_TARGETS_LIMIT}; keep it at or under half the account's subrequest limit.`,
          },
          400
        );
      }
      console.error("[runmill] request failed", err);
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  return async (
    req: Request,
    env: unknown,
    ctx: RunmillRequestContext | undefined,
    internal: Principal | undefined
  ): Promise<Response | undefined> => {
    const setCookies: string[] = [];
    const res = await answer(req, env, setCookies, ctx, internal);
    return res && withSecurityHeaders(res, setCookies);
  };
}

/**
 * The request the handler forwards to an object for a WebSocket upgrade. It
 * is built anew rather than passed on: its URL carries only `params`, the
 * query the handler itself sets, and its only header is the client's
 * `Upgrade`. The objects read their identity (`env`, `tag`, `pool`) from the
 * query, and will trust headers the handler sets; a client's copies of either
 * must not reach them.
 */
export function forwardedUpgrade(
  req: Request,
  params: Record<string, string>,
  trusted: Record<string, string> = {}
): Request {
  const target = new URL(req.url);
  target.search = "";
  for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
  // Only the handler's own: a client's copy of a header the objects trust
  // never reaches them.
  const headers = new Headers(trusted);
  const upgrade = req.headers.get("Upgrade");
  if (upgrade !== null) headers.set("Upgrade", upgrade);
  return new Request(target, { method: req.method, headers });
}

function withSecurityHeaders(res: Response, setCookies: readonly string[] = []): Response {
  // A 101 hands the socket over; its headers are not the handler's to change.
  if (res.status === 101) return res;
  // Responses forwarded from a Durable Object have immutable headers.
  const out = new Response(res.body, res);
  for (const value of setCookies) out.headers.append("Set-Cookie", value);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  return out;
}

/**
 * Whether a request that could change something came from a browser page on
 * another site: any method but GET, HEAD and OPTIONS, and every WebSocket
 * upgrade. `Origin` decides when present (the request's own origin and
 * loopback pages pass; `null` does not). Without it, `Sec-Fetch-Site:
 * cross-site` does. Clients outside a browser send neither.
 */
function crossSiteBrowserWrite(req: Request, url: URL): boolean {
  const upgrade = req.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (!upgrade && (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS")) return false;
  const origin = req.headers.get("Origin");
  if (origin !== null) {
    try {
      const from = new URL(origin);
      // Host, not origin: behind a proxy that terminates TLS the page is
      // https while the Worker sees http, and that is still the same site.
      if (from.host === url.host) return false;
      return !isLoopbackHost(from.hostname);
    } catch {
      return true;
    }
  }
  return req.headers.get("Sec-Fetch-Site") === "cross-site";
}
