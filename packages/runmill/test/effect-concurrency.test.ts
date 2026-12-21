/**
 * `runmill/effect` concurrency through the real engine: engine calls one at
 * a time, fibers on the sync scheduler, calls made inside a step, scopes per
 * pass and per attempt, interruption by user code and by a cancel, and
 * children waited on.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runs } from "../src/index";
import { createTestEngine } from "../src/test";
import {
  fx,
  fxBareSleeps,
  fxCancel,
  fxConcurrent,
  fxDrift,
  fxHandoff,
  fxOutside,
  fxParent,
  fxRace,
  fxBranchSleeps,
  fxLockAtPassEnd,
  fxSameId,
  fxSameIdLate,
  fxScope,
  fxSeqChild,
  fxSequential,
  fxSlowLayer,
  fxUninterruptible,
} from "./fixtures/effect";

const fresh = () => crypto.randomUUID().slice(0, 8);

const until = async (what: string, check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("runmill/effect concurrency", () => {
  it("keeps fork and join between engine calls sequential on the sync scheduler", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxSequential.handle, { key, mode: "sync" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe(4);
    // The trigger's payload changed between passes, and it still kept its
    // child by order: the engine never saw the body wait on outside work.
    const [first, second] = fx.of(key);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  for (const mode of ["none", "in-step"] as const) {
    it(`keeps the match by order with a Durable Object call ${mode === "none" ? "only in the layer's build" : "in a step"}`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const run = await engine.trigger(fxOutside.handle, { key, mode });
      await engine.settle();
      await engine.advance("1 minute");
      await engine.settle();
      expect(await run.result()).toBe("done");
      const [first, second] = fx.of(key);
      expect(first).toBeDefined();
      expect(second).toBe(first);
      const trace = await runs.trace(run.runId as never, { env: engine.bindings });
      expect(trace!.logs.filter((l) => l.message.startsWith("the task body called "))).toEqual([]);
    });
  }

  const seenThrough = {
    "current-run": "CurrentRun.env",
    "awaited-later": "CurrentRun.env and awaited after Runmill work",
    service: "a service built from Bindings",
    forked: "a forked fiber nothing waits on",
  } as const;
  for (const mode of ["current-run", "awaited-later", "service", "forked"] as const) {
    it(`sees a Durable Object call that answers at once, made through ${seenThrough[mode]} (#45)`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const run = await engine.trigger(fxOutside.handle, { key, mode });
      await engine.settle();
      await engine.advance("1 minute");
      await engine.settle();
      const snap = await run.refresh();
      const trace = await runs.trace(run.runId as never, { env: engine.bindings });
      const warned = trace!.logs.filter((l) => l.message.startsWith("the task body called "));
      if (snap!.status === "failed") {
        // The executor's timer beat the answer, as it can on a busy isolate:
        // the run fails as it did before calls were seen as they start.
        expect(mode === "awaited-later" || mode === "forked").toBe(false);
        expect(snap!.error?.message).toContain("after it called env.RUNMILL.get().fetch)");
        expect(fx.of(key)).toHaveLength(1);
      } else {
        expect(await run.result()).toBe("done");
        const [first, second] = fx.of(key);
        expect(second).toBe(first);
        expect(warned.length).toBeGreaterThan(0);
        expect(warned[0]!.level).toBe("warn");
        expect(warned[0]!.message).toContain("the task body called env.RUNMILL.get().fetch outside a step");
      }
    });
  }

  for (const mode of ["default-scheduler", "timer"] as const) {
    it(`loses matching by order when fibers leave the microtask queue (${mode})`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const run = await engine.trigger(fxSequential.handle, { key, mode });
      await engine.settle();
      await engine.advance("1 minute");
      await engine.settle();
      const snap = await run.refresh();
      // What the sync scheduler exists to prevent: with a macrotask between
      // engine calls the engine matches the changed trigger by its payload
      // alone, finds none, and fails the run on the second pass.
      expect(snap!.status).toBe("failed");
      expect(snap!.error?.name).toBe("EngineError");
      expect(snap!.error?.message).toContain("awaited something outside a step");
      expect(fx.of(key)).toHaveLength(1);
    });
  }

  it("runs concurrent steps one at a time, in the order they were called", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxConcurrent.handle, { key, mode: "steps" });
    await engine.settle();
    expect(await run.result()).toEqual([1, 2]);
    expect(fx.of(`${key}:log`)).toEqual(["a start", "a end", "b start", "b end"]);
  });

  it("runs concurrent waits one after another", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxConcurrent.handle, { key, mode: "waits" });
    await engine.settle();
    await engine.advance("1 hour");
    await engine.settle();
    await engine.completeWaitpoint(`fx-cw-${key}`, { v: 5 });
    await engine.settle();
    expect(await run.result()).toBe(5);
  });

  it("dies on a step inside a step, naming both", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxConcurrent.handle, { key: fresh(), mode: "nested" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain('Runmill.step("inner")');
    expect(snap!.error?.message).toContain('inside step "outer"');
  });

  it("records a trigger inside a step with the step, the same child on every attempt", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxConcurrent.handle, { key, mode: "trigger-in-step" });
    await engine.settle();
    const childIds = fx.of(key);
    expect(childIds).toHaveLength(2);
    expect(childIds[1]).toBe(childIds[0]);
    expect(await run.result()).toBe(childIds[0]);
    const snap = await run.refresh();
    expect(snap!.steps.some((e) => e.id.startsWith("$trigger:"))).toBe(false);
  });

  it("closes the pass scope on every pass and the step scope with each attempt", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxScope.handle, { key });
    await engine.settle();
    expect(fx.of(key)).toEqual(["acquire", "step body", "step finalizer", "after step", "sleep interrupted", "release"]);
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    // The second pass replays the step: its body and finalizer do not run.
    expect(fx.of(key).slice(6)).toEqual(["acquire", "after step", "after sleep", "release"]);
  });

  it("warns in the run log when user code cuts a step short", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxRace.handle, { key: fresh() });
    await engine.settle();
    expect(await run.result()).toBe("timed out");
    const trace = await runs.trace(run.runId as never, { env: engine.bindings });
    const warning = trace!.logs.find((l) => l.message.includes('Runmill.step("slow") was interrupted by the task body'));
    expect(warning?.level).toBe("warn");
  });

  it("interrupts the step and the body when the run is canceled", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxCancel.handle, { key });
    await until("the step to start", () => fx.of(key).includes("step started"));
    expect(await runs.cancel(run.runId as never, { env: engine.bindings })).toMatchObject({ canceled: true });
    await until("the body to be interrupted", () => fx.of(key).includes("body interrupted"));
    // Both fibers are interrupted; which hears of it first is not fixed.
    expect([...fx.of(key)].sort()).toEqual(["body interrupted", "step interrupted", "step started"]);
    const snap = await run.refresh();
    expect(snap!.status).toBe("canceled");
  });

  it("waits on children, decoding outputs and mapping failures", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxParent.handle, { key });
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(key).at(-1)).toEqual({
      ok: `${key}-1`,
      failed: "Oops",
      rows: [`${key}-3`, "Oops"],
      total: 2,
    });
  });

  it("waits the sum of concurrent sleeps", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxConcurrent.handle, { key: fresh(), mode: "two-sleeps" });
    await engine.settle();
    // The second sleep starts when the first is over.
    await engine.advance("1 hour");
    await engine.settle();
    await engine.advance("1 hour");
    await engine.settle();
    expect((await run.refresh())!.status).not.toBe("completed");
    await engine.advance("1 hour");
    await engine.settle();
    expect(await run.result()).toBe("slept");
  });

  it("dies on two steps with the same id side by side, naming the way out", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxSameId.handle, { key: fresh(), mode: "concurrent" });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain('Runmill.step("notify") was called while another call with the same id');
    expect(snap!.error?.message).toContain("notify-${user.id}");
  });

  it("keeps a loop that runs one id one step at a time", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxSameId.handle, { key, mode: "sequential" });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toEqual([10, 20, 30]);
    expect(fx.of(key)).toEqual([
      [10, 20, 30],
      [10, 20, 30],
    ]);
  });

  it("fails the run on an exhausted step beside a token wait, as the sequential version does", async () => {
    for (const mode of ["sequential", "concurrent"] as const) {
      const engine = await createTestEngine();
      const run = await engine.trigger(fxHandoff.handle, { key: fresh(), mode });
      await engine.settle();
      const snap = await run.refresh();
      expect(snap!.status, mode).toBe("failed");
      expect(snap!.error?.name, mode).toBe("StepError");
    }
  });

  for (const mode of ["acquire-use-release", "uninterruptible"] as const) {
    it(`closes the pass scope when the pass ends inside an uninterruptible region (${mode})`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const released = fx.builds.layerReleased;
      const run = await engine.trigger(fxUninterruptible.handle, { key, mode });
      await engine.settle();
      // The step in the release never reaches the engine on a pass that parked.
      expect(fx.of(key)).toEqual(
        mode === "uninterruptible" ? ["pass scope closed"] : ["created", "release", "pass scope closed"]
      );
      expect(fx.builds.layerReleased - released).toBe(1);
      await engine.advance("1 minute");
      await engine.settle();
      expect(await run.result()).toBe("done");
      expect(fx.of(key).slice(mode === "uninterruptible" ? 1 : 3)).toEqual(
        mode === "uninterruptible" ? ["pass scope closed"] : ["release", "deleted", "pass scope closed"]
      );
      expect(fx.builds.layerReleased - released).toBe(2);
    });
  }

  it("keeps matching by order behind a layer that awaits a timer", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxSlowLayer.handle, { key });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    const [first, second] = fx.of(key);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("reports no drift when concurrent steps reach the engine in another order", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxDrift.handle, { key: fresh() });
    await engine.settle();
    await engine.advance("1 minute");
    await engine.settle();
    expect(await run.result()).toBe("done");
    const snap = await run.refresh();
    expect(snap!.drift ?? []).toEqual([]);
  });

  for (const mode of ["trigger", "trigger-and-wait"] as const) {
    it(`keeps one child for a sequential body whose ${mode} payload changes every pass`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const run = await engine.trigger(fxSeqChild.handle, { key, mode });
      await engine.settle();
      for (let i = 0; i < 3; i++) {
        await engine.advance("1 minute");
        await engine.settle();
      }
      expect(await run.result()).toBe("done");
      const passes = fx.of(`${key}:passes`).length;
      expect(passes).toBeGreaterThanOrEqual(3);
      const seen = fx.of(key);
      // A pass that parks on the child records nothing.
      expect(seen.length).toBeGreaterThanOrEqual(passes - 1);
      // Every pass got the first pass's child: matched by its order.
      expect(new Set(seen).size).toBe(1);
      const trace = await runs.trace(run.runId as never, { env: engine.bindings });
      expect(trace!.children).toHaveLength(1);
      const snap = await run.refresh();
      expect(snap!.drift ?? []).toEqual([]);
      // Nothing was recorded as concurrent: every step and wait keeps its
      // order (a trigger's entry is unordered by design and carries its
      // order in its result).
      const unordered = snap!.steps.filter((e) => e.seq >= 2 ** 30 && !e.id.startsWith("$trigger:"));
      expect(unordered.map((e) => e.id)).toEqual([]);
      if (mode === "trigger") {
        const entry = snap!.steps.find((e) => e.id === "$trigger:fx-leaf")!;
        expect(typeof (superjson.parse(entry.result!) as { order?: unknown }).order).toBe("number");
      }
    });
  }

  it("wakes each concurrent branch at its own time when its sleeps are named", async () => {
    const engine = await createTestEngine();
    const key = fresh();
    const run = await engine.trigger(fxBranchSleeps.handle, { key, named: true });
    await engine.settle();
    await engine.advance("2 hours");
    await engine.settle();
    expect(fx.of(key)).toEqual(["remind"]);
    await engine.advance("4 hours");
    await engine.settle();
    // Not at +4h, as the escalation did when the sleeps swapped.
    expect(fx.of(key)).toEqual(["remind"]);
    await engine.advance("7 days");
    await engine.settle();
    expect(await run.result()).toBe("done");
    expect(fx.of(key)).toEqual(["remind", "escalate"]);
  });

  it("dies on a sleep without an id in a concurrent branch, showing how to name it", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxBranchSleeps.handle, { key: fresh(), named: false });
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.name).toBe("EngineError");
    expect(snap!.error?.message).toContain("Runmill.sleep without an id was called while another call");
    expect(snap!.error?.message).toContain('Runmill.sleep("7 days", { id: "remind-customer" })');
  });

  it("warns on the first pass when a sleep without an id sits behind another branch's park", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(fxBareSleeps.handle, { key: fresh() });
    await engine.settle();
    // The first sleep parked the run before the second was reached, so
    // nothing could refuse the second yet: the run waits, and its log says
    // what the pass that wakes it will do.
    expect((await run.refresh())!.status).toBe("waiting");
    const trace = await runs.trace(run.runId as never, { env: engine.bindings });
    const warning = trace!.logs.find((l) => l.message.includes("sleep without an id was reached after another branch"));
    expect(warning?.level).toBe("warn");
    await engine.advance("7 days");
    await engine.settle();
    const snap = await run.refresh();
    expect(snap!.status).toBe("failed");
    expect(snap!.error?.message).toContain("Runmill.sleep without an id was called while another call");
  });

  for (const mode of ["retry", "trigger-and-wait"] as const) {
    it(`closes the pass scope when the pass ends with the lock held (${mode})`, async () => {
      const engine = await createTestEngine();
      const key = fresh();
      const released = fx.builds.layerReleased;
      const run = await engine.trigger(fxLockAtPassEnd.handle, { key, mode });
      // settle runs through the retry backoff (or the child) to the end.
      await engine.settle();
      expect(await run.result()).toBe("done");
      // The first pass ended with the lock held: its finalizers still ran,
      // the step in one never reached the engine and b never ran. The
      // second pass ran everything.
      expect(fx.of(key)).toEqual(["outer finalizer", "b ran", "cleanup ran", "outer finalizer"]);
      // Once per pass, a pass parked on the child included.
      expect(fx.builds.layerReleased - released).toBeGreaterThanOrEqual(2);
    });
  }

  it("lets one id run in two branches that do not overlap in time, undetected", async () => {
    // The guard sees only calls that overlap: this one passes on this pass,
    // and the two could swap on a replay. Ids must be unique across branches.
    const engine = await createTestEngine();
    const run = await engine.trigger(fxSameIdLate.handle, { key: fresh() });
    await engine.settle();
    expect(await run.result()).toEqual(["A", "B"]);
  });
});
