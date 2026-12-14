/**
 * What names a `triggerAndWait`, a `batchTrigger` and a `batchTriggerAndWait`
 * made in a task body, so that every pass that reaches the call finds the
 * child or batch the first one started, and never hands one call's child to
 * another.
 *
 * The executor is driven directly. The driver's hooks stand in for the queue
 * and the batch object: the first spawn naming a run id (or batch id) creates
 * it with its own payload, and a later spawn naming the same id is answered
 * with what exists, which is what the queue's `child:` key and the batch
 * object's per-ordinal appends do. So `ran` is the list of payloads the
 * children actually ran with, and a call that lost its child shows up as a
 * payload missing from it. Between passes `settle` finishes every child and
 * batch, completing the token its parent waits on with the child's payload as
 * its output.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  completeToken,
  deriveChildRunId,
  digest128,
  executeReplay,
  MemoryMemoStore,
  type BatchId,
  type BatchOutcomePageRaw,
  type MemoEntry,
  type MemoStore,
  type ReplayOutcome,
  type ResidentWaitResult,
  type RunId,
  type TaskContext,
} from "../src/index";

type Body = (payload: null, ctx: TaskContext) => unknown;

const PARENT = "run_parent";

function driver(store: MemoStore, body: Body) {
  let clock = 1_000_000;
  let runAttempts = 0;
  /** Payload of each child run created, by run id, in creation order. */
  const children = new Map<RunId, unknown>();
  /** Payloads of each batch created, by batch id, in creation order. */
  const batches = new Map<BatchId, unknown[]>();
  const warnings: string[] = [];
  const outcomes: ReplayOutcome[] = [];
  let resident: ((entry: MemoEntry) => Promise<ResidentWaitResult> | undefined) | undefined;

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
      spawnChildren: async (items) => {
        for (const item of items) {
          if (!children.has(item.childRunId)) children.set(item.childRunId, superjson.parse(item.payload));
        }
      },
      createBatch: async ({ batchId, members }) => {
        if (!batches.has(batchId)) batches.set(batchId, members.map((m) => superjson.parse(m.payload)));
      },
      readBatchOutcomes: async (batchId): Promise<BatchOutcomePageRaw> => ({
        outcomes: (batches.get(batchId) ?? []).map((p, ordinal) => ({
          ordinal,
          taskId: "leaf",
          ok: true,
          outputJson: superjson.stringify(p),
        })),
      }),
    });
    runAttempts = outcome.runAttempts;
    outcomes.push(outcome);
    return outcome;
  }

  /** Every child and batch finishes, and the token its parent waits on completes. */
  function settle(): void {
    for (const [id, payload] of children) {
      completeToken(store, `$child:${id}`, superjson.stringify({ ok: true, output: payload }));
    }
    for (const [id, payloads] of batches) {
      const n = payloads.length;
      completeToken(store, `$batch:${id}`, superjson.stringify({ total: n, succeeded: n, failed: 0, canceled: 0 }));
    }
  }

  /** Pass, settle and move the clock on until the run ends. */
  async function finish(limit = 20): Promise<ReplayOutcome> {
    for (let i = 0; i < limit; i++) {
      const outcome = await pass();
      if (outcome.type !== "suspended") return outcome;
      settle();
      clock += 1_000;
    }
    throw new Error("the run did not end");
  }

  return {
    pass,
    settle,
    finish,
    warnings,
    ran: () => [...children.values()],
    children,
    batchesRan: () => [...batches.values()],
    batches,
    advance: (ms: number) => (clock += ms),
    setResident: (fn: typeof resident) => (resident = fn),
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sorted = (xs: unknown[]) => [...xs].map((x) => JSON.stringify(x)).sort();
const output = (o: ReplayOutcome) => superjson.parse((o as { output: string }).output);

/**
 * The shape both reproductions take. Two branches each wait and then make a
 * call; the second-listed branch wakes first and makes its call, and the pass
 * detaches before the first branch wakes. The next pass finds both waits over
 * and runs the branches in the order they are listed, so the first branch now
 * reaches its call first.
 */
async function reordered<T>(call: (ctx: TaskContext, item: "a" | "b") => Promise<T>) {
  let bCalled = false;
  const results: Record<string, T> = {};
  const store = new MemoryMemoStore();
  const d = driver(store, async (_p, ctx) => {
    await Promise.all([
      (async () => {
        await ctx.wait.for(100);
        results.a = await call(ctx, "a");
      })(),
      (async () => {
        await ctx.wait.for(50);
        const pending = call(ctx, "b");
        bCalled = true;
        results.b = await pending;
      })(),
    ]);
    return "done";
  });
  d.setResident((entry) => {
    if (entry.kind !== "sleep") return undefined;
    return entry.key.endsWith("#1")
      ? sleep(5).then(() => ({ type: "completed" as const }))
      : (async () => {
          while (!bCalled) await sleep(1);
          // Let the call reach the engine before the pass ends.
          await sleep(5);
          return { type: "detach" as const };
        })();
  });
  const first = await d.pass();
  expect(first.type).toBe("suspended");
  d.setResident(undefined);
  d.settle();
  d.advance(1_000);
  const last = await d.finish();
  return { d, results, last };
}

describe("calls of one task reached in another order than an earlier pass", () => {
  it("triggerAndWait: each branch gets the child it asked for", async () => {
    const { d, results, last } = await reordered((ctx, item) => ctx.triggerAndWait("leaf", item));
    expect(last.type).toBe("completed");
    expect(sorted(d.ran())).toEqual(sorted(["a", "b"]));
    expect(results).toEqual({ a: { ok: true, output: "a" }, b: { ok: true, output: "b" } });
  });

  it("batchTrigger: each branch gets the batch it asked for", async () => {
    const { d, results, last } = await reordered((ctx, item) =>
      ctx.batchTrigger([{ taskId: "leaf", payload: item }])
    );
    expect(last.type).toBe("completed");
    expect(sorted(d.batchesRan())).toEqual(sorted([["a"], ["b"]]));
    expect(d.batches.get(results.a!.batchId)).toEqual(["a"]);
    expect(d.batches.get(results.b!.batchId)).toEqual(["b"]);
  });

  it("batchTriggerAndWait: each branch gets the batch it asked for", async () => {
    const { d, results, last } = await reordered((ctx, item) =>
      ctx.batchTriggerAndWait([{ taskId: "leaf", payload: item }])
    );
    expect(last.type).toBe("completed");
    expect(sorted(d.batchesRan())).toEqual(sorted([["a"], ["b"]]));
    expect(d.batches.get(results.a!.batchId!)).toEqual(["a"]);
    expect(d.batches.get(results.b!.batchId!)).toEqual(["b"]);
  });

  it("triggerAndWait with a caller's key: each key keeps its child, whatever the payload", async () => {
    // The payload changes on every pass; the key is what names the call.
    let pass = 0;
    const { d, results, last } = await reordered((ctx, item) =>
      ctx.triggerAndWait("leaf", { item, pass: item === "a" ? ++pass : pass }, { idempotencyKey: `key-${item}` })
    );
    expect(last.type).toBe("completed");
    expect(d.ran()).toHaveLength(2);
    expect((results.a as { output: { item: string } }).output.item).toBe("a");
    expect((results.b as { output: { item: string } }).output.item).toBe("b");
  });
});

describe("what names a triggerAndWait", () => {
  it("two identical calls are two children, the same two on every pass", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const first = await ctx.triggerAndWait("leaf", "x");
      const second = await ctx.triggerAndWait("leaf", "x");
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return [first, second];
    });
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.ran()).toEqual(["x", "x"]);
    expect(d.children.size).toBe(2);
    expect(d.drift()).toEqual([]);
    expect(d.warnings).toEqual([]);
  });

  it("derives the child's id from the call's identity, not its position", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await ctx.triggerAndWait("leaf", "a");
      await ctx.triggerAndWait("leaf", "a");
      await ctx.triggerAndWait("leaf", "b", { idempotencyKey: "k" });
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    const name = (payload: unknown, n: number) => `p:${digest128(superjson.stringify(payload))}#${n}`;
    expect([...d.children.keys()]).toEqual([
      await deriveChildRunId(PARENT, "leaf", `$spawn:leaf/${name("a", 0)}`, 0),
      await deriveChildRunId(PARENT, "leaf", `$spawn:leaf/${name("a", 1)}`, 0),
      await deriveChildRunId(PARENT, "leaf", `$spawn:leaf/k:${digest128("k")}`, 0),
    ]);
  });

  it("a payload of a task matches no call of another task", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await ctx.triggerAndWait("leaf", "x");
      await ctx.triggerAndWait("other", "x");
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual(["x", "x"]);
  });

  it("a payload changed by a deploy keeps the child it started, and the run goes on", async () => {
    let version = 1;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const child = await ctx.triggerAndWait("leaf", { v: version });
      await ctx.wait.for(100);
      return child;
    });
    expect((await d.pass()).type).toBe("suspended");
    d.settle();
    version = 2;
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.ran()).toEqual([{ v: 1 }]);
    expect(output(last)).toEqual({ ok: true, output: { v: 1 } });
    expect(d.warnings.filter((w) => w.includes('triggerAndWait of "leaf": the payload differ'))).not.toEqual([]);
  });

  it("two deploys that each change the payload during one wait keep the one child", async () => {
    let version = 1;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const child = await ctx.triggerAndWait("leaf", { v: version });
      await ctx.wait.for(100);
      return child;
    });
    for (let v = 2; v <= 3; v++) {
      expect((await d.pass()).type).toBe("suspended");
      d.settle();
      version = v;
    }
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.ran()).toEqual([{ v: 1 }]);
  });
});

