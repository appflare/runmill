/**
 * Type-level checks for `runmill/effect`. The assertions run as no-ops;
 * `tsc --noEmit` is what enforces them, `@ts-expect-error` included.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf, it } from "vitest";
import { createClient } from "../src/client/index";
import * as Runmill from "../src/effect/index";
import { Counter, CounterLive, fxChild, fxLeaf, fxOrder, Receipt } from "./fixtures/effect";
import type * as EffectTasks from "./fixtures/effect";

class Mailer extends Context.Service<Mailer, { readonly send: Effect.Effect<void> }>()("test/Mailer") {}

const needsBoth = Runmill.task({
  id: "types-needs-both",
  run: (_payload: { to: string }) =>
    Effect.gen(function* () {
      yield* (yield* Mailer).send;
      return yield* (yield* Counter).next;
    }),
});

describe("runmill/effect types", () => {
  it("needs a run context for the in-body operations", () => {
    expectTypeOf(Runmill.step("s", Effect.succeed(1))).toEqualTypeOf<
      Effect.Effect<number, Runmill.StepFailed, Runmill.CurrentRun>
    >();
    expectTypeOf(Runmill.sleep("1 minute")).toEqualTypeOf<Effect.Effect<void, never, Runmill.CurrentRun>>();
    // Only a `once` step can fail with StepOutcomeUnknown.
    expectTypeOf(Runmill.step("s", Effect.succeed(1), { once: true })).toEqualTypeOf<
      Effect.Effect<number, Runmill.StepFailed | Runmill.StepOutcomeUnknown, Runmill.CurrentRun>
    >();
    expectTypeOf(Runmill.step("s", Effect.succeed(1), { once: false })).toEqualTypeOf<
      Effect.Effect<number, Runmill.StepFailed, Runmill.CurrentRun>
    >();
    // Outside a body there is no CurrentRun to run it with.
    // Never called: only its type matters.
    void (() =>
      // @ts-expect-error CurrentRun is missing
      Effect.runPromise(Runmill.step("s", Effect.succeed(1))));
  });

  it("keeps the step's typed failure", () => {
    class Declined extends Schema.TaggedError<Declined>()("Declined", { last4: Schema.String }) {}
    const charged = Runmill.step("charge", Effect.fail(new Declined({ last4: "4242" })), { error: Declined });
    expectTypeOf(charged).toEqualTypeOf<Effect.Effect<never, Declined | Runmill.StepFailed, Runmill.CurrentRun>>();
  });

  it("infers the payload from the schema's Type, or from the run parameter", () => {
    expectTypeOf(fxOrder.trigger).parameter(0).toEqualTypeOf<{
      readonly key: string;
      readonly at: DateTime.Utc;
      readonly coupon: Option.Option<string>;
    }>();
    expectTypeOf(needsBoth.trigger).parameter(0).toEqualTypeOf<{ to: string }>();
    // @ts-expect-error n is a number
    fxLeaf.trigger({ n: "1" });
  });

  it("gives triggerAndWait the success schema's Type", () => {
    expectTypeOf(fxChild.triggerAndWait({ orderId: "o", fail: false })).toEqualTypeOf<
      Effect.Effect<Receipt, Runmill.ChildRunFailed | Runmill.TriggerError, Runmill.CurrentRun>
    >();
  });

  it("refuses a success or error schema that does not cover the effect", () => {
    Runmill.step("ok", Effect.succeed(1), { success: Schema.Number });
    // @ts-expect-error the effect can succeed with a string too
    Runmill.step("s", Effect.succeed<number | string>(1), { success: Schema.Number });
    class Declined extends Schema.TaggedError<Declined>()("Declined", { last4: Schema.String }) {}
    class Expired extends Schema.TaggedError<Expired>()("Expired", {}) {}
    const either = Effect.fail(new Declined({ last4: "4242" })) as Effect.Effect<never, Declined | Expired>;
    Runmill.step("both", either, { error: Schema.Union([Declined, Expired]) });
    // @ts-expect-error the schema covers one of the two failures
    Runmill.step("one", either, { error: Declined });
  });

  it("infers a function of the attempt alongside success and error schemas", () => {
    class Outcome extends Schema.Class<Outcome>("Outcome")({ id: Schema.String }) {}
    class NotSent extends Schema.TaggedError<NotSent>()("NotSent", { reason: Schema.String }) {}
    const send = (_attempt: number) => Effect.fail(new NotSent({ reason: "busy" })) as Effect.Effect<Outcome, NotSent>;
    type Sent = Effect.Effect<Outcome, NotSent | Runmill.StepFailed, Runmill.CurrentRun>;

    expectTypeOf(
      Runmill.step("both", ({ attempt }) => send(attempt), {
        success: Outcome,
        error: NotSent,
        retry: { maxAttempts: 12, while: (err) => err.reason !== "gone" },
      })
    ).toEqualTypeOf<Sent>();
    expectTypeOf(Runmill.step("success", ({ attempt }) => send(attempt), { success: Outcome })).toEqualTypeOf<Sent>();
    expectTypeOf(Runmill.step("none", ({ attempt }) => send(attempt), { retry: { maxAttempts: 2 } })).toEqualTypeOf<Sent>();
    expectTypeOf(Runmill.step("bare", ({ attempt }) => send(attempt))).toEqualTypeOf<Sent>();
    expectTypeOf(Runmill.step("effect", send(1), { success: Outcome, error: NotSent })).toEqualTypeOf<Sent>();

    const sendLoose = (attempt: number) => send(attempt) as Effect.Effect<Outcome | string, NotSent | Error>;
    Runmill.step("loose", ({ attempt }) => sendLoose(attempt), {
      // @ts-expect-error the effect can succeed with a string too
      success: Outcome,
      // @ts-expect-error the effect can fail with an Error too
      error: NotSent,
    });
  });

  it("accepts an effect of unknown success with a success schema, and keeps its type unknown", () => {
    // Checked when the step stores the value instead (see effect-steps.test.ts).
    const raw = Effect.succeed(JSON.parse("1") as unknown);
    expectTypeOf(Runmill.step("raw", raw, { success: Schema.Number })).toEqualTypeOf<
      Effect.Effect<unknown, Runmill.StepFailed, Runmill.CurrentRun>
    >();
    expectTypeOf(Runmill.step("raw-fn", () => raw, { success: Schema.Number })).toEqualTypeOf<
      Effect.Effect<unknown, Runmill.StepFailed, Runmill.CurrentRun>
    >();
  });

  it("gives the typed client Effect tasks, in the form the run stores", () => {
    const client = createClient<typeof EffectTasks>({ url: "https://example.com/runmill", apiKey: "k" });
    expectTypeOf(client.trigger<"fx-leaf">).parameter(1).toEqualTypeOf<{ readonly n: number }>();
    // A schema payload is typed by the schema's Encoded side.
    expectTypeOf(client.trigger<"fx-order">).parameter(1).toHaveProperty("key").toEqualTypeOf<string>();
    expectTypeOf(client.trigger<"fx-child">).parameter(1).toEqualTypeOf<{ readonly orderId: string; readonly fail: boolean }>();
    // Without a schema, the run parameter's type.
    expectTypeOf(client.trigger<"fx-layer">).parameter(1).toEqualTypeOf<{ key: string }>();
    // Never called: only its type matters.
    void (() =>
      // @ts-expect-error n is a number
      client.trigger("fx-leaf", { n: "1" }));
  });

  it("refuses to provide tasks with a layer that misses a service", () => {
    Runmill.provide([needsBoth], Layer.merge(CounterLive, Layer.succeed(Mailer, { send: Effect.void })));
    // @ts-expect-error Mailer is not provided
    Runmill.provide([needsBoth], CounterLive);
    // @ts-expect-error neither service is provided
    Runmill.provide([needsBoth]);
    Runmill.provide([fxLeaf]);
  });
});
