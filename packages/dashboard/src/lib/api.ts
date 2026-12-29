/**
 * Typed client for the Runmill HTTP API. Requests carry the session cookie
 * the handler set when this browser signed in; the dashboard keeps no
 * credential itself. A 401 response updates the store the sign-in screen
 * reads.
 */
import superjson from "superjson";
import type {
  RunCodeVersions,
  RunDriftRecord,
  RunInterruptedPass,
  RunPendingVersionInfo,
  RunSessionInfo,
} from "@runmill/engine";
import type {
  BatchDirectoryRow,
  BatchProgress,
  BulkDetail,
  BulkDirectoryRow,
  BulkFilter,
  BulkKind,
  BulkRecord,
  MetricsRange,
  QueuesMetrics,
  RunsMetrics,
  RunTrace,
  WaitpointRow,
} from "runmill/client";
import type { KeyDeps, KeyRow } from "./admin-keys";
import { basePathname, baseUrl } from "./base";
import {
  cookieNotKept,
  exchangeLink,
  forgetStoredKey,
  linkInLocation,
  migrateStoredKey,
  runmillUnauthorized,
  sessionConfirmed,
  sessionsNeedSecureOrigin,
  type BootOutcome,
  type SignInDeps,
} from "./sign-in";

/**
 * Trace, metrics, batch, and bulk shapes come straight from the engine through
 * the SDK, because the waterfall, the charts, the batches pages, and the bulk
 * actions pages consume them exactly as `GET /api/runs/:id/trace`,
 * `GET /api/metrics/*`, `GET /api/batches`, and `GET /api/bulk` return them.
 * Everything else on this client is declared locally.
 */
export type {
  BatchDirectoryRow,
  BatchDirectoryStatus,
  BatchProgress,
  BulkDetail,
  BulkDirectoryRow,
  BulkFilter,
  BulkKind,
  BulkMemberRow,
  BulkMemberState,
  BulkOutcome,
  BulkRecord,
  BulkSkipReason,
  BulkSource,
  BulkStatus,
  MetricsRange,
  QueueDepthPoint,
  QueueDepthSeries,
  QueuesMetrics,
  RunChildRef,
  RunsMetrics,
  RunsSeriesPoint,
  RunTrace,
  RunTraceHeader,
  TaskDurationStats,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
  WaitpointRow,
  WaitpointState,
} from "runmill/client";

/**
 * Where a batch detail's headline came from. `object` is the batch's own
 * object, which is live and still holds its member outcomes. `directory` is
 * the row a batch left behind once retention pruned the object: final counters,
 * no outcomes. `index` is a batch with neither, counted from its member index
 * rows.
 */
export type BatchDetailSource = "object" | "directory" | "index";

/** One batch from `GET /api/batches/:id`. */
export interface BatchDetail {
  batch: BatchDirectoryRow;
  /** Member index rows, newest listed first. */
  runs: RunListRow[];
  /** Live counters from the batch object. Absent unless `source` is `object`. */
  progress?: BatchProgress;
  source: BatchDetailSource;
}

export type RunStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "canceled"
  | "pending-version";

/**
 * Summary returned by the runs list endpoint. One index-plane row: everything
 * here is written by the run object into its index shard, so the list renders
 * without touching a single run object.
 */
export interface RunListRow {
  runId: string;
  taskId: string;
  status: RunStatus;
  queue?: string;
  errorName?: string;
  createdAt: number;
  /**
   * When the run first entered the listing, fixed from then on: when it
   * started, for one that was delayed or waited in a queue. The list is
   * ordered by it, newest first.
   */
  listedAt: number;
  updatedAt: number;
  /** First replay pass. Absent for a run that never executed. */
  startedAt?: number;
  /** First terminal status. Absent while the run is still live. */
  finishedAt?: number;
  /**
   * Run that triggered this one. Absent for a root run.
   */
  parentRunId?: string;
  /** Fairness lane the run dispatched through, when one was set. */
  concurrencyKey?: string;
  /**
   * Schedule that produced the run, by schedule key: the id of a code-defined
   * schedule, `<task>::<id>` for a dynamic one.
   */
  scheduleKey?: string;
  /**
   * Batch trigger that started the run. Absent for a run no batch started.
   */
  batchKey?: string;
  /**
   * Tags the run was triggered with. Absent for an untagged run.
   */
  tags?: string[];
  /**
   * Task body attempts the run opened, counting one in flight.
   */
  attempts?: number;
  /**
   * True once a replay pass recorded drift on the run. Absent otherwise.
   */
  drifted?: boolean;
  /**
   * Code version of the run's most recent pass. Absent when that pass reported
   * none.
   */
  codeVersion?: string;
  /**
   * Tag of that version, when the Worker deploy set one. Absent for an
   * untagged version and an app deployment.
   */
  codeTag?: string;
}

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

/** One memoized step from the run's replay log. */
export interface StepEntry {
  key: string;
  id: string;
  kind: string;
  seq: number;
  status: string;
  attempts: number;
  /** SuperJSON-encoded step result. */
  result?: string;
  error?: SerializedError;
  resumeAt?: number;
  tokenId?: string;
  createdAt: number;
  /** Who completed a token wait through a request. Absent when code completed it. */
  completedBy?: AuditActor;
}

/** Who did something, as the audit trail records it: never a secret. */
export interface AuditActor {
  id: string;
  name?: string;
  source: "internal" | "env-key" | "key" | "cli-session" | "session" | "authorize" | "jwt" | "open" | "grant";
  role?: "viewer" | "operator" | "admin";
  /** A public token's scope. */
  scope?: string;
  /** How a session or CLI session began. */
  login?: string;
  /** The session's public id. */
  session?: string;
}

