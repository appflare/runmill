/**
 * Type-level test for `runmill/cf`: configs that spread its fragments must
 * type-check against the real `cf/config` types. `tsc --noEmit` (the package's
 * `typecheck` script) is the test runner; nothing here executes.
 */
import { bindings, defineConfig, exports, type InferEnv } from "cf/config";
import { runmill } from "../src/cf";

// The plain object form, beside the project's own bindings and exports.
const jobs = runmill();
const plain = defineConfig({
  worker: {
    name: "my-app",
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./src/index.ts",
    exports: { ...jobs.exports, Counter: exports.durableObject({ storage: "sqlite" }) },
    env: { ...jobs.env, WORLD: bindings.text("World"), RUNMILL_BUCKET: bindings.r2({ name: "my-bucket" }) },
  },
});

// The function form, with a mode-dependent environment name.
defineConfig(({ mode }) => {
  const fragments = runmill({ environment: mode === "development" ? "development" : undefined });
  return {
    worker: {
      name: "my-app",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/index.ts",
      exports: { ...fragments.exports },
      env: { ...fragments.env },
    },
  };
});

// `cf workers types` infers `Env` from the config; the helper's literal keys
// must survive into it, and there is no RUNMILL binding.
type PlainEnv = InferEnv<(typeof plain)["worker"]>;
const env = {} as PlainEnv;
void env.CF_VERSION_METADATA;
void env.RUNMILL_API_KEY;
// @ts-expect-error RUNMILL_SIGNING_KEY is declared only with signingKey: true
void env.RUNMILL_SIGNING_KEY;
// @ts-expect-error the helper declares no binding to the class
void env.RUNMILL;
// @ts-expect-error RUNMILL_ENV is declared only when environment is given
void env.RUNMILL_ENV;

const signed = runmill({ signingKey: true });
void signed.env.RUNMILL_SIGNING_KEY;

const named = runmill({ environment: "staging" });
const staging: "staging" = named.env.RUNMILL_ENV.value;
void staging;
