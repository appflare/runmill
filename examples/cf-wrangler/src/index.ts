/**
 * A Runmill Worker run by the cf CLI with Wrangler's bundler, the layout
 * `cf migrate` leaves: no @cloudflare/vite-plugin in package.json, so
 * `cf dev` runs Wrangler, which passes no mode unless `--mode development` is
 * given. `cloudflare.config.ts` declares the
 * Runmill Durable Object class, which Runmill reaches through ctx.exports;
 * this module exports the class and mounts the dashboard and HTTP API at
 * /admin/runmill.
 */
import { createRunmill, createRunmillHandler, task, wait, withRunmill } from "runmill/worker";

/**
 * Fails its first step attempt on purpose, retries it a second later, sleeps,
 * then parks on a token until something completes it through the API.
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
    return { ...reserved, approved: decision.approved };
  },
});

export const Runmill = createRunmill({ tasks: [approveOrder] });

const runmillHandler = createRunmillHandler();

export default {
  async fetch(req, env, ctx): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const handled = await runmillHandler(req, env);
      if (handled) return handled;
      return new Response("Runmill on cf with Wrangler's bundler. Open /admin/runmill.", { status: 404 });
    });
  },
} satisfies ExportedHandler;
