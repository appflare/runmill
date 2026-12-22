/**
 * Worker-side view of the apps that serve task code over HTTP: registering a
 * manifest, pushing the queue limits and schedules it declares, and finding
 * the app behind a task id the Worker itself does not register.
 */
import {
  appsDOName,
  CONNECT_URL_PREFIX,
  HEADERS,
  isRole,
  poolDOName,
  queueShardDOName,
  queueShardKey,
  retryDOCall,
  scheduleDOName,
  VERCEL_BYPASS_HEADER,
  type AppManifest,
  type AppRecord,
  type AppTaskRoute,
  type QueueConfig,
  type RunnerInstance,
  type ScheduleState,
} from "@runmill/engine";
import { forgetAppRoles } from "./app-roles-cache";
import { configureSdk, sdkConfig } from "./config";
import { ambientContext } from "./context";
import { isLoopbackHost, resolveEnvInfo, resolveTarget } from "./env";
import { queueShardsOf } from "./queue";
import { TaskHandle } from "./task";

interface AppsHubStub {
  registerApp(args: {
    env: string;
    manifest: AppManifest;
    bypass?: string;
  }): Promise<{ changed: boolean; owed?: string }>;
  settleApp(args: { env: string; app: string; owed: string }): Promise<void>;
  listApps(args: { env: string }): Promise<AppRecord[]>;
  resolveAppTask(args: { env: string; taskId: string }): Promise<AppTaskRoute | undefined>;
  removeApp(args: { env: string; app: string }): Promise<boolean>;
}

interface QueueConfigStub {
  configureQueue(args: { env: string; queue: string; config: QueueConfig }): Promise<void>;
  wakePendingVersion(args: { env: string; queue: string; taskIds: string[] }): Promise<number>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active: boolean;
  }): Promise<ScheduleState>;
}

const hub = (ns: DurableObjectNamespace, envName: string): AppsHubStub =>
  ns.get(ns.idFromName(appsDOName(envName))) as unknown as AppsHubStub;

/**
 * Deployments this isolate has already seen register, by app URL, so an
 * app-originated trigger costs no registry read while nothing changed.
 */
const seenDeployments = new Map<string, string>();

/** Make the app's queues known to trigger-time overrides and shard routing. */
function adoptQueues(queues: Record<string, QueueConfig>): void {
  const current = sdkConfig();
  const names = new Set(current.queues);
  for (const name of Object.keys(queues)) names.add(name);
  configureSdk({
    queues: [...names],
    queueConfigs: { ...queues, ...current.queueConfigs },
  });
}

/**
 * An app registration refused for what it asks, not for the state it meets:
 * a URL the engine won't send passes to, or a manifest of the wrong shape.
 * The handler answers 400.
 */
export class AppRegistrationError extends Error {
  override readonly name = "AppRegistrationError";
}

/** How long a manifest fetch may take, and how large its answer may be. */
export const MANIFEST_FETCH_MS = 5_000;
export const MANIFEST_MAX_BYTES = 1_000_000;

/** Whether `host` (a URL's hostname) is an IP address in a private, loopback, link-local or unspecified range. */
export function isPrivateAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (!h.includes(":")) return false;
  // An IPv4 address written as IPv6 is judged as the IPv4 address.
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (mapped !== null) return isPrivateAddress(mapped[1]!);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hex !== null) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
}

/**
 * Check an app URL: what the engine will send every pass of the app's tasks
 * to, payloads included, or fetch a manifest from.
 *
 * - `connect:<app>`, exactly, for a manifest whose passes go to the app's
 *   connected runners, when `connect` allows it (a manifest's own `url`,
 *   never the URL header, which the engine fetches from).
 * - Otherwise `https:`, with no user name or password, and a host that is
 *   not an IP address in a private, loopback or link-local range. Outside
 *   production a loopback host may also be plain `http:`, as `next dev` is.
 *
 * Throws an `AppRegistrationError` that says which rule the URL breaks.
 */
