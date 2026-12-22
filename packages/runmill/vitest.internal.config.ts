import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
import { kCurrentWorker } from "miniflare";

/**
 * Calls through `RunmillInternal` (design §4.4): service bindings to the
 * Worker's own named entrypoint, with `props`, and `ctx.exports` loopback
 * calls. Separate from the default suite because `ctx.exports` needs the
 * `experimental` flag in the workerd this pool runs (it predates the
 * 2025-11-17 compatibility date that turns it on), and the default suite
 * should not run under experimental flags.
 *
 * `kCurrentWorker` comes from `miniflare`, a devDependency pinned to the
 * version `@cloudflare/vitest-pool-workers` depends on (4.20250906.0 for
 * 0.8.71): the pool matches the symbol by identity, so the two must be one
 * package. Move the pin with the pool.
 */
export default defineWorkersConfig({
  test: {
    testTimeout: 60_000,
    retry: process.env.CI ? 2 : 0,
    include: ["test-internal/**/*.test.ts"],
    fileParallelism: false,
    poolOptions: {
      workers: {
        main: "./test-internal/fixtures/worker.ts",
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat", "experimental"],
          durableObjects: {
            RUNMILL: { className: "Runmill", useSQLite: true },
          },
          bindings: {
            RUNMILL_ENV: "internaltest",
            RUNMILL_API_KEY: "rm_test_key",
          },
          // What another Worker in the account would declare in its
          // `services`; here they point at this Worker itself.
          serviceBindings: {
            JOBS_VIEWER: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { caller: "billing", role: "viewer" } },
            JOBS_OPERATOR: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { caller: "billing", role: "operator" } },
            JOBS_ADMIN: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { caller: "ops", role: "admin" } },
            JOBS_NO_ROLE: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { caller: "search" } },
            JOBS_NO_CALLER: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { role: "viewer" } },
            JOBS_BAD_ROLE: { name: kCurrentWorker, entrypoint: "RunmillInternal", props: { caller: "x", role: "root" } },
          },
        },
      },
    },
  },
});
