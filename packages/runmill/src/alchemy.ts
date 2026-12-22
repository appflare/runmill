/**
 * Runmill in a project deployed with Alchemy v2 (`alchemy` and
 * `@alchemy.run/cloudflare`, 2.0.0-beta.87 or later; the 0.x API is not
 * supported).
 *
 * **An async Worker** (`main` and `env`) exports the class itself, as under
 * Wrangler, and takes its bindings from {@link env}:
 *
 *   // alchemy.run.ts
 *   const worker = yield* Cloudflare.Worker("Jobs", {
 *     main: "./src/worker.ts",
 *     compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
 *     env: { ...(yield* RunmillAlchemy.env()) },
 *   });
 *
 *   // src/worker.ts
 *   export const Runmill = createRunmill({ tasks });   // from runmill/worker
 *
 * **An Effect-native Worker** cannot export a class of its own: Alchemy
 * generates its entry, which exports only the default handler. {@link engine}
 * hosts Runmill there as an Effect Durable Object that builds the engine
 * around the object's own state and forwards every call to it:
 *
 *   // src/runmill.ts
 *   export const runmill = RunmillAlchemy.engine({ tasks: Runmill.provide([sendReceipt], AppLive) });
 *
 *   // src/worker.ts
 *   export default class Api extends Cloudflare.Worker<Api>()(
 *     "Api",
 *     Effect.gen(function* () {
 *       return {
 *         main: import.meta.url,
 *         compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
 *         env: { ...(yield* runmill.env()) },
 *       };
 *     }),
 *     Effect.gen(function* () {
 *       yield* runmill.durableObject;
 *       const http = yield* HttpRouter.toHttpEffect(routes);
 *       return { fetch: http.pipe(runmill.mount) };
 *     }),
 *   ) {}
 *
 * **Local and deployed.** Runmill opens its API without a key in any
 * environment not named `production`, and locks it in `production` until
 * `RUNMILL_API_KEY` is set. When Alchemy runs the Worker locally
 * (`alchemy dev`, outside any `remote()`), the bindings name the environment
 * `development`, bind no API key, and set `RUNMILL_OPEN=loopback`, so the
 * dashboard and the CLI on localhost need nothing and the same Worker
 * reached on any other host is locked. Under `alchemy deploy` they
 * leave the environment unnamed, which is `production`, and bind an API key
 * Alchemy generates once and keeps in the stack's state (`RunmillApiKey`),
 * so a deploy is locked with no manual step. Because nobody can read that
 * key, the deploy also creates a KV namespace for the stage and binds it as
 * `RUNMILL_LOGIN_KV`, through which `npx runmill login` signs the owner in
 * with their Cloudflare login, until the first admin key closes it
 * (`login: false` leaves it out). A stage is a Worker of its own
 * with its own Durable Objects, so each deployed stage is a `production` of
 * its own, with its own key.
 *
 * This module loads in Bun at plan time, where `cloudflare:workers` does not
 * exist: it imports the engine (`runmill/worker`) only when a request or a
 * Durable Object needs it, inside the Worker.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import { type EngineInstance, rpcMethods, shapeOf } from "./alchemy-bridge";
import { mount as mountHandler, type RunmillHttpHandler } from "./effect/http";
import { SECURITY_HEADERS } from "./security-headers";
import { ACCESS_EMAIL_ENTRY, accessTeamName } from "./access-names";
import { Bindings } from "./effect/services";
import { withHostServices } from "./effect/host";
import type { RunmillConfig } from "./runmill";

/** A secret as a Worker's `env` takes one: a `Redacted`, or an Alchemy `Output` of one. */
export type Secret = Redacted.Redacted<string> | Alchemy.Output<Redacted.Redacted<string>>;