export function checkAppUrl(
  value: string,
  opts: { app: string; isProduction: boolean; connect: boolean; what: string }
): void {
  const refuse = (why: string): never => {
    throw new AppRegistrationError(`${opts.what} ${JSON.stringify(value)} is refused: ${why}`);
  };
  if (value.startsWith(CONNECT_URL_PREFIX)) {
    if (!opts.connect) refuse("the engine fetches a manifest from it, so it must be an https: URL");
    if (value !== `${CONNECT_URL_PREFIX}${opts.app}`) refuse(`a connect: URL names its own app: "${CONNECT_URL_PREFIX}${opts.app}"`);
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("it is not a URL");
  }
  if (url.username !== "" || url.password !== "") refuse("it carries a user name or password");
  const loopback = isLoopbackHost(url.hostname);
  if (loopback) {
    if (opts.isProduction) refuse("a production engine sends passes only to a public https: host");
    if (url.protocol !== "https:" && url.protocol !== "http:") refuse("it must be an http(s) URL");
    return;
  }
  if (url.protocol !== "https:") {
    refuse(opts.isProduction ? "it must be https:" : "it must be https:, or http: on a loopback host outside production");
  }
  if (isPrivateAddress(url.hostname)) refuse("its host is a private, loopback or link-local address");
}

/** The engine's environment for `env`, or the ambient one. */
function envInfoOf(env: unknown): { isProduction: boolean } {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  return resolveEnvInfo(vars ?? {});
}

/**
 * Check a manifest's shape before the hub sees it: its URL (`checkAppUrl`),
 * task ids without `::`, and each task's `dataRole`.
 */
export function checkManifest(manifest: AppManifest, opts: { isProduction: boolean }): void {
  if (typeof manifest.app !== "string" || manifest.app === "") throw new AppRegistrationError("the manifest names no app");
  if (typeof manifest.url !== "string") throw new AppRegistrationError("the manifest has no url");
  checkAppUrl(manifest.url, { app: manifest.app, isProduction: opts.isProduction, connect: true, what: "the manifest's url" });
  for (const task of manifest.tasks) {
    if (typeof task?.id !== "string" || task.id === "") throw new AppRegistrationError("every task in the manifest needs an id");
    // `::` separates a dynamic schedule's task id from its own id.
    if (task.id.includes("::")) {
      throw new AppRegistrationError(`task id "${task.id}" holds "::", which separates a task id from a dynamic schedule's id`);
    }
    if (task.dataRole !== undefined && !isRole(task.dataRole)) {
      throw new AppRegistrationError(
        `task "${task.id}": dataRole must be "viewer", "operator" or "admin" (got ${JSON.stringify(task.dataRole)})`
      );
    }
  }
}

/**
 * Register an app: store its manifest, push the queue limits it declared to
 * every shard of those queues, arm its schedules, and put back in line the
 * runs that parked as `pending-version` because nothing served its tasks.
 * Idempotent, and cheap when the manifest did not change.
 *
 * The hub stores the manifest first and remembers that the queue limits and
 * schedules are owed until this function confirms them. A registration whose
 * later steps threw is therefore done again in full by the next one, even
 * though the manifest it sends is no longer a change: nothing else would ever
 * push those limits or arm those schedules.
 *
 * Waking parked runs rides on that debt without being part of it. Only a
 * changed manifest can bring a task back, and a changed manifest always
 * leaves work owed, so every registration that finds work owed wakes: the
 * one that made the change, and a later one that repeats it after the first
 * threw before it got to the wake. A wake that fails is logged rather than
 * thrown and is not owed: each queue shard holding such runs checks for
 * their tasks on its own ladder, which finds them within the hour at the
 * latest.
 */