/** How a run started (`RunDetail.initiator`). */
export type RunInitiator =
  | { kind: "request"; by: AuditActor }
  | { kind: "replay"; runId: string; by?: AuditActor }
  | { kind: "bulk"; bulkId: string; runId?: string; by?: AuditActor }
  | { kind: "batch"; batchId: string; by?: AuditActor }
  | { kind: "schedule"; schedule: string }
  | { kind: "parent"; runId: string; by?: AuditActor }
  | { kind: "code" };

/** Who canceled a run (`RunDetail.canceledBy`). */
export type RunCanceler = { kind: "request"; by: AuditActor } | { kind: "bulk"; bulkId: string };

/** One entry of the environment's audit log, from `GET /api/audit`. */
export interface AuditEntry {
  seq: number;
  at: number;
  actor: AuditActor;
  action: string;
  target: { kind: string; id: string };
  detail?: Record<string, string | number | boolean>;
  ray?: string;
  ip?: string;
  /** How many actions a folded entry stands for (a key's repeats within an hour); absent for one. */
  count?: number;
  /** The latest of them, for a folded entry. */
  last?: number;
}

/** What `GET /api/audit` filters on. */
export interface AuditQuery {
  target?: string;
  actor?: string;
  action?: string;
  since?: string;
  before?: number;
  limit?: number;
}

/** One task body attempt of a run. Step retries stay inside one attempt. */
export interface RunAttemptRecord {
  /** Attempt number, starting at 1. */
  attempt: number;
  startedAt: number;
  /** Unset while the attempt is running or parked. */
  endedAt?: number;
  /** Error that ended the attempt. Unset for the attempt that finished the run. */
  error?: SerializedError;
}

/** Retry policy of the deployed task, with the engine defaults filled in. */
export interface ResolvedRetry {
  maxAttempts: number;
  backoff: "exponential" | "fixed";
  minDelayMs: number;
  maxDelayMs: number;
}

/** Full run snapshot returned by `GET /api/runs/:id`. String fields use SuperJSON. */
export interface RunDetail {
  id: string;
  taskId: string;
  status: RunStatus;
  /** SuperJSON-encoded trigger payload, resolved like the output. */
  payloadJson: string;
  output?: string;
  error?: SerializedError;
  runAttempts: number;
  steps: StepEntry[];
  metadata: Record<string, string>;
  tags: string[];
  streams: Record<string, string[]>;
  /** Run this one replays, set when a replay started it. */
  replayOf?: string;
  /** Fairness lane the run dispatched through, when one was set. */
  concurrencyKey?: string;
  /** Deduplication key the trigger supplied. Internal keys are not reported. */
  idempotencyKey?: string;
  /** Queue the run dispatched through, without its shard suffix. */
  queueName?: string;
  /**
   * Retry policy the deployed task declares. Absent when this deployment no
   * longer registers the task, because the policy lives on the task.
   */
  retry?: ResolvedRetry;
  /** Run that triggered this one, awaited or not. Absent for a root run. */
  parentRunId?: string;
  /**
   * Top of the parent chain. A root run reports itself. Absent for a child
   * whose parent recorded no root.
   */
  rootRunId?: string;
  /** Batch trigger that started this run. Absent when none did. */
  batchId?: string;
  /** Trigger time: when the queue accepted the item. */
  createdAt: number;
  /** Queue admission, ahead of the first replay pass. */
  dequeuedAt?: number;
  /** First replay pass. Unset for a run that never executed. */
  startedAt?: number;
  /** First time the run reached a terminal status. */
  finishedAt?: number;
  /** One record per task body attempt, oldest first. */
  attempts: RunAttemptRecord[];
  /** Latest app pass, for a task an app serves. Absent for a Worker task. */
  session?: RunSessionInfo;
  /** Code the run's passes ran on. Absent when no pass reported a version. */
  version?: RunCodeVersions;
  /** Replay drift the run's passes recorded, oldest first. Absent when none. */
  drift?: RunDriftRecord[];
  /** Since when a `pending-version` run has waited for its task. Absent for every other status. */
  pendingVersion?: RunPendingVersionInfo;
  /**
   * Passes that ended without settling, oldest first. Absent for a run with
   * none.
   */
  interrupted?: RunInterruptedPass[];
  /** The lowest role that sees this run's data, stamped when it was created. */
  dataRole?: "viewer" | "operator" | "admin";
  /**
   * Set when the signed-in role is below the run's `dataRole`: the fields the
   * server withheld. `payloadJson`, `output`, `metadata` and `streams` are then
   * absent, and errors carry their name only.
   */
  redacted?: string[];
  /** For a redacted run: the metadata keys, without values. */
  metadataKeys?: string[];
  /** For a redacted run: how many chunks each stream holds. */
  streamChunks?: Record<string, number>;
  /** How the run started: who, through which request, schedule, parent, replay, batch or bulk action. */
  initiator?: RunInitiator;
  /** Who canceled the run, when the cancel named someone. */
  canceledBy?: RunCanceler;
}

export interface LogLine {
  seq: number;
  pass: number;
  level: string;
  message: string;
  /** SuperJSON-encoded structured data, if provided. */
  data?: string;
  at: number;
}

export interface TaskInfo {
  id: string;
  queue: string;
  kind: "task" | "schedule";
  /** True when the deployed task declares a payload schema. */
  hasSchema: boolean;
  /** App that serves the task. Absent for a task registered in the Worker. */
  app?: string;
}

