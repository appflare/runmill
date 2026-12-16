/**
 * An async Worker that hosts Runmill. `alchemy.run.ts` binds the class this
 * module exports as `Runmill` (the RUNMILL Durable Object binding), and the
 * default handler mounts the dashboard and HTTP API at /admin/runmill.
 */
import { createRunmill, createRunmillHandler, withRunmill } from "runmill/worker";
import { approveOrder, notifyWarehouse } from "./tasks.ts";

export const Runmill = createRunmill({ tasks: [approveOrder, notifyWarehouse] });

const runmillHandler = createRunmillHandler();

export default {
  async fetch(req, env, ctx): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const handled = await runmillHandler(req, env);
      if (handled) return handled;
      return new Response("Runmill on Alchemy. Open /admin/runmill.", { status: 404 });
    });
  },
} satisfies ExportedHandler;