export interface EnvOptions {
  /**
   * `RUNMILL_ENV`, the name Runmill keeps this Worker's runs under. By
   * default `development` under `alchemy dev` and unset (so `production`)
   * on a deploy.
   */
  environment?: string;
  /**
   * `RUNMILL_API_KEY`. By default a key Alchemy generates once and keeps in
   * the stack's state, bound on a deploy only. A key given here is bound
   * under `alchemy dev` too, which then locks the local API to it (the CLI
   * reads `RUNMILL_API_KEY` from the environment or a `.env` file).
   */
  apiKey?: Secret;
  /**
   * `RUNMILL_SIGNING_KEY`, for public tokens and callback signatures.
   * `true` generates one and keeps it in state. Without it they are signed
   * with the API key.
   */
  signingKey?: true | Secret;
  /**
   * Whether a deploy of the production environment that generates the API
   * key also creates a KV namespace for the stage and binds it as
   * `RUNMILL_LOGIN_KV`, so the owner, who
   * can't read the generated key, signs in with `npx runmill login` and
   * their Cloudflare login. Default `true`. A deploy given `apiKey` binds no
   * namespace either way: whoever set the key knows it.
   *
   * Until the first admin key is created (`runmill keys create`, or
   * Settings → API keys), any Cloudflare API token in the account with
   * Workers KV write can sign in to the production environment as an admin.
   * `false` leaves the namespace out, for a deploy token without Workers KV
   * write, or an owner who reads the key from Alchemy's state instead.
   */
  login?: boolean;
  /**
   * An R2 bucket for large payloads, bound as `RUNMILL_BUCKET`. Pass
   * `payloads: { spillTo: "RUNMILL_BUCKET" }` to `createRunmill` (or to
   * {@link engine}) to use it.
   */
  bucket?: Cloudflare.R2.Bucket;
  /**
   * Sign people in with Cloudflare Access. On a deploy, creates an Access
   * self-hosted application that covers only `{host}{basePath}/auth/access`
   * on each of `hostnames`, with an allow policy for everyone listed in a
   * role, and binds `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` and
   * `RUNMILL_ACCESS_ROLES`. The first admin who signs in through it closes
   * the Cloudflare-login bootstrap. Under `alchemy dev` it does nothing: the
   * local API is open on loopback.
   *
   * Needs a Zero Trust organization on the account, and a deploy token
   * allowed to edit Access applications. Don't use Alchemy's own Worker
   * `access` prop for this Worker: it puts the whole Worker behind Access,
   * which refuses WebSockets and every machine caller (apps, runners,
   * webhooks).
   */
  access?: AccessOptions;
}

/** Cloudflare Access for {@link EnvOptions.access}. */
export interface AccessOptions {
  /** The Zero Trust team: `"acme"` or `"acme.cloudflareaccess.com"`. */
  teamDomain: string;
  /**
   * Every hostname the Worker answers on that people sign in at: custom
   * domains, and its `workers.dev` host (`<script>.<subdomain>.workers.dev`).
   * They are outputs of the Worker whose `env` this is, so they are named
   * here rather than read from it.
   */
  hostnames: string[];
  /** Emails, or `"*@domain"`, who are admins. */
  admins?: string[];
  /** Emails, or `"*@domain"`, who are operators. */
  operators?: string[];
  /** Emails, or `"*@domain"`, who are viewers. */
  viewers?: string[];
  /** How long an Access session lasts, which also caps Runmill's session. Default `"24h"`. */
  sessionDuration?: string;
  /** Where the handler mounts Runmill. Default: the engine's `basePath`, else `/admin/runmill`. */
  basePath?: string;
}

/** What Runmill reads from a Worker's `env`, apart from its Durable Object binding. */
export interface RunmillVariables {
  CF_VERSION_METADATA: Cloudflare.VersionMetadataBinding;
  RUNMILL_ENV?: string;
  RUNMILL_API_KEY?: Secret;
  /** `"loopback"` when no key is bound: the keyless API answers localhost only. */
  RUNMILL_OPEN?: "loopback";
  RUNMILL_SIGNING_KEY?: Secret;
  RUNMILL_BUCKET?: Cloudflare.R2.Bucket;
  /** The namespace `runmill login` signs in through, bound when a deploy generates the key. */
  RUNMILL_LOGIN_KV?: Cloudflare.KV.Namespace;
  /** Cloudflare Access, with `access`: the team, the application's audience tag, and the roles as JSON. */
  RUNMILL_ACCESS_TEAM_DOMAIN?: string;
  RUNMILL_ACCESS_AUD?: string | Alchemy.Output<string>;
  RUNMILL_ACCESS_ROLES?: string;
}

