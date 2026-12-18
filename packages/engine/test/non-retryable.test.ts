import { describe, expect, it } from "vitest";
import { StepError } from "../src/index";
import { createHarness } from "./harness";

class Permanent extends Error {
  override readonly name = "Permanent";
}

const permanentNotRetried = (err: unknown) => !(err instanceof Permanent);

describe("retry.shouldRetry", () => {
  it("fails a step at once when it returns false, and the body can catch the StepError", async () => {
    let attempts = 0;
    let caught: unknown;
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          await step.do("charge", { retry: { maxAttempts: 5, minDelay: "1s", shouldRetry: permanentNotRetried } }, () => {
            attempts++;
            throw new Permanent("card declined");
          });
        } catch (err) {
          caught = err;
          return "declined";
        }
        return "unreachable";
      },
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("declined");
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(StepError);
    expect((caught as StepError).attempts).toBe(1);
    expect(((caught as StepError).cause as Error).message).toBe("card declined");
  });

  it("fails the run without a body retry when the step's failure is left uncaught", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("charge", { retry: { maxAttempts: 5, minDelay: "1s", shouldRetry: () => false } }, () => {
          attempts++;
          throw new Error("card declined");
        }),
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error.name).toBe("StepError");
      expect(outcome.aborted).toBe(false);
      expect(outcome.runAttempts).toBe(0);
    }
    expect(attempts).toBe(1);
  });

  it("retries what it allows and stops at the first failure it refuses", async () => {
    let attempts = 0;
    const seen: string[] = [];
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do(
          "call",
          {
            retry: {
              maxAttempts: 5,
              minDelay: "1s",
              shouldRetry: (err) => {
                seen.push((err as Error).message);
                return permanentNotRetried(err);
              },
            },
          },
          () => {
            attempts++;
            if (attempts < 3) throw new Error(`timeout ${attempts}`);
            throw new Permanent("not found");
          }
        ),
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    expect(attempts).toBe(3);
    expect(seen).toEqual(["timeout 1", "timeout 2", "not found"]);
    expect(h.store.all()[0]).toMatchObject({ status: "failed", attempts: 3 });
  });

  it("applies the task's to every step without one of its own", async () => {
    const attempts = { inherits: 0, overrides: 0 };
    const h = createHarness(
      async (_p: null, { step }) => {
        const a = await step
          .do("inherits", () => {
            attempts.inherits++;
            throw new Permanent("no");
          })
          .catch(() => "caught");
        const b = await step
          .do("overrides", { retry: { shouldRetry: () => true } }, () => {
            attempts.overrides++;
            throw new Permanent("no");
          })
          .catch(() => "caught");
        return [a, b];
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s", shouldRetry: permanentNotRetried } }
    );

    const outcome = await h.settle();
    expect(h.output(outcome)).toEqual(["caught", "caught"]);
    expect(attempts).toEqual({ inherits: 1, overrides: 3 });
  });

  it("fails the run at once for a body failure it refuses", async () => {
    let bodyAttempts = 0;
    const h = createHarness(
      async () => {
        bodyAttempts++;
        throw new Permanent("bad input");
      },
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s", shouldRetry: permanentNotRetried } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error).toMatchObject({ name: "Permanent", message: "bad input" });
      expect(outcome.aborted).toBe(false);
      expect(outcome.runAttempts).toBe(1);
    }
    expect(bodyAttempts).toBe(1);
  });

  it("is not asked again on replay: the stored failure comes back", async () => {
    // The predicate refuses the first time it is asked and would allow a
    // retry after that, so a replay that asked again would retry the step.
    let asked = 0;
    let attempts = 0;
    const errors: unknown[] = [];
    const h = createHarness(
      async (_p: null, { step, wait }) => {
        try {
          await step.do("charge", { retry: { maxAttempts: 5, minDelay: "1s", shouldRetry: () => asked++ > 0 } }, () => {
            attempts++;
            throw new Error("card declined");
          });
        } catch (err) {
          errors.push(err);
        }
        await wait.for("1 hour");
        return "done";
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first).toMatchObject({ type: "suspended", reason: "sleep" });
    h.advance("1 hour");
    const second = await h.pass();
    expect(second.type).toBe("completed");
    expect(asked).toBe(1);
    expect(attempts).toBe(1);
    expect(errors).toHaveLength(2);
    for (const err of errors) {
      expect(err).toBeInstanceOf(StepError);
      expect((err as StepError).attempts).toBe(1);
      expect(((err as StepError).cause as Error).message).toBe("card declined");
    }
  });

  it("retries when the predicate throws, and says so", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do(
          "call",
          {
            retry: {
              maxAttempts: 2,
              minDelay: "1s",
              shouldRetry: () => {
                throw new Error("predicate bug");
              },
            },
          },
          () => {
            attempts++;
            throw new Error("down");
          }
        ),
      { payload: null }
    );

    await h.settle();
    expect(attempts).toBe(2);
    expect(h.warnings.some((w) => w.includes("shouldRetry threw") && w.includes("predicate bug"))).toBe(true);
  });
});
