import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * Row-count benchmarks; see README.md. Not part of `bun run test`: the engine
 * suite's config has no include list, so these files are named `*.measure.ts`
 * to stay out of vitest's default `*.test.*` glob. Run from this folder:
 *
 *   ../../../node_modules/.bin/vitest run --config vitest.config.ts index.measure.ts
 *
 * `BENCH_SIZES` overrides the table sizes, comma separated.
 */
export default defineWorkersConfig({
  test: {
    include: ["*.measure.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
    poolOptions: {
      workers: {
        main: "./worker.ts",
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL: { className: "BenchRunmill", useSQLite: true },
          },
          r2Buckets: ["R2_PAYLOADS"],
          bindings: {
            BENCH_SIZES: process.env.BENCH_SIZES ?? "1000,10000,100000,300000",
            BENCH_LANES: process.env.BENCH_LANES ?? "20000",
            METRICS_SIZES: process.env.METRICS_SIZES ?? "100000,1000000",
            BENCH_CHECK_LANES: process.env.BENCH_CHECK_LANES ?? "196000",
            BENCH_CHECK_PER: process.env.BENCH_CHECK_PER ?? "10",
            BENCH_SWEEP: process.env.BENCH_SWEEP ?? "500",
            PLAN_SIZE: process.env.PLAN_SIZE ?? "500000",
          },
        },
      },
    },
  },
});
