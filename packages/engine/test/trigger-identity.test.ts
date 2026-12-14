/**
 * What names a `trigger` made inside a task body, so that every pass and every
 * attempt of a step that reaches the call finds the child the first one
 * started, and never hands one call's child to another.
 *
 * The executor is driven directly. The driver's `start` stands in for the
 * queue: it derives the run id from the key the executor hands it, the way the
 * SDK does, and the first call to name a run id creates that run with its own
 * payload. A later call naming the same id is answered with the run that
 * exists, which is what the queue's `child:` key does. So `ran` is the list of
 * payloads the children actually ran with, and a call that lost its child
 * shows up as a payload missing from it.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  deriveTriggeredRunId,
  executeReplay,
  MemoryMemoStore,
  stepRecordTrigger,
  type MemoStore,
  type ReplayOutcome,
  type ResidentWaitResult,
  type MemoEntry,
  type StepContext,
  type TaskContext,
  type TriggeredChild,
} from "../src/index";

type Body = (payload: null, ctx: TaskContext) => unknown;

const PARENT = "run_parent";

interface Call {
  taskId: string;
  payload: unknown;
  idempotencyKey?: string;
}

function driver(store: MemoStore, body: Body) {
  let clock = 1_000_000;
  let runAttempts = 0;
  /** Payload of each run created, in creation order. */
  const created = new Map<string, unknown>();
  /** Run id a caller's own key names, as the queue's key table holds it. */
  const ownKeys = new Map<string, string>();
  const warnings: string[] = [];
  const outcomes: ReplayOutcome[] = [];
  let resident: ((entry: MemoEntry) => Promise<ResidentWaitResult> | undefined) | undefined;

  async function start(childKey: string, call: Call): Promise<TriggeredChild> {
    const derived = await deriveTriggeredRunId(PARENT, call.taskId, childKey);
    const held = call.idempotencyKey !== undefined ? ownKeys.get(call.idempotencyKey) : undefined;
    const runId = (held ?? derived) as TriggeredChild["runId"];
    const deduplicated = created.has(runId);
    if (!deduplicated) created.set(runId, call.payload);
    if (call.idempotencyKey !== undefined) ownKeys.set(call.idempotencyKey, runId);
    return { runId, deduplicated };
  }

  /**
   * What the SDK's `trigger` does with the context: hand the executor the
   * call and a start. `step` is the step body's own argument, for a call made
   * inside one.
   */
  function fire(ctx: TaskContext, step: StepContext | undefined, call: Call): Promise<TriggeredChild> {
    const record = step ? stepRecordTrigger(step)! : ctx.recordTrigger!;
    const identity =
      call.idempotencyKey !== undefined
        ? { idempotencyKey: call.idempotencyKey }
        : { payload: superjson.stringify(call.payload) };
    return record(call.taskId, identity, (childKey) => start(childKey, call));
  }

  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, undefined>({
      run: (p, ctx) => body(p, ctx),
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      retry: { maxAttempts: 3, minDelay: 10 },
      warn: (m) => warnings.push(m),
      residentWait: resident,
      runInfo: { id: PARENT, taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    outcomes.push(outcome);
    return outcome;
  }

  return {
    pass,
    fire,
    warnings,
    ran: () => [...created.values()],
    advance: (ms: number) => (clock += ms),
    setResident: (fn: typeof resident) => (resident = fn),
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sorted = (xs: unknown[]) => [...xs].map(String).sort();

describe("triggers of one task reached in another order than an earlier attempt", () => {
  it("inside a step: each payload runs once, however the retry orders them", async () => {
    // A fan-out whose lookups finish in a different order on the retry. The
    // first attempt triggers b and a, then fails looking up c.
    const order: Record<number, Record<string, number>> = {
      1: { b: 0, a: 10, c: 20 },
      2: { c: 0, a: 10, b: 20 },
    };
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) =>
      ctx.step.do("fan-out", { retry: { maxAttempts: 3, minDelay: 10 } }, async (step) => {
        await Promise.all(
          ["a", "b", "c"].map(async (item) => {
            await sleep(order[step.attempt]![item]!);
            if (step.attempt === 1 && item === "c") throw new Error("lookup of c failed");
            await d.fire(ctx, step, { taskId: "leaf", payload: item });
          })
        );
        return "sent";
      })
    );
    expect(await d.pass()).toMatchObject({ type: "suspended", reason: "retry" });
    expect(sorted(d.ran())).toEqual(["a", "b"]);
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(sorted(d.ran())).toEqual(["a", "b", "c"]);
  });

  it("in the body, across a pass that detached between resident waits", async () => {
    // Two branches each wait, then trigger. On the first pass the second
    // branch wakes first and triggers b, and the pass detaches before the
    // first branch wakes. The next pass finds both waits over and runs the
    // branches in the order they are listed.
    let bTriggered = false;
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      await Promise.all([
        (async () => {
          await ctx.wait.for(100);
          await d.fire(ctx, undefined, { taskId: "leaf", payload: "a" });
        })(),
        (async () => {
          await ctx.wait.for(50);
          await d.fire(ctx, undefined, { taskId: "leaf", payload: "b" });
          bTriggered = true;
        })(),
      ]);
      return "done";
    });
    d.setResident((entry) =>
      entry.key.endsWith("#1")
        ? sleep(5).then(() => ({ type: "completed" as const }))
        : (async () => {
            while (!bTriggered) await sleep(1);
            return { type: "detach" as const };
          })()
    );
    expect(await d.pass()).toMatchObject({ type: "suspended" });
    expect(d.ran()).toEqual(["b"]);
    d.setResident(undefined);
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(sorted(d.ran())).toEqual(["a", "b"]);
  });

  it("in the body, a caller's own key keeps each call to its own child", async () => {
    let bTriggered = false;
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      await Promise.all([
        (async () => {
          await ctx.wait.for(100);
          await d.fire(ctx, undefined, { taskId: "leaf", payload: "a", idempotencyKey: "key-a" });
        })(),
        (async () => {
          await ctx.wait.for(50);
          await d.fire(ctx, undefined, { taskId: "leaf", payload: "b", idempotencyKey: "key-b" });
          bTriggered = true;
        })(),
      ]);
      return "done";
    });
    d.setResident((entry) =>
      entry.key.endsWith("#1")
        ? sleep(5).then(() => ({ type: "completed" as const }))
        : (async () => {
            while (!bTriggered) await sleep(1);
            return { type: "detach" as const };
          })()
    );
    await d.pass();
    d.setResident(undefined);
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(sorted(d.ran())).toEqual(["a", "b"]);
  });
});

