/**
 * Runmill's HTTP handler (the dashboard and the API) in an Effect HTTP app.
 */
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Bindings } from "./services";

/** What `createRunmillHandler()` returns: a response for Runmill's mount, `undefined` for any other path. */
export type RunmillHttpHandler = (request: Request, env: any) => Promise<Response | undefined>;

/**
 * Answer Runmill's mount (`/admin/runmill` by default) with `handler`, and
 * every other request with the app it wraps:
 *
 *   const http = yield* HttpRouter.toHttpEffect(routes);
 *   return { fetch: http.pipe(Runmill.mount(createRunmillHandler())) };
 *
 * The handler gets the request as the web `Request` it came in as, and the
 * Worker's `env` from `Bindings`. Its response goes back as that same web
 * `Response`, so the live-update WebSockets' `101` answers keep their socket.
 *
 * Wrap the whole app rather than add a route to its router, so the app's
 * middleware (sessions, origin checks on writes, request logs) never sees
 * Runmill's requests: Runmill checks its own API key.
 */
export const mount =
  (handler: RunmillHttpHandler) =>
  <E, R>(
    app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest | Bindings> =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));
      const { env } = yield* Bindings;
      const response = yield* Effect.promise(() => handler(web, env));
      return response === undefined ? yield* app : fromWebResponse(response);
    });

/**
 * A web `Response` as Effect's, wrapped rather than read (`HttpServerResponse.fromWeb`
 * reads the body into a stream, which a `101` has none of, and drops its socket).
 */
export function fromWebResponse(response: Response): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.raw(response, { status: response.status });
}
