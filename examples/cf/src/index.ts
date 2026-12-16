/**
 * A Runmill Worker run by the cf CLI. `cloudflare.config.ts` declares the
 * Runmill Durable Object class, which Runmill reaches through ctx.exports;
 * this module exports the class and mounts the dashboard and HTTP API at
 * /admin/runmill.
 */
import { createRunmill, createRunmillHandler, withRunmill } from "runmill/worker";
import { approveOrder } from "./tasks.ts";

export { approveOrder };

export const Runmill = createRunmill({ tasks: [approveOrder] });

const runmillHandler = createRunmillHandler();

export default {
  async fetch(req, env, ctx): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const handled = await runmillHandler(req, env);
      if (handled) return handled;
      return new Response("Runmill on cf. Open /admin/runmill.", { status: 404 });
    });
  },
} satisfies ExportedHandler;
