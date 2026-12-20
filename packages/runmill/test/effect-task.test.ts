/**
 * `runmill/effect` tasks through the real engine: a body with a step, a
 * sleep and a token wait, schemas on payload, result and output, services
 * from a layer or a runtime, triggering from outside a body, and logging.
 */
import { env } from "cloudflare:test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runs } from "../src/index";
import { createTestEngine, TestRun, type TestEngine } from "../src/test";
import * as Runmill from "../src/effect/index";
import {
  Decision,
  fx,
  fxDisabled,
  fxFlakyLayer,
  fxLayer,
  fxLeaf,
  fxLog,
  fxMisc,
  fxOrder,
  fxRuntime,
  fxSchedule,
  fxUnprovided,
  Receipt,
} from "./fixtures/effect";
import { appControl, ENGINE_URL, inProcessEngineFetch } from "./fixtures/worker";
import { isAbout, keptFor } from "./fixtures/retention";

const fresh = () => crypto.randomUUID().slice(0, 8);

/** Run an Effect that needs `Bindings` against a test engine. */
const run = <A, E>(engine: TestEngine, effect: Effect.Effect<A, E, Runmill.Bindings>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(Runmill.layerBindings(engine.bindings))));

const success = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const found = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!found || found._tag !== "Fail") throw new Error(`expected a typed failure, got ${String(exit.cause)}`);
  return found.error;
};