/**
 * Where a schedule comes from. `code` is declared in the deployment's config;
 * `dynamic` was created at runtime by the customer's app through
 * `schedules.create` or `PUT /api/schedules/:task/:id`.
 */
export type ScheduleKind = "code" | "dynamic";

/** One row of `GET /api/schedules`. */
export interface ScheduleInfo {
  kind: ScheduleKind;
  /**
   * The schedule's id. For a code-defined schedule it is also its task id; a
   * dynamic schedule's id is unique only within its task.
   */
  id: string;
  /**
   * The name the schedule's object answers to: what the kick route takes and
   * what the run index records as a run's schedule origin. A code-defined
   * schedule's key is its id; a dynamic one's is `<task>::<id>`.
   */
  key: string;
  taskId?: string;
  /** Owner label. Dynamic schedules only, and optional there; many share one. */
  externalId?: string;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  active: boolean;
  nextTick?: number;
  /** Dynamic schedules only. */
  createdAt?: number;
  /** Dynamic schedules only: last create, update, pause or resume. */
  updatedAt?: number;
  /**
   * Rows of `removed` only: when a reconcile deactivated this code-defined
   * schedule because the deployed code no longer defines it.
   */
  removedAt?: number;
}

/**
 * One dynamic schedule from `GET /api/schedules/:task/:id`, and what pause
 * and resume answer with.
 */
export interface DynamicScheduleDetail extends ScheduleInfo {
  kind: "dynamic";
  taskId: string;
  /** The stored payload, SuperJSON-encoded like a run's. */
  payloadSuperjson: string;
  tags: string[];
  concurrencyKey?: string;
  /** The last tick that fired. Absent until one has. */
  lastScheduledAt?: number;
}

/** One page of `GET /api/schedules`. */
export interface SchedulesPage {
  /** Code-defined schedules first, then dynamic ones in task and id order. */
  schedules: ScheduleInfo[];
  /**
   * First page only, when code-defined schedules are listed: the ones the
   * code no longer defines, which a reconcile deactivated. Most recent
   * first, at most 100.
   */
  removed?: ScheduleInfo[];
  /** Pass back for the next page. Absent on the last page. */
  cursor?: string;
}

/** What `POST /api/schedules/:key/kick` answers with: the object's armed state. */
export interface ScheduleKickState {
  id: string;
  taskId?: string;
  active: boolean;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  nextTick?: number;
}

export interface SchedulesListParams {
  /** Only this task's schedules. A code-defined schedule's task is its id. */
  task?: string;
  /** Only schedules with this owner label. Code-defined schedules have none. */
  externalId?: string;
  /** Only schedules defined in code, or only ones created at runtime. */
  kind?: "code" | "dynamic";
  cursor?: string;
  /** Rows per page; the route defaults to 100. */
  limit?: number;
}

/** The one environment this deployment serves, from `GET /api/environment`. */
export interface EnvironmentInfo {
  name: string;
  isProduction: boolean;
}

export interface AlertChannelInfo {
  name: string;
  type: string;
}

/** One queue with its depth and limits, summed over the queue's shards. */
export interface QueueInfo {
  name: string;
  pending: number;
  executing: number;
  /** Runs holding no slot while they wait on a sleep, token, or child. */
  parked: number;
  lanes: number;
  paused: boolean;
  concurrency: number;
  rateLimit?: { max: number; per: number };
  shards: number;
}

export type AlertEventType =
  | "run.failed"
  | "schedule.missed"
  | "queue.depth"
  | "run.drifted"
  | "task.missing"
  | "engine.fault"
  | "test";

/** Latest occurrence stored on an alert group. Fields vary by `type`. */
export interface AlertEvent {
  type: AlertEventType;
  at: number;
  taskId?: string;
  runId?: string;
  error?: { name: string; message: string };
  scheduleId?: string;
  missedTicks?: number;
  /** `schedule.missed` only: why the ticks fired nothing, when known. */
  reason?: "payload-missing";
  queue?: string;
  depth?: number;
  threshold?: number;
  /** `run.drifted` and `engine.fault`. */
  kind?: "reordered" | "missing" | "queue.lane-record";
  /** `engine.fault` only. */
  detail?: string;
  stepIds?: string[];
  pass?: number;
  codeVersion?: string;
  previousCodeVersion?: string;
}

/** One open throttle, ack, or snooze group from `GET /api/alerts/groups`. */
export interface AlertGroupRow {
  /** `<rule index>:<event group key>`. Contains colons, so encode it in URLs. */
  key: string;
  /** Absent when the deployment no longer configures the owning rule. */
  rule?: { on: AlertEventType; channels: string[] };
  windowStart: number;
  digestAt: number;
  suppressed: number;
  acked: boolean;
  snoozedUntil?: number;
  lastEvent?: AlertEvent;
}

export interface AlertActivityRow {
  seq: number;
  at: number;
  kind: "alert" | "digest" | "test";
  eventType: string;
  channel: string;
  /** `"gave-up"` marks the last attempt of a delivery that never succeeded. */
  status: "sent" | "failed" | "gave-up";
  detail?: string;
}

/**
 * Signing in. The dashboard holds no credential: the session cookie the
 * handler sets is `HttpOnly`, and same-origin requests carry it. A page load
 * first spends a sign-in link in its address, or exchanges a key an earlier
 * dashboard stored (see `sign-in.ts`), once, in a module-level promise, so
 * React StrictMode's doubled effects can't spend a single-use link twice.
 * Every request waits for it.
 */
let boot: Promise<BootOutcome> | undefined;
/**
 * A key this page sends as a bearer because it has no session: a stored key
 * the server could not exchange on this load (a 503, a network error, a
 * deployment without sessions), or one pasted on a page that can't hold the
 * session cookie. It is kept in memory for this page load only.
 */