describe("a waited call whose payload changes on every pass", () => {
  it("in a sequential body waits on the one child and completes", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      const child = await ctx.triggerAndWait("leaf", { at: clock });
      for (let i = 0; i < 4; i++) await ctx.wait.for(100);
      return child;
    });
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.ran()).toEqual([{ at: 1 }]);
    expect(output(last)).toEqual({ ok: true, output: { at: 1 } });
  });

  it("in a sequential body, a batchTriggerAndWait keeps its one batch", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      const batch = await ctx.batchTriggerAndWait([{ taskId: "leaf", payload: { at: clock } }]);
      for (let i = 0; i < 4; i++) await ctx.wait.for(100);
      return batch.total;
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.batchesRan()).toEqual([[{ at: 1 }]]);
  });

  it("in concurrent code fails the run after a bounded number of children, naming the task", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      const [, child] = await Promise.all([ctx.wait.for(0), ctx.triggerAndWait("leaf", { at: clock })]);
      return child;
    });
    const last = await d.finish();
    expect(last.type).toBe("failed");
    const message = (last as { error: { message: string } }).error.message;
    expect(message).toContain('"leaf"');
    expect(message).toContain("idempotencyKey");
    expect(message).toContain("step.do");
    expect(message).toContain("batch.triggerAndWait");
    expect(d.ran()).toEqual([{ at: 1 }, { at: 2 }, { at: 3 }, { at: 4 }]);
    expect(d.warnings.filter((w) => w.includes('triggerAndWait of "leaf" matched no child'))).not.toEqual([]);
  });

  it("a body cannot catch the failure and carry on", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      try {
        const [, child] = await Promise.all([ctx.wait.for(0), ctx.triggerAndWait("leaf", { at: clock })]);
        return child;
      } catch {
        return "swallowed";
      }
    });
    const last = await d.finish();
    expect(last.type).toBe("failed");
    expect(d.ran()).toHaveLength(4);
  });

  it("a batchTriggerAndWait whose items change on every pass in concurrent code fails the same way", async () => {
    let clock = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      clock += 1;
      const [, batch] = await Promise.all([
        ctx.wait.for(0),
        ctx.batchTriggerAndWait([{ taskId: "leaf", payload: { at: clock } }]),
      ]);
      return batch.total;
    });
    const last = await d.finish();
    expect(last.type).toBe("failed");
    expect((last as { error: { message: string } }).error.message).toContain("batchTriggerAndWait");
    expect(d.batchesRan()).toHaveLength(4);
  });

  it("the same payload on every pass is one child and no warning", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const child = await ctx.triggerAndWait("leaf", { at: 1 });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return child;
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ at: 1 }]);
    expect(d.warnings).toEqual([]);
    expect(d.drift()).toEqual([]);
  });
});

describe("what names a batch", () => {
  it("two identical batches are two batches, the same two on every pass", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const items = [{ taskId: "leaf", payload: 1 }, { taskId: "leaf", payload: 2 }];
      const first = await ctx.batchTrigger(items);
      const second = await ctx.batchTriggerAndWait(items);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return [first.batchId, second.batchId];
    });
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.batchesRan()).toEqual([[1, 2], [1, 2]]);
    expect(new Set(output(last) as string[]).size).toBe(2);
    expect(d.drift()).toEqual([]);
    expect(d.warnings).toEqual([]);
  });

  it("the items' order and tasks are part of the name", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await ctx.batchTrigger([{ taskId: "leaf", payload: 1 }, { taskId: "leaf", payload: 2 }]);
      await ctx.batchTrigger([{ taskId: "leaf", payload: 2 }, { taskId: "leaf", payload: 1 }]);
      await ctx.batchTrigger([{ taskId: "other", payload: 1 }, { taskId: "leaf", payload: 2 }]);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.batchesRan()).toEqual([[1, 2], [2, 1], [1, 2]]);
  });
});
