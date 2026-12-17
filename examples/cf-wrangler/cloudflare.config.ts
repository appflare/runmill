import { defineConfig } from "cf/config";
import { runmill } from "runmill/cf";

export default defineConfig(({ mode }) => {
  // Wrangler's bundler sets mode only when `cf dev --mode development` asks
  // for it, which the dev script does. Without it the environment is
  // "production" and the API stays locked until RUNMILL_API_KEY is set.
  const jobs = runmill({ environment: mode === "development" ? "development" : undefined });
  return {
    worker: {
      name: "runmill-example-cf-wrangler",
      // ctx.exports needs 2025-11-17 or later.
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/index.ts",
      exports: { ...jobs.exports },
      env: { ...jobs.env },
    },
  };
});