let fallbackKey: string | undefined;
/** Where `fallbackKey` came from: a stored key is there again on the next load, a pasted one is not. */
let fallbackFrom: "stored" | "pasted" | undefined;
/** The sign-in link `captureSignInLink` took out of the address, until the boot spends it. */
let pendingLink: string | undefined;

/**
 * Take a sign-in link out of the address bar, before the router renders and
 * redirects `/login` away. `main.tsx` calls it first; the boot spends the link.
 */
export function captureSignInLink(): void {
  const link = linkInLocation(window.location, basePathname());
  if (link === undefined) return;
  pendingLink = link;
  // Out of the address bar before anything else, so it is not bookmarked,
  // shared or posted again by a reload.
  window.history.replaceState(null, "", `${basePathname()}/runs`);
}

/** Whether this page can't hold a session cookie: plain http on an address that isn't this machine. */
export function insecureOrigin(): boolean {
  return sessionsNeedSecureOrigin(window.location);
}

function signInDeps(): SignInDeps {
  return { fetch: (url, init) => fetch(url, init), base: baseUrl(), stores: storesOrNone(), tab: tabOrNone() };
}

/** This tab's `sessionStorage`, or none where site data is blocked. */
function tabOrNone(): SignInDeps["tab"] {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * Whether a key used on this page lasts only until it reloads: the page
 * can't hold a session cookie (`insecureOrigin`), or this tab saw the
 * browser drop one.
 */
export function keyLastsUntilReload(): boolean {
  return insecureOrigin() || cookieNotKept({ tab: tabOrNone() });
}

/** Use `key` as this page's bearer. */
function useFallback(key: string | undefined, from: "stored" | "pasted"): void {
  fallbackKey = key;
  fallbackFrom = key === undefined ? undefined : from;
}

/** What the page load did about signing in. Starts it on the first call. */
export function authBoot(): Promise<BootOutcome> {
  boot ??= (async () => {
    const deps = signInDeps();
    // A link left in the address (a caller that skipped `captureSignInLink`).
    if (pendingLink === undefined) captureSignInLink();
    const link = pendingLink;
    pendingLink = undefined;
    if (link !== undefined) {
      const outcome = await exchangeLink(deps, link);
      if (outcome.ok) return outcome;
      authState = { ...authState, notice: outcome.error, version: authState.version + 1 };
      emitAuth();
      // A key an earlier dashboard stored may still sign this page in.
      const fallback = await migrateStoredKey({ ...deps, insecureOrigin: insecureOrigin() });
      if (fallback.kind === "kept") useFallback(fallback.key, "stored");
      return fallback.kind === "none" ? outcome : fallback;
    }
    const outcome = await migrateStoredKey({ ...deps, insecureOrigin: insecureOrigin() });
    if (outcome.kind === "kept") useFallback(outcome.key, "stored");
    return outcome;
  })();
  return boot;
}

/** Storage can throw where site data is blocked; then there is nothing to migrate. */
function storesOrNone(): SignInDeps["stores"] {
  try {
    return [window.sessionStorage, window.localStorage];
  } catch {
    return [];
  }
}

/**
 * Exchange a pasted key for a session cookie. The key is not stored. On a
 * page that can't hold the cookie (`keyLastsUntilReload`), or when the
 * browser didn't keep it, the key is used from memory for this page load
 * instead, and checked with `GET /api/auth/me` rather than exchanged, so no
 * session is created that the browser can't hold.
 */
export async function signInWithKey(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const deps = signInDeps();
  const noCookie = keyLastsUntilReload();
  let res: Response;
  try {
    res = noCookie
      ? await fetch(`${baseUrl()}/api/auth/me`, { headers: { Authorization: `Bearer ${key}` } })
      : await fetch(`${baseUrl()}/api/auth/login`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ want: ["cookie"] }),
        });
  } catch {
    return { ok: false, error: "could not reach the server" };
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      error: (await runmillUnauthorized(res))
        ? "That key was not accepted."
        : (body.error ?? `sign-in failed (${res.status})`),
    };
  }
  useFallback(noCookie || !(await sessionConfirmed(deps, res)) ? key : undefined, "pasted");
  forgetStoredKey(deps.stores);
  scopedTokens.clear();
  authState = { unauthorized: false, version: authState.version + 1 };
  emitAuth();
  return { ok: true };
}

/**
 * End this session, or every session that began the same way, and show the
 * sign-in screen. When the server can't confirm it, the page stays signed in
 * and the error is returned.
 *
 * The server is always asked first, over the cookie alone, even on a page
 * using a key from memory: the browser may hold a session cookie the page
 * couldn't confirm (a `GET /api/auth/me` that failed), and forgetting the key
 * must not leave it signed in. Runmill's 401 means there was none to end.
 */
