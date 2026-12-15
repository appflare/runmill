/**
 * The A/B fixture Worker. One copy is deployed per side, each bundled from
 * its own checkout, so the engine differs and this file does not.
 *
 * Compared with `../../app/worker.ts` it keeps `/bench/health` (the control
 * `flood.ts` runs first) and the admin API, and adds the expiry guard ahead
 * of both. There is no alert sink and no tree route, because the fixture has
 * neither alerts nor batch parents. Both the object class and the Worker are
 * metered (`./meter.ts`): that is how the tool prices each side.
 */
import { createRunmill, createRunmillHandler, withRunmill } from "runmill/worker";
import { expiryRefusal } from "./guard";
import { meterObject, meterWorkerRequest } from "./meter";
import { abConfig } from "./tasks";

export const Runmill = meterObject(createRunmill(abConfig()));

const runmillApi = createRunmillHandler();

let bootId: string | undefined;
let bootedAt = 0;
let requests = 0;

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    const receivedAt = Date.now();
    meterWorkerRequest(env);
    // First, before health and before auth: an expired fixture answers nothing.
    const refused = expiryRefusal(env, receivedAt);
    if (refused !== undefined) return refused;

    if (bootId === undefined) {
      bootId = crypto.randomUUID();
      bootedAt = receivedAt;
    }
    requests += 1;

    const url = new URL(req.url);
    if (url.pathname === "/bench/health") {
      return Response.json({ ok: true, bootId, bootedAt, isolateAgeMs: receivedAt - bootedAt, requests, now: Date.now() });
    }

    return withRunmill(env, ctx, async () => {
      const handled = await runmillApi(req, env);
      if (handled) return handled;
      return new Response("runmill ab fixture", { status: 404 });
    });
  },
};