/** The Durable Object binding of an async Worker: the class its module exports as `Runmill`. */
export interface RunmillEnv extends RunmillVariables {
  RUNMILL: Cloudflare.DurableObjectLike;
}

/**
 * A Worker's Runmill variables, `CF_VERSION_METADATA` and what
 * {@link EnvOptions} describes, without the `RUNMILL` binding: what an
 * engine's `env()` returns, for a Worker that reads its props before any
 * engine exists (one that builds its engine in its construction effect).
 */
export const variables = (options: EnvOptions = {}) => variablesAt(undefined, options);

/**
 * What the deploy prints for a generated key: how to sign in, at `mount`
 * when the engine knows it. The Worker's URL is not known while its props
 * are planned, so the command says where to find it. Whether the bootstrap
 * is still open is the hub's to know, not the deploy's.
 */
const signInHint = (mount: string | undefined) => {
  const url = `https://<the Worker's host>${mount ?? "/admin/runmill"}`;
  return [
    "Runmill: this deploy generates the API key, so sign in with your Cloudflare login:",
    `  npx runmill login --url ${url}`,
    ...(mount === undefined ? ["  (or the basePath your handler mounts Runmill at)"] : []),
    "The Worker's URL isn't known until it deploys. Once it is, this returns the exact command:",
    `  GET ${url}/api/auth/methods`,
    "Cloudflare sign-in is open, to any token in the account that can write Workers KV, until the first",
    "admin key is created. Create one right after you sign in:",
    "  npx runmill keys create <name>",
  ].join("\n");
};

const variablesAt = (mount: string | undefined, options: EnvOptions = {}) =>
  Effect.gen(function* () {
    // Local when Alchemy will run the Worker locally: `alchemy dev`, and no
    // `remote()` around the stack or the scope this is called in. Not the
    // ALCHEMY_DEV variable, which can reach a deploy through a shell or .env.
    const dev = (yield* Alchemy.ProviderMode.defaultProviderMode) === "local";
    if (options.apiKey !== undefined && Redacted.isRedacted(options.apiKey) && Redacted.value(options.apiKey) === "") {
      return yield* Effect.die(new Error("runmill/alchemy: apiKey is empty. Leave it out to have Alchemy generate one."));
    }
    const vars: RunmillVariables = { CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata() };
    const environment = options.environment ?? (dev ? "development" : undefined);
    if (environment !== undefined) vars.RUNMILL_ENV = environment;
    const generated = options.apiKey === undefined && !dev;
    const apiKey = options.apiKey ?? (dev ? undefined : yield* Alchemy.makeRandom("RunmillApiKey"));
    if (apiKey !== undefined) {
      vars.RUNMILL_API_KEY = apiKey;
      // Nobody can read a generated key, so its owner signs in with their
      // Cloudflare login, through a namespace bound to this Worker alone.
      // Cloudflare sign-in exists only in production, so another
      // environment gets no namespace.
      const production = environment === undefined || environment === "production";
      if (generated && production && options.login !== false) {
        vars.RUNMILL_LOGIN_KV = yield* Cloudflare.KV.Namespace("RunmillLoginKv");
        // Props are built again in the Worker, by every isolate; the hint is
        // for whoever plans or deploys. Alchemy's bundler folds the flag to
        // `true` in the Worker.
        if (!globalThis.__ALCHEMY_RUNTIME__) yield* Effect.logInfo(signInHint(mount));
      }
    } else {
      // A keyless Worker answers localhost only: if it runs live after all
      // (`.pipe(Alchemy.remote())` on the Worker itself, which this cannot
      // see), its API stays locked.
      vars.RUNMILL_OPEN = "loopback";
    }
    if (options.signingKey !== undefined) {
      vars.RUNMILL_SIGNING_KEY =
        options.signingKey === true ? yield* Alchemy.makeRandom("RunmillSigningKey") : options.signingKey;
    }
    if (options.bucket !== undefined) vars.RUNMILL_BUCKET = options.bucket;
    if (options.access !== undefined && !dev) {
      const access = yield* accessApplication(options.access, mount);
      vars.RUNMILL_ACCESS_TEAM_DOMAIN = access.team;
      vars.RUNMILL_ACCESS_AUD = access.aud;
      vars.RUNMILL_ACCESS_ROLES = access.roles;
    }
    return vars;
  });

