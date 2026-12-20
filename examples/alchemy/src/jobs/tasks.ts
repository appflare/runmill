/**
 * The Worker's tasks, written as Effects. Their services come from the
 * layer `runmill.ts` gives `Runmill.provide`.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runmill from "runmill/effect";

/** The stock service a task reserves through. */
export class Inventory extends Context.Service<
  Inventory,
  { readonly reserve: (orderId: string, attempt: number) => Effect.Effect<{ orderId: string; attempts: number }, StockTimeout> }
>()("example/Inventory") {}

export class StockTimeout extends Data.TaggedError("StockTimeout")<{ readonly orderId: string }> {}

/** Fails its first attempt, so the step shows a retry. */
export const InventoryLive = Inventory.of({
  reserve: (orderId, attempt) =>
    attempt === 1 ? Effect.fail(new StockTimeout({ orderId })) : Effect.succeed({ orderId, attempts: attempt }),
});

const Order = Schema.Struct({ orderId: Schema.String });
const Decision = Schema.Struct({ approved: Schema.Boolean });

/** A child run: `approve-order` triggers it and waits for its output. */
export const notifyWarehouse = Runmill.task({
  id: "notify-warehouse",
  payload: Order,
  run: ({ orderId }) =>
    Runmill.step("send", Effect.succeed({ notified: orderId }).pipe(Effect.tap(() => Effect.log(`warehouse told about ${orderId}`)))),
});

/**
 * Reserves stock (retried a second after the first attempt fails), sleeps,
 * parks on a token until something completes it through the API, then
 * triggers `notify-warehouse` and waits for it.
 */
export const approveOrder = Runmill.task({
  id: "approve-order",
  payload: Order,
  run: Effect.fn("approve-order")(function* ({ orderId }) {
    const inventory = yield* Inventory;
    const reserved = yield* Runmill.step("reserve-stock", ({ attempt }) => inventory.reserve(orderId, attempt), {
      retry: { maxAttempts: 3, minDelay: "1 second", backoff: "fixed" },
    });
    yield* Runmill.sleep("2 seconds");
    // A stable id, so a caller that knows the order can complete the wait:
    // POST /admin/runmill/api/waitpoints/approve-<orderId>/complete
    const decision = yield* Runmill.waitForToken({ id: `approve-${orderId}`, timeout: "1 day", success: Decision });
    yield* notifyWarehouse.triggerAndWait({ orderId });
    return { ...reserved, approved: decision.approved };
  }),
});

/**
 * A schedule defined in code. `runmill.mount` arms it on the Worker's first
 * request: the Worker calls nothing for it.
 */
export const stockCheck = Runmill.schedule({
  id: "stock-check",
  cron: "0 6 * * *",
  run: ({ scheduledAt }) => Effect.log(`stock check for ${scheduledAt.toISOString()}`),
});
