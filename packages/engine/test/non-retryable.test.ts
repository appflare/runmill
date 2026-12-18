import { describe, expect, it } from "vitest";
import { NonRetryableError, RetryAfterError, StepError } from "../src/index";
import { createHarness } from "./harness";

class Permanent extends Error {
  override readonly name = "Permanent";
}

const permanentNotRetried = (err: unknown) => (err instanceof Permanent ? ({ retry: false } as const) : undefined);

describe("NonRetryableError", () => {
  it("fails a step at once, and the body can catch the StepError", async () => {
    let attempts = 0;
    let caught: unknown;
    const cause = new Error("upstream said 404");
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          await step.do("charge", { retry: { maxAttempts: 5, minDelay: "1s", onError: () => ({ delay: "1s" }) } }, () => {
            attempts++;
            throw new NonRetryableError("card declined", { cause });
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
    expect(h.output(outcome)).toBe("declined");
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(StepError);
    expect((caught as StepError).attempts).toBe(1);
    const thrown = (caught as StepError).cause as NonRetryableError;
    expect(thrown).toBeInstanceOf(NonRetryableError);
    expect(thrown.message).toBe("card declined");
    expect(thrown.cause).toBe(cause);
  });

  it("fails the run without a body retry when the step's failure is left uncaught", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("charge", () => {
          attempts++;
          throw new NonRetryableError("card declined");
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

  it("fails the run at once from the body, without asking onError", async () => {
    let bodyAttempts = 0;
    let asked = 0;
    const h = createHarness(
      async () => {
        bodyAttempts++;
        throw new NonRetryableError("bad input");
      },
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s", onError: () => void asked++ } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error).toMatchObject({ name: "NonRetryableError", message: "bad input" });
      expect(outcome.aborted).toBe(false);
      expect(outcome.runAttempts).toBe(1);
    }
    expect(bodyAttempts).toBe(1);
    expect(asked).toBe(0);
  });
});

describe("RetryAfterError", () => {
  it("schedules a step's next attempt after its delay, not the backoff, without asking onError", async () => {
    let attempts = 0;
    let asked = 0;
    let caught: unknown;
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          return await step.do(
            "call",
            { retry: { maxAttempts: 3, minDelay: "1s", onError: () => void asked++ } },
            () => {
              attempts++;
              throw new RetryAfterError("rate limited", { delay: "2 minutes" });
            }
          );
        } catch (err) {
          caught = err;
          return "gave up";
        }
      },
      { payload: null }
    );

    const start = h.nowMs();
    const first = await h.pass();
    expect(first).toMatchObject({ type: "suspended", reason: "retry", resumeAt: start + 120_000 });
    expect(h.store.all()[0]).toMatchObject({ status: "pending", resumeAt: start + 120_000 });

    // Not due yet: the pass suspends again for the same time, without an attempt.
    h.advance("1 minute");
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 120_000 });
    expect(attempts).toBe(1);

    const outcome = await h.settle();
    expect(h.output(outcome)).toBe("gave up");
    expect(attempts).toBe(3);
    expect(asked).toBe(0);
    expect(caught).toBeInstanceOf(StepError);
    expect(((caught as StepError).cause as Error).message).toBe("rate limited");
  });

  it("fails the run when a step's failure is left uncaught once the budget is spent", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("call", { retry: { maxAttempts: 2 } }, () => {
          attempts++;
          throw new RetryAfterError("rate limited", { delay: "10s" });
        }),
      { payload: null, retry: { maxAttempts: 5 } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") expect(outcome.error.name).toBe("StepError");
    expect(attempts).toBe(2);
  });

  it("schedules a body retry after its delay", async () => {
    let bodyAttempts = 0;
    const h = createHarness(
      async () => {
        bodyAttempts++;
        if (bodyAttempts === 1) throw new RetryAfterError("busy", { delay: 45_000 });
        return "ok";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", reason: "run-retry", resumeAt: start + 45_000 });
    const outcome = await h.settle();
    expect(h.output(outcome)).toBe("ok");
    expect(bodyAttempts).toBe(2);
  });

  it("gets the normal backoff for a delay that is not a duration, and says so", async () => {
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("call", { retry: { maxAttempts: 2, minDelay: "6s", backoff: "fixed" } }, () => {
          throw new RetryAfterError("busy", { delay: "soon" });
        }),
      { payload: null }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 6_000 });
    expect(h.warnings.some((w) => w.includes("RetryAfterError could not decide") && w.includes("invalid duration"))).toBe(
      true
    );
  });
});