export async function signOut(opts: { everywhere?: boolean } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  await authBoot();
  const signedOut = () => {
    useFallback(undefined, "stored");
    forgetStoredKey(storesOrNone());
    scopedTokens.clear();
    authState = { unauthorized: true, notice: "Signed out.", version: authState.version + 1 };
    emitAuth();
    return { ok: true } as const;
  };
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/api/auth/logout`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts.everywhere === true ? { all: true } : {}),
    });
  } catch {
    return { ok: false, error: "Could not reach the server to sign out. This page is still signed in." };
  }
  // A session the sign-in path began: end the proxy's session too (Cloudflare
  // Access's logout, for one), so the next visit asks the identity provider
  // again. Only an https: URL, or one on this page's origin, is followed.
  if (res.ok) {
    const body = (await res.clone().json().catch(() => ({}))) as { signOut?: unknown };
    const next = typeof body.signOut === "string" ? signOutTarget(body.signOut) : undefined;
    if (next !== undefined) {
      signedOut();
      window.location.assign(next);
      return { ok: true };
    }
  }
  // Runmill's own 401: the session had ended already.
  if (res.ok || (await runmillUnauthorized(res))) return signedOut();
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { ok: false, error: `Sign out failed (${res.status}${body.error ? `: ${body.error}` : ""}). This page is still signed in.` };
}

/** Where signing out goes next: an https: URL, or a URL on this page's origin; undefined for anything else. */
function signOutTarget(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw, window.location.href);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" || url.origin === window.location.origin ? url.href : undefined;
}

/** Whether this page is using a key from memory as a bearer, because it has no session. */
export function usingFallbackKey(): boolean {
  return fallbackKey !== undefined;
}

/** Where the key from memory came from, when `usingFallbackKey`. */
export function fallbackKeySource(): "stored" | "pasted" | undefined {
  return fallbackFrom;
}

// Scoped WebSocket tokens, only for a page on a fallback key: a session
// cookie rides the upgrade by itself.
const scopedTokens = new Map<string, Promise<string>>();

// Authentication state consumed through useSyncExternalStore.

export interface AuthState {
  unauthorized: boolean;
  /** Why the sign-in screen is up, when there is something to say: a link that failed, a sign out. */
  notice?: string;
  version: number;
}

let authState: AuthState = { unauthorized: false, version: 0 };
const authListeners = new Set<() => void>();
const emitAuth = () => {
  for (const l of [...authListeners]) l();
};

export const authStore = {
  subscribe(listener: () => void): () => void {
    authListeners.add(listener);
    return () => authListeners.delete(listener);
  },
  getSnapshot(): AuthState {
    return authState;
  },
};

/** `GET /api/auth/methods`: how this mount signs people in. */
export interface AuthMethods {
  environment: string;
  isProduction: boolean;
  open: boolean;
  methods: string[];
  signing: boolean;
  mount: string;
  /** The `runmill login` command for this mount. */
  login: string;
  /**
   * Whether `runmill login` can sign in with Cloudflare credentials here:
   * `"open"` until the first admin key, then `"closed"` for good. `"none"`
   * where the deployment doesn't offer it.
   */
  cloudflareLogin?: "open" | "closed" | "none" | "unavailable";
  /** The host app's sign-in page, when the host app signs people in (`authorize`). */
  loginUrl?: string;
  /** Where **Sign out** sends someone, to end the host app's session. */
  logoutUrl?: string;
  /**
   * The sign-in path a proxy covers (Cloudflare Access, for one), when this
   * mount signs people in there: what to call it, the path to navigate to,
   * and the proxy's logout. `error` says what the deployment lacks for it.
   */
  signIn?: { label: string; issuer: string; login: string; cli: string; logout?: string; error?: string };
}

/** Who this page is signed in as, from `GET /api/auth/me`. */
export interface AuthMe {
  principal?: { id: string; name?: string; role: string; source: string; login?: string; via?: "cookie" | "header" };
  session?: { id: string; kind: string; expiresAt: number };
}

/** One row of `GET /api/sessions`. */
export interface SessionRow {
  id: string;
  kind: "browser" | "cli";
  principal: { id?: string; name?: string; role?: string; login?: string };
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleUntil?: number;
  userAgent?: string;
  current: boolean;
}

/**
 * One Standard Schema complaint about a payload, as the trigger and replay
 * routes return them. `path` is the field it applies to; a top level issue has
 * none.
 */
export interface PayloadIssue {
  message: string;
  path?: Array<string | number | { key: string | number }>;
}

/** Field path of an issue as dotted text, or "" for a top level one. */
export function issuePath(issue: PayloadIssue): string {
  return (issue.path ?? [])
    .map((seg) => String(typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg))
    .join(".");
}

export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    message: string,
    /** Schema issues on a 400 from a route that validates a payload. */
    readonly issues?: PayloadIssue[]
  ) {
    super(message);
  }
}

/**
 * A same-origin request with this page's credentials (its cookie, or a key
 * from memory), answered as is. `call` reads it; the Settings actions in
 * `admin-keys.ts` take it so they can be tested without a browser.
 */
export async function request(path: string, init?: RequestInit): Promise<Response> {
  await authBoot();
  const key = fallbackKey;
  return fetch(`${baseUrl()}${path}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...init?.headers,
    },
  });
}

/**
 * Tell everything that reads the sign-in state to read it again: the banners
 * after Cloudflare sign-in closes or the first admin key is created.
 */
export function authChanged(): void {
  authState = { ...authState, version: authState.version + 1 };
  emitAuth();
}

/** What `admin-keys.ts` needs of this page. */
export const keyDeps = (): KeyDeps => ({ request, signIn: signInWithKey });

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  await authBoot();
  // The key this request is sent with, which a 401 then shows no longer works.
  const key = fallbackKey;
  const res = await request(path, init);
  if (res.status === 401) {
    // Only Runmill's own 401 signs the page out. Middleware in front of the
    // mount (an expired app session, say) can answer 401 too, and that says
    // nothing about this page's session.
    if (await runmillUnauthorized(res)) {
      // A stored key that is refused no longer works: it is not tried again.
      if (key !== undefined && key === fallbackKey) {
        useFallback(undefined, "stored");
        forgetStoredKey(storesOrNone());
      }
      // Only a change is announced: every poller refetches on one, and each
      // refetch would 401 again.
      if (!authState.unauthorized) {
        authState = { unauthorized: true, notice: authState.notice, version: authState.version + 1 };
        emitAuth();
      }
    }
    throw new ApiError(401, "unauthorized");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      issues?: PayloadIssue[];
    };
    throw new ApiError(res.status, body.error ?? `request failed (${res.status})`, body.issues);
  }
  return res.json() as Promise<T>;
}