/**
 * The Access application of {@link EnvOptions.access}: self-hosted, one
 * public destination per hostname at the mount's login path, and an allow
 * policy for everyone listed in a role. Checked before anything is created.
 */
const accessApplication = (options: AccessOptions, mount: string | undefined) =>
  Effect.gen(function* () {
    const die = (message: string) => Effect.die(new Error(`runmill/alchemy: access.${message}`));
    const team = accessTeamName(String(options.teamDomain ?? ""));
    if (team === undefined) {
      return yield* die(`teamDomain must be the Zero Trust team, such as "acme" or "acme.cloudflareaccess.com"`);
    }
    const hostnames = options.hostnames ?? [];
    if (!Array.isArray(hostnames) || hostnames.length === 0) {
      return yield* die("hostnames must list every host people sign in at, such as [\"jobs.example.com\"]");
    }
    for (const host of hostnames) {
      if (typeof host !== "string" || !/^[a-z0-9.-]+$/i.test(host)) {
        return yield* die(`hostnames: ${JSON.stringify(host)} is not a hostname (no scheme, path or port)`);
      }
    }
    const roles: Record<string, string[]> = {};
    for (const [field, role] of [
      ["admins", "admin"],
      ["operators", "operator"],
      ["viewers", "viewer"],
    ] as const) {
      const entries = (options[field] ?? []).map((e) => String(e).trim().toLowerCase());
      for (const e of entries) {
        if (!ACCESS_EMAIL_ENTRY.test(e)) return yield* die(`${field}: ${JSON.stringify(e)} is not an email or "*@domain"`);
      }
      if (entries.length > 0) roles[role] = entries;
    }
    const everyone = [...new Set(Object.values(roles).flat())];
    if (everyone.length === 0) return yield* die("gives nobody a role: list someone in admins, operators or viewers");
    if (options.basePath !== undefined && (typeof options.basePath !== "string" || !options.basePath.startsWith("/"))) {
      return yield* die(`basePath must be a path that starts with "/", such as "/admin/runmill"`);
    }
    const base = (options.basePath ?? mount ?? "/admin/runmill").replace(/\/+$/, "");
    const uris = hostnames.map((h) => `${h.toLowerCase()}${base}/auth/access`);
    const app = yield* Cloudflare.Access.Application("RunmillAccess", {
      type: "self_hosted",
      domain: uris[0]!,
      destinations: uris.map((uri) => ({ type: "public" as const, uri })),
      sessionDuration: options.sessionDuration ?? "24h",
      appLauncherVisible: false,
      policies: [
        {
          name: "Runmill roles",
          decision: "allow",
          include: everyone.map((e) => (e.startsWith("*@") ? { emailDomain: e.slice(2) } : { email: e })),
        },
      ],
    });
    return { team, aud: app.aud, roles: JSON.stringify(roles) };
  });

/**
 * The `env` entries of an async Worker that exports the Runmill class from
 * its `main` module (`export const Runmill = createRunmill(...)`): the
 * `RUNMILL` Durable Object binding (SQLite storage, which Alchemy creates
 * the class with), `CF_VERSION_METADATA`, and the variables
 * {@link EnvOptions} describes.
 */
