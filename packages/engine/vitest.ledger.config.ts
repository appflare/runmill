import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * The cost ledger (see `test/ledger/README.md`). Not part of `bun run test`:
 * the ledger's measure file is named `*.measure.ts`, which the engine suite's
 * config never matches. Run it with the CLI, `bun run ledger`, which reads
 * the ledger off this run's output.
 */
export default defineWorkersConfig({
  test: {
    include: ["test/ledger/*.measure.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
    poolOptions: {
      workers: {
        main: "./test/ledger/main.ts",
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL_LEDGER: { className: "LedgerRunmill", useSQLite: true },
          },
          bindings: {
            // Comma-separated scenario names to measure; empty for all.
            LEDGER_ONLY: process.env.LEDGER_ONLY ?? "",
          },
        },
      },
    },
  },
});
