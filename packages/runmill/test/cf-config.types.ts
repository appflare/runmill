/**
 * Type-level test for `runmill/cf`: configs that spread its fragments must
 * type-check against the real `cf/config` types. `tsc --noEmit` (the package's
 * `typecheck` script) is the test runner; nothing here executes.
 */
import { bindings, defineConfig, exports, type InferEnv } from "cf/config";
import { runmill } from "../src/cf";

// The plain object form, with Runmill's defaults beside the project's own
// bindings and exports.
const jobs = runmill({ worker: "my-app" });
const plain = defineConfig({
  worker: {
    name: "my-app",
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./src/index.ts",
    exports: { ...jobs.exports, Counter: exports.durableObject({ storage: "sqlite" }) },
    env: { ...jobs.env, WORLD: bindings.text("World") },
  },
});

// The function form, with every option, a mode-dependent environment name,
// and a binding that is left out in production.
defineConfig(({ mode, isPreview }) => {
  const fragments = runmill({
    worker: "my-app",
    binding: "JOBS",
    className: "JobsEngine",
    versionBinding: "VERSION",
    payloads: { binding: "RUNMILL_BUCKET", bucket: "my-app-runmill" },
    environment: mode === "development" ? "development" : undefined,
  });
  return {
    worker: {
      name: "my-app",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/index.ts",
      exports: { ...fragments.exports },
      env: {
        ...fragments.env,
        RUNMILL_SIGNING_KEY: isPreview ? undefined : bindings.secret(),
      },
    },
  };
});

// The fragments are the builders' own shapes, so a hand-written binding and
// the helper's are interchangeable.
const handWritten: typeof jobs.env.RUNMILL = bindings.durableObject({ worker: "my-app", exportName: "Runmill" });
void handWritten;

// `cf workers types` infers `Env` from the config; the helper's literal keys
// must survive into it.
type PlainEnv = InferEnv<(typeof plain)["worker"]>;
const env = {} as PlainEnv;
const ns: DurableObjectNamespace = env.RUNMILL;
void ns;
void env.CF_VERSION_METADATA;
void env.RUNMILL_API_KEY;
// @ts-expect-error a binding the config does not declare is not on Env
void env.RUNMILL_BUCKET;

// Named options keep their literal keys in the returned types.
const named = runmill({ worker: "my-app", binding: "JOBS", className: "JobsEngine" });
void named.env.JOBS;
void named.exports.JobsEngine;
// @ts-expect-error the default name is gone once another is given
void named.env.RUNMILL;
