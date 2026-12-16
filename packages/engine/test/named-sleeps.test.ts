/**
 * Named sleeps: `wait.for(duration, { id })` is known by its id, not by its
 * position among the body's sleeps, so concurrent branches that reach their
 * sleeps in another order on the next pass keep their own wake times.
 */
import { describe, expect, it } from "vitest";
import type { TaskContext } from "../src/index";
import { createHarness } from "./harness";

/** Two sleeps, "a" for 1h and "b" for 2h, reached a then b on the first pass and b then a after. */
function body(named: boolean, woke: string[]) {
  let pass = 0;
  return async (_p: null, ctx: TaskContext) => {
    pass += 1;
    const sleep = (id: "a" | "b") =>
      ctx.wait.for(id === "a" ? "1h" : "2h", named ? { id } : undefined).then(() => woke.push(`${id}@${pass}`));
    for (const id of pass === 1 ? (["a", "b"] as const) : (["b", "a"] as const)) await sleep(id);
    return "done";
  };
}

describe("named sleeps", () => {
  it("keep their own entries and wake times when reached in another order", async () => {
    const woke: string[] = [];
    const h = createHarness(body(true, woke), { payload: null });
    const first = await h.pass();
    expect(first.type === "suspended" && first.resumeAt).toBe(h.nowMs() + 3_600_000);
    h.advance("1h");
    // b is reached first now: a new sleep of its own, 2h from here.
    const second = await h.pass();
    expect(second.type === "suspended" && second.resumeAt).toBe(h.nowMs() + 7_200_000);
    expect(woke).toEqual([]);
    h.advance("2h");
    const third = await h.pass();
    expect(third.type).toBe("completed");
    expect(woke).toEqual(["b@3", "a@3"]);
    const ids = h.store.all().map((e) => e.id).sort();
    expect(ids).toEqual(["$sleep:a", "$sleep:b"]);
  });

  it("are matched by position without an id, so the second takes the first's wake time", async () => {
    const woke: string[] = [];
    const h = createHarness(body(false, woke), { payload: null });
    await h.pass();
    h.advance("1h");
    await h.pass();
    // b took a's elapsed sleep and woke at once: the hazard names avoid.
    expect(woke).toEqual(["b@2"]);
  });

  it("refuses an empty id", async () => {
    const h = createHarness(async (_p: null, ctx) => ctx.wait.for("1h", { id: "" }), { payload: null });
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(outcome.type === "failed" && outcome.error.message).toContain("id must be a non-empty string");
  });
});
