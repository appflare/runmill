/**
 * `markConcurrentOf`: an adapter that runs a body's operations one at a time
 * tells the executor the body is concurrent, so the order the operations
 * happened to reach the engine in is not judged as drift.
 */
import { describe, expect, it } from "vitest";
import { markConcurrentOf, type TaskContext } from "../src/index";
import { createHarness } from "./harness";

/** Steps a and b, in the order the pass gives, then a sleep. */
function body(mark: boolean) {
  let pass = 0;
  return async (_p: null, ctx: TaskContext) => {
    pass += 1;
    if (mark) markConcurrentOf(ctx)!();
    const order = pass === 1 ? ["a", "b"] : ["b", "a"];
    for (const id of order) await ctx.step.do(id, async () => id);
    await ctx.wait.for("1m");
    return "done";
  };
}

describe("markConcurrentOf", () => {
  it("reports drift when order changes in a pass that is not marked", async () => {
    const h = createHarness(body(false), { payload: null });
    await h.pass();
    h.advance("1m");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(h.warnings.some((w) => w.includes("step order drift"))).toBe(true);
    expect(outcome.drift?.some((d) => d.kind === "reordered")).toBe(true);
  });

  it("judges no order in a pass marked concurrent", async () => {
    const h = createHarness(body(true), { payload: null });
    await h.pass();
    h.advance("1m");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(h.warnings.some((w) => w.includes("step order drift"))).toBe(false);
    expect(outcome.drift?.some((d) => d.kind === "reordered") ?? false).toBe(false);
  });

  it("is undefined for a context no pass made", () => {
    expect(markConcurrentOf({} as TaskContext)).toBeUndefined();
  });
});