describe("what names a trigger", () => {
  it("two identical calls are two children, the same two on every pass", async () => {
    const seen: string[][] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const a = await d.fire(ctx, undefined, { taskId: "leaf", payload: "x" });
      const b = await d.fire(ctx, undefined, { taskId: "leaf", payload: "x" });
      seen.push([a.runId, b.runId]);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    for (let i = 0; i < 3; i++) {
      await d.pass();
      d.advance(100);
    }
    expect(d.ran()).toEqual(["x", "x"]);
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((pair) => pair.join()))).toEqual(new Set([seen[0]!.join()]));
    expect(seen[0]![0]).not.toBe(seen[0]![1]);
    expect(d.drift()).toEqual([]);
    expect(d.warnings).toEqual([]);
  });

  it("two identical calls inside a step are two children on every attempt", async () => {
    const seen: string[][] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) =>
      ctx.step.do("send", { retry: { maxAttempts: 3, minDelay: 10 } }, async (step) => {
        const pair = await Promise.all([
          d.fire(ctx, step, { taskId: "leaf", payload: "x" }),
          d.fire(ctx, step, { taskId: "leaf", payload: "x" }),
        ]);
        seen.push(pair.map((c) => c.runId));
        if (step.attempt === 1) throw new Error("flaky");
        return "sent";
      })
    );
    await d.pass();
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(d.ran()).toEqual(["x", "x"]);
    expect(new Set(seen[0])).toEqual(new Set(seen[1]));
  });

  it("an idempotency key names the call, whatever its payload and order", async () => {
    // The same key on every pass, with a payload that changes each time and
    // a position that moves: one child, the one the first pass started.
    let pass = 0;
    const seen: string[] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      if (pass === 2) await d.fire(ctx, undefined, { taskId: "leaf", payload: "other" });
      const child = await d.fire(ctx, undefined, {
        taskId: "leaf",
        payload: `payload-${pass}`,
        idempotencyKey: "order-7",
      });
      seen.push(child.runId);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    for (let i = 0; i < 3; i++) {
      await d.pass();
      d.advance(100);
    }
    expect(new Set(seen).size).toBe(1);
    expect(sorted(d.ran())).toEqual(["other", "payload-1"]);
  });

  it("an idempotency key inside a step names the same child on every attempt", async () => {
    const seen: string[] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) =>
      ctx.step.do("send", { retry: { maxAttempts: 3, minDelay: 10 } }, async (step) => {
        const child = await d.fire(ctx, step, {
          taskId: "leaf",
          payload: { attempt: step.attempt },
          idempotencyKey: "invoice-9",
        });
        seen.push(child.runId);
        if (step.attempt === 1) throw new Error("flaky");
        return child.runId;
      })
    );
    await d.pass();
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(new Set(seen).size).toBe(1);
    expect(d.ran()).toEqual([{ attempt: 1 }]);
  });

  it("two calls with one key in the same turn: the first made the child, on every pass", async () => {
    // The queue tells the second call the run already exists. What the entry
    // keeps, and so what every replay tells each call, must be the same.
    const told: boolean[][] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const send = () => d.fire(ctx, undefined, { taskId: "leaf", payload: "x", idempotencyKey: "once" });
      const [a, b] = await Promise.all([send(), send()]);
      told.push([a.deduplicated, b.deduplicated]);
      expect(b.runId).toBe(a.runId);
      await ctx.wait.for(100);
      return "done";
    });
    await d.pass();
    d.advance(100);
    expect((await d.pass()).type).toBe("completed");
    expect(told).toEqual([
      [false, true],
      [false, true],
    ]);
    expect(d.ran()).toEqual(["x"]);
  });

  it("a payload of a task matches no call of another task", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await d.fire(ctx, undefined, { taskId: "leaf", payload: "x" });
      await d.fire(ctx, undefined, { taskId: "other", payload: "x" });
      return "done";
    });
    await d.pass();
    expect(d.ran()).toEqual(["x", "x"]);
  });
});

