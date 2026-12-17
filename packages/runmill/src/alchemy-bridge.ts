/**
 * How `runmill/alchemy`'s Effect Durable Object forwards to the engine:
 * internal, not a package entry point. Alchemy's bridge dispatches calls by
 * name to the shape the object's constructor returns, so the shape lists
 * the engine's RPC methods and lifecycle handlers.
 */
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { fromWebResponse } from "./effect/http";

/** Lifecycle handlers, which the bridge calls by name: the rest of the prototype is RPC. */
const HANDLERS = new Set(["constructor", "fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"]);

/** The engine class's RPC methods, which the shape must list: the bridge dispatches by name. */
export function rpcMethods(Engine: { prototype: object }): string[] {
  return Object.getOwnPropertyNames(Engine.prototype).filter(
    (name) => !HANDLERS.has(name) && typeof Object.getOwnPropertyDescriptor(Engine.prototype, name)?.value === "function"
  );
}

/**
 * A call into the engine. A rejection (or a throw) is a defect, which the
 * bridge rethrows as itself: the engine's own errors reach the caller as
 * they would from a plain Durable Object, and a throwing alarm handler
 * fails the alarm, which the platform retries. A typed failure would come
 * back to the caller as an envelope object instead of an error.
 */
const call = (f: () => unknown) => Effect.promise(async () => f());

/** A socket Alchemy hands a Durable Object handler: the native socket is `ws`. */
interface AlchemySocket {
  readonly ws: WebSocket;
}

export type EngineInstance = Record<string, (...args: unknown[]) => unknown>;

/** The Effect shape that forwards each lifecycle call and RPC method to a built engine. */
export function shapeOf(engine: EngineInstance, methods: readonly string[]): Record<string, unknown> {
  const shape: Record<string, unknown> = {
    fetch: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));
      return fromWebResponse((yield* call(() => engine.fetch!(web))) as Response);
    }),
    alarm: (info: unknown) => call(() => engine.alarm!(info)),
    webSocketMessage: (socket: AlchemySocket, message: unknown) => call(() => engine.webSocketMessage!(socket.ws, message)),
    webSocketClose: (socket: AlchemySocket, code: number, reason: string, wasClean: boolean) =>
      call(() => engine.webSocketClose!(socket.ws, code, reason, wasClean)),
    webSocketError: (socket: AlchemySocket, error: unknown) => call(() => engine.webSocketError!(socket.ws, error)),
  };
  for (const name of methods) shape[name] = (...args: unknown[]) => call(() => engine[name]!(...args));
  return shape;
}

