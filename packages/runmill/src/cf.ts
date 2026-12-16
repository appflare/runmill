/**
 * Runmill's part of a `cloudflare.config.ts`, for projects the `cf` CLI runs:
 *
 *   import { runmill } from "runmill/cf";
 *
 *   export default defineConfig(({ mode }) => {
 *     const jobs = runmill({ environment: mode === "development" ? "development" : undefined });
 *     return {
 *       worker: {
 *         name: "my-app",
 *         compatibilityDate: "2026-12-08",
 *         compatibilityFlags: ["nodejs_compat"],
 *         exports: { ...jobs.exports },
 *         env: { ...jobs.env },
 *         // ...
 *       },
 *     };
 *   });
 *
 * `exports.Runmill` declares the class the entry module exports as `Runmill`,
 * with SQLite storage. Runmill reaches it through `ctx.exports`, so there is
 * no `RUNMILL` binding to declare: a binding naming this Worker would target
 * the deployed Worker's namespace even from a Preview. `ctx.exports` needs a
 * compatibility date of 2025-11-17 or later.
 *
 * `env` declares what Runmill reads. `cf` exposes only the variables a
 * config declares, also under `cf dev`, so these must be listed even where a
 * value comes from `.dev.vars`:
 *
 * - `CF_VERSION_METADATA`, so each run records the Worker version it ran on.
 * - `RUNMILL_API_KEY` and `RUNMILL_SIGNING_KEY`, as secrets. Production
 *   refuses the API until the key is set.
 * - `RUNMILL_ENV`, when `environment` is given. Unnamed, the environment is
 *   `"production"`.
 *
 * For an R2 bucket that holds large payloads, add one line beside these,
 * `RUNMILL_BUCKET: bindings.r2({ name: "my-bucket" })`, and pass
 * `payloads: { spillTo: "RUNMILL_BUCKET" }` to `createRunmill`.
 *
 * The values are the plain objects `cf/config`'s builders return, written out
 * here rather than built by importing `cf/config`: this module then loads in
 * any Node.js process with nothing else installed. Their types are literal,
 * so `defineConfig` checks them against the `cf` the project has installed.
 *
 * `compatibilityFlags` is an array the project owns: add `"nodejs_compat"`
 * to it yourself. Runmill needs it.
 */

export interface RunmillCfOptions {
  /**
   * Sets `RUNMILL_ENV`, the name Runmill keeps this deployment's state
   * under. `undefined` leaves it out, which in a function-form config keeps
   * production unnamed: `mode === "development" ? "development" : undefined`.
   */
  environment?: string;
}

/** What {@link runmill} returns: spread each part into the matching `worker` field. */
export interface RunmillCf<E extends string | undefined = undefined> {
  exports: { Runmill: { type: "durable-object"; storage: "sqlite" } };
  env: {
    CF_VERSION_METADATA: { type: "version-metadata" };
    RUNMILL_API_KEY: { type: "secret" };
    RUNMILL_SIGNING_KEY: { type: "secret" };
  } & (E extends string ? { RUNMILL_ENV: { type: "text"; value: E } } : unknown);
}

/** Runmill's `exports` and `env` entries for a `cloudflare.config.ts`. */
export function runmill<const E extends string | undefined = undefined>(
  options: { environment?: E } = {}
): RunmillCf<E> {
  const env: Record<string, object> = {
    CF_VERSION_METADATA: { type: "version-metadata" },
    RUNMILL_API_KEY: { type: "secret" },
    RUNMILL_SIGNING_KEY: { type: "secret" },
  };
  if (options.environment !== undefined) env.RUNMILL_ENV = { type: "text", value: options.environment };
  return {
    exports: { Runmill: { type: "durable-object", storage: "sqlite" } },
    env,
  } as unknown as RunmillCf<E>;
}