export async function registerApp(
  env: unknown,
  manifest: AppManifest,
  bypass?: string
): Promise<{ changed: boolean }> {
  const { envName, ns } = resolveTarget(env, "registerApp");
  checkManifest(manifest, envInfoOf(env));
  const result = await retryDOCall(() => hub(ns, envName).registerApp({ env: envName, manifest, bypass }));
  // This isolate reads the new `dataRole`s at once; others within a minute.
  forgetAppRoles(envName);
  adoptQueues(manifest.queues);
  if (!result.owed) {
    if (manifest.deploymentId) seenDeployments.set(manifest.url, manifest.deploymentId);
    return { changed: result.changed };
  }
  for (const [name, config] of Object.entries(manifest.queues)) {
    const shards = config.shards ?? 1;
    for (let shard = 0; shard < shards; shard++) {
      await retryDOCall(() => {
        const stub = ns.get(ns.idFromName(queueShardDOName(envName, name, shard))) as unknown as QueueConfigStub;
        return stub.configureQueue({ env: envName, queue: queueShardKey(name, shard), config });
      });
    }
  }
  // A schedule is armed unless its `enabled` predicate refused this
  // environment: the app ran the predicate against the engine's environment
  // name and sent the answer as `active`. A registration that flips the
  // answer changes the manifest, so it owes this step and is applied here.
  //
  // No `version` is sent. The same-version rule keeps two Worker versions
  // from undoing each other's specification of a schedule their own code
  // defines. Here the specification comes from the app's manifest, so every
  // Worker version applies the same one, and a refusal from an object on the
  // other version would only leave the app's schedules unarmed once this
  // registration settles.
  for (const task of manifest.tasks) {
    if (task.kind !== "schedule" || !task.schedule) continue;
    await retryDOCall(() => {
      const stub = ns.get(ns.idFromName(scheduleDOName(envName, task.id))) as unknown as ScheduleStub;
      return stub.configureSchedule({
        env: envName,
        key: task.id,
        taskId: task.id,
        queue: task.queue,
        cron: task.schedule!.cron,
        everyMs: task.schedule!.everyMs,
        timezone: task.schedule!.timezone,
        active: task.schedule!.active !== false,
      });
    });
  }
  const owed = result.owed;
  await retryDOCall(() => hub(ns, envName).settleApp({ env: envName, app: manifest.app, owed }));
  if (manifest.deploymentId) seenDeployments.set(manifest.url, manifest.deploymentId);
  await wakeServedTasks(ns, envName, manifest).catch((err) =>
    console.warn(
      `[runmill] app "${manifest.app}": waking its parked runs failed; ` +
        `their queue shards' own checks will find the tasks`,
      err
    )
  );
  return { changed: result.changed };
}

/**
 * Wake the runs of the manifest's tasks that parked as `pending-version`, on
 * every shard of the queue each task dispatches through. The queue puts them
 * back in line rather than starting them, so a lane's concurrency, the rate
 * limit, and a pause hold however many come back at once.
 *
 * The shard count is the one a trigger routes by: the Worker's own config for
 * the queue when it has one, then the manifest's. `registerApp` adopts the
 * manifest's queues before calling this, so a queue configured in the Worker
 * rather than the manifest is woken on every shard it really has.
 *
 * Only a registration with work owed gets here: one that changed the
 * manifest, or one repeating a change whose first attempt threw. Those are
 * also the only kinds that can bring a task back, because a task is missing
 * only while no stored manifest lists it. A shard that never held anything
 * answers without creating storage. A run that was triggered on
 * a queue other than its task's default is not reached here; its shard's own
 * check finds the task within that shard's ladder, an hour at most.
 *
 * This costs one subrequest per shard of each distinct queue the tasks use,
 * on top of the registration's other calls: one to the hub before and one
 * after, one per shard of each queue the manifest declares, and one per
 * schedule. An app whose queues add up to about twenty shards still fits the
 * Workers Free plan's 50; past that, the registration needs a paid plan, and
 * a run it could not wake is still found by its shard's check.
 *
 * A wake that fails stops here and is not repeated once the registration
 * has settled; the shards' checks cover what it did not reach.
 */