export const env = (options?: EnvOptions) =>
  Effect.map(
    variables(options),
    (vars): RunmillEnv => ({ RUNMILL: Cloudflare.DurableObject("RUNMILL", { className: "Runmill" }), ...vars })
  );

/** `createRunmill`'s settings, except the binding and class name, which {@link engine} decides. */
export type EngineConfig = Omit<RunmillConfig, "binding" | "className"> & {
  /**
   * Where {@link RunmillEngine.mount} answers the dashboard and the API:
   * `/admin/runmill` by default. A token's completion URL uses it too.
   */
  basePath?: string;
};

/** What {@link engine} returns. */
export interface RunmillEngine {
  /**
   * The Runmill Durable Object, bound as `RUNMILL` and exported as
   * `Runmill`. Yield it in the Worker's construction effect.
   */
  readonly durableObject: Effect.Effect<Cloudflare.DurableObject<unknown>, never, Cloudflare.Worker>;
  /**
   * The Worker's `env` entries: {@link env}'s, without the Durable Object
   * binding, which yielding {@link durableObject} adds.
   */
  readonly env: (options?: EnvOptions) => ReturnType<typeof variables>;
  /**
   * `Bindings` from the Worker's environment and, inside a request, the
   * event's `waitUntil`, for `task.trigger(...)` and the token calls in the
   * Worker's own handlers. The first such call loads the engine's
   * settings into the isolate, as `createRunmill` does at the top of a plain
   * Worker module; building the layer does not wait for that. While the
   * engine cannot load, the call fails with `RunmillError`. A failed load is
   * kept for the isolate's life (the same code fails the same way again); a
   * deploy with the fix starts fresh isolates.
   */
  readonly bindings: Layer.Layer<Bindings, never, WorkerEnvironment>;
  /**
   * Answer Runmill's mount, `basePath` (the dashboard and the API),
   * then hand every other request to `app`, giving it {@link bindings} (so
   * its handlers can trigger tasks). Wrap the whole app
   * (`http.pipe(runmill.mount)`), so its middleware never sees Runmill's
   * requests: Runmill checks its own API key.
   *
   * A request outside `basePath` never waits for the engine to load. One
   * inside it answers 503, with the same security headers as the rest of the
   * mount, while the engine cannot load. The error is logged once, and the
   * failed load is kept for the isolate's life; a deploy with the fix starts
   * fresh isolates.
   *
   * The first request an isolate serves also arms the code-defined
   * schedules (`reconcileSchedules`), in the request's `waitUntil`, and
   * deactivates the ones removed from the code. Each schedule object takes
   * the specification, or is deactivated, only by code on the Worker version
   * it runs itself. A failure, or a schedule whose object runs another
   * version, is tried again on a later request, a second after it,
   * then twice as long each time up to ten minutes; once every schedule took
   * it, that isolate does not reconcile again.
   */
  readonly mount: <E, R>(
    app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  ) => Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    Exclude<R, Bindings> | HttpServerRequest.HttpServerRequest | WorkerEnvironment
  >;
}

interface Loaded {
  readonly Engine: new (state: unknown, env: unknown) => EngineInstance;
  readonly methods: readonly string[];
  readonly handler: RunmillHttpHandler;
  readonly reconcile: (
    env: Record<string, unknown>
  ) => Promise<{ refused: readonly unknown[]; failed: readonly unknown[] }>;
}

/** Wait after the first failed reconcile, doubled after each further one up to {@link RECONCILE_MAX_BACKOFF_MS}. */
const RECONCILE_BACKOFF_MS = 1_000;
const RECONCILE_MAX_BACKOFF_MS = 600_000;
/**
 * A reconcile still running after this long is taken as abandoned: when it
 * outlives the request's `waitUntil` window, workerd drops it without
 * settling it, and the isolate would otherwise never try again.
 */
const RECONCILE_ABANDONED_MS = 60_000;

