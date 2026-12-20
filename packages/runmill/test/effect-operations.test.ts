/**
 * The operations `runmill/effect` wraps for an app's own code (runs,
 * schedules, waitpoints, queues, batches, bulk, metrics, public tokens),
 * `Run.cancel`, and the typed trigger errors over HTTP.
 */
import { env } from "cloudflare:test";
import { MAX_INLINE_BYTES } from "@runmill/engine";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { createTestEngine, type TestEngine } from "../src/test";
import * as Runmill from "../src/effect/index";
import { fxDisabled, fxLeaf, fxOrder, fxUnprovided } from "./fixtures/effect";
import { appControl, ENGINE_URL, inProcessEngineFetch } from "./fixtures/worker";

const fresh = () => crypto.randomUUID().slice(0, 8);

const run = <A, E>(engine: TestEngine, effect: Effect.Effect<A, E, Runmill.Bindings>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(Runmill.layerBindings(engine.bindings))));

const overHttp = <A, E>(effect: Effect.Effect<A, E, Runmill.Bindings>) => {
  appControl.env = env;
  const layer = Runmill.layerApp({ url: ENGINE_URL, apiKey: "rm_test_key", vars: { RUNMILL_FETCH: inProcessEngineFetch } });
  return Effect.runPromiseExit(effect.pipe(Effect.provide(layer)));
};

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

