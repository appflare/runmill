/**
 * Resolve the Runmill environment name. `RUNMILL_ENV` takes precedence over
 * `WORKERS_CI_BRANCH`, which Cloudflare Workers Builds provides. The fallback
 * is `"production"`.
 */
import { findRunmillNamespace, missingNamespaceMessage as engineMissingNamespaceMessage } from "@runmill/engine";
import { sdkConfig } from "./config";
import { ambientContext } from "./context";

export interface EnvInfo<Vars = Record<string, unknown>> {
  name: string;
  isProduction: boolean;
  vars: Vars;
}

export function resolveEnvInfo<Vars extends Record<string, unknown>>(vars: Vars): EnvInfo<Vars> {
  const name =
    (typeof vars.RUNMILL_ENV === "string" && vars.RUNMILL_ENV) ||
    (typeof vars.WORKERS_CI_BRANCH === "string" && vars.WORKERS_CI_BRANCH) ||
    "production";
  return { name, isProduction: name === "production", vars };
}

/**
 * What a request without a credential gets when no `RUNMILL_API_KEY` is
 * set: `"locked"` in production; in any other environment `"open"` (every
 * route) when the request's host is this machine, and `"loopback-only"` when
 * it is not. Checking the host keeps a keyless Worker deployed by mistake
 * from serving an open API, and keeps a page on another site from reaching a
 * local dev server through a hostname it controls. `RUNMILL_OPEN=any-host`
 * opens a keyless environment on every host, for a dev server reached under
 * another name; any other value of `RUNMILL_OPEN` (`runmill/alchemy` sets
 * `loopback`) keeps the loopback rule.
 */
export function keylessAccess(
  vars: Record<string, unknown>,
  envInfo: EnvInfo<unknown>,
  url: URL
): "open" | "locked" | "loopback-only" {
  if (envInfo.isProduction) return "locked";
  if (openOnAnyHost(vars)) return "open";
  return isLoopbackHost(url.hostname) ? "open" : "loopback-only";
}

/** `RUNMILL_OPEN=any-host`, exactly: a misspelt value must not widen open mode. */
export function openOnAnyHost(vars: Record<string, unknown>): boolean {
  return vars.RUNMILL_OPEN === "any-host";
}

/** `localhost`, a `*.localhost` name, `127.0.0.0/8`, or `[::1]`, as `URL.hostname` spells them. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * How to read the Worker's own exports (`exports` of `cloudflare:workers`).
 * `runmill/worker` registers it; `runmill` itself loads outside the Workers
 * runtime and never imports a `cloudflare:` module.
 */
let workerExports: (() => Record<string, unknown> | undefined) | undefined;

/** Set how the Worker's exports are read, and return the reader it replaced. */
export function registerWorkerExports(
  read: (() => Record<string, unknown> | undefined) | undefined
): (() => Record<string, unknown> | undefined) | undefined {
  const previous = workerExports;
  workerExports = read;
  return previous;
}

/**
 * The Runmill Durable Object namespace: `env[binding]` when the Worker binds
 * it, which is every Wrangler setup, otherwise the namespace this Worker
 * exports under `className`, as `ctx.exports` holds it. See
 * `findRunmillNamespace` in the engine, which the class itself uses.
 */
export function runmillNamespace(vars: Record<string, unknown> | undefined): DurableObjectNamespace | undefined {
  const { binding, className } = sdkConfig();
  let exports: Record<string, unknown> | undefined;
  try {
    exports = workerExports?.();
  } catch {
    exports = undefined;
  }
  return findRunmillNamespace(vars, exports, { binding, className });
}

/** What to say when {@link runmillNamespace} finds nothing. */
export function missingNamespaceMessage(): string {
  const { binding, className } = sdkConfig();
  return (
    engineMissingNamespaceMessage({ binding, className }) +
    " Under Alchemy, yield* runmill.durableObject in an Effect-native Worker's construction, " +
    "or spread RunmillAlchemy.env() into an async Worker's env."
  );
}

/**
 * Environment name and Durable Object namespace for a direct engine call.
 * Bindings come from the argument or from the surrounding `withRunmill`.
 */
export function resolveTarget(
  env: unknown,
  caller: string
): { envName: string; ns: DurableObjectNamespace } {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) {
    throw new Error(
      `${caller}: no ambient runmill context and no { env } option. ` +
        "Wrap your handler in withRunmill(env, ctx, ...) or pass { env }."
    );
  }
  const ns = runmillNamespace(vars);
  if (!ns) throw new Error(missingNamespaceMessage());
  return { envName: resolveEnvInfo(vars).name, ns };
}
