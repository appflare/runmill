/**
 * Runmill's part of a `cloudflare.config.ts`, for projects the `cf` CLI runs:
 *
 *   import { runmill } from "runmill/cf";
 *   const jobs = runmill({ worker: "my-app" });
 *
 *   export default defineConfig({
 *     worker: {
 *       name: "my-app",
 *       compatibilityFlags: ["nodejs_compat"],
 *       exports: { ...jobs.exports },
 *       env: { ...jobs.env },
 *       // ...
 *     },
 *   });
 *
 * The values are the plain objects `cf/config`'s builders return, written out
 * here rather than built by importing `cf/config`: this module then loads in
 * any Node.js process with nothing else installed, and a project pinned to
 * another `cf` release gets the same objects. Their types are literal, so
 * `defineConfig` checks them against the `cf` the project has installed, and
 * `cf workers types` infers `env.RUNMILL` from them.
 *
 * `compatibilityFlags` is an array the project owns, so it is not part of this
 * fragment: add `"nodejs_compat"` to it yourself. Runmill needs it.
 */

/** A Durable Object namespace binding, as `bindings.durableObject()` returns it. */
export interface CfDurableObjectBinding {
  type: "durable-object";
  worker: string;
  exportName: string;
}

/** A SQLite-backed Durable Object class, as `exports.durableObject({ storage: "sqlite" })` returns it. */
export interface CfDurableObjectExport {
  type: "durable-object";
  storage: "sqlite";
}

/** As `bindings.versionMetadata()` returns it. */
export interface CfVersionMetadataBinding {
  type: "version-metadata";
}

/** As `bindings.secret()` returns it. */
export interface CfSecretBinding {
  type: "secret";
}

/** As `bindings.text(value)` returns it. */
export interface CfTextBinding<T extends string = string> {
  type: "text";
  value: T;
}

/** As `bindings.r2({ name })` returns it. */
export interface CfR2Binding {
  type: "r2";
  name: string;
}

export interface RunmillCfOptions {
  /**
   * This Worker's own `name`. A `cf` Durable Object binding names the Worker
   * that exports the class, and for Runmill that is the Worker itself.
   */
  worker: string;
  /** The Durable Object binding's name. Defaults to `"RUNMILL"`, as `createRunmill` does. */
  binding?: string;
  /** The name the entry module exports the Runmill class under. Defaults to `"Runmill"`. */
  className?: string;
  /**
   * The version metadata binding's name, which lets each run record the
   * Worker version it ran on. Defaults to `"CF_VERSION_METADATA"`; pass
   * another name to `createRunmill({ versionBinding })` as well.
   */
  versionBinding?: string;
  /**
   * Binds an R2 bucket for payloads too large to store inline. Pass the
   * same binding to `createRunmill({ payloads: { spillTo } })`.
   */
  payloads?: { binding: string; bucket: string };
  /**
   * Sets `RUNMILL_ENV` as a text binding. `cf` exposes only the variables a
   * config declares, also during `cf dev`, so a `RUNMILL_ENV` line in
   * `.dev.vars` alone is not read. `undefined` leaves it out, which in a
   * function-form config keeps production unnamed:
   * `environment: mode === "development" ? "development" : undefined`.
   */
  environment?: string;
}

type Or<T, D extends string> = T extends string ? T : D;

type BindingName<O extends RunmillCfOptions> = Or<O["binding"], "RUNMILL">;
type ClassName<O extends RunmillCfOptions> = Or<O["className"], "Runmill">;
type VersionName<O extends RunmillCfOptions> = Or<O["versionBinding"], "CF_VERSION_METADATA">;

/** The `env` entries {@link runmill} returns, keyed by the names it was given. */
export type RunmillCfEnv<O extends RunmillCfOptions = RunmillCfOptions> = {
  [K in BindingName<O>]: CfDurableObjectBinding;
} & {
  [K in VersionName<O>]: CfVersionMetadataBinding;
} & {
  /**
   * Declared so `cf` exposes it; set it with
   * `cf workers secrets update RUNMILL_API_KEY --worker <name>` and, for
   * `cf dev`, in `.dev.vars`. Production refuses the API until it is set.
   */
  RUNMILL_API_KEY: CfSecretBinding;
} & (O["payloads"] extends { binding: infer B extends string } ? { [K in B]: CfR2Binding } : unknown) &
  (O["environment"] extends string ? { RUNMILL_ENV: CfTextBinding<O["environment"]> } : unknown);

/** What {@link runmill} returns: spread each part into the matching `worker` field. */
export interface RunmillCf<O extends RunmillCfOptions = RunmillCfOptions> {
  exports: { [K in ClassName<O>]: CfDurableObjectExport };
  env: RunmillCfEnv<O>;
}

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Runmill's `exports` and `env` entries for a `cloudflare.config.ts`. */
export function runmill<const O extends RunmillCfOptions>(options: O): RunmillCf<O> {
  const worker = options.worker;
  if (typeof worker !== "string" || worker === "") {
    throw new Error("runmill/cf: pass worker, this Worker's own name");
  }
  const binding = options.binding ?? "RUNMILL";
  const className = options.className ?? "Runmill";
  const versionBinding = options.versionBinding ?? "CF_VERSION_METADATA";
  for (const [option, value] of [
    ["binding", binding],
    ["className", className],
    ["versionBinding", versionBinding],
  ] as const) {
    if (!NAME.test(value)) throw new Error(`runmill/cf: ${option} "${value}" is not a valid identifier`);
  }

  const env: Record<string, object> = {
    [binding]: { type: "durable-object", worker, exportName: className },
    [versionBinding]: { type: "version-metadata" },
    RUNMILL_API_KEY: { type: "secret" },
  };
  if (options.payloads !== undefined) {
    const { binding: bucketBinding, bucket } = options.payloads;
    if (!NAME.test(bucketBinding)) {
      throw new Error(`runmill/cf: payloads.binding "${bucketBinding}" is not a valid identifier`);
    }
    if (typeof bucket !== "string" || bucket === "") throw new Error("runmill/cf: payloads.bucket names the R2 bucket");
    env[bucketBinding] = { type: "r2", name: bucket };
  }
  if (options.environment !== undefined) env.RUNMILL_ENV = { type: "text", value: options.environment };
  // A name given twice leaves one key where two bindings were meant.
  const expected = 3 + Number(options.payloads !== undefined) + Number(options.environment !== undefined);
  if (Object.keys(env).length !== expected) {
    throw new Error(`runmill/cf: two bindings share a name (${Object.keys(env).join(", ")})`);
  }

  return {
    exports: { [className]: { type: "durable-object", storage: "sqlite" } },
    env,
  } as unknown as RunmillCf<O>;
}
