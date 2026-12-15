/**
 * Worker for `vitest.ledger.config.ts`: the ledger's engine only. The engine
 * suite's worker re-exports the same class, so the budget test in the suite
 * runs the same scenarios.
 */
export { LedgerRunmill } from "./worker";

export default {
  fetch: () => new Response("runmill cost ledger"),
};
