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
 * - `RUNMILL_API_KEY`, as a secret. Production refuses the API until it is
 *   set.
 * - `RUNMILL_SIGNING_KEY`, as a secret, only with `signingKey: true`.
 *   Runmill signs tokens and callbacks with the API key when it is not set.
 *
 * `cf` treats a declared secret as required: a deploy is refused while one
 * has no value. A Worker's first deploy therefore brings them along, with
 * `cf deploy --secrets-file .secrets.json` (a JSON object of names to
 * values); `cf workers secrets update` sets a secret on a Worker that
 * already exists. Keep the file out of git.
 * - `RUNMILL_ENV`, when `environment` is given. Unnamed, the environment is
 *   `"production"`.
 * - `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` and
 *   `RUNMILL_ACCESS_ROLES`, as text, with `access`: Cloudflare Access on the
 *   mount's login path. `cf` can't create Access applications, so
 *   `npx runmill access setup --url <mount> --admins you@example.com` creates
 *   one and prints this block.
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
  /** Declares `RUNMILL_SIGNING_KEY` too, as a second required secret. */
  signingKey?: boolean;
  /** Cloudflare Access, as `runmill access setup` prints it. */
  access?: RunmillCfAccess;
}

/** Cloudflare Access for {@link RunmillCfOptions.access}: what `runmill access setup` prints. */
export interface RunmillCfAccess {
  /** The Zero Trust team, such as `"acme"`. */
  teamDomain: string;
  /** The Access application's audience tag, or several. */
  aud: string | string[];
  /** Emails, or `"*@domain"`, per role. */
  roles: { admin?: string[]; operator?: string[]; viewer?: string[] };
}

/** What {@link runmill} returns: spread each part into the matching `worker` field. */
export interface RunmillCf<E extends string | undefined = undefined, S extends boolean = false> {
  exports: { Runmill: { type: "durable-object"; storage: "sqlite" } };
  env: {
    CF_VERSION_METADATA: { type: "version-metadata" };
    RUNMILL_API_KEY: { type: "secret" };
  } & (E extends string ? { RUNMILL_ENV: { type: "text"; value: E } } : unknown) &
    (S extends true ? { RUNMILL_SIGNING_KEY: { type: "secret" } } : unknown) & {
      RUNMILL_ACCESS_TEAM_DOMAIN?: { type: "text"; value: string };
      RUNMILL_ACCESS_AUD?: { type: "text"; value: string };
      RUNMILL_ACCESS_ROLES?: { type: "text"; value: string };
    };
}

/** Runmill's `exports` and `env` entries for a `cloudflare.config.ts`. */
export function runmill<const E extends string | undefined = undefined, const S extends boolean = false>(
  options: { environment?: E; signingKey?: S; access?: RunmillCfAccess } = {}
): RunmillCf<E, S> {
  const env: Record<string, object> = {
    CF_VERSION_METADATA: { type: "version-metadata" },
    RUNMILL_API_KEY: { type: "secret" },
  };
  if (options.signingKey === true) env.RUNMILL_SIGNING_KEY = { type: "secret" };
  if (options.environment !== undefined) env.RUNMILL_ENV = { type: "text", value: options.environment };
  if (options.access !== undefined) {
    const { teamDomain, aud, roles } = options.access;
    if (typeof teamDomain !== "string" || teamDomain.trim() === "") throw new Error("runmill/cf: access.teamDomain is the Zero Trust team, such as \"acme\"");
    const tags = Array.isArray(aud) ? aud : [aud];
    if (tags.length === 0 || tags.some((t) => typeof t !== "string" || t.trim() === "")) {
      throw new Error("runmill/cf: access.aud is the Access application's audience tag, which runmill access setup prints");
    }
    env.RUNMILL_ACCESS_TEAM_DOMAIN = { type: "text", value: teamDomain };
    env.RUNMILL_ACCESS_AUD = { type: "text", value: tags.join(",") };
    env.RUNMILL_ACCESS_ROLES = { type: "text", value: JSON.stringify(roles ?? {}) };
  }
  return {
    exports: { Runmill: { type: "durable-object", storage: "sqlite" } },
    env,
  } as unknown as RunmillCf<E, S>;
}
