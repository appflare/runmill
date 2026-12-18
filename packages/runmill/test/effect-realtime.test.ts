/**
 * `Run.changes` and `Run.stream`: a run's live updates as Effect `Stream`s,
 * through the Durable Object binding (`layerBindings`) and over HTTP
 * (`layerApp`), ending when the run is final or its stream ends, and
 * closing the feed when interrupted.
 */
import { env } from "cloudflare:test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import type { PublicRun } from "../src/client/subscriptions";
import * as Runmill from "../src/effect/index";
import { createTestEngine } from "../src/test";
import { Decision, fx, fxGatedStream, fxLeaf, fxMisc, fxOrder, Receipt } from "./fixtures/effect";
import { appControl, ENGINE_URL, inProcessEngineFetch } from "./fixtures/worker";

const fresh = () => crypto.randomUUID().slice(0, 8);

/** Poll the run until it has `status`. */
const untilStatus = (run: Runmill.Run<unknown>, status: string) =>
  run.state.pipe(
    Effect.option,
    Effect.repeat({ until: (s) => Option.isSome(s) && s.value.status === status, schedule: Schedule.spaced("25 millis") })
  );

const success = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

/** An app's `Bindings`, reaching the test Worker in process, and the sockets it opened. */
const appLayer = () => {
  appControl.env = env;
  const sockets: WebSocket[] = [];
  const layer = Runmill.layerApp({
    url: ENGINE_URL,
    apiKey: "rm_test_key",
    vars: {
      RUNMILL_FETCH: async (url: string, init?: RequestInit) => {
        const res = await inProcessEngineFetch(url, init);
        const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
        if (ws) sockets.push(ws);
        return res;
      },
    },
  });
  return { layer, sockets };
};

describe("runmill/effect realtime", () => {
  it("streams a run's changes through the binding until it is final, decoding the output", async () => {
    const engine = await createTestEngine();
    const layer = Runmill.layerBindings(engine.bindings);
    const key = fresh();
    const at = DateTime.makeUnsafe(Date.UTC(2026, 4, 1));
    const started = success(
      await Effect.runPromiseExit(
        fxOrder.trigger({ key, at, coupon: Option.some("TEN") }).pipe(Effect.provide(layer))
      )
    );

    const seen: Array<PublicRun<Receipt>> = [];
    const watching = Effect.runPromiseExit(
      started.changes.pipe(
        Stream.runForEach((snap) => Effect.sync(() => seen.push(snap))),
        Effect.provide(layer)
      )
    );

    await engine.settle();
    await engine.advance("1 hour");
    await engine.settle();
    await engine.completeWaitpoint(`fx-approve-${key}`, { approved: true, by: "dana" });
    await engine.settle();

    success(await watching);
    expect(seen.some((s) => s.status === "waiting")).toBe(true);
    const last = seen.at(-1)!;
    expect(last.status).toBe("completed");
    expect(last.output).toBeInstanceOf(Receipt);
    expect(last.output!.approvedBy).toBe("dana");
    // Only the last snapshot is final: the stream ended on it.
    expect(seen.filter((s) => s.status === "completed")).toHaveLength(1);
  });

  it("reads a named stream, each chunk once, ending with the stream while the run goes on", async () => {
    const { layer, sockets } = appLayer();
    const key = fresh();
    const seen: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* fxGatedStream.trigger({ key });
        yield* untilStatus(started, "waiting");
        // Subscribe before the body writes the stream, then let it.
        const reading = yield* started.stream("words").pipe(
          Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
          Effect.forkChild
        );
        yield* Effect.sync(() => sockets[0]?.readyState === WebSocket.OPEN).pipe(
          Effect.repeat({ until: (open) => open, schedule: Schedule.spaced("10 millis") })
        );
        yield* Runmill.completeToken(`${key}-go`, "go");
        yield* Fiber.join(reading);
        // The stream ended; the run did not.
        expect(seen).toEqual(["x", "y"]);
        expect((yield* started.state).status).toBe("waiting");
        expect(sockets[0]!.readyState).not.toBe(WebSocket.OPEN);
      }).pipe(Effect.provide(layer))
    );
  });

  it("waits for a delayed run to start before it subscribes", async () => {
    const engine = await createTestEngine();
    const layer = Runmill.layerBindings(engine.bindings);
    const started = success(
      await Effect.runPromiseExit(fxLeaf.trigger({ n: 5 }, { delay: "1 hour" }).pipe(Effect.provide(layer)))
    );
    const watching = Effect.runPromiseExit(started.changes.pipe(Stream.runLast, Effect.provide(layer)));
    await new Promise((r) => setTimeout(r, 300));
    await engine.advance("1 hour");
    await engine.settle();
    const last = Option.getOrThrow(success(await watching));
    expect(last.status).toBe("completed");
    expect(last.output).toBe(5);
  });

  it("ends a named stream joined late when the run is final", async () => {
    const engine = await createTestEngine();
    const layer = Runmill.layerBindings(engine.bindings);
    const key = fresh();
    const started = success(await Effect.runPromiseExit(fxMisc.trigger({ key }).pipe(Effect.provide(layer))));
    await engine.settle();
    // The body wrote "numbers" (once per pass) and waits on a token: a
    // snapshot does not say whether a stream ended, so the stream waits for
    // the run.
    const reading = Effect.runPromiseExit(
      started.stream("numbers").pipe(Stream.runCollect, Effect.provide(layer))
    );
    const seen = fx.of(key)[0] as { tokenId: string };
    success(
      await Effect.runPromiseExit(
        Runmill.completeToken(seen.tokenId, { approved: true, by: "lee" }, { schema: Decision }).pipe(Effect.provide(layer))
      )
    );
    await engine.settle();
    expect(Array.from(success(await reading))).toEqual(["a", "b", "c"]);
  });

  it("streams a run's changes over HTTP from an app", async () => {
    const { layer, sockets } = appLayer();
    const statuses = await Effect.runPromise(
      fxLeaf.trigger({ n: 7 }).pipe(
        Effect.flatMap((started) => Stream.runCollect(started.changes)),
        Effect.provide(layer)
      )
    );
    const all = Array.from(statuses);
    expect(all.at(-1)!.status).toBe("completed");
    expect(all.at(-1)!.output).toBe(7);
    // The stream closed its feed when it ended.
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).not.toBe(WebSocket.OPEN);
  });

  it("closes the feed when the stream is interrupted", async () => {
    const { layer, sockets } = appLayer();
    const key = fresh();
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* fxMisc.trigger({ key });
        const first = yield* Deferred.make<PublicRun<unknown>>();
        const fiber = yield* started.changes.pipe(
          Stream.runForEach((snap) => Deferred.succeed(first, snap)),
          Effect.forkChild
        );
        yield* Deferred.await(first);
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.readyState).toBe(WebSocket.OPEN);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layer))
    );
    expect(sockets[0]!.readyState).not.toBe(WebSocket.OPEN);
  });
});
