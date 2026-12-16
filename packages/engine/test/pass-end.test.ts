/**
 * The pass-end signal: a body learns that its pass is over, which a body
 * parked on a wait cannot otherwise tell, since its promise never settles.
 */
import { describe, expect, it } from "vitest";
import { EngineError, passEndOf, type TaskContext } from "../src/index";
import { createHarness } from "./harness";

/** Run `body` and keep every pass's context and when its signal fired. */
function observe(body: (ctx: TaskContext, events: string[]) => Promise<unknown>) {
  const events: string[] = [];
  const signals: AbortSignal[] = [];
  const h = createHarness(
    async (_p: null, ctx) => {
      const signal = passEndOf(ctx);
      if (!signal) throw new Error("no pass-end signal on the context");
      signals.push(signal);
      const pass = signals.length;
      signal.addEventListener("abort", () => {
        events.push(`end ${pass}`);
      });
      return body(ctx, events);
    },
    { payload: null }
  );
  return { h, events, signals };
}

describe("pass-end signal", () => {
  it("aborts when a wait parks, inside the call that parked", async () => {
    const { h, events, signals } = observe(async (ctx, events) => {
      events.push("before wait");
      const parked = ctx.wait.for("1h");
      // The signal fired synchronously while the engine parked the wait.
      events.push(`after call, aborted=${passEndOf(ctx)!.aborted}`);
      await parked;
      events.push("after wait");
      return "done";
    });
    const first = await h.pass();
    expect(first.type).toBe("suspended");
    expect(signals[0]!.aborted).toBe(true);
    expect(events).toEqual(["before wait", "end 1", "after call, aborted=true"]);

    h.advance("1h");
    const second = await h.pass();
    expect(second.type).toBe("completed");
    // A fresh signal per pass, aborted once the body settled.
    expect(signals).toHaveLength(2);
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]!.aborted).toBe(true);
    expect(events.slice(3)).toEqual(["before wait", "after call, aborted=false", "after wait", "end 2"]);
  });

  it("aborts when a step is retried later", async () => {
    let attempts = 0;
    const { h, signals } = observe(async (ctx) =>
      ctx.step.do("flaky", { retry: { maxAttempts: 2, minDelay: "1s" } }, () => {
        attempts += 1;
        if (attempts === 1) throw new Error("first attempt fails");
        return "ok";
      })
    );
    const first = await h.pass();
    expect(first.type).toBe("suspended");
    expect(signals[0]!.aborted).toBe(true);
    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
  });

  it("aborts when the engine fails the run", async () => {
    const { h, signals } = observe(async (ctx) => {
      await Promise.all([ctx.step.do("a", async () => 1), ctx.step.do("b", async () => 2)]);
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("aborts once the body has settled, after a throw too", async () => {
    const { h, signals } = observe(async () => {
      throw new EngineError("broken");
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("is kept by a context spread from the body's, as a step-scoped one is", async () => {
    let seen: AbortSignal | undefined;
    const { h, signals } = observe(async (ctx) => {
      seen = passEndOf({ ...ctx });
      return "ok";
    });
    await h.pass();
    expect(seen).toBe(signals[0]);
  });
});