/**
 * What every pass of an Effect task gets besides its layer's services: the
 * Worker's environment as Alchemy's `WorkerEnvironment`, so Alchemy's
 * runtime accessors (a `Random`'s text, an AI Gateway's id, any variable or
 * secret bound through an `Output`) resolve in a task body as they do in a
 * request. A pass runs in its own fiber, which does not inherit the Durable
 * Object's context. `env` is the pass's `env`: a view of the very object the
 * Durable Object was built with, through which the engine sees the body's
 * calls to bindings (see `watchEnv` in `@runmill/engine`).
 */
const workerEnvironmentOf = (env: unknown): Context.Context<any> =>
  Predicate.isObject(env)
    ? Context.make(WorkerEnvironment, env as Record<string, any>)
    : (Context.empty() as Context.Context<any>);

/**
 * Host Runmill in an Effect-native Worker. `config` is what `createRunmill`
 * takes, `tasks` first: Effect tasks passed through `Runmill.provide`, and
 * core task handles. The engine is built once per isolate, when the first
 * request or Durable Object needs it. A failed build fails the calls that
 * need it, and only those, for the isolate's life.
 *
 * Every pass of an Effect task gets Alchemy's `WorkerEnvironment`, the
 * Worker's `env`, alongside `Bindings`: the layer given to `Runmill.provide`
 * builds with it, and the body sees it. A layer that provides its own
 * `WorkerEnvironment` keeps it.
 */
