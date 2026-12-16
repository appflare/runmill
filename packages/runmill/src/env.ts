/**
 * Resolve the Runmill environment name. `RUNMILL_ENV` takes precedence over
 * `WORKERS_CI_BRANCH`, which Cloudflare Workers Builds provides. The fallback
 * is `"production"`.
 */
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
 * it, which is every Wrangler setup, otherwise the class this Worker exports
 * under `className`, as `ctx.exports` holds it. A `cf` project declares the
 * class in `worker.exports` and needs no binding; a named binding to its own
 * Worker would reach the deployed namespace even from a Preview.
 */
export function runmillNamespace(vars: Record<string, unknown> | undefined): DurableObjectNamespace | undefined {
  const { binding, className } = sdkConfig();
  const bound = vars?.[binding];
  if (bound) return bound as DurableObjectNamespace;
  let own: unknown;
  try {
    own = workerExports?.()?.[className];
  } catch {
    own = undefined;
  }
  return (own ?? undefined) as DurableObjectNamespace | undefined;
}

/** What to say when {@link runmillNamespace} finds nothing. */
export function missingNamespaceMessage(): string {
  const { binding, className } = sdkConfig();
  return (
    `missing DO namespace: env has no "${binding}" binding and the Worker exports no "${className}" ` +
    `class through ctx.exports. Bind the class as ${binding}, or export it as ${className} from the ` +
    `Worker's entry with a compatibility date of 2025-11-17 or later (or the enable_ctx_exports flag)`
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
