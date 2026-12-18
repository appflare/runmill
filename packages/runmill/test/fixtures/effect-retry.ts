/**
 * Fixtures for failures that are not retried: `retry.onError` and
 * `NonRetryableError` on a core task, `while` and `until` on Effect steps and tasks, and an uncaught
 * `ChildRunFailed`. Each records what its passes saw in `fx`.
 */
import * as Effect from "effect/Effect";
import * as Runmill from "../../src/effect/index";
import { NonRetryableError } from "../../src/index";
import { task } from "../../src/worker";
import { CardDeclined, fx, fxChild, Oops } from "./effect";

class Permanent extends Error {
  override readonly name = "Permanent";
}

/**
 * A core task whose step and body failures `onError` judges, or whose step
 * throws a `NonRetryableError` (mode `class`).
 */
export const coreNonRetryable = task({
  id: "core-non-retryable",
  retry: {
    maxAttempts: 3,
    minDelay: "10ms",
    onError: (err) => (err instanceof Permanent ? { retry: false } : undefined),
  },
  run: async (payload: { key: string; mode: string }, { step, wait }) => {
    fx.push(`${payload.key}:passes`, 1);
    if (payload.mode === "body") throw new Permanent("bad input");
    const charge = step.do("charge", () => {
      fx.push(`${payload.key}:attempts`, 1);
      if (payload.mode === "class") throw new NonRetryableError("card declined");
      throw new Permanent("card declined");
    });
    if (payload.mode === "step-uncaught") return charge;
    const caught = await charge.catch((err: Error) => `${err.name}: ${(err.cause as Error).message}`);
    fx.push(payload.key, caught);
    await wait.for("1 minute");
    return caught;
  },
});

type Mode = "step-caught" | "step-uncaught" | "step-until" | "step-inherits" | "body" | "body-retried" | "child";

/**
 * `while` and `until` on a step, and on the task, whose `while` refuses an
 * uncaught `Oops` of the body but never judges a step's failures.
 */
export const fxNonRetryable = Runmill.task({
  id: "fx-non-retryable",
  // With `Effect.fn` the body's failure type is not known yet where `while` is
  // typed, so its parameter is `unknown` here.
  retry: { maxAttempts: 3, minDelay: "10ms", while: (e) => !(e instanceof Oops) },
  run: Effect.fn("fx-non-retryable")(function* (payload: { key: string; mode: Mode }) {
    yield* Effect.sync(() => fx.push(`${payload.key}:passes`, 1));
    const attempt = Effect.sync(() => {
      fx.push(`${payload.key}:attempts`, 1);
      return fx.of(`${payload.key}:attempts`).length;
    });
    const declined = new CardDeclined({ last4: "4242", at: new Date(5) });
    switch (payload.mode) {
      case "body":
        return yield* new Oops({ reason: "bad input" });
      case "body-retried":
        return yield* Effect.fail(declined);
      case "child":
        yield* fxChild.triggerAndWait({ orderId: `${payload.key}-child`, fail: true });
        return "unreachable";
      case "step-uncaught":
        yield* Runmill.step("charge", attempt.pipe(Effect.andThen(Effect.fail(declined))), {
          retry: { maxAttempts: 5, minDelay: "10ms", while: (e) => e._tag !== "CardDeclined" },
        });
        return "unreachable";
      case "step-inherits": {
        // The task's `while` refuses `Oops`, but only for the body.
        const caught = yield* Runmill.step("charge", attempt.pipe(Effect.andThen(Effect.fail(new Oops({ reason: "flaky" }))))).pipe(
          Effect.catchTag("Oops", (e) => Effect.succeed(e.reason))
        );
        yield* Effect.sync(() => fx.push(payload.key, caught));
        return caught;
      }
      case "step-caught":
      case "step-until": {
        // `step-until` fails with a retried `Oops` first, then with `CardDeclined`.
        const failing: Effect.Effect<never, CardDeclined | Oops> = attempt.pipe(
          Effect.flatMap((n): Effect.Effect<never, CardDeclined | Oops> =>
            payload.mode === "step-until" && n === 1 ? Effect.fail(new Oops({ reason: "flaky" })) : Effect.fail(declined)
          )
        );
        const retry =
          payload.mode === "step-until"
            ? { maxAttempts: 5, minDelay: "10ms", until: (e: CardDeclined | Oops) => e._tag === "CardDeclined" }
            : { maxAttempts: 5, minDelay: "10ms", while: (e: CardDeclined | Oops) => e._tag !== "CardDeclined" };
        const caught = yield* Runmill.step("charge", failing, { retry }).pipe(
          Effect.catchTag("CardDeclined", (e) => Effect.succeed({ tag: e._tag, last4: e.last4 })),
          Effect.catchTag("Oops", (e) => Effect.succeed({ tag: e._tag, last4: e.reason }))
        );
        yield* Effect.sync(() => fx.push(payload.key, caught));
        yield* Runmill.sleep("1 minute");
        return "done";
      }
    }
  }),
});

/** The handles the test Worker registers. */
export const effectRetryTasks = [coreNonRetryable, ...Runmill.provide([fxNonRetryable])];