async function wakeServedTasks(
  ns: DurableObjectNamespace,
  envName: string,
  manifest: AppManifest
): Promise<void> {
  const byQueue = new Map<string, { shards: number; taskIds: string[] }>();
  for (const task of manifest.tasks) {
    const declared = task.queueConfig ? queueSettingsFromConfig(task.queueConfig) : undefined;
    const shards = queueShardsOf(task.queue, declared);
    const entry = byQueue.get(task.queue) ?? { shards, taskIds: [] };
    entry.taskIds.push(task.id);
    byQueue.set(task.queue, entry);
  }
  for (const [name, { shards, taskIds }] of byQueue) {
    for (let shard = 0; shard < shards; shard++) {
      await retryDOCall(() => {
        const stub = ns.get(ns.idFromName(queueShardDOName(envName, name, shard))) as unknown as QueueConfigStub;
        return stub.wakePendingVersion({ env: envName, queue: queueShardKey(name, shard), taskIds });
      });
    }
  }
}

/** Runners connected to the environment's pool, with what each one holds. */
export async function listRunners(env: unknown): Promise<RunnerInstance[]> {
  const { envName, ns } = resolveTarget(env, "listRunners");
  const pool = ns.get(ns.idFromName(poolDOName(envName))) as unknown as {
    listRunners(args: { env: string }): Promise<RunnerInstance[]>;
  };
  return retryDOCall(() => pool.listRunners({ env: envName }));
}

export async function listApps(env: unknown): Promise<AppRecord[]> {
  const { envName, ns } = resolveTarget(env, "listApps");
  return retryDOCall(() => hub(ns, envName).listApps({ env: envName }));
}

export async function removeApp(env: unknown, app: string): Promise<boolean> {
  const { envName, ns } = resolveTarget(env, "removeApp");
  const removed = await retryDOCall(() => hub(ns, envName).removeApp({ env: envName, app }));
  forgetAppRoles(envName);
  return removed;
}

/**
 * Fetch an app's manifest from its route and register it. The request names
 * this environment, which the app evaluates its schedules' `enabled`
 * predicates against.
 *
 * `app` is the app the caller is granted and named in `x-runmill-app`: the
 * manifest must name the same one, so what a URL answers can't register an
 * app the caller wasn't granted. The URL must be one the engine sends passes
 * to (`checkAppUrl`, never `connect:`), and the fetch follows no redirects,
 * gives up after 5 seconds and reads at most 1 MB.
 */
