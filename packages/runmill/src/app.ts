/**
 * How task code that runs outside the Worker reaches the engine. An app is
 * any process that defines tasks with `task()` and serves them through
 * `runmill/next` or `runmill/node`. It triggers, completes waitpoints, and
 * reads runs over the engine's HTTP API, and it identifies itself on every
 * call so the engine can find its manifest without configuration.
 *
 * Everything is read from the environment: `RUNMILL_URL` and
 * `RUNMILL_API_KEY` name the engine, and `RUNMILL_DEPLOYMENT_ID` or Vercel's
 * own variables name the deployment. Explicit values passed to `serve()` take
 * precedence.
 */
import { HEADERS, unwatched, unwatchedFetch, unwrapBinding } from "@runmill/engine";

export interface AppConfig {
  /** Engine mount, e.g. `https://jobs.example.workers.dev/admin/runmill`. */
  url: string;
  apiKey?: string;
  /** Name the app registers under. Task ids are unique across an environment's apps. */
  app: string;
  /** Absolute URL of this app's Runmill route, when it can be known ahead of a request. */
  appUrl?: string;
  deploymentId?: string;
  branch?: string;
  /** Vercel deployment protection bypass secret, forwarded to the engine. */
  bypassSecret?: string;
  /** The variables the config was read from, handed to tasks as `ctx.env`. */
  vars: Record<string, unknown>;
  /** Fetch used to reach the engine. Tests pass one that stays in process. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/** `process.env` where there is one. Edge runtimes expose a subset the same way. */
export function processEnv(): Record<string, unknown> {
  const p = (globalThis as { process?: { env?: Record<string, unknown> } }).process;
  return p?.env ?? {};
}

/** Default route of an app, relative to its origin. */
export const DEFAULT_APP_PATH = "/api/runmill";

/**
 * Read the app configuration. Returns undefined when `RUNMILL_URL` is unset,
 * which is how the SDK tells a Worker with a Durable Object binding from an
 * app that talks to one.
 */
export function resolveAppConfig(vars?: Record<string, unknown>): AppConfig | undefined {
  // A task body's `ctx.env` is a watched view (see `watchEnv`); the engine
  // is reached through what it stands for, so `RUNMILL_FETCH` is never a
  // call outside the engine.
  const v = unwrapBinding(vars) ?? processEnv();
  const url = str(v.RUNMILL_URL);
  if (!url) return undefined;
  const origin = str(v.RUNMILL_APP_ORIGIN) ?? (str(v.VERCEL_URL) ? `https://${v.VERCEL_URL}` : undefined);
  const path = str(v.RUNMILL_APP_PATH) ?? DEFAULT_APP_PATH;
  return {
    url: url.replace(/\/+$/, ""),
    apiKey: str(v.RUNMILL_API_KEY),
    app: str(v.RUNMILL_APP) ?? str(v.VERCEL_PROJECT_PRODUCTION_URL)?.split(".")[0] ?? "app",
    appUrl: str(v.RUNMILL_APP_URL) ?? (origin ? `${origin}${path}` : undefined),
    // The deployment id is what a run records as the code version of a pass
    // this app ran. Vercel supplies one; any other host names its own build
    // with RUNMILL_DEPLOYMENT_ID (a git SHA or an image tag works).
    deploymentId: str(v.RUNMILL_DEPLOYMENT_ID) ?? str(v.VERCEL_DEPLOYMENT_ID),
    branch: str(v.VERCEL_GIT_COMMIT_REF),
    bypassSecret: str(v.VERCEL_AUTOMATION_BYPASS_SECRET),
    vars: v,
    fetch:
      typeof v.RUNMILL_FETCH === "function"
        ? (v.RUNMILL_FETCH as AppConfig["fetch"])
        : (url, init) => unwatchedFetch(url, init),
  };
}

/** Headers that name the app on a call to the engine. */
export function appHeaders(app: AppConfig): Record<string, string> {
  const headers: Record<string, string> = { [HEADERS.app]: app.app };
  if (app.appUrl) headers[HEADERS.appUrl] = app.appUrl;
  if (app.deploymentId) headers[HEADERS.appDeployment] = app.deploymentId;
  if (app.bypassSecret) headers[HEADERS.appBypass] = app.bypassSecret;
  return headers;
}

/** Call the engine's API as this app. `path` is relative to the mount. */
export async function engineFetch(
  app: AppConfig,
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    ...appHeaders(app),
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(init.headers ?? {}),
  };
  if (app.apiKey) headers.authorization = `Bearer ${app.apiKey}`;
  // Runmill's own call, whatever `app.fetch` is (a `RUNMILL_FETCH` that
  // calls the global `fetch`): never the body's work outside the engine.
  return unwatched(() => app.fetch(`${app.url}${path}`, { ...init, headers }));
}

/** Read an error message out of an engine response, whatever shape it has. */
export async function engineError(res: Response, what: string): Promise<Error> {
  let message = res.statusText;
  try {
    const body = (await res.json()) as { error?: string };
    if (typeof body.error === "string") message = body.error;
  } catch {
    // Not JSON.
  }
  return new Error(`${what} failed (${res.status}): ${message}`);
}
