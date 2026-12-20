/**
 * `runmill/effect/test`: the test engine as a layer, its controls as
 * Effects, and a `TestRun` that `settle` keeps fresh and that decodes the
 * output with the task's schema.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../src/effect/index";
import * as RunmillTest from "../src/effect/test";
import { Decision, fxLeaf, fxOrder, Receipt } from "./fixtures/effect";
import { unhandledRejectionsDuring } from "./fixtures/unhandled";

const fresh = () => crypto.randomUUID().slice(0, 8);

/** Run a test body against a fresh engine, torn down with the body. */
const runTest = <A, E>(body: Effect.Effect<A, E, RunmillTest.TestEngine | Bindings>) =>
  Effect.runPromise(body.pipe(Effect.provide(RunmillTest.layer())));

describe("runmill/effect/test", () => {
  it("drives a run through a step retry, a sleep and a token wait, and decodes its output", () =>
    runTest(
      Effect.gen(function* () {
        const key = fresh();
        const at = DateTime.makeUnsafe(Date.UTC(2026, 4, 1));
        yield* RunmillTest.failStep("load-order", { times: 1 });

        const run = yield* RunmillTest.track(yield* fxOrder.trigger({ key, at, coupon: Option.none() }));
        expect(run.taskId).toBe("fx-order");

        // settle runs through the step's retry and refreshes the run.
        yield* RunmillTest.settle();
        expect(run.step("load-order")).toMatchObject({ status: "completed", attempts: 2 });
        expect(run.status).toBe("waiting"); // Runmill.sleep("1 hour")

        yield* RunmillTest.advance("1 hour");
        yield* RunmillTest.settle();
        expect(run.status).toBe("waiting"); // the approval token

        yield* RunmillTest.completeWaitpoint(`fx-approve-${key}`, { approved: true, by: "dana" }, { schema: Decision });
        yield* RunmillTest.settle();
        expect(run.status).toBe("completed");

        const receipt = yield* run.result();
        expect(receipt).toBeInstanceOf(Receipt);
        expect(receipt.approvedBy).toBe("dana");
        expect(DateTime.toEpochMillis(receipt.placedAt)).toBe(Date.UTC(2026, 4, 1));
        // Step outputs stay in their stored JSON form.
        expect(run.step("load-order").output).toMatchObject({ id: key, placedAt: "2026-05-01T00:00:00.000Z" });
      })
    ));

  it("tracks a delayed run as queued until it starts, with no unhandled rejection", async () => {
    const rejections = await unhandledRejectionsDuring("not initialized", () =>
      runTest(
        Effect.gen(function* () {
          const run = yield* RunmillTest.track(yield* fxLeaf.trigger({ n: 7 }, { delay: "30 minutes" }));
          yield* RunmillTest.settle();
          expect(run.status).toBe("queued");

          yield* RunmillTest.advance("30 minutes");
          yield* RunmillTest.settle();
          expect(run.status).toBe("completed");
          expect(yield* run.result()).toBe(7);
        })
      )
    );
    expect(rejections).toEqual([]);
  });

  it("forgets injected step failures when the layer's scope closes", async () => {
    const engine = await runTest(
      Effect.gen(function* () {
        yield* RunmillTest.failStep("load-order", { times: 5 });
        return yield* RunmillTest.TestEngine;
      })
    );
    const run = await engine.trigger(fxOrder.handle, {
      key: fresh(),
      at: "2026-05-01T00:00:00.000Z",
      coupon: { _tag: "Some", value: "TEN" },
    });
    await engine.settle();
    expect(run.step("load-order").attempts).toBe(1);
  });
});
