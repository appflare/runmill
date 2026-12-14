import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * The load simulation, Layer 2 of `docs/verification.md`. Not part of `bun
 * run test`: its measure file is named `*.measure.ts`, which the engine
 * suite's config never matches. Run it with the CLI, `bun run sim`, which
 * passes one scenario per process in `SIM_SCENARIO` (every run object stays
 * live in one workerd, and local SQLite gives out near 2,800 of them) and
 * reads the result off this run's output.
 */
export default defineWorkersConfig({
  test: {
    include: ["test/sim/*.measure.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
    poolOptions: {
      workers: {
        main: "./test/sim/worker.ts",
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL_SIM: { className: "SimRunmill", useSQLite: true },
          },
          bindings: {
            // One scenario, as JSON (see `profile.ts`).
            SIM_SCENARIO: process.env.SIM_SCENARIO ?? "",
          },
        },
      },
    },
  },
});