describe("runmill/effect task", () => {
  it("runs a body with a step, a sleep and a token wait through the engine", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const at = DateTime.makeUnsafe(Date.UTC(2026, 4, 1));
    const started = success(await run(engine, fxOrder.trigger({ key, at, coupon: Option.some("TEN") })));
    expect(started.taskId).toBe("fx-order");
    const testRun = new TestRun(started.handle);

    await engine.settle();
    await testRun.refresh();
    expect(testRun.status).toBe("waiting");

    await engine.advance("1 hour");
    await engine.settle();
    await testRun.refresh();
    expect(testRun.status).toBe("waiting");

    await engine.completeWaitpoint(`fx-approve-${key}`, { approved: true, by: "dana" });
    await engine.settle();

    const receipt = success(await run(engine, started.result({ timeout: "10 seconds" })));
    expect(receipt).toBeInstanceOf(Receipt);
    expect(receipt.approvedBy).toBe("dana");
    expect(DateTime.toEpochMillis(receipt.placedAt)).toBe(Date.UTC(2026, 4, 1));

    // The step ran once; three passes each got the decoded Order back.
    expect(fx.of(`${key}:loads`)).toHaveLength(1);
    expect(fx.of(key)).toEqual([1, 2, 3].map(() => ({ pass: 1, order: true, placedAt: true, coupon: "TEN" })));

    // The run stores the payload and output in their JSON form.
    const snap = await testRun.refresh();
    expect(superjson.parse(snap!.payloadJson)).toEqual({
      key,
      at: "2026-05-01T00:00:00.000Z",
      coupon: { _tag: "Some", value: "TEN" },
    });
    expect(superjson.parse(snap!.output!)).toMatchObject({ orderId: key, approvedBy: "dana" });
    expect(testRun.step("load-order").output).toMatchObject({ id: key, placedAt: "2026-05-01T00:00:00.000Z" });
  });

  it("writes Effect log lines to the run log, with annotations and spans", async () => {
    const engine = await createTestEngine();
    const testRun = await engine.trigger(fxLog.handle, { key: fresh() });
    await engine.settle();
    expect(await testRun.result()).toBe("logged");
    const trace = await runs.trace(testRun.runId as never, { env: engine.bindings });
    const line = trace!.logs.find((l) => l.message === "hello 42");
    expect(line?.level).toBe("warn");
    const data = superjson.parse(line!.data!) as { k: string; spans: Record<string, number> };
    expect(data.k).toBe("v");
    expect(typeof data.spans.span).toBe("number");
    expect(trace!.logs.some((l) => l.message.includes("hidden"))).toBe(false);
  });

  it("builds a layer once per pass and closes it when the pass ends", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const builds = fx.builds.layer;
    const released = fx.builds.layerReleased;
    const testRun = await engine.trigger(fxLayer.handle, { key });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await testRun.result()).toBe("ok");
    // A fresh counter on each of the two passes.
    expect(fx.of(key)).toEqual([1, 1]);
    expect(fx.builds.layer - builds).toBe(2);
    expect(fx.builds.layerReleased - released).toBe(2);
  });

  it("retries the body when a provided layer fails to build", async () => {
    const engine = await createTestEngine();
    const builds = fx.builds.flaky;
    fx.flakyArmed = true;
    const testRun = await engine.trigger(fxFlakyLayer.handle, { key: fresh() });
    await engine.settle();
    // The failed build is a failure of the body outside a step: it uses the
    // task's retry budget, and the next attempt builds the layer again.
    expect(await testRun.result()).toBe("done");
    expect(fx.builds.flaky - builds).toBe(2);
  });

  it("shares a ManagedRuntime across passes and runs", async () => {
    const engine = await createTestEngine();
    const a = fresh();
    const b = fresh();
    const first = await engine.trigger(fxRuntime.handle, { key: a });
    const second = await engine.trigger(fxRuntime.handle, { key: b });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    const ids = [...fx.of(a), ...fx.of(b), await first.result(), await second.result()];
    expect(new Set(ids).size).toBe(1);
    expect(fx.builds.runtime).toBe(1);
  });

  it("fails a run whose handle was not passed through provide", async () => {
    const engine = await createTestEngine();
    const testRun = await engine.trigger(fxUnprovided.handle, { key: fresh() });
    await engine.settle();
    await testRun.refresh();
    expect(testRun.status).toBe("failed");
    const snap = await testRun.refresh();
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain("Runmill.provide");
    expect(snap!.runAttempts).toBe(0);
  });

  it("maps trigger refusals to tagged errors", async () => {
    const engine = await createTestEngine();
    const disabled = failure(await run(engine, fxDisabled.trigger({ key: fresh() })));
    expect(disabled).toBeInstanceOf(Runmill.TaskDisabled);

    const invalid = failure(await run(engine, fxLeaf.trigger({ n: "seven" as unknown as number })));
    expect(invalid).toBeInstanceOf(Runmill.PayloadInvalid);

    const queue = failure(await run(engine, fxLeaf.trigger({ n: 1 }, { queue: "no-such-queue" })));
    expect(queue).toBeInstanceOf(Runmill.QueueUnknown);

    const reserved = failure(await run(engine, fxLeaf.trigger({ n: 1 }, { idempotencyKey: "child:mine" })));
    expect(reserved).toBeInstanceOf(Runmill.IdempotencyKeyReserved);

    const missing = failure(
      await Effect.runPromiseExit(fxLeaf.trigger({ n: 1 }).pipe(Effect.provide(Runmill.layerBindings({}))))
    );
    expect(missing).toBeInstanceOf(Runmill.RunmillError);
  });

  it("decodes a run's result and reports a failed run as RunFailed", async () => {
    const engine = await createTestEngine();
    const started = success(await run(engine, fxLeaf.trigger({ n: 5 })));
    await engine.settle();
    expect(success(await run(engine, started.result()))).toBe(5);
    expect(typeof success(await run(engine, started.publicToken()))).toBe("string");
    expect(typeof started.publicAccessToken).toBe("string");
    expect(success(await run(engine, started.state)).status).toBe("completed");

    const doomed = success(await run(engine, fxUnprovided.trigger({ key: fresh() })));
    await engine.settle();
    const failed = failure(await run(engine, doomed.result()));
    expect(failed).toBeInstanceOf(Runmill.RunFailed);
    expect((failed as Runmill.RunFailed).error.name).toBe("EngineError");
  });

  it("gives a schedule body its tick", async () => {
    const engine = await createTestEngine();
    const tick = await engine.tick(fxSchedule.handle);
    await engine.settle();
    expect(await tick.result()).toBe("a date");
  });

  it("keeps a provided schedule's ticks and a provided task's runs for their own retention", async () => {
    const engine = await createTestEngine();
    const tick = await engine.tick(fxSchedule.handle);
    const leaf = success(await run(engine, fxLeaf.trigger({ n: 1 })));
    await engine.settle();
    const tickKept = await keptFor(tick.runId, engine.internalEnv);
    expect(isAbout(tickKept, 3_600_000), `tick kept for ${tickKept} ms`).toBe(true);
    const leafKept = await keptFor(leaf.runId, engine.internalEnv);
    expect(isAbout(leafKept, 2 * 3_600_000), `leaf kept for ${leafKept} ms`).toBe(true);
  });

  it("triggers over HTTP from an app, storing the payload's JSON form", async () => {
    appControl.env = env;
    const layer = Runmill.layerApp({
      url: ENGINE_URL,
      apiKey: "rm_test_key",
      vars: { RUNMILL_FETCH: inProcessEngineFetch },
    });
    const exit = await Effect.runPromiseExit(
      fxLeaf.trigger({ n: 11 }).pipe(
        Effect.flatMap((started) => started.result({ timeout: "20 seconds" })),
        Effect.provide(layer)
      )
    );
    expect(success(exit)).toBe(11);
  });

  it("sets metadata, streams, starts a batch and waits on a token it made", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const testRun = await engine.trigger(fxMisc.handle, { key });
    await engine.settle();
    type Seen = { stage: string; tokenId: string; batchId: string };
    const seen = fx.of(key)[0] as Seen;
    expect(seen.stage).toBe("start");
    // Completed from outside a body, encoded with the schema.
    const done = await run(engine, Runmill.completeToken(seen.tokenId, { approved: true, by: "lee" }, { schema: Decision }));
    expect(success(done)).toBe(true);
    await engine.settle();
    expect(await testRun.result()).toEqual({
      count: 3,
      total: 2,
      by: "lee",
      // As in the core, metadata writes are not memoized: the body appends
      // once on each of its two passes.
      metadata: { stage: "start", seen: [1, 1] },
    });
    // The token and the batch were made once, not once per pass.
    expect(fx.of(key).map((r) => (r as Seen).tokenId)).toEqual([seen.tokenId, seen.tokenId]);
    expect(fx.of(key).map((r) => (r as Seen).batchId)).toEqual([seen.batchId, seen.batchId]);
    const snap = await testRun.refresh();
    expect(snap!.streams.numbers?.join("")).toBe("abc");
  });
});