export async function refreshApp(
  env: unknown,
  appUrl: string,
  bypass?: string,
  app?: string
): Promise<{ changed: boolean } | undefined> {
  const { envName } = resolveTarget(env, "refreshApp");
  const info = envInfoOf(env);
  try {
    checkAppUrl(appUrl, { app: app ?? "", isProduction: info.isProduction, connect: false, what: "the app URL" });
  } catch (err) {
    console.warn(`[runmill] ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
  const headers: Record<string, string> = { accept: "application/json", [HEADERS.env]: envName };
  if (bypass) headers[VERCEL_BYPASS_HEADER] = bypass;
  let res: Response;
  try {
    res = await (sdkConfig().appsFetch ?? fetch)(appUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(MANIFEST_FETCH_MS),
    });
  } catch (err) {
    console.warn(`[runmill] could not reach app at ${appUrl} within ${MANIFEST_FETCH_MS / 1000} s`, err);
    return undefined;
  }
  if (res.status >= 300 && res.status < 400) {
    console.warn(`[runmill] app at ${appUrl} answered a manifest request with a redirect, which is not followed`);
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!res.ok) {
    console.warn(`[runmill] app at ${appUrl} answered ${res.status} to a manifest request`);
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  let manifest: AppManifest;
  try {
    manifest = JSON.parse(await readCapped(res, MANIFEST_MAX_BYTES)) as AppManifest;
  } catch (err) {
    console.warn(`[runmill] app at ${appUrl} did not return a manifest: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
  if (manifest === null || typeof manifest !== "object" || manifest.version !== 1 || !Array.isArray(manifest.tasks)) {
    console.warn(`[runmill] app at ${appUrl} did not return a manifest`);
    return undefined;
  }
  if (app !== undefined && manifest.app !== app) {
    console.warn(
      `[runmill] app at ${appUrl} answered with a manifest for app ${JSON.stringify(manifest.app)}, ` +
        `not ${JSON.stringify(app)} as the request named; it is not registered`
    );
    return undefined;
  }
  return registerApp(env, manifest, bypass);
}

/** A response body as text, refusing one longer than `max` bytes without reading past it. */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the manifest is larger than ${max} bytes`);
  }
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`the manifest is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** What an app-originated request says about the app it came from. */
export interface AppIdentity {
  app?: string;
  appUrl?: string;
  deploymentId?: string;
  bypass?: string;
}

/**
 * Keep the registry current with the app a request came from. A deployment
 * this isolate has not seen registers itself by having its manifest fetched,
 * which is how a fresh deploy, a preview, or a local `next dev` shows up
 * without a step of its own.
 */
export async function noticeApp(env: unknown, identity: AppIdentity): Promise<void> {
  // The handler notices an app only for a caller granted it, which names it.
  if (!identity.appUrl || !identity.app) return;
  const deployment = identity.deploymentId ?? "";
  if (seenDeployments.get(identity.appUrl) === deployment) return;
  const { envName, ns } = resolveTarget(env, "noticeApp");
  const apps = await retryDOCall(() => hub(ns, envName).listApps({ env: envName }));
  const known = apps.find((a) => a.url === identity.appUrl && a.app === identity.app);
  // A registration still settling is redone below, so a step that failed on
  // the first try is not skipped because the deployment looks familiar.
  if (known && (known.deploymentId ?? "") === deployment && !known.settling) {
    seenDeployments.set(identity.appUrl, deployment);
    adoptQueues(Object.fromEntries(known.tasks.filter((t) => t.queueConfig).map((t) => [t.queue, t.queueConfig!])));
    return;
  }
  const result = await refreshApp(env, identity.appUrl, identity.bypass, identity.app);
  if (result) seenDeployments.set(identity.appUrl, deployment);
}

/**
 * A handle for a task an app serves, so the trigger routes can start it the
 * way they start a registered task. Its body throws: nothing in the Worker
 * ever runs it, because the engine dispatches the run to the app.
 */
export async function appTaskHandle(
  env: unknown,
  taskId: string,
  identity: AppIdentity = {}
): Promise<TaskHandle<unknown, unknown> | undefined> {
  const { envName, ns } = resolveTarget(env, "appTaskHandle");
  let route = await retryDOCall(() => hub(ns, envName).resolveAppTask({ env: envName, taskId }));
  if (!route && identity.appUrl && identity.app) {
    // The app that asked may be newer than what the registry holds. A
    // registration refused (its URL, its queues) leaves the task unknown,
    // which the trigger answers as such, and is logged.
    await refreshApp(env, identity.appUrl, identity.bypass, identity.app).catch((err) =>
      console.warn(`[runmill] app "${identity.app}": registering it from its trigger failed`, err)
    );
    route = await retryDOCall(() => hub(ns, envName).resolveAppTask({ env: envName, taskId }));
  }
  if (!route) return undefined;
  if (route.task.queueConfig) adoptQueues({ [route.task.queue]: route.task.queueConfig });
  const queue = route.task.queueConfig
    ? { name: route.task.queue, ...queueSettingsFromConfig(route.task.queueConfig) }
    : route.task.queue;
  return new TaskHandle<unknown, unknown>({
    id: taskId,
    queue,
    retry: route.task.retry,
    run: () => {
      throw new Error(`task "${taskId}" is served by app "${route!.app}" and runs there`);
    },
  });
}

function queueSettingsFromConfig(config: QueueConfig) {
  return {
    concurrency: config.concurrency,
    shards: config.shards,
    rateLimit: config.rateLimit === undefined ? undefined : { max: config.rateLimit.max, per: config.rateLimit.per },
  };
}
