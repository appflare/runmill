import { defineConfig } from "cf/config";
import { runmill } from "runmill/cf";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  // The Runmill class is declared in exports and reached through ctx.exports,
  // so env binds nothing to it. `cf dev` exposes only declared variables, so
  // the local environment is named here rather than in .dev.vars. Without a
  // name it is "production", where the API stays locked until
  // RUNMILL_API_KEY is set.
  const jobs = runmill({ environment: mode === "development" ? "development" : undefined });
  return {
    worker: {
      name: "runmill-example-cf",
      // ctx.exports needs 2025-11-17 or later.
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint,
      exports: { ...jobs.exports },
      env: { ...jobs.env },
    },
  };
});
