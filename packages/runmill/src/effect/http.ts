/**
 * Runmill's HTTP handler (the dashboard and the API) in an Effect HTTP app.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { RunmillRequestContext } from "../handler";
import type { AuthorizeResult } from "../sessions";
import { Bindings } from "./services";

export type { AuthorizeResult };

/** What `createRunmillHandler()` returns: a response for Runmill's mount, `undefined` for any other path. */
export type RunmillHttpHandler = (
  request: Request,
  env: any,
  ctx?: RunmillRequestContext
) => Promise<Response | undefined>;

/** An `authorize` that failed. The mount answers 500 and lets nobody in. */
export class AuthorizeError extends Data.TaggedError("AuthorizeError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The host app's own sign-in, for Runmill's mount: who a request is, from the
 * app's sessions, or `null`. `mount` reads it from the context on every
 * request, so an app that provides it is never in keyless open mode. Build
 * it with {@link authorizer}.
 */
export class Authorizer extends Context.Service<
  Authorizer,
  {
    readonly authorize: (
      request: HttpServerRequest.HttpServerRequest
    ) => Effect.Effect<AuthorizeResult | null, AuthorizeError>;
  }
>()("runmill/effect/Authorizer") {}

/**
 * An {@link Authorizer} from an effect, which may use the app's own services
 * (its session store, say): the layer takes them from where it is built.
 * The effect gets a copy of the request with the same method, URL and
 * headers and no body. A failure, typed or not, answers 500.
 *
 *   const AuthLive = Runmill.authorizer((request) =>
 *     Effect.gen(function* () {
 *       const user = yield* Sessions.current(request);
 *       return user === undefined ? null : { id: user.id, name: user.email, role: user.isAdmin ? "admin" : "viewer" };
 *     })
 *   );
 */
export const authorizer = <E, R>(
  f: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<AuthorizeResult | null, E, R>
): Layer.Layer<Authorizer, never, R> =>
  Layer.effect(
    Authorizer,
    Effect.map(Effect.context<R>(), (context) => ({
      authorize: (request: HttpServerRequest.HttpServerRequest) =>
        f(request).pipe(
          Effect.provideContext(context),
          Effect.mapError(
            (cause) =>
              new AuthorizeError({
                message: cause instanceof Error ? cause.message : "the app's authorizer failed",
                cause,
              })
          )
        ),
    }))
  );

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
 * Runmill's requests: Runmill checks its own credentials, and asks an {@link Authorizer} in
 * the context, when there is one, who a request is.
 */
export const mount =
  (handler: RunmillHttpHandler) =>
  <E, R>(
    app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest | Bindings> =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));
      const { env, waitUntil } = yield* Bindings;
      // Passed on every request, so the handler decides open mode after it:
      // an app that provides an `Authorizer` signs in with it, locally too.
      const found = yield* Effect.serviceOption(Authorizer);
      const ctx: RunmillRequestContext = {
        ...(waitUntil === undefined ? {} : { waitUntil }),
        ...(Option.isSome(found)
          ? {
              authorize: (copy: Request) =>
                Effect.runPromise(found.value.authorize(HttpServerRequest.fromWeb(copy))),
            }
          : {}),
      };
      const response = yield* Effect.promise(() => handler(web, env, ctx));
      return response === undefined ? yield* app : fromWebResponse(response);
    });

/**
 * A web `Response` as Effect's, wrapped rather than read (`HttpServerResponse.fromWeb`
 * reads the body into a stream, which a `101` has none of, and drops its socket).
 */
export function fromWebResponse(response: Response): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.raw(response, { status: response.status });
}