describe("a body trigger whose payload changes on every pass", () => {
  it("in a sequential body keeps the first child, warns, and starts nothing new", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      await d.fire(ctx, undefined, { taskId: "leaf", payload: { at: clock } });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    for (let i = 0; i < 3; i++) {
      await d.pass();
      d.advance(100);
    }
    expect(d.ran()).toEqual([{ at: 1 }]);
    const warned = d.warnings.filter((w) => w.includes('trigger of "leaf": the payload differ'));
    expect(warned).toHaveLength(2);
    expect(warned[0]).toContain("idempotencyKey");
    expect(d.warnings.filter((w) => !w.includes("the payload differ"))).toEqual([]);
    expect(d.drift()).toEqual([]);
  });

  it("in concurrent code starts a child per pass, says so, and fails the run at the bound", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      // Beside a step, the call is matched only by its key or exact payload.
      await Promise.all([
        ctx.step.do("noop", () => 1),
        d.fire(ctx, undefined, { taskId: "leaf", payload: { at: clock } }),
      ]);
      for (let i = 0; i < 8; i++) await ctx.wait.for(100);
      return "done";
    });
    let last: ReplayOutcome | undefined;
    for (let i = 0; i < 10; i++) {
      last = await d.pass();
      if (last.type !== "suspended") break;
      d.advance(100);
    }
    expect(last!.type).toBe("failed");
    const message = (last as { error: { message: string } }).error.message;
    expect(message).toContain('trigger of "leaf"');
    expect(message).toContain("idempotencyKey");
    expect(message).toContain("step.do");
    expect(message).toContain("branches of a Promise.all reach their calls in another order");
    // Nothing it says is false of a sequential body or a fan-out.
    expect(message).not.toContain("Inside concurrent code");
    expect(message).not.toContain("would go on");
    // The fifth pass started a fifth child and then failed: a call nothing
    // waits on is judged at the end of its pass.
    expect(d.ran()).toEqual([1, 2, 3, 4, 5].map((at) => ({ at })));
    expect(d.warnings.filter((w) => w.includes('trigger of "leaf" matched no child'))).toHaveLength(4);
  });

  it("does not warn when the payload is the same on every pass", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await d.fire(ctx, undefined, { taskId: "leaf", payload: { at: 1 } });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    for (let i = 0; i < 3; i++) {
      await d.pass();
      d.advance(100);
    }
    expect(d.ran()).toEqual([{ at: 1 }]);
    expect(d.warnings).toEqual([]);
    expect(d.drift()).toEqual([]);
  });
});

describe("a payload built from a step's result", () => {
  class Invoice {
    constructor(
      readonly id: string,
      readonly due: Date
    ) {}
  }

  it("names the same call on the pass that ran the step and on every pass after it", async () => {
    // A class instance's `Date` comes back from the memo as a string, and an
    // `Error`'s own fields do not come back at all. The trigger is made beside
    // a wait, where only an identical payload finds the child again.
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const invoice = await ctx.step.do("load", () => new Invoice("inv-1", new Date(0)));
      const failure = await ctx.step.do("probe", () => Object.assign(new Error("down"), { code: 503 }));
      await Promise.all([
        ctx.wait.for(100),
        d.fire(ctx, undefined, {
          taskId: "leaf",
          payload: { due: invoice.due, code: (failure as Error & { code?: number }).code },
        }),
      ]);
      await ctx.wait.for(100);
      return "done";
    });
    for (let i = 0; i < 3; i++) {
      await d.pass();
      d.advance(100);
    }
    expect(d.ran()).toHaveLength(1);
  });

  it("is not the object the callback returned, on any pass", async () => {
    const returned = { n: 1 };
    const same: boolean[] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const got = await ctx.step.do("make", () => returned);
      same.push(got === returned);
      await ctx.wait.for(100);
      return got;
    });
    await d.pass();
    d.advance(100);
    expect((await d.pass()).type).toBe("completed");
    expect(same).toEqual([false, false]);
  });
});
