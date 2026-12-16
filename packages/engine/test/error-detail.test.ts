/**
 * An error's detail: text an SDK adapter attaches to a thrown error, which
 * the engine stores with the error and puts back on the error it rebuilds,
 * whole or not at all.
 */
import { describe, expect, it } from "vitest";
import {
  deserializeError,
  errorDetailOf,
  MAX_ERROR_DETAIL,
  serializeError,
  StepError,
  withErrorDetail,
  type SpanEvent,
} from "../src/index";
import { executeReplay } from "../src/replay/executor";
import { MemoryMemoStore } from "../src/replay/memory-store";
import superjson from "superjson";
import { createHarness } from "./harness";

describe("error detail", () => {
  it("round-trips through serializeError and deserializeError", () => {
    const thrown = withErrorDetail(new TypeError("card declined"), '{"kind":"failure"}');
    const stored = serializeError(thrown);
    expect(stored).toMatchObject({ name: "TypeError", message: "card declined", detail: '{"kind":"failure"}' });
    // Stored as JSON, the way a run keeps its errors.
    const rebuilt = deserializeError(JSON.parse(JSON.stringify(stored)));
    expect(rebuilt.message).toBe("card declined");
    expect(errorDetailOf(rebuilt)).toBe('{"kind":"failure"}');
    // Off the error's enumerable shape.
    expect(Object.keys(rebuilt)).not.toContain("detail");
  });

  it("drops a detail over the limit whole, and ignores one that is not text", () => {
    const long = "x".repeat(MAX_ERROR_DETAIL + 1);
    expect(serializeError(withErrorDetail(new Error("big"), long)).detail).toBeUndefined();
    const exact = "y".repeat(MAX_ERROR_DETAIL);
    expect(serializeError(withErrorDetail(new Error("fits"), exact)).detail).toBe(exact);
    const odd = new Error("odd");
    (odd as unknown as Record<symbol, unknown>)[Symbol.for("runmill.errorDetail")] = 42;
    expect(serializeError(odd).detail).toBeUndefined();
    expect(errorDetailOf("not an error")).toBeUndefined();
    expect(serializeError(new Error("plain")).detail).toBeUndefined();
  });

  it("gives an exhausted step's detail back on the live pass and on replay", async () => {
    const seen: Array<string | undefined> = [];
    const h = createHarness(
      async (_p: null, ctx) => {
        try {
          await ctx.step.do("charge", { retry: { maxAttempts: 1 } }, () => {
            throw withErrorDetail(new Error("declined"), "the record");
          });
        } catch (err) {
          if (!(err instanceof StepError)) throw err;
          seen.push(errorDetailOf(err.cause));
        }
        await ctx.wait.for("1m");
        return "done";
      },
      { payload: null }
    );
    expect((await h.pass()).type).toBe("suspended");
    h.advance("1m");
    expect((await h.pass()).type).toBe("completed");
    expect(seen).toEqual(["the record", "the record"]);
  });

  it("keeps the detail out of step spans", async () => {
    const spans: SpanEvent[] = [];
    const outcome = await executeReplay({
      run: async (_p: null, ctx) =>
        ctx.step.do("charge", { retry: { maxAttempts: 1 } }, () => {
          throw withErrorDetail(new Error("declined"), "the record");
        }),
      payload: superjson.stringify(null),
      store: new MemoryMemoStore(),
      now: () => 1_000_000,
      runAttempts: 0,
      env: undefined,
      emitSpan: (span) => spans.push(span),
    });
    expect(outcome.type).toBe("failed");
    const failed = spans.find((s) => s.status === "failed");
    expect(failed?.error?.message).toBe("declined");
    expect(failed?.error && "detail" in failed.error).toBe(false);
  });
});
