/**
 * An Effect-native Worker that hosts Runmill. Its construction yields the
 * Runmill Durable Object, and its `fetch` answers Runmill's mount
 * (/admin/runmill: the dashboard and the API) before the app's own routes.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { runmill } from "./jobs/runmill.ts";
import { approveOrder } from "./jobs/tasks.ts";

/** An app route that triggers a task: `runmill.mount` gives it `Bindings`. */
const Routes = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/orders/:orderId",
    Effect.gen(function* () {
      const { orderId = "" } = yield* HttpRouter.params;
      const run = yield* approveOrder.trigger({ orderId }).pipe(Effect.orDie);
      return HttpServerResponse.jsonUnsafe({ runId: run.runId });
    }),
  ),
  HttpRouter.add("GET", "/", HttpServerResponse.text("Runmill on Alchemy. Open /admin/runmill.")),
);

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    return {
      main: import.meta.url,
      // The newest date the local runtime of alchemy 2.0.0-beta.87 accepts.
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      env: { ...(yield* runmill.env()) },
    };
  }),
  Effect.gen(function* () {
    yield* runmill.durableObject;
    const http = yield* HttpRouter.toHttpEffect(Routes);
    return { fetch: http.pipe(runmill.mount) };
  }),
) {}
