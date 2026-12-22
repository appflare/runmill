/**
 * Serve tasks from an app. The engine calls this route once per pass and
 * reads the frames it streams back; the route answers `GET` with the app's
 * manifest and `PUT` by registering the app with the engine. Framework
 * adapters in `runmill/next` and `runmill/node` wrap `createServeHandler`,
 * and anything that speaks the Fetch API can call `handler.fetch` directly.
 *
 *   import { serve } from "runmill/next";
 *   import * as jobs from "@/jobs";
 *   export const { GET, POST, PUT } = serve({ tasks: jobs });
 */
import {
  FRAME_CONTENT_TYPE,
  HEADERS,
  manifestHash,
  parseDuration,
  protocolSecret,
  runPass,
  verifySignature,
  type AppManifest,
  type DurationInput,
  type PassBegin,
  type RunId,
} from "@runmill/engine";
import { engineError, engineFetch, processEnv, resolveAppConfig, type AppConfig } from "../app";
import { withRunmill, runTaskBody } from "../context";
import { isLoopbackHost, openOnAnyHost, type EnvInfo } from "../env";
import type { TaskHandle } from "../task";
import { passLinks, residentBudget } from "./host";
import { buildManifest, collectTasks, manifestEnv, refuseAppRetention, registrationEnv } from "./manifest";

export const SDK_VERSION = "runmill@0.1.0-alpha.4";

export interface ServeOptions<Env = Record<string, unknown>> {
  /** Task handles, as an array or a module namespace such as `import * as jobs`. */
  tasks: Array<TaskHandle<any, any>> | Record<string, unknown>;
  /** Engine mount URL. Defaults to `RUNMILL_URL`. */
  url?: string;
  /** Engine API key. Defaults to `RUNMILL_API_KEY`. */
  apiKey?: string;
  /** Name this app registers under. Defaults to `RUNMILL_APP`, the Vercel project name, or "app". */
  app?: string;
  /**
   * Absolute URL of this route. Defaults to `RUNMILL_APP_URL`, then Vercel's
   * deployment URL plus `/api/runmill`, then the URL of the first request
   * the route receives.
   */
  appUrl?: string;
  /** Variables handed to tasks as `ctx.env`. Defaults to `process.env`. */
  env?: Env;
  /**
   * Longest a pass may run before it stops ahead of a step and asks the
   * engine to invoke again. Set it below the platform's function timeout,
   * so a run of any length fits in invocations that each end cleanly. On
   * Vercel it defaults to four minutes, inside the 300 second default.
   */
  maxRuntime?: DurationInput;
  /** Reported on every pass, so the trace can say where it ran. */
  region?: string;
  /**
   * Longest a pass stays alive inside a sleep or a token wait instead of
   * ending and being invoked again when the wait is over. A resident wait
   * keeps the process, and whatever it holds such as an open browser, across
   * the wait; the invocation is billed meanwhile and the run keeps its queue
   * slot. Defaults to five seconds. A container that must hold a browser
   * through a 2FA code sets minutes; `false` parks every wait.
   */
  residentWaits?: DurationInput | false;
  /** Fetch used to reach the engine. Tests pass one that stays in process. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface RegisterResult {
  changed: boolean;
  app: string;
  tasks: number;
}

export interface ServeHandler {
  /** Answer one request to the app's Runmill route. */
  fetch(req: Request): Promise<Response>;
  /**
   * The manifest the engine sees. `engineEnv` names the engine's environment,
   * which a schedule's `enabled` predicate is evaluated against; without it,
   * the app's own environment stands in.
   */
  manifest(engineEnv?: string): AppManifest;
  /** Tell the engine about this app. Safe to call on every start. */
  register(): Promise<RegisterResult>;
}

/**
 * Best-effort read of the invocation deadline Vercel exposes to Node
 * functions, so a pass stops before the platform kills it. Absent elsewhere.
 */
function platformDeadline(): number | undefined {
  try {
    const ctx = (globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] as
      | { get?: () => { deadline?: unknown } }
      | undefined;
    const deadline = ctx?.get?.()?.deadline;
    if (deadline instanceof Date) return deadline.getTime();
    if (typeof deadline === "number") return deadline;
  } catch {
    // No request context.
  }
  return undefined;
}