describe("runmill/effect operations", () => {
  it("reads, traces, replays and cancels runs", async () => {
    const engine = await createTestEngine();
    const started = success(await run(engine, fxLeaf.trigger({ n: 3 })));
    await engine.settle();

    const snap = success(await run(engine, Runmill.runs.get(started.runId)));
    expect(snap?.status).toBe("completed");
    const page = success(await run(engine, Runmill.runs.list({ task: "fx-leaf" })));
    expect(page.runs.map((r) => r.runId)).toContain(started.runId);
    const trace = success(await run(engine, Runmill.runs.trace(started.runId)));
    expect(trace).toBeDefined();
    expect(success(await run(engine, Runmill.runs.get("run_0000000000000000000000000")))).toBeUndefined();

    // A settled run is not canceled again.
    expect(success(await run(engine, Runmill.runs.cancel(started.runId)))).toMatchObject({ canceled: false });

    const replayed = success(await run(engine, Runmill.runs.replay(started.runId)));
    expect(replayed?.runId).toBeDefined();
    await engine.settle();
    expect(success(await run(engine, Runmill.runs.get(replayed!.runId)))?.status).toBe("completed");

    // An override payload is validated as a trigger's is.
    const invalid = failure(await run(engine, Runmill.runs.replay(started.runId, { payload: { n: "seven" } })));
    expect(invalid).toBeInstanceOf(Runmill.PayloadInvalid);
  });

  it("cancels a run through its handle, once", async () => {
    const engine = await createTestEngine();
    const started = success(await run(engine, fxLeaf.trigger({ n: 1 }, { delay: "1 hour" })));
    expect(success(await run(engine, started.cancel()))).toBe(true);
    expect(success(await run(engine, started.cancel()))).toBe(false);
    await engine.advance("2 hours");
    await engine.settle();
    expect(success(await run(engine, started.state)).status).toBe("canceled");
  });

  it("cancels a run through its handle over HTTP", async () => {
    const exit = await overHttp(
      Effect.gen(function* () {
        const started = yield* fxLeaf.trigger({ n: 1 }, { delay: "1 hour" });
        return [yield* started.cancel(), yield* started.cancel()] as const;
      })
    );
    expect(success(exit)).toEqual([true, false]);
  });

  it("creates, reads, changes and deletes a schedule, its payload through the task's schema", async () => {
    const engine = await createTestEngine();
    const id = `sched-${fresh()}`;
    const at = DateTime.makeUnsafe(Date.UTC(2026, 4, 1));
    const payload = { key: id, at, coupon: Option.some("TEN") };

    const created = success(await run(engine, Runmill.schedules.create(fxOrder, { id, every: "1 hour", payload })));
    expect(created.key).toBe(`fx-order::${id}`);
    expect(DateTime.isDateTime(created.payload.at)).toBe(true);
    expect(created.payload.coupon).toEqual(Option.some("TEN"));

    const read = success(await run(engine, Runmill.schedules.get(fxOrder, { id })));
    expect(DateTime.toEpochMillis(read!.payload.at)).toBe(Date.UTC(2026, 4, 1));

    const changed = success(await run(engine, Runmill.schedules.update(fxOrder, { id, every: "2 hours", payload: { ...payload, coupon: Option.none() } })));
    expect(changed.every).toBe("2h");
    expect(Option.isNone(changed.payload.coupon)).toBe(true);

    expect(success(await run(engine, Runmill.schedules.pause(fxOrder, { id })))?.active).toBe(false);
    expect(success(await run(engine, Runmill.schedules.resume("fx-order", { id })))?.active).toBe(true);
    const listed = success(await run(engine, Runmill.schedules.list({ task: fxOrder })));
    expect(listed.schedules.map((s) => s.id)).toContain(id);

    expect(success(await run(engine, Runmill.schedules.delete(fxOrder, { id })))).toBe(true);
    expect(success(await run(engine, Runmill.schedules.get(fxOrder, { id })))).toBeUndefined();

    const missing = failure(await run(engine, Runmill.schedules.update(fxOrder, { id, every: "1 hour" })));
    expect(missing).toBeInstanceOf(Runmill.ScheduleNotFound);
    const invalid = failure(
      await run(engine, Runmill.schedules.create(fxLeaf, { id, every: "1 hour", payload: { n: "x" as unknown as number } }))
    );
    expect(invalid).toBeInstanceOf(Runmill.PayloadInvalid);
  });

  it("reads waitpoints, queues, batches and metrics, and runs a bulk action", async () => {
    const engine = await createTestEngine();
    const token = success(await run(engine, Runmill.createToken({ id: `wp-${fresh()}`, timeout: "1 hour" })));
    expect(success(await run(engine, Runmill.waitpoints.get(token.id)))?.tokenId).toBe(token.id);
    expect(success(await run(engine, Runmill.waitpoints.list())).map((w) => w.tokenId)).toContain(token.id);

    const queues = success(await run(engine, Runmill.queues.list()));
    expect(queues.map((q) => q.name)).toContain("fx-leaf");
    expect(success(await run(engine, Runmill.queues.pause("fx-leaf")))?.paused).toBe(true);
    expect(success(await run(engine, Runmill.queues.resume("fx-leaf")))?.paused).toBe(false);

    const batch = success(await run(engine, Runmill.batch.trigger([fxLeaf.with({ n: 1 }), fxLeaf.with({ n: 2 })])));
    await engine.settle();
    expect(success(await run(engine, Runmill.batches.get(batch.batchId)))?.batch.batchId).toBe(batch.batchId);
    const outcomes = success(await run(engine, Runmill.batches.outcomes(batch.batchId)));
    expect(outcomes.outcomes.map((o) => (o.ok ? o.output : undefined))).toEqual([1, 2]);
    expect(Array.isArray(success(await run(engine, Runmill.batches.list())))).toBe(true);

    const delayed = success(await run(engine, fxLeaf.trigger({ n: 9 }, { delay: "1 hour" })));
    const action = success(await run(engine, Runmill.bulk.cancel([delayed.runId], { name: "cancel one" })));
    expect(success(await run(engine, Runmill.bulk.get(action.bulkId)))?.bulk.bulkId).toBe(action.bulkId);
    expect(Array.isArray(success(await run(engine, Runmill.bulk.list())))).toBe(true);

    const runsMetrics = success(await run(engine, Runmill.metrics.runs({ range: "6h" })));
    expect(runsMetrics).toBeDefined();
    expect(success(await run(engine, Runmill.metrics.queues()))).toBeDefined();
  });

  it("mints and verifies public tokens, with the binding and over HTTP", async () => {
    const engine = await createTestEngine();
    const local = success(await run(engine, Runmill.publicToken({ run: "run_x" }, { expiresIn: "10 minutes" })));
    expect(success(await run(engine, Runmill.verifyPublicToken(local)))?.scope).toBe("run:run_x");
    expect(success(await run(engine, Runmill.verifyPublicToken("not-a-token")))).toBeUndefined();

    // Minted by the engine, so it verifies with the engine's bindings.
    const minted = success(await overHttp(Runmill.publicToken({ tag: "orders" })));
    const claims = await Effect.runPromise(
      Runmill.verifyPublicToken(minted).pipe(Effect.provide(Runmill.layerBindings(env)))
    );
    expect(claims?.scope).toBe("tag:orders");
  });

  it("says an operation needs the binding when given layerApp", async () => {
    const err = failure(await overHttp(Runmill.runs.list()));
    expect(err).toBeInstanceOf(Runmill.RunmillError);
    expect((err as Runmill.RunmillError).message).toContain("layerApp");
  });

  it("waits for the bindings' ready before reaching the engine, and fails typed when it rejects", async () => {
    // What runmill/alchemy's bindings give: the engine loads on the first call.
    const engine = await createTestEngine();
    let loads = 0;
    let fail = true;
    const ready = async () => {
      loads++;
      if (fail) throw new Error("conflicting queue settings");
    };
    const lazy = <A, E>(effect: Effect.Effect<A, E, Runmill.Bindings>) =>
      Effect.runPromiseExit(effect.pipe(Effect.provideService(Runmill.Bindings, { env: engine.bindings, ready })));

    for (const call of [fxLeaf.trigger({ n: 1 }), Runmill.runs.list(), Runmill.createToken({ id: `t-${fresh()}` })]) {
      const err = failure(await lazy(call as Effect.Effect<unknown, unknown, Runmill.Bindings>));
      expect(err).toBeInstanceOf(Runmill.RunmillError);
      expect((err as Runmill.RunmillError).message).toBe("the Runmill engine failed to load: conflicting queue settings");
    }
    expect(loads).toBe(3);

    fail = false;
    const started = success(await lazy(fxLeaf.trigger({ n: 2 })));
    expect(started.runId).toBeDefined();
    expect(loads).toBe(4);
  });

  it("keeps trigger refusals typed over HTTP", async () => {
    const queue = failure(await overHttp(fxLeaf.trigger({ n: 1 }, { queue: "no-such-queue" })));
    expect(queue).toBeInstanceOf(Runmill.QueueUnknown);
    expect((queue as Runmill.QueueUnknown).message).toContain('"no-such-queue"');

    const big = failure(await overHttp(fxUnprovided.trigger({ key: "x".repeat(MAX_INLINE_BYTES) })));
    expect(big).toBeInstanceOf(Runmill.PayloadTooLarge);

    const disabled = failure(await overHttp(fxDisabled.trigger({ key: fresh() })));
    expect(disabled).toBeInstanceOf(Runmill.TaskDisabled);

    const invalid = failure(await overHttp(fxLeaf.trigger({ n: "seven" as unknown as number })));
    expect(invalid).toBeInstanceOf(Runmill.PayloadInvalid);

    const reserved = failure(await overHttp(fxLeaf.trigger({ n: 1 }, { idempotencyKey: "child:mine" })));
    expect(reserved).toBeInstanceOf(Runmill.IdempotencyKeyReserved);
  });
});
