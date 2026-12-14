import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    // Every historical flake in this suite was a timeout, never a failed
    // assertion: a full sequential workerd run slows tests well past the 5s
    // default on a loaded machine. Real hangs still fail, just later.
    testTimeout: 60_000,
    // Run Worker tests here. The Node.js CLI tests use Bun in test-cli/.
    include: ["test/**/*.test.ts"],
    // Collecting the next file rebuilds the main Worker and reloads the
    // Durable Object namespace. Serial execution prevents that reload from
    // interrupting a running test.
    fileParallelism: false,
    poolOptions: {
      workers: {
        main: "./test/fixtures/worker.ts",
        singleWorker: true,
        // Parked runs keep pending promises, so tests isolate storage with
        // environment-prefixed Durable Object names.
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL: { className: "Runmill", useSQLite: true },
            RUNMILL_CHAIN: { className: "RunmillChain", useSQLite: true },
          },
          bindings: {
            RUNMILL_ENV: "sdktest",
            RUNMILL_API_KEY: "rm_test_key",
          },
        },
      },
    },
  },
});
