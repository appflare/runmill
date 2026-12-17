/**
 * The Worker's tasks. This module imports from `runmill`, not
 * `runmill/worker`, so a test can import it alone.
 */
import { task, wait } from "runmill";

/** A child run: `approve-order` triggers it and waits for its output. */
export const notifyWarehouse = task({
  id: "notify-warehouse",
  run: async (payload: { orderId: string }, { step }) => step.do("send", () => ({ notified: payload.orderId })),
});

/**
 * Fails its first step attempt on purpose, retries it a second later, sleeps,
 * parks on a token until something completes it through the API, then
 * triggers `notify-warehouse` and waits for it.
 */
export const approveOrder = task({
  id: "approve-order",
  retry: { maxAttempts: 3, minDelay: "1s", backoff: "fixed" },
  run: async (payload: { orderId: string }, { step }) => {
    const reserved = await step.do("reserve-stock", ({ attempt }) => {
      if (attempt === 1) throw new Error("stock service timed out");
      return { orderId: payload.orderId, attempts: attempt };
    });
    await wait.for("2 seconds");
    // A stable id, so a caller that knows the order can complete the wait:
    // POST /admin/runmill/api/waitpoints/approve-<orderId>/complete
    const decision = await wait.forToken<{ approved: boolean }>({
      id: `approve-${payload.orderId}`,
      timeout: "1 day",
    });
    await notifyWarehouse.triggerAndWait({ orderId: payload.orderId });
    return { ...reserved, approved: decision.approved };
  },
});
