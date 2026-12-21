import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
import { configDefaults } from "vitest/config";

// Run engine tests on workerd because their behavior depends on Durable
// Objects, alarms, SQLite storage, and WebSockets.
export default defineWorkersConfig({
  test: {
    // Tests of the local compares' plumbing run under Bun (`bun test`), not workerd.
    exclude: [...configDefaults.exclude, "test/**/*.bun.test.ts"],
    // Every historical flake in this suite was a timeout, never a failed
    // assertion: a full sequential workerd run slows tests well past the 5s
    // default on a loaded machine. Real hangs still fail, just later.
    testTimeout: 60_000,
    // On CI a failed test is retried up to twice and reported as flaky: a few
    // count- and timing-based tests fail under a loaded full run and pass alone
    // (issue #24). Locally a failure fails at once.
    retry: process.env.CI ? 2 : 0,
    setupFiles: ["./test/setup-checks.ts"],
    poolOptions: {
      workers: {
        main: "./test/fixtures/worker.ts",
        singleWorker: true,
        // Parked runs keep unsettled promises alive, so Vitest cannot unwind
        // per-test storage layers. Unique environment prefixes isolate each
        // test instead.
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL: { className: "TestRunmill", useSQLite: true },
            RUNMILL_PRUNE: { className: "TestRunmillPrune", useSQLite: true },
            RUNMILL_CAPS: { className: "TestRunmillCaps", useSQLite: true },
            RUNMILL_BATCH: { className: "TestRunmillBatch", useSQLite: true },
            RUNMILL_BATCH_HEAL: { className: "TestRunmillBatchHeal", useSQLite: true },
            RUNMILL_BATCH_NOTIFY: { className: "TestRunmillBatchNotify", useSQLite: true },
            RUNMILL_BATCH_PRUNE: { className: "TestRunmillBatchPrune", useSQLite: true },
            RUNMILL_BULK: { className: "TestRunmillBulk", useSQLite: true },
            RUNMILL_BULK_WIDE: { className: "TestRunmillBulkWide", useSQLite: true },
            RUNMILL_CANCEL: { className: "TestRunmillCancel", useSQLite: true },
            RUNMILL_CANCEL_EXPIRY: { className: "TestRunmillCancelExpiry", useSQLite: true },
            RUNMILL_LOST: { className: "TestRunmillLostDispatch", useSQLite: true },
            RUNMILL_DESTROY: { className: "TestRunmillDestroy", useSQLite: true },
            RUNMILL_DESTROY_TWO: { className: "TestRunmillDestroyTwo", useSQLite: true },
            RUNMILL_ALERT: { className: "TestRunmillAlert", useSQLite: true },
            RUNMILL_APPS: { className: "TestRunmillApps", useSQLite: true },
            RUNMILL_APPS_LOST: { className: "TestRunmillAppsLost", useSQLite: true },
            RUNMILL_APPS_METER: { className: "TestRunmillAppsMeter", useSQLite: true },
            RUNMILL_PENDING: { className: "TestRunmillPending", useSQLite: true },
            RUNMILL_SPILL: { className: "TestRunmillSpill", useSQLite: true },
            RUNMILL_SPILL_PRUNE: { className: "TestRunmillSpillPrune", useSQLite: true },
            RUNMILL_VERSION_BINDING: { className: "TestRunmillVersionBinding", useSQLite: true },
            RUNMILL_METER: { className: "TestRunmillMeter", useSQLite: true },
            RUNMILL_METER_PRUNE: { className: "TestRunmillMeterPrune", useSQLite: true },
            RUNMILL_CHAIN: { className: "TestRunmillChain", useSQLite: true },
            RUNMILL_LEDGER: { className: "LedgerRunmill", useSQLite: true },
          },
          r2Buckets: ["R2_ARCHIVE", "R2_PAYLOADS"],
        },
      },
    },
  },
});
