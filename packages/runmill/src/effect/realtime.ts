/**
 * A run's live updates as Effect `Stream`s: its snapshots (`Run.changes`)
 * and one of its named streams (`Run.stream`). Both ride on the
 * `RunSubscription` the client and the React hooks use, over the run's
 * WebSocket feed, reached from `Bindings` the way a trigger reaches the
 * engine: through the Durable Object binding on a Worker, over HTTP with a
 * run-scoped token from an app.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import {
  EngineError,
  HEADERS,
  isRetryableDOError,
  isTerminalStatus,
  runDOName,
  unwatched,
  type RunId,
  type TaskContext,
} from "@runmill/engine";
import { resolveAppConfig } from "../app";
import { RunSubscription, type ConnectFn, type PublicRun, type RunSubscriptionState } from "../client/subscriptions";
import { withTaskContext } from "../context";
import { missingNamespaceMessage, resolveEnvInfo, runmillNamespace } from "../env";
import type { RunHandle } from "../task";
import { decodeJson, type AnySchema } from "./codec";
import { RunmillError } from "./errors";
import { runmillError } from "./ops";
import { settle } from "./pass";
import { Bindings, readyBindings } from "./services";

/** What a watch of one run needs from the `Run` it is made from. */
export interface Watched {
  readonly handle: RunHandle<unknown>;
  readonly success: AnySchema | undefined;
  readonly ctx: TaskContext | undefined;
}

/**
 * A `RunSubscription` that also records which named streams have ended, and
 * at what count. The state it shares with the hooks has no place for that,
 * and only a `stream-end` frame says it.
 */
class WatchSubscription extends RunSubscription<unknown> {
  readonly ended = new Map<string, number>();

  protected override apply(event: { type: string; stream?: string | undefined; count?: number | undefined }): void {
    super.apply(event as never);
    if (event.type === "stream-end" && event.stream !== undefined && event.count !== undefined) {
      this.ended.set(event.stream, event.count);
      // The parent emits before this is recorded: tell the listeners again.
      this.emit(this.state);
    }
  }
}

/**
 * Whether reading a run's state failed only because the run has not started:
 * its object holds no state yet through the binding, or the engine answers
 * 404 over HTTP.
 */
const notStarted = (err: unknown): boolean =>
  err instanceof Error &&
  (err.message.includes("not initialized") || err.message.includes("run not started") || err.message.includes("failed (404)"));

/**
 * Open a subscription to the run for as long as the scope lasts, calling
 * `onChange` on every change and `onClosed` if the socket closes on its own.
 * A queued run has no feed until it starts, so this first waits for the run
 * to have a state.
 */
const subscribe = (
  watched: Watched,
  onChange: (sub: WatchSubscription) => void,
  onClosed: () => void
) =>
  Effect.gen(function* () {
    const { handle, ctx } = watched;
    const runIn = <T>(fn: () => T): T => (ctx ? withTaskContext(ctx, fn) : fn());
    const bindings = yield* readyBindings;
    // Only "not started yet" is worth waiting out; any other error (a bad
    // key, an outage) fails the stream. The wait backs off to every 10 s, so
    // a run delayed by a day costs a few thousand reads, not 345,000.
    yield* Effect.suspend(() => settle(runIn(() => handle.state()))).pipe(
      Effect.retry({
        schedule: Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("10 seconds")]),
        // A Durable Object reset (a deploy) during a long wait is waited out too.
        while: (err) => notStarted(err) || isRetryableDOError(err),
      }),
      Effect.mapError(runmillError)
    );
    const target = yield* Effect.suspend(() => feedOf(handle, bindings.env, runIn)).pipe(
      Effect.mapError(runmillError)
    );
    let closing = false;
    const connect: ConnectFn = async (url) => {
      const ws = await target.connect(url);
      ws.addEventListener("close", () => {
        if (!closing) onClosed();
      });
      return ws;
    };
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const sub = new WatchSubscription(handle.runId as RunId, {
          baseUrl: target.baseUrl,
          accessToken: target.token,
          connect,
        });
        sub.subscribe(() => onChange(sub));
        return sub;
      }),
      (sub) =>
        Effect.sync(() => {
          closing = true;
          sub.close();
        })
    );
  });

/** Where a run's feed is, and how to open a socket to it. */
interface Feed {
  readonly baseUrl: string;
  readonly token: string | undefined;
  readonly connect: ConnectFn;
}

/**
 * The run's feed as `env` reaches it: the run's Durable Object through the
 * binding, or the engine's HTTP API with a token for this run alone (the
 * API key is refused in a WebSocket URL). Over HTTP the socket is opened
 * through `RUNMILL_FETCH` when one is given, which a Worker's service
 * binding and tests use, and with the global `WebSocket` otherwise.
 */