/**
 * A run-scoped token for a WebSocket, on a page that is using a stored key
 * as a bearer (`usingFallbackKey`). A page signed in with its cookie needs
 * none: the cookie rides the upgrade. Pass `refresh` after a failed
 * connection to drop a stale or expired token.
 */
export function scopedToken(scope: string, opts: { refresh?: boolean } = {}): Promise<string> {
  if (opts.refresh === true) scopedTokens.delete(scope);
  const cached = scopedTokens.get(scope);
  if (cached !== undefined) return cached;
  const pending = call<{ token: string }>("/api/tokens", {
    method: "POST",
    body: JSON.stringify({ scope }),
  })
    .then((r) => r.token)
    .catch((err: unknown) => {
      scopedTokens.delete(scope);
      throw err;
    });
  scopedTokens.set(scope, pending);
  return pending;
}

/** Decode a SuperJSON string for display. Return the raw string if decoding fails. */
export function decodeSuperjson(encoded: string | undefined): unknown {
  if (encoded === undefined) return undefined;
  try {
    return superjson.parse(encoded);
  } catch {
    return encoded;
  }
}

export interface RunsListParams {
  task?: string;
  status?: RunStatus;
  /** A duration window ending now (`"24h"`), or an absolute ISO start. */
  since?: string;
  /** Where the window ends, same forms as `since`. Unset leaves it open. */
  until?: string;
  tag?: string;
  /** Keep only runs no other run triggered. Sent as `root=1`. */
  root?: boolean;
  /** Exact fairness lane, sent as `ckey`. */
  concurrencyKey?: string;
  /** Exact schedule key (`ScheduleInfo.key`), sent as `schedule`. */
  scheduleKey?: string;
  /** Exact batch id. The wire key matches the field, so it needs no mapping. */
  batch?: string;
  /** Keep only runs a pass recorded replay drift on. Sent as `drifted=1`. */
  drifted?: boolean;
  /** Exact code version id of the run's most recent pass. Sent as `codeVersion`. */
  codeVersion?: string;
  /**
   * Rows wanted. The route answers at most `RUNS_PAGE_MAX` per request, so a
   * larger limit is read as several pages, one after another.
   */
  limit?: number;
  /** Start after this cursor: the `next` of the page before. */
  after?: string;
}

/** The most rows `GET /api/runs` returns per request. */
export const RUNS_PAGE_MAX = 1_000;

/**
 * Trigger options the HTTP route accepts alongside the payload. Every field is
 * optional and omitted rather than sent empty, because the route reads a
 * missing key as "use the task's own setting".
 */
export interface TriggerOptions {
  /** Deduplication key. A repeat within the window returns the first run. */
  idempotencyKey?: string;
  /** Duration string, such as `"30s"` or `"2h"`, before the run is queued. */
  delay?: string;
  tags?: string[];
  /** Fairness lane the run dispatches through. */
  concurrencyKey?: string;
}

