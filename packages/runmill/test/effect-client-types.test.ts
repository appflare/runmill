/**
 * Type-level checks for what the typed client takes and gives for Effect
 * tasks, and for the realtime streams on `Run`. The assertions run as
 * no-ops; `tsc --noEmit` is what enforces them, `@ts-expect-error`
 * included.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import { describe, expectTypeOf, it } from "vitest";
import { createClient, type PublicRun } from "../src/client/index";
import * as Runmill from "../src/effect/index";
import type { Json } from "../src/effect/wire";
import type * as EffectTasks from "./fixtures/effect";
import type { Receipt } from "./fixtures/effect";

const withDate = Runmill.task({
  id: "types-with-date",
  payload: Schema.Struct({ at: Schema.Date, tags: Schema.Array(Schema.String) }),
  run: (payload) => Effect.succeed(payload.at),
});

const noSchema = Runmill.task({
  id: "types-no-schema",
  run: (payload: { at: Date; ids: Set<string> }) => Effect.succeed(payload.ids.size),
});

const tasks = { withDate, noSchema };

describe("the typed client for Effect tasks", () => {
  const client = createClient<typeof EffectTasks>({ url: "https://example.com/runmill", apiKey: "k" });
  const local = createClient<typeof tasks>({ url: "https://example.com/runmill", apiKey: "k" });

  it("types a schema's declared values by their JSON form", () => {
    expectTypeOf(client.trigger<"fx-order">).parameter(1).toEqualTypeOf<{
      readonly key: string;
      readonly at: Json;
      readonly coupon: Json;
    }>();
    // The JSON form type-checks, and is what the run decodes. Never
    // called: only their types matter.
    void (() =>
      client.trigger("fx-order", {
        key: "o_1",
        at: "2027-01-01T09:00:00.000Z",
        coupon: { _tag: "Some", value: "TEN" },
      }));
    void (() =>
      client.trigger("fx-order", {
        key: "o_1",
        // @ts-expect-error a DateTime is not its JSON form
        at: DateTime.makeUnsafe("2027-01-01T09:00:00Z"),
        coupon: { _tag: "None" },
      }));
    void (() =>
      client.trigger("fx-order", {
        key: "o_1",
        at: "2027-01-01T09:00:00.000Z",
        // @ts-expect-error an Option is not its JSON form
        coupon: Option.some("TEN"),
      }));
    // A Date under Schema.Date is refused too; arrays keep their shape.
    expectTypeOf(local.trigger<"types-with-date">)
      .parameter(1)
      .toEqualTypeOf<{ readonly at: Json; readonly tags: ReadonlyArray<string> }>();
    // @ts-expect-error a Date is not its JSON form
    void (() => local.trigger("types-with-date", { at: new Date(), tags: [] }));
  });

  it("keeps a payload without a schema as it is, since SuperJSON carries it", () => {
    expectTypeOf(local.trigger<"types-no-schema">).parameter(1).toEqualTypeOf<{ at: Date; ids: Set<string> }>();
  });

  it("types an output by its JSON form", () => {
    expectTypeOf(client.runs.get<"fx-order">).returns.resolves.toEqualTypeOf<
      PublicRun<{ readonly orderId: string; readonly approvedBy: string; readonly placedAt: Json }> | undefined
    >();
  });
});

describe("realtime streams on Run", () => {
  it("streams decoded snapshots and text chunks, needing Bindings", () => {
    type R = Runmill.Run<Receipt>;
    expectTypeOf<R["changes"]>().toEqualTypeOf<Stream.Stream<PublicRun<Receipt>, Runmill.RunmillError, Runmill.Bindings>>();
    expectTypeOf<ReturnType<R["stream"]>>().toEqualTypeOf<
      Stream.Stream<string, Runmill.RunmillError, Runmill.Bindings>
    >();
  });
});