function feedOf(
  handle: RunHandle<unknown>,
  env: unknown,
  runIn: <T>(fn: () => T) => T
): Effect.Effect<Feed, unknown> {
  const vars = (env ?? {}) as Record<string, unknown>;
  const app = resolveAppConfig(vars);
  if (app) {
    return Effect.map(settle(runIn(() => handle.publicToken())), (token) => ({
      baseUrl: app.url,
      token,
      connect:
        typeof vars.RUNMILL_FETCH === "function"
          ? (url) => upgrade(unwatched(() => app.fetch(url, { headers: { Upgrade: "websocket" } })))
          : (url) => new WebSocket(url.replace(/^http/, "ws")),
    }));
  }
  const ns = runmillNamespace(vars);
  if (!ns) return Effect.fail(new EngineError(missingNamespaceMessage()));
  const name = runDOName(resolveEnvInfo(vars).name, handle.runId as RunId);
  const stub = ns.get(ns.idFromName(name));
  // Code holding the binding is the Worker itself, which sees every run
  // whole; the run object sends any socket that doesn't say so redacted.
  return Effect.succeed({
    baseUrl: "https://runmill",
    token: undefined,
    connect: (url) => upgrade(stub.fetch(url, { headers: { Upgrade: "websocket", [HEADERS.view]: "full" } })),
  });
}

/** The client end of a WebSocket upgrade made with `fetch`, accepted. */
async function upgrade(response: Promise<Response>): Promise<WebSocket> {
  const res = await response;
  const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
  if (res.status !== 101 || !ws) {
    const text = await res.text().catch(() => "");
    throw new Error(`subscribing to the run failed (${res.status})${text ? `: ${text}` : ""}`);
  }
  (ws as WebSocket & { accept(): void }).accept();
  return ws;
}

const closedEarly = (runId: string, what: string) =>
  new RunmillError({ message: `the feed of run ${runId} closed before ${what}` });

/** The subscription's error, as the Stream's failure. */
const errorOf = (state: RunSubscriptionState<unknown>): RunmillError | undefined =>
  state.error === undefined ? undefined : runmillError(state.error);

/**
 * The run's snapshots as it changes, from the one it has when the stream
 * starts to the first with a final status (`completed`, `failed`,
 * `canceled`), which ends the stream. The output of a completed run is
 * decoded with the task's `success` schema.
 */
export function changes<A>(watched: Watched): Stream.Stream<PublicRun<A>, RunmillError, Bindings> {
  return Stream.callback<PublicRun<A>, RunmillError, Bindings>((queue) => {
    let last: PublicRun<unknown> | undefined;
    let done = false;
    const end = (cause?: Cause.Cause<RunmillError>) => {
      if (done) return;
      done = true;
      if (cause) Queue.failCauseUnsafe(queue, cause);
      else Queue.endUnsafe(queue);
    };
    return subscribe(
      watched,
      (sub) => {
        if (done) return;
        const state = sub.getSnapshot();
        const error = errorOf(state);
        if (error) return end(Cause.fail(error));
        const run = state.run;
        if (run === undefined || run === last) return;
        last = run;
        let output: unknown = run.output;
        if (run.status === "completed" && watched.success !== undefined) {
          const decoded = decodeJson(watched.success, run.output);
          if (!decoded.ok) {
            return end(
              Cause.die(new EngineError(`the output of run ${run.id} does not decode with its schema: ${decoded.message}`))
            );
          }
          output = decoded.value;
        }
        Queue.offerUnsafe(queue, { ...run, output } as PublicRun<A>);
        if (isTerminalStatus(run.status)) end();
      },
      () => end(Cause.fail(closedEarly(watched.handle.runId, "the run finished")))
    );
  });
}

/**
 * The chunks of the run's named stream, in order, each once: the ones
 * stored when the stream starts, then the rest as they arrive. It ends when
 * the stream ends, or when the run is final.
 */
export function namedStream(watched: Watched, name: string): Stream.Stream<string, RunmillError, Bindings> {
  return Stream.callback<string, RunmillError, Bindings>((queue) => {
    let next = 0;
    let done = false;
    const end = (cause?: Cause.Cause<RunmillError>) => {
      if (done) return;
      done = true;
      if (cause) Queue.failCauseUnsafe(queue, cause);
      else Queue.endUnsafe(queue);
    };
    return subscribe(
      watched,
      (sub) => {
        if (done) return;
        const state = sub.getSnapshot();
        const error = errorOf(state);
        if (error) return end(Cause.fail(error));
        if (state.run === undefined) return;
        // Chunks land at their indexes and a replay writes them again:
        // emit each index once, in order, as soon as those before it are in.
        const chunks = state.streams[name] ?? [];
        while (next < chunks.length && chunks[next] !== undefined) {
          Queue.offerUnsafe(queue, chunks[next]!);
          next += 1;
        }
        const count = sub.ended.get(name);
        if ((count !== undefined && next >= count) || isTerminalStatus(state.run.status)) end();
      },
      () => end(Cause.fail(closedEarly(watched.handle.runId, `its stream "${name}" ended`)))
    );
  });
}