export function engine(config: EngineConfig): RunmillEngine {
  const { basePath, ...rest } = config;
  const runmillConfig = { ...rest, tasks: withHostServices(rest.tasks, workerEnvironmentOf) };
  // The handler's own rule: the mount path itself, and everything below it.
  const mountPath = (basePath ?? "/admin/runmill").replace(/\/+$/, "");
  const isMounted = (pathname: string) => pathname === mountPath || pathname.startsWith(`${mountPath}/`);

  // The load in flight or done, kept for the isolate's life, failed or not.
  // It is bundled code and `createRunmill`'s check of pure settings, so a
  // failure would fail again: retrying would only log it again, and a module
  // whose evaluation threw is not safe to import twice. A deploy with the fix
  // starts fresh isolates.
  let loading: Promise<Loaded> | undefined;
  const load = (): Promise<Loaded> => {
    if (loading !== undefined) return loading;
    const attempt = Promise.all([import("./worker"), import("./schedule")]).then(
      ([{ createRunmill, createRunmillHandler }, { reconcileSchedules }]) => {
        const Engine = createRunmill(runmillConfig) as unknown as Loaded["Engine"];
        return {
          Engine,
          methods: rpcMethods(Engine),
          handler: createRunmillHandler({ basePath }),
          reconcile: reconcileSchedules,
        };
      }
    );
    loading = attempt;
    attempt.catch((error: unknown) => {
      console.error("[runmill] loading the engine failed; Runmill stays unavailable in this isolate until a deploy", error);
    });
    return attempt;
  };

  const durableObject = Cloudflare.DurableObject(
    "RUNMILL",
    { className: "Runmill" },
    Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState;
      return Effect.gen(function* () {
        const workerEnv = yield* WorkerEnvironment;
        const { Engine, methods } = yield* Effect.promise(load);
        return shapeOf(new Engine(state.raw, workerEnv), methods);
      });
    })
  );

  const bindings = Layer.effect(
    Bindings,
    Effect.gen(function* () {
      const workerEnv = yield* WorkerEnvironment;
      // A call that reaches the engine loads it first (see `readyBindings`),
      // so a request that never triggers never waits for the load, and a
      // failed load fails the call, not the request. Alchemy's bundler
      // folds the flag to `true` in the Worker. At plan time (Bun) it is
      // unset: there is no engine to load, and nothing triggers.
      const ready = globalThis.__ALCHEMY_RUNTIME__ ? () => load().then(() => undefined) : undefined;
      // The event's waitUntil, so a trigger a handler does not await still
      // finishes. Built outside an event (no request), there is none.
      const exec = yield* Cloudflare.WorkerExecutionContext;
      let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
      try {
        const raw = exec.raw;
        waitUntil = raw.waitUntil.bind(raw);
      } catch {
        waitUntil = undefined;
      }
      return { env: workerEnv, waitUntil, ready };
    })
  );

  // A request outside the mount goes to the app without waiting for the
  // engine. One inside it answers 503 while the engine cannot load; the
  // error itself is in the log, not in a response anyone can read.
  const handler: RunmillHttpHandler = async (request, workerEnv, ctx) => {
    if (!isMounted(new URL(request.url).pathname)) return undefined;
    let loaded: Loaded;
    try {
      loaded = await load();
    } catch {
      // The handler that adds these never loaded, so send them here.
      return Response.json(
        { error: "Runmill is not available: its engine failed to load" },
        { status: 503, headers: SECURITY_HEADERS }
      );
    }
    return loaded.handler(request, workerEnv, ctx);
  };

  // Code-defined schedules, armed once per isolate from the first request
  // that can wait for it. Nothing else calls reconcileSchedules for this engine.
  // `run` numbers each reconcile, so one taken as abandoned that settles
  // after all cannot clear the flag of the one that replaced it.
  const arming = {
    done: false,
    runningSince: 0,
    run: 0,
    failures: 0,
    retryAt: 0,
    warnedNoWaitUntil: false,
    warnedRefused: false,
  };
  const armSchedules = Effect.gen(function* () {
    const { env: workerEnv, waitUntil } = yield* Bindings;
    const now = Date.now();
    const running = arming.runningSince !== 0 && now - arming.runningSince < RECONCILE_ABANDONED_MS;
    if (arming.done || running || now < arming.retryAt) return;
    if (waitUntil === undefined) {
      if (!arming.warnedNoWaitUntil) {
        arming.warnedNoWaitUntil = true;
        console.warn("[runmill] mount has no waitUntil for this request, so it cannot arm code-defined schedules");
      }
      return;
    }
    const run = ++arming.run;
    arming.runningSince = now;
    const retryLater = () => {
      const wait = Math.min(RECONCILE_BACKOFF_MS * 2 ** arming.failures, RECONCILE_MAX_BACKOFF_MS);
      arming.failures++;
      arming.retryAt = Date.now() + wait;
      return wait;
    };
    let loadFailed = false;
    waitUntil(
      load()
        .then(
          (l) => l.reconcile(workerEnv as Record<string, unknown>),
          (err: unknown) => {
            loadFailed = true;
            throw err;
          }
        )
        .then(
          ({ refused, failed }) => {
            if (refused.length === 0 && failed.length === 0) {
              arming.done = true;
            } else if (run === arming.run) {
              // Refused: their objects run another Worker version, and once
              // they move to this one a later try arms them. Failed: retiring
              // a schedule removed from the code (logged by the reconcile).
              const wait = retryLater();
              if (refused.length > 0 && wait >= RECONCILE_MAX_BACKOFF_MS && !arming.warnedRefused) {
                // Past any default deferred code update or rollout step.
                arming.warnedRefused = true;
                console.warn(
                  `[runmill] schedule objects still refuse this Worker version (${refused.length}); ` +
                    "the Worker that reconciles must host the Runmill class, and a raised max_delay delays this too"
                );
              } else {
                console.info(`[runmill] trying the schedules left over again on a request in ${wait / 1000}s`);
              }
            }
          },
          (err: unknown) => {
            if (run !== arming.run) return;
            // A failed load stays failed in this isolate, and logs itself.
            if (loadFailed) {
              arming.done = true;
              return;
            }
            const wait = retryLater();
            console.error(`[runmill] arming schedules failed; trying again on a request in ${wait / 1000}s`, err);
          }
        )
        .finally(() => {
          if (run === arming.run) arming.runningSince = 0;
        })
    );
  });

  return {
    durableObject,
    env: (options) => variablesAt(mountPath, options),
    bindings,
    mount: (app) => Effect.provide(Effect.andThen(armSchedules, mountHandler(handler)(app)), bindings),
  };
}