describe("retry.onError", () => {
  it("gets the error and the attempt, and a { delay } sets that retry's delay, still capped by maxAttempts", async () => {
    let attempts = 0;
    const seen: Array<[string, number]> = [];
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do(
          "call",
          {
            retry: {
              maxAttempts: 3,
              minDelay: "1s",
              onError: (err, { attempt }) => {
                seen.push([(err as Error).message, attempt]);
                return { delay: `${attempt * 10}s` };
              },
            },
          },
          () => {
            attempts++;
            throw new Error(`down ${attempts}`);
          }
        ),
      { payload: null }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", reason: "retry", resumeAt: start + 10_000 });
    h.advance("10s");
    expect(await h.pass()).toMatchObject({ type: "suspended", reason: "retry", resumeAt: start + 30_000 });
    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    expect(attempts).toBe(3);
    // Not asked once the budget is spent.
    expect(seen).toEqual([
      ["down 1", 1],
      ["down 2", 2],
    ]);
  });

  it("applies the normal backoff when it returns nothing", async () => {
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("call", { retry: { maxAttempts: 3, minDelay: "7s", backoff: "fixed", onError: () => {} } }, () => {
          throw new Error("down");
        }),
      { payload: null }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 7_000 });
  });

  it("fails a step at once with { retry: false }, and the body can catch the StepError", async () => {
    let attempts = 0;
    let caught: unknown;
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          await step.do("charge", { retry: { maxAttempts: 5, minDelay: "1s", onError: permanentNotRetried } }, () => {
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
    expect(h.output(outcome)).toBe("declined");
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(StepError);
    expect(((caught as StepError).cause as Error).message).toBe("card declined");
  });

  it("retries what it allows and stops at the first failure it refuses", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("call", { retry: { maxAttempts: 5, minDelay: "1s", onError: permanentNotRetried } }, () => {
          attempts++;
          if (attempts < 3) throw new Error(`timeout ${attempts}`);
          throw new Permanent("not found");
        }),
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    expect(attempts).toBe(3);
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
          .do("overrides", { retry: { onError: () => {} } }, () => {
            attempts.overrides++;
            throw new Permanent("no");
          })
          .catch(() => "caught");
        return [a, b];
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s", onError: permanentNotRetried } }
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
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s", onError: permanentNotRetried } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error).toMatchObject({ name: "Permanent", message: "bad input" });
      expect(outcome.runAttempts).toBe(1);
    }
    expect(bodyAttempts).toBe(1);
  });

  it("sets a body retry's delay", async () => {
    const h = createHarness(
      async () => {
        throw new Error("down");
      },
      { payload: null, retry: { maxAttempts: 2, minDelay: "1s", onError: () => ({ delay: "3m" }) } }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", reason: "run-retry", resumeAt: start + 180_000 });
  });

  it("is not asked again on replay: a refusal's stored failure comes back", async () => {
    // It refuses the first time it is asked and would allow a retry after
    // that, so a replay that asked again would retry the step.
    let asked = 0;
    let attempts = 0;
    const errors: unknown[] = [];
    const h = createHarness(
      async (_p: null, { step, wait }) => {
        try {
          await step.do(
            "charge",
            { retry: { maxAttempts: 5, minDelay: "1s", onError: () => (asked++ === 0 ? { retry: false } : undefined) } },
            () => {
              attempts++;
              throw new Error("card declined");
            }
          );
        } catch (err) {
          errors.push(err);
        }
        await wait.for("1 hour");
        return "done";
      },
      { payload: null }
    );

    expect(await h.pass()).toMatchObject({ type: "suspended", reason: "sleep" });
    h.advance("1 hour");
    expect((await h.pass()).type).toBe("completed");
    expect(asked).toBe(1);
    expect(attempts).toBe(1);
    expect(errors).toHaveLength(2);
    for (const err of errors) {
      expect(err).toBeInstanceOf(StepError);
      expect(((err as StepError).cause as Error).message).toBe("card declined");
    }
  });

  it("is not asked again on replay: a delay's stored resume time holds", async () => {
    // A replay that asked again would get a different delay.
    let asked = 0;
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("call", { retry: { maxAttempts: 2, onError: () => ({ delay: asked++ === 0 ? "1h" : "1s" }) } }, () => {
          attempts++;
          if (attempts === 1) throw new Error("down");
          return "ok";
        }),
      { payload: null }
    );

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 3_600_000 });
    h.advance("10s");
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 3_600_000 });
    expect(asked).toBe(1);
    expect(attempts).toBe(1);
  });

  it("applies the normal backoff when it throws or gives a bad delay, and says so", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do(
          "call",
          {
            retry: {
              maxAttempts: 3,
              minDelay: "4s",
              backoff: "fixed",
              onError: (_err, { attempt }) => {
                if (attempt === 1) throw new Error("hook bug");
                return { delay: "soon" };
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

    const start = h.nowMs();
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 4_000 });
    h.advance("4s");
    expect(await h.pass()).toMatchObject({ type: "suspended", resumeAt: start + 8_000 });
    await h.settle();
    expect(attempts).toBe(3);
    expect(h.warnings.filter((w) => w.includes("retry.onError could not decide"))).toHaveLength(2);
    expect(h.warnings.some((w) => w.includes("hook bug"))).toBe(true);
    expect(h.warnings.some((w) => w.includes("invalid duration"))).toBe(true);
  });
});
