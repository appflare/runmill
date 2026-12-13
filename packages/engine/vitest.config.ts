import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Run engine tests on workerd because their behavior depends on Durable
// Objects, alarms, SQLite storage, and WebSockets.
export default defineWorkersConfig({
  test: {
    // Every historical flake in this suite was a timeout, never a failed
    // assertion: a full sequential workerd run slows tests well past the 5s
    // default on a loaded machine. Real hangs still fail, just later.
    testTimeout: 60_000,
    // The suite runs twice. "lean" is how new objects are created (see
    // `src/do/layout.ts`). "full" creates every object the way an engine
    // before storage format 32 did, by running the whole migration ladder,
    // so everything also holds on the objects that already exist, which
    // keep that layout and only climb the rungs since. A run object is
    // created one way in both (see `RUN_KEY`). The two run one
    // after the other: side by side they double the load on one workerd
    // and the slowest tests time out.
    projects: [
      {
        extends: true,
        test: { name: "lean", setupFiles: ["./test/setup-checks.ts"], sequence: { groupOrder: 0 } },
      },
      {
        extends: true,
        test: {
          name: "full",
          setupFiles: ["./test/setup-checks.ts", "./test/setup-full-layout.ts"],
          sequence: { groupOrder: 1 },
        },
      },
    ],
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
            RUNMILL_CANCEL: { className: "TestRunmillCancel", useSQLite: true },
            RUNMILL_CANCEL_EXPIRY: { className: "TestRunmillCancelExpiry", useSQLite: true },
            RUNMILL_LOST: { className: "TestRunmillLostDispatch", useSQLite: true },
            RUNMILL_DESTROY: { className: "TestRunmillDestroy", useSQLite: true },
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
          },
          r2Buckets: ["R2_ARCHIVE", "R2_PAYLOADS"],
        },
      },
    },
  },
});