export function createServeHandler<Env = Record<string, unknown>>(
  opts: ServeOptions<Env>
): ServeHandler {
  const handles = collectTasks(opts.tasks);
  refuseAppRetention(handles);
  const byId = new Map(handles.map((h) => [h.id, h]));
  let seenUrl: string | undefined;

  const vars = (): Record<string, unknown> => {
    const base = { ...processEnv(), ...((opts.env as Record<string, unknown> | undefined) ?? {}) };
    if (opts.url) base.RUNMILL_URL = opts.url;
    if (opts.apiKey) base.RUNMILL_API_KEY = opts.apiKey;
    if (opts.app) base.RUNMILL_APP = opts.app;
    if (opts.appUrl) base.RUNMILL_APP_URL = opts.appUrl;
    if (opts.fetch) base.RUNMILL_FETCH = opts.fetch;
    return base;
  };

  const config = (): AppConfig => {
    const app = resolveAppConfig(vars());
    if (!app) {
      throw new Error(
        "runmill serve: RUNMILL_URL is not set. Point it at the engine's mount, " +
          'such as "https://jobs.example.workers.dev/admin/runmill", and set RUNMILL_API_KEY.'
      );
    }
    return app;
  };

  const buildFor = (app: AppConfig, env: EnvInfo): AppManifest => {
    const url = app.appUrl ?? seenUrl;
    if (!url) {
      throw new Error(
        "runmill serve: the app's own URL is unknown. Set RUNMILL_APP_URL, or let the route " +
          "receive one request first."
      );
    }
    return buildManifest(
      handles,
      { app: app.app, url, deploymentId: app.deploymentId, branch: app.branch, sdk: SDK_VERSION },
      env
    );
  };

  const manifest = (engineEnv?: string): AppManifest => {
    const app = config();
    return buildFor(app, manifestEnv(app.vars, engineEnv));
  };

  const register = async (): Promise<RegisterResult> => {
    const app = config();
    const m = buildFor(app, await registrationEnv(app, handles));
    const res = await engineFetch(app, "/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest: m, bypassSecret: app.bypassSecret }),
    });
    if (!res.ok) throw await engineError(res, `registering app "${m.app}"`);
    const body = (await res.json()) as { changed: boolean };
    return { changed: body.changed, app: m.app, tasks: m.tasks.length };
  };

  const json = (body: unknown, status = 200) => Response.json(body, { status });

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (seenUrl === undefined) seenUrl = `${url.origin}${url.pathname}`;

    if (req.method === "GET") {
      // The engine names its environment when it fetches the manifest.
      const m = manifest(req.headers.get(HEADERS.env) || undefined);
      // The answer depends on that header, so no cache may keep it.
      return Response.json({ ...m, hash: await manifestHash(m) }, { headers: { "cache-control": "no-store" } });
    }
    if (req.method === "PUT") {
      try {
        return json(await register());
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

    const body = await req.text();
    const v = vars();
    let secret: string;
    try {
      secret = protocolSecret(v, { open: engineIsOpen(v) });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
    if (!(await verifySignature(secret, body, req.headers.get(HEADERS.signature)))) {
      return json({ error: "bad signature" }, 401);
    }
    let begin: PassBegin;
    try {
      begin = JSON.parse(body) as PassBegin;
    } catch {
      return json({ error: "request body is not valid JSON" }, 400);
    }
    const handle = byId.get(begin.taskId);
    if (!handle) {
      return json({ error: `this app does not serve task "${begin.taskId}"` }, 404);
    }
    const app = config();
    const maxRuntimeMs =
      opts.maxRuntime !== undefined
        ? parseDuration(opts.maxRuntime)
        : v.VERCEL !== undefined
          ? 240_000
          : undefined;
    const deadline = platformDeadline() ?? (maxRuntimeMs === undefined ? undefined : Date.now() + maxRuntimeMs);
    const links = passLinks(app, begin, residentBudget(opts.residentWaits));

    const { body: frames } = withRunmill(v, undefined, () =>
      runPass({
        begin,
        run: (payload, ctx) => runTaskBody(ctx, payload, (p, c) => handle.def.run(p, c)),
        retry: handle.def.retry,
        env: v as Env,
        hello: { deploymentId: app.deploymentId, region: opts.region ?? (v.VERCEL_REGION as string | undefined), sdk: SDK_VERSION },
        deadline,
        signal: req.signal,
        residentWait: links.residentWait,
        host: links.host,
      })
    );
    return new Response(frames, {
      status: 200,
      headers: {
        "content-type": FRAME_CONTENT_TYPE,
        "cache-control": "no-store",
        [HEADERS.sdk]: SDK_VERSION,
        [HEADERS.run]: begin.runId as RunId,
        [HEADERS.pass]: String(begin.pass),
      },
    });
  };

  return { fetch: fetchHandler, manifest, register };
}

/**
 * Whether a keyless app may trust the open-mode placeholder secret: only when
 * its engine is a keyless dev server, which answers on this machine, or under
 * another name with `RUNMILL_OPEN=any-host` set here too. Any other engine
 * signs with a key the app must hold.
 */
function engineIsOpen(vars: Record<string, unknown>): boolean {
  if (openOnAnyHost(vars)) return true;
  const url = typeof vars.RUNMILL_URL === "string" ? vars.RUNMILL_URL : "";
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}