export const api = {
  auth: {
    methods: () => call<AuthMethods>("/api/auth/methods"),
    me: () => call<AuthMe>("/api/auth/me"),
  },
  keys: {
    list: async (): Promise<KeyRow[]> => (await call<{ keys: KeyRow[] }>("/api/keys")).keys,
  },
  audit: {
    /** A page of the audit log, newest first; pass `next` back as `before` for the page after. */
    list: (query: AuditQuery = {}) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") params.set(key, String(value));
      }
      const qs = params.toString();
      return call<{ entries: AuditEntry[]; next?: number }>(`/api/audit${qs === "" ? "" : `?${qs}`}`);
    },
  },
  sessions: {
    list: async (): Promise<SessionRow[]> => (await call<{ sessions: SessionRow[] }>("/api/sessions")).sessions,
    revoke: (id: string) => call<{ ended: number }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  },
  runs: {
    /**
     * Runs matching `opts`, newest listed first, and `next`, where the listing
     * stopped. Pages of at most `RUNS_PAGE_MAX` are read one after another
     * until `limit` rows or the start of the window. One request reads at most
     * the server's read budget of index objects, and a request that spends it
     * first answers a short page with a `next`; `reads` is how many of those
     * to follow (1 by default), so a sparse filter over a long window answers
     * with what it found and a `next` instead of reading the whole window.
     */
    page: async (
      opts: RunsListParams & { reads?: number } = {}
    ): Promise<{ runs: RunListRow[]; next?: string }> => {
      const params = new URLSearchParams();
      // `root` is a flag the API reads as the literal "1", and the two key
      // filters have shorter names on the wire than in this client.
      const { root, drifted, concurrencyKey, scheduleKey, limit, reads, ...rest } = opts;
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) params.set(k, String(v));
      }
      if (root === true) params.set("root", "1");
      if (drifted === true) params.set("drifted", "1");
      if (concurrencyKey !== undefined) params.set("ckey", concurrencyKey);
      if (scheduleKey !== undefined) params.set("schedule", scheduleKey);
      // A run whose row moved while the pages were read can come back twice;
      // the first one counts.
      const want = limit ?? 100;
      const rows: RunListRow[] = [];
      const seen = new Set<string>();
      let short = 0;
      for (;;) {
        const pageLimit = Math.min(RUNS_PAGE_MAX, want - rows.length);
        params.set("limit", String(pageLimit));
        const page = await call<{ runs: RunListRow[]; next?: string }>(`/api/runs?${params}`);
        for (const row of page.runs) {
          if (seen.has(row.runId)) continue;
          seen.add(row.runId);
          rows.push(row);
        }
        if (page.next === undefined || rows.length >= want) return { runs: rows, next: page.next };
        if (page.runs.length < pageLimit && ++short >= (reads ?? 1)) return { runs: rows, next: page.next };
        params.set("after", page.next);
      }
    },
    /** The rows of `page`, for a caller that reads a short window. */
    list: (opts: RunsListParams = {}) => api.runs.page(opts).then((p) => p.runs),
    get: (runId: string, withLogs = false) =>
      call<{ run: RunDetail; logs?: LogLine[] }>(
        `/api/runs/${encodeURIComponent(runId)}${withLogs ? "?logs=1" : ""}`
      ),
    /**
     * The waterfall view: lifecycle stamps, a flat span list, log lines, and
     * child runs. `logs` caps how many lines come back; the engine applies its
     * own cap when it is left off.
     */
    trace: (runId: string, opts: { logs?: number } = {}) => {
      const qs = opts.logs === undefined ? "" : `?logs=${opts.logs}`;
      return call<{ trace: RunTrace }>(
        `/api/runs/${encodeURIComponent(runId)}/trace${qs}`
      ).then((r) => r.trace);
    },
    cancel: (runId: string) =>
      call<{ canceled: boolean }>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      }),
    /**
     * Start the run again. Without `payload` the stored payload is reused as
     * recorded. With it, the value replaces the payload and the task's schema
     * validates it, so a mismatch answers 400 with an issue list.
     */
    replay: (runId: string, opts: { payload?: unknown } = {}) =>
      call<{ runId: string }>(`/api/runs/${encodeURIComponent(runId)}/replay`, {
        method: "POST",
        body: "payload" in opts ? JSON.stringify({ payload: opts.payload }) : undefined,
      }),
  },
  queues: {
    list: () => call<{ queues: QueueInfo[] }>(`/api/queues`).then((r) => r.queues),
    pause: (name: string) =>
      call<{ queue: QueueInfo }>(`/api/queues/${encodeURIComponent(name)}/pause`, {
        method: "POST",
      }).then((r) => r.queue),
    resume: (name: string) =>
      call<{ queue: QueueInfo }>(`/api/queues/${encodeURIComponent(name)}/resume`, {
        method: "POST",
      }).then((r) => r.queue),
  },
  metrics: {
    /**
     * Runs by status over the range, in 24 zero-filled grid-aligned buckets,
     * plus per-task duration percentiles. Both are aggregated inside the index
     * objects, so the payload stays small whatever the run volume.
     */
    runs: (range: MetricsRange) =>
      call<{ metrics: RunsMetrics }>(`/api/metrics/runs?range=${range}`).then((r) => r.metrics),
    /**
     * Depth samples per queue, shards summed. Shards sample when they
     * dispatch, so a quiet queue reports few points or none at all.
     */
    queues: (range: MetricsRange) =>
      call<{ metrics: QueuesMetrics }>(`/api/metrics/queues?range=${range}`).then(
        (r) => r.metrics
      ),
  },
  batches: {
    /**
     * Batches in this environment, newest first, read from the directory hub.
     * The directory is written when a batch seals, is canceled, and settles, so
     * a row's counters are as of its last status change; open a batch for live
     * numbers. It is capped at the newest 2,000 batches.
     */
    list: (limit = 100) =>
      call<{ batches: BatchDirectoryRow[] }>(`/api/batches?limit=${limit}`).then(
        (r) => r.batches
      ),
    /**
     * One batch's headline, its member runs, and, while its object is still
     * there, live progress. `source` says which of the three the headline came
     * from, and a batch retention has pruned answers `directory` with final
     * counters and no member outcomes left.
     */
    get: (batchId: string, limit = 100) =>
      call<BatchDetail>(`/api/batches/${encodeURIComponent(batchId)}?limit=${limit}`),
  },

  bulk: {
    /**
     * Bulk actions in this environment, newest first, from the directory hub.
     * Like the batch directory it is written on status changes and capped at
     * the newest 2,000 actions.
     */
    list: (limit = 100) =>
      call<{ actions: BulkDirectoryRow[] }>(`/api/bulk?limit=${limit}`).then((r) => r.actions),
    /**
     * One action's live record and a page of its targets. Counters come from
     * the action's own object, so they are live rather than as fresh as the
     * last directory write.
     */
    get: (bulkId: string, opts: { cursor?: number; limit?: number } = {}) => {
      const params = new URLSearchParams();
      if (opts.cursor !== undefined) params.set("cursor", String(opts.cursor));
      if (opts.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.size > 0 ? `?${params}` : "";
      return call<BulkDetail>(`/api/bulk/${encodeURIComponent(bulkId)}${qs}`);
    },
    /**
     * Start an action over a selection of run ids. It skips the confirmation
     * gate, because the caller already chose the runs, and begins acting at
     * once.
     */
    start: (kind: BulkKind, runIds: string[], name?: string) =>
      call<{ bulkId: string }>(`/api/bulk`, {
        method: "POST",
        body: JSON.stringify({ kind, name, runIds }),
      }),
    /**
     * Start an action over everything a filter matches. The action resolves its
     * targets from the index and then waits at `awaiting-confirmation` holding
     * the true matched count, so nothing is touched until `confirm`.
     */
    startFilter: (kind: BulkKind, filter: BulkFilter, name?: string) =>
      call<{ bulkId: string }>(`/api/bulk`, {
        method: "POST",
        body: JSON.stringify({ kind, name, filter }),
      }),
    /** Let a filter action act on what it resolved. */
    confirm: (bulkId: string) =>
      call<{ bulk: BulkRecord }>(`/api/bulk/${encodeURIComponent(bulkId)}/confirm`, {
        method: "POST",
      }).then((r) => r.bulk),
    /**
     * Stop an action. Before it acts this discards it; while it is acting it
     * stops issuing new operations and records the rest as skipped. Operations
     * already issued are not undone.
     */
    abort: (bulkId: string) =>
      call<{ bulk: BulkRecord }>(`/api/bulk/${encodeURIComponent(bulkId)}/abort`, {
        method: "POST",
      }).then((r) => r.bulk),
  },
  tasks: {
    list: () => call<{ tasks: TaskInfo[] }>(`/api/tasks`).then((r) => r.tasks),
    /**
     * Start a run. The options mirror the fields the trigger route reads off
     * the body, so an unset one is simply left out and the engine's own
     * default applies. A task with a schema answers 400 with its issue list.
     */
    trigger: (taskId: string, payload: unknown, opts: TriggerOptions = {}) =>
      call<{ runId: string; deduplicated: boolean }>(
        `/api/tasks/${encodeURIComponent(taskId)}/trigger`,
        { method: "POST", body: JSON.stringify({ payload, ...opts }) }
      ),
  },
  schedules: {
    /**
     * One page of schedules, code-defined first and then dynamic ones. The
     * filters are applied by the route, so a page holds `limit` matching rows
     * at most; follow `cursor` for the next one.
     */
    list: (opts: SchedulesListParams = {}) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts)) {
        if (v !== undefined) params.set(k, String(v));
      }
      const qs = params.size > 0 ? `?${params}` : "";
      return call<SchedulesPage>(`/api/schedules${qs}`);
    },
    /** One dynamic schedule with its payload, tags and concurrency key. */
    get: (taskId: string, id: string) =>
      call<{ schedule: DynamicScheduleDetail }>(
        `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}`
      ).then((r) => r.schedule),
    /** Stop a dynamic schedule firing. It keeps its spec and payload. */
    pause: (taskId: string, id: string) =>
      call<{ schedule: DynamicScheduleDetail }>(
        `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}/pause`,
        { method: "POST" }
      ).then((r) => r.schedule),
    /** Restart a paused dynamic schedule from its next tick. */
    resume: (taskId: string, id: string) =>
      call<{ schedule: DynamicScheduleDetail }>(
        `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}/resume`,
        { method: "POST" }
      ).then((r) => r.schedule),
    /** Delete a dynamic schedule. Runs it already created are untouched. */
    delete: (taskId: string, id: string) =>
      call<{ deleted: boolean }>(
        `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      ),
    /**
     * Run the schedule's tick now and re-arm its alarm, the recovery the alert
     * hub's watchdog performs. A schedule whose next tick is still ahead
     * re-arms without producing a run. Takes the row's `key`, not its `id`,
     * which is what names a dynamic schedule's object.
     */
    kick: (key: string) =>
      call<{ schedule: ScheduleKickState }>(`/api/schedules/${encodeURIComponent(key)}/kick`, {
        method: "POST",
      }).then((r) => r.schedule),
  },
  environment: {
    /** The one environment this deployment serves. */
    get: () => call<EnvironmentInfo>(`/api/environment`),
  },
  waitpoints: {
    /**
     * Open waitpoint tokens, newest first. The directory behind this is
     * written best effort and capped, so the list is a view of what is
     * outstanding rather than a ledger of every token that ever existed.
     */
    list: (limit = 200) =>
      call<{ waitpoints: WaitpointRow[] }>(`/api/waitpoints?limit=${limit}`).then(
        (r) => r.waitpoints
      ),
    /** One token's row, plus whether a completion is waiting for a run. */
    get: (tokenId: string) =>
      call<{ waitpoint: WaitpointRow; buffered: boolean }>(
        `/api/waitpoints/${encodeURIComponent(tokenId)}`
      ),
    complete: (tokenId: string, payload: unknown) =>
      call(`/api/waitpoints/${encodeURIComponent(tokenId)}/complete`, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
  },
  alerts: {
    channels: () => call<{ channels: AlertChannelInfo[] }>(`/api/alerts/channels`).then((r) => r.channels),
    activity: (limit = 100) =>
      call<{ activity: AlertActivityRow[] }>(`/api/alerts/activity?limit=${limit}`).then(
        (r) => r.activity
      ),
    groups: () => call<{ groups: AlertGroupRow[] }>(`/api/alerts/groups`).then((r) => r.groups),
    ack: (key: string) =>
      call<{ group: AlertGroupRow }>(`/api/alerts/groups/${encodeURIComponent(key)}/ack`, {
        method: "POST",
      }).then((r) => r.group),
    snooze: (key: string, duration: string) =>
      call<{ group: AlertGroupRow }>(`/api/alerts/groups/${encodeURIComponent(key)}/snooze`, {
        method: "POST",
        body: JSON.stringify({ for: duration }),
      }).then((r) => r.group),
    test: (channel: string) =>
      call<{ ok: boolean; error?: string }>(`/api/alerts/test`, {
        method: "POST",
        body: JSON.stringify({ channel }),
      }).catch((err: unknown) => {
        // Return a channel delivery failure as a test result.
        if (err instanceof ApiError && err.status === 502) {
          return { ok: false, error: err.message };
        }
        throw err;
      }),
  },
};
