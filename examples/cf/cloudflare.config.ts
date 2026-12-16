import { defineConfig } from "cf/config";
import { runmill } from "runmill/cf";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const jobs = runmill({
    worker: "runmill-example-cf",
    // `cf dev` exposes only declared variables, so the local environment is
    // named here rather than in .dev.vars. Without a name it is
    // "production", where the API stays locked until RUNMILL_API_KEY is set.
    environment: mode === "development" ? "development" : undefined,
  });
  return {
    worker: {
      name: "runmill-example-cf",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint,
      exports: { ...jobs.exports },
      env: { ...jobs.env },
    },
  };
});
