/**
 * When a call in a task body may keep the child it started although its
 * payload changed, and when it may not.
 *
 * A call is matched by its `idempotencyKey`, then by its exact payload, then,
 * in a run body that has been sequential so far in the pass, by its order
 * among the calls of its kind, and otherwise starts a new child. The first
 * group here is what that buys: a payload made in the body, or edited by a
 * deploy, keeps one child per call. The second group tries to make the order
 * match hand one call another call's child, in every shape of concurrency the
 * engine can see; none may. The driver stands in for the queue and the batch
 * object the way `trigger-identity` and `spawn-identity` do: a derived id
 * names one run or batch, the first call to name it creates it with its own
 * payload, and a later one gets what exists.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  completeToken,
  deriveTriggeredRunId,
  engineWorkOf,
  executeReplay,
  hashStepId,
  MemoryMemoStore,
  stepRecordTrigger,
  type BatchId,
  type BatchOutcomePageRaw,
  type MemoEntry,
  type MemoStore,
  type ReplayOutcome,
  type ResidentWaitResult,
  type RunId,
  type StepContext,
  type TaskContext,
  type TriggeredChild,
} from "../src/index";
import { outsideCalls } from "../src/replay/executor";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

type Body = (payload: null, ctx: TaskContext) => unknown;

const PARENT = "run_parent";

/**
 * A binding whose call settles within the turn, as a cache in front of a
 * database does, or a Durable Object whose answer is already back: no
 * macrotask goes by.
 */
class InstantKv {
  async get(key: string): Promise<string> {
    return `value of ${key}`;
  }
}

/** What a body is handed as `ctx.env`, through the executor's watched view (see `watchEnv`). */
const bodyEnv = { RUNMILL: env.RUNMILL, KV: new InstantKv() };
type BodyEnv = typeof bodyEnv;

function driver(store: MemoStore, body: Body, bindings: unknown = bodyEnv) {
  let clock = 1_000_000;
  let runAttempts = 0;
  /** Payload of each child run, by run id, in creation order. */
  const children = new Map<string, unknown>();
  const batches = new Map<BatchId, unknown[]>();
  const warnings: string[] = [];
  /** What each pass wrote to the run's logs, as the dashboard shows them. */
  const logs: { level: string; message: string }[] = [];
  const outcomes: ReplayOutcome[] = [];
  let resident: ((entry: MemoEntry) => Promise<ResidentWaitResult> | undefined) | undefined;
  let codeVersion: string | undefined;

  /** What the SDK's `trigger` does: name the call, and start it when the executor says so. */
  function fire(
    ctx: TaskContext,
    taskId: string,
    payload: unknown,
    opts: { step?: StepContext; idempotencyKey?: string } = {}
  ): Promise<TriggeredChild> {
    const record = opts.step ? stepRecordTrigger(opts.step)! : ctx.recordTrigger!;
    const identity =
      opts.idempotencyKey !== undefined
        ? { idempotencyKey: opts.idempotencyKey }
        : { payload: superjson.stringify(payload) };
    return record(taskId, identity, async (childKey) => {
      const runId = (await deriveTriggeredRunId(PARENT, taskId, childKey)) as RunId;
      const deduplicated = children.has(runId);
      if (!deduplicated) children.set(runId, payload);
      return { runId, deduplicated };
    });
  }

  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, unknown>({
      run: (p, ctx) => body(p, ctx),
      env: bindings,
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      codeVersion,
      retry: { maxAttempts: 3, minDelay: 10 },
      warn: (m) => warnings.push(m),
      emitLog: (level, message) => logs.push({ level, message }),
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

  function settle(): void {
    for (const [id, payload] of children) {
      completeToken(store, `$child:${id}`, superjson.stringify({ ok: true, output: payload }));
    }
    for (const [id, payloads] of batches) {
      const n = payloads.length;
      completeToken(store, `$batch:${id}`, superjson.stringify({ total: n, succeeded: n, failed: 0, canceled: 0 }));
    }
  }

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
    fire,
    warnings,
    logs,
    passes: () => outcomes.length,
    children,
    ran: () => [...children.values()],
    batchesRan: () => [...batches.values()],
    advance: (ms: number) => (clock += ms),
    setResident: (fn: typeof resident) => (resident = fn),
    /** The code version the next passes run, as a deploy changes it. */
    deploy: (version: string) => (codeVersion = version),
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const changed = (warnings: string[]) => warnings.filter((w) => w.includes("from what an earlier pass recorded"));
/** Warnings that the body called something outside a step the timer did not see (see `warnOutside`). */
const outsideWarnings = (warnings: string[]) => warnings.filter((w) => w.startsWith("the task body called "));

describe("a sequential body whose payload changes between passes", () => {
  it("a deploy that adds a field keeps the recorded trigger and batch", async () => {
    let deployed = false;
    const extra = () => (deployed ? { channel: "email" } : {});
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const child = await d.fire(ctx, "leaf", { order: 7, ...extra() });
      const batch = await ctx.batchTrigger([{ taskId: "leaf", payload: { order: 8, ...extra() } }]);
      await ctx.wait.for(100);
      return [child.runId, batch.batchId];
    });
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    const last = await d.finish();
    expect(last.type).toBe("completed");
    expect(d.ran()).toEqual([{ order: 7 }]);
    expect(d.batchesRan()).toEqual([[{ order: 8 }]]);
    // Once per kind of call, on each of the two passes after the deploy.
    expect(changed(d.warnings)).toHaveLength(4);
    expect(changed(d.warnings)[0]).toContain('trigger of "leaf"');
    expect(changed(d.warnings)[1]).toContain("batchTrigger");
  });

  it("a time made in the body: one child over four waits", async () => {
    let now = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      now += 1;
      const child = await d.fire(ctx, "leaf", { tag: "x", requestedAt: new Date(now) });
      for (let i = 0; i < 4; i++) await ctx.wait.for(100);
      return child.runId;
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ tag: "x", requestedAt: new Date(1) }]);
    // Once per pass that changed it.
    expect(changed(d.warnings)).toHaveLength(4);
  });

  it("a batchTrigger with fresh items: one batch over eight waits", async () => {
    let now = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      now += 1;
      await ctx.batchTrigger([{ taskId: "leaf", payload: { at: now } }, { taskId: "leaf", payload: { at: -now } }]);
      for (let i = 0; i < 8; i++) await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.batchesRan()).toEqual([[{ at: 1 }, { at: -1 }]]);
  });

  it("each of several calls of one task keeps its own child", async () => {
    let now = 0;
    const got: string[][] = [];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      now += 1;
      const ids: string[] = [];
      for (const item of ["a", "b", "c"]) {
        ids.push((await d.fire(ctx, "leaf", { item, at: now })).runId);
        await ctx.wait.for(100);
      }
      got.push(ids);
      return ids;
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([
      { item: "a", at: 1 },
      { item: "b", at: 2 },
      { item: "c", at: 3 },
    ]);
    // On the last pass every call got the child started for it.
    expect(got.at(-1)!.map((id) => (d.children.get(id) as { item: string }).item)).toEqual(["a", "b", "c"]);
  });

  it("an idempotency key is the call's name, and a changed payload with a new key is a new child", async () => {
    let version = 1;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await d.fire(ctx, "leaf", { v: version }, { idempotencyKey: `k${version}` });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    version = 2;
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ v: 1 }, { v: 2 }]);
    expect(changed(d.warnings)).toEqual([]);
  });
});

/** Which payload each call got the child of, by the item it asked for. */
function owners(d: ReturnType<typeof driver>, got: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(got).map(([item, runId]) => [item, (d.children.get(runId) as { item: string }).item])
  );
}
/** The child whose payload a `triggerAndWait` got back as its output. */
const childOf = (d: ReturnType<typeof driver>, output: unknown) =>
  [...d.children].find(([, p]) => JSON.stringify(p) === JSON.stringify(output))![0];
const itself = (items: string[]) => Object.fromEntries(items.map((i) => [i, i]));

describe("order is never an identity in concurrent code", () => {
  it("in a step: a retried fan-out reordered and with new payloads gets no other call's child", async () => {
    const order: Record<number, Record<string, number>> = {
      1: { b: 0, a: 10, c: 20 },
      2: { c: 0, a: 10, b: 20 },
    };
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) =>
      ctx.step.do("fan-out", { retry: { maxAttempts: 3, minDelay: 10 } }, async (step) => {
        await Promise.all(
          ["a", "b", "c"].map(async (item) => {
            await sleep(order[step.attempt]![item]!);
            if (step.attempt === 1 && item === "c") throw new Error("lookup of c failed");
            const child = await d.fire(ctx, "leaf", { item, attempt: step.attempt }, { step });
            got[item] = child.runId;
          })
        );
        return "sent";
      })
    );
    expect(await d.pass()).toMatchObject({ type: "suspended", reason: "retry" });
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    // A step's calls are matched by key or payload only: the new payloads are
    // new children, and none of them is another item's.
    expect(owners(d, got)).toEqual(itself(["a", "b", "c"]));
    expect(d.ran()).toHaveLength(5);
  });

  it("in a step: a call whose payload changed sequentially is still a new child", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) =>
      ctx.step.do("send", { retry: { maxAttempts: 3, minDelay: 10 } }, async (step) => {
        await d.fire(ctx, "leaf", { attempt: step.attempt }, { step });
        if (step.attempt === 1) throw new Error("flaky");
        return "sent";
      })
    );
    await d.pass();
    d.advance(1_000);
    expect((await d.pass()).type).toBe("completed");
    expect(d.ran()).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  });

  for (const kind of ["trigger", "triggerAndWait"] as const) {
    it(`${kind}: two branches that wait and then call, reached in another order, with new payloads`, async () => {
      // The second-listed branch wakes first and calls; the pass detaches
      // before the first branch wakes. Later passes find both waits over and
      // run the branches in the order they are listed. A trigger's payload
      // changes on every pass. A triggerAndWait's changes once, on the third
      // pass: a waited call whose payload changes on every pass in concurrent
      // code fails the run (see spawn-identity), and two new triggerAndWait
      // calls in one turn are two steps at once.
      let bCalled = false;
      let pass = 0;
      const got: Record<string, string> = {};
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        const call = async (item: string) => {
          const payload = { item, v: kind === "trigger" ? pass : item === "b" && pass >= 3 ? 2 : 1 };
          if (kind === "trigger") return (await d.fire(ctx, "leaf", payload)).runId;
          const out = (await ctx.triggerAndWait("leaf", payload)) as { output: unknown };
          return childOf(d, out.output);
        };
        await Promise.all([
          (async () => {
            await ctx.wait.for(100);
            got.a = await call("a");
          })(),
          (async () => {
            await ctx.wait.for(50);
            const pending = call("b");
            bCalled = true;
            got.b = await pending;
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
              await sleep(5);
              return { type: "detach" as const };
            })();
      });
      expect((await d.pass()).type).toBe("suspended");
      d.setResident(undefined);
      d.settle();
      d.advance(1_000);
      const end = await d.finish();
      expect((end as { error?: { message: string } }).error?.message).toBeUndefined();
      expect(owners(d, got)).toEqual(itself(["a", "b"]));
      expect(changed(d.warnings)).toEqual([]);
    });
  }

  it("the first branch of a Promise.all, held outside the engine on the first pass only", async () => {
    // The chaos fork: on the first pass the first branch is held, so the
    // second branch's call is the first the engine sees and is recorded while
    // the pass is still sequential. On the next pass the first branch calls
    // first, with nothing in flight yet; its sibling starts in the same turn.
    // Its payloads cannot change: both calls would be new on the next pass,
    // and two new triggerAndWait calls in one turn are two steps at once.
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const branch = async (item: string) => {
        const out = (await ctx.triggerAndWait("leaf", { item })) as { output: unknown };
        got[item] = childOf(d, out.output);
      };
      await Promise.all([
        (async () => {
          if (pass === 1) await sleep(30);
          await branch("a");
        })(),
        branch("b"),
      ]);
      return "done";
    });
    const end = await d.finish();
    expect((end as { error?: { message: string } }).error?.message).toBeUndefined();
    expect(owners(d, got)).toEqual(itself(["a", "b"]));
    expect(d.ran()).toHaveLength(2);
  });

  it("a Promise.all over stepped lookups, each followed by a trigger", async () => {
    // Two lookups are recorded already and one runs on the first pass; all
    // three are memoized after it.
    const store = new MemoryMemoStore();
    for (const item of ["a", "b"]) {
      store.put({
        key: `${hashStepId(`lookup-${item}`)}#0`,
        id: `lookup-${item}`,
        kind: "step",
        seq: 0,
        status: "completed",
        attempts: 1,
        result: superjson.stringify(`${item}!`),
        createdAt: 0,
      });
    }
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(store, async (_p, ctx) => {
      pass += 1;
      await Promise.all(
        ["a", "b", "c"].map(async (item) => {
          const found = await ctx.step.do(`lookup-${item}`, () => `${item}!`);
          got[item] = (await d.fire(ctx, "leaf", { item, found, pass })).runId;
        })
      );
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(owners(d, got)).toEqual(itself(["a", "b", "c"]));
    // Concurrent code with a payload that changes: a new child per pass.
    expect(d.ran()).toHaveLength(9);
    expect(changed(d.warnings)).toEqual([]);
  });

  for (const first of ["trigger", "step"] as const) {
    it(`a trigger beside a running step, the ${first} listed first`, async () => {
      let pass = 0;
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        const call = () => d.fire(ctx, "leaf", { pass });
        const run = () => ctx.step.do("work", async () => {
          await sleep(5);
          return 1;
        });
        await (first === "trigger" ? Promise.all([call(), run()]) : Promise.all([run(), call()]));
        await ctx.wait.for(100);
        await ctx.wait.for(100);
        return "done";
      });
      expect((await d.finish()).type).toBe("completed");
      expect(d.ran()).toEqual([{ pass: 1 }, { pass: 2 }, { pass: 3 }]);
      expect(changed(d.warnings)).toEqual([]);
    });
  }

  it("a fire-and-forget trigger followed by more calls", async () => {
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const first = d.fire(ctx, "leaf", { item: "a", pass });
      got.b = (await d.fire(ctx, "leaf", { item: "b", pass })).runId;
      got.a = (await first).runId;
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(owners(d, got)).toEqual(itself(["a", "b"]));
    expect(changed(d.warnings)).toEqual([]);
  });

  it("branches whose every operation is memoized on the replay pass", async () => {
    // Both branches' steps are recorded already, so every pass replays them
    // in the same turn; the branches are listed in the other order than the
    // calls were first recorded in.
    let pass = 0;
    const got: Record<string, string> = {};
    const store = new MemoryMemoStore();
    for (const item of ["a", "b"]) {
      store.put({
        key: `${hashStepId(`look-${item}`)}#0`,
        id: `look-${item}`,
        kind: "step",
        seq: 0,
        status: "completed",
        attempts: 1,
        result: superjson.stringify(item),
        createdAt: 0,
      });
    }
    const replay = driver(store, async (_p, ctx) => {
      pass += 1;
      await Promise.all(
        ["b", "a"].map(async (item) => {
          await ctx.step.do(`look-${item}`, () => item);
          got[item] = (await replay.fire(ctx, "leaf", { item, pass })).runId;
        })
      );
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await replay.finish()).type).toBe("completed");
    expect(owners(replay, got)).toEqual(itself(["a", "b"]));
    expect(changed(replay.warnings)).toEqual([]);
  });

  it("nested Promise.all", async () => {
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const call = async (item: string) => {
        got[item] = (await d.fire(ctx, "leaf", { item, pass })).runId;
      };
      await Promise.all([Promise.all([call("a"), call("b")]), call("c")]);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(owners(d, got)).toEqual(itself(["a", "b", "c"]));
    expect(changed(d.warnings)).toEqual([]);
  });

  it("a call a deploy added before a concurrent region takes no child that region started", async () => {
    // Entries concurrent code recorded have no order, so a sequential call
    // that matches nothing by payload cannot take one of them.
    let deployed = false;
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const call = async (item: string, extra: object = {}) => {
        got[item] = (await d.fire(ctx, "leaf", { item, ...extra })).runId;
      };
      if (deployed) await call("added", { pass });
      await Promise.all([call("x"), call("y")]);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    expect((await d.finish()).type).toBe("completed");
    expect(owners(d, got)).toEqual(itself(["added", "x", "y"]));
    expect(d.ran().filter((p) => (p as { item: string }).item !== "added")).toEqual([{ item: "x" }, { item: "y" }]);
  });

  it("a call a deploy adds ahead of a recorded call of the same task fails the run before that call's work runs twice", async () => {
    // The added call matches nothing by payload, and the recorded child is
    // the first in order, so it takes it; the recorded call then finds its
    // child taken, and fails the run instead of starting another.
    let deployed = false;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      if (deployed) got.start = (await d.fire(ctx, "leaf", "start")).runId;
      got.end = (await d.fire(ctx, "leaf", "end")).runId;
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    const recorded = got.end;
    deployed = true;
    d.advance(100);
    const end = await d.pass();
    expect(end.type).toBe("failed");
    expect(got.start).toBe(recorded);
    expect(d.ran()).toEqual(["end"]);
    const message = (end as { error: { message: string } }).error.message;
    expect(message).toContain('trigger of "leaf"');
    expect(message).toContain("differ in number, order or payload");
    expect(message).toContain("idempotencyKey");
  });

  it("a sequential stretch before a concurrent region keeps its child, and one after it does not", async () => {
    let pass = 0;
    const got: Record<string, string> = {};
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const call = async (item: string) => {
        got[item] = (await d.fire(ctx, "leaf", { item, pass })).runId;
      };
      await call("before");
      await ctx.wait.for(100);
      await Promise.all([call("x"), call("y")]);
      await call("after");
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(owners(d, got)).toEqual(itself(["before", "x", "y", "after"]));
    const count = (item: string) => d.ran().filter((p) => (p as { item: string }).item === item).length;
    // Three passes reach the calls after the first wait.
    expect([count("before"), count("x"), count("y"), count("after")]).toEqual([1, 2, 2, 2]);
    expect(changed(d.warnings)).toHaveLength(2);
  });
});

describe("work outside the engine between calls", () => {
  it("branches that race on a lookup outside a step never get each other's child", async () => {
    // The reviewer's fan-out: each branch looks something up outside any
    // step, then waits on a child. No two operations are ever in flight
    // together, so only the macrotasks the lookups take show the race. The
    // run may still fail at the miss bound; it may never cross children.
    for (const width of [3, 6]) {
      for (let trial = 0; trial < 3; trial++) {
        const crossed: string[] = [];
        const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
          await Promise.all(
            Array.from({ length: width }, (_, i) => i).map(async (i) => {
              await sleep(Math.random() * 20);
              const out = (await ctx.triggerAndWait("leaf", { i })) as { output: { i: number } };
              if (out.output.i !== i) crossed.push(`${i} got ${out.output.i}`);
            })
          );
          return "done";
        });
        const last = await d.finish(60);
        expect(crossed).toEqual([]);
        // At the miss bound, or, on a pass that ran nothing side by side,
        // before the duplicate (see "a sequential body that awaits work
        // outside a step" below).
        if (last.type === "failed") {
          expect(last.error.message).toContain("branches of a Promise.all");
        }
      }
    }
  }, 60_000);

  it("a sequential call after awaiting work outside a step, with an unchanged payload, keeps its child", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await sleep(1); // a fetch outside a step
      await d.fire(ctx, "leaf", { item: "a" });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ item: "a" }]);
  });

  it("a stream and a batch's outcomes are engine work, not work outside it", async () => {
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const batch = await ctx.batchTriggerAndWait([{ taskId: "leaf", payload: 1 }]);
      await batch.outcomes();
      await ctx.stream("log", (async function* () {
        await sleep(2);
        // What the source calls to produce a chunk is the stream's.
        yield await (ctx.env as BodyEnv).KV.get("line");
      })());
      await d.fire(ctx, "leaf", { pass });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ pass: 2 }]);
  });
});

/** What a run that failed says, for the assertions below. */
const failure = (o: ReplayOutcome) => (o as { error?: { message: string } }).error?.message ?? "";

/** The Durable Object stub of the probe, from the bindings the body was handed. */
const probe = (ctx: TaskContext) => {
  const ns = (ctx.env as BodyEnv).RUNMILL;
  return ns.get(ns.idFromName("sequential-identity-probe"));
};

/**
 * A call to a Durable Object, made directly in the body rather than in a
 * step, through the body's own bindings. The object answers after a timer of
 * its own, as a call that crosses the network takes time.
 */
const rpc = async (ctx: TaskContext): Promise<void> => {
  await runInDurableObject(probe(ctx), () => sleep(1));
};

/**
 * The same call, answered at once: the object refuses a request that is not
 * one of the engine's. Before #45 the executor saw work outside the engine
 * only as a macrotask going by, and an answer like this one beat that
 * macrotask whenever other objects in the isolate were busy: 112 of 300
 * calls under the load earlier test files leave (#44), none on an idle
 * isolate. The call is seen as it is made now (see `outside.ts`).
 */
const instantRpc = async (ctx: TaskContext): Promise<void> => {
  await (await probe(ctx).fetch("https://probe/")).arrayBuffer();
};

/**
 * A call started, then awaited after Runmill work (as `wait.createToken`
 * is): the answer is usually back by the time the body awaits it, so no
 * macrotask goes by with nothing in flight. On a busy isolate the timer can
 * still win, so tests built on it accept either level. Unseen before #45.
 */
const rpcAwaitedLater = async (ctx: TaskContext): Promise<void> => {
  const answer = probe(ctx).fetch("https://probe/");
  await engineWorkOf(ctx)!(() => sleep(20));
  void (await answer).body?.cancel();
};

describe("a sequential body that awaits work outside a step, then a call whose payload changes", () => {
  // What the timer sees, as before calls were seen as they start: the body
  // waited until a macrotask went by with nothing of the engine's in flight.
  const outside: Record<string, { wait: (ctx: TaskContext) => Promise<unknown>; named?: string }> = {
    timer: { wait: () => sleep(1) },
    "Durable Object call that takes a while": { wait: rpc, named: "env.RUNMILL.get().fetch" },
    "binding call that takes a while": {
      wait: async (ctx) => {
        await (ctx.env as BodyEnv).KV.get("plan");
        await sleep(1);
      },
      named: "env.KV.get",
    },
  };
  for (const [what, { wait, named }] of Object.entries(outside)) {
    for (const kind of ["trigger", "triggerAndWait"] as const) {
      it(`${kind} after a ${what}: no second child, and the run fails saying why`, async () => {
        let pass = 0;
        const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
          pass += 1;
          await wait(ctx);
          if (kind === "trigger") await d.fire(ctx, "leaf", { pass });
          else await ctx.triggerAndWait("leaf", { pass });
          await ctx.wait.for(100);
          return "done";
        });
        const end = await d.finish();
        expect(end.type).toBe("failed");
        expect(d.ran()).toEqual([{ pass: 1 }]);
        const message = failure(end);
        expect(message).toContain(`${kind} of "leaf"`);
        expect(message).toContain("awaited something outside a step");
        expect(message).toContain("time went by with no step or Runmill call in flight");
        expect(message).toContain(named !== undefined ? `after it called ${named})` : ": a timer");
        expect(message).toContain("made it with a different payload");
        expect(message).toContain("step.do");
        expect(message).toContain("idempotencyKey");
        // Terminal: the body attempt was not retried.
        expect(end.runAttempts).toBe(0);
        // The timer saw it: failed, not warned about.
        expect(outsideWarnings(d.warnings)).toEqual([]);
      });
    }
  }

  it("a batchTrigger after a timer: no second batch, and the run fails", async () => {
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      await sleep(1);
      await ctx.batchTrigger([{ taskId: "leaf", payload: { pass } }]);
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.batchesRan()).toEqual([[{ pass: 1 }]]);
    expect(failure(end)).toContain("batchTrigger");
  });

  for (const shape of ["read inside a step.do", "nothing awaited first"] as const) {
    for (const kind of ["trigger", "triggerAndWait"] as const) {
      it(`${kind} with ${shape}: unchanged, one child, the run completes`, async () => {
        let pass = 0;
        const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
          pass += 1;
          if (shape === "read inside a step.do") {
            await ctx.step.do("read", async () => {
              await sleep(1);
              return 1;
            });
          }
          if (kind === "trigger") await d.fire(ctx, "leaf", { pass });
          else await ctx.triggerAndWait("leaf", { pass });
          await ctx.wait.for(100);
          await ctx.wait.for(100);
          return "done";
        });
        expect((await d.finish()).type).toBe("completed");
        expect(d.ran()).toEqual([{ pass: 1 }]);
        expect(changed(d.warnings).length).toBeGreaterThan(0);
      });
    }
  }

  for (const [what, call] of Object.entries({ "a slow": rpc, "an instant": instantRpc })) {
    it(`work the SDK runs as engine work (wait.createToken), with ${what} binding call in it, keeps the match by order`, async () => {
      let pass = 0;
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        // What `wait.createToken` does on every pass: sign, and list the
        // token in the directory over RPC.
        const url = await engineWorkOf(ctx)!(async () => {
          await call(ctx);
          await sleep(1);
          return `https://example.test/complete?token=${pass}`;
        });
        await ctx.triggerAndWait("leaf", { url });
        await ctx.wait.for(100);
        return "done";
      });
      expect((await d.finish()).type).toBe("completed");
      expect(d.ran()).toEqual([{ url: "https://example.test/complete?token=1" }]);
      expect(changed(d.warnings).length).toBeGreaterThan(0);
      expect(outsideWarnings(d.warnings)).toEqual([]);
    });
  }

  it("engine work is not on the public context, so a body cannot hide its own I/O with it", async () => {
    let seen: { onType: boolean; inKeys: boolean; reachable: boolean } | undefined;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      // @ts-expect-error -- not part of TaskContext
      const onType = ctx.engineWork !== undefined;
      seen = { onType, inKeys: Object.keys(ctx).includes("engineWork"), reachable: engineWorkOf(ctx) !== undefined };
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(seen).toEqual({ onType: false, inKeys: false, reachable: true });
  });

  it("concurrent code keeps today's behaviour: a new child per pass, no early failure", async () => {
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      await Promise.all([ctx.step.do("noop", () => 1), d.fire(ctx, "other", { x: 1 })]);
      await sleep(1);
      await d.fire(ctx, "leaf", { pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ x: 1 }, { pass: 1 }, { pass: 2 }, { pass: 3 }]);
  });
});

/**
 * A body that awaits a call outside a step that answers before the timer
 * fires, then triggers with a payload that changes on every pass. Before
 * #45 the trigger kept the child an earlier pass started, silently. The
 * call is seen as it starts now, and for this release that is a warning:
 * the run still completes as it did (see `outsideCalls` in `executor.ts`).
 */
describe("a call outside a step that the timer does not see: a warning, and the run completes", () => {
  const unseen: Record<string, { wait: (ctx: TaskContext) => Promise<unknown>; named: string }> = {
    // #45's instant reply: the answer is usually back by the time the body
    // awaits it (the timer can still win on a busy isolate; see below).
    "Durable Object call already answered when awaited": { wait: rpcAwaitedLater, named: "env.RUNMILL.get().fetch" },
    "binding call that settles within the turn": {
      wait: (ctx) => (ctx.env as BodyEnv).KV.get("plan"),
      named: "env.KV.get",
    },
  };
  for (const [what, { wait, named }] of Object.entries(unseen)) {
    for (const kind of ["trigger", "triggerAndWait"] as const) {
      it(`${kind} after a ${what}: warned on every pass, once, naming the call`, async () => {
        let pass = 0;
        const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
          pass += 1;
          await wait(ctx);
          if (kind === "trigger") await d.fire(ctx, "leaf", { pass });
          else await ctx.triggerAndWait("leaf", { pass });
          await ctx.wait.for(100);
          await ctx.wait.for(100);
          return "done";
        });
        const end = await d.finish();
        expect(d.ran()).toEqual([{ pass: 1 }]);
        // A Durable Object answer races the timer on a busy isolate: if the
        // timer wins, the pass fails as it always did, naming the call.
        if (wait === rpcAwaitedLater && end.type === "failed") {
          expect(failure(end)).toContain(named);
          return;
        }
        expect(failure(end)).toBe("");
        expect(end.type).toBe("completed");
        const warned = outsideWarnings(d.warnings);
        expect(warned).toHaveLength(d.passes());
        expect(warned[0]).toContain(`the task body called ${named} outside a step (before any step)`);
        expect(warned[0]).toContain("a later release will fail the run");
        expect(warned[0]).toContain("step.do");
        expect(warned[0]).toContain("https://runmill.dev/docs/concepts/child-runs#where-order-matching-stops");
        // In the run's logs, where the dashboard and the API show it.
        expect(d.logs.filter((l) => l.level === "warn" && l.message === warned[0])).toHaveLength(d.passes());
      });
    }
  }

  it("says which step the call came after", async () => {
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      await ctx.step.do("charge", () => 1);
      await (ctx.env as BodyEnv).KV.get("plan");
      await d.fire(ctx, "leaf", { pass });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(outsideWarnings(d.warnings)[0]).toContain('called env.KV.get outside a step (after step "charge")');
  });

  it("a Durable Object call answered at once: failed when the timer sees it, warned when it does not, never silent", async () => {
    // Whether the timer beats the answer depends on how busy the isolate is.
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      await instantRpc(ctx);
      await d.fire(ctx, "leaf", { pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(d.ran()).toEqual([{ pass: 1 }]);
    if (end.type === "failed") {
      expect(failure(end)).toContain("after it called env.RUNMILL.get().fetch)");
    } else {
      expect(end.type).toBe("completed");
      expect(outsideWarnings(d.warnings)[0]).toContain("called env.RUNMILL.get().fetch outside a step");
    }
  });

  it("enforced (outsideCalls.enforce, for a later release): the same call fails the run, naming it", async () => {
    outsideCalls.enforce = true;
    try {
      let pass = 0;
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        void (ctx.env as BodyEnv).KV.get("plan");
        await d.fire(ctx, "leaf", { pass });
        await ctx.wait.for(100);
        return "done";
      });
      const end = await d.finish();
      expect(end.type).toBe("failed");
      expect(failure(end)).toContain("which called something outside a step before this call (it called env.KV.get)");
      expect(d.ran()).toEqual([{ pass: 1 }]);
      expect(outsideWarnings(d.warnings)).toEqual([]);
    } finally {
      outsideCalls.enforce = false;
    }
  });
});

describe("fire-and-forget calls outside a step: a warning, and the run completes", () => {
  // Each body below starts a call outside a step and goes on without
  // waiting for it, then triggers with a payload that changes on every
  // pass. These completed before calls were seen as they start, and still
  // do: they are warned about, as the calls above are.
  const kv = (ctx: TaskContext) => (ctx.env as BodyEnv).KV;
  /** Telemetry in a helper of the app's, as a logging library does it. */
  const report = (ctx: TaskContext) => {
    void kv(ctx).get("telemetry").then(() => {});
  };
  /** A `waitUntil` written in JavaScript, as a framework keeps one. */
  const kept: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => {
    kept.push(p.then(() => undefined, () => undefined));
  };
  /** A `fetch`-like wrapper of an app's that awaits the call inside. */
  const cachedGet = async (ctx: TaskContext, key: string) => {
    const value = await kv(ctx).get(key);
    return value.toUpperCase();
  };
  const shapes: Record<string, { start: (ctx: TaskContext, pass: number) => Promise<unknown>; named: string }> = {
    "a binding call nothing waits on": { start: async (ctx) => void kv(ctx).get("telemetry"), named: "env.KV.get" },
    "a binding call that is only caught": {
      start: async (ctx) => void kv(ctx).get("telemetry").catch(() => {}),
      named: "env.KV.get",
    },
    "a Durable Object call nothing waits on": {
      start: async (ctx) => void probe(ctx).fetch("https://probe/"),
      named: "env.RUNMILL.get().fetch",
    },
    "an async function nothing waits on that awaits a call": {
      start: async (ctx) => {
        void (async () => {
          await kv(ctx).get("x");
        })();
      },
      named: "env.KV.get",
    },
    "a helper that attaches a handler and returns nothing": { start: async (ctx) => report(ctx), named: "env.KV.get" },
    "a timer the body set, calling while a step runs": {
      start: (ctx, pass) => {
        setTimeout(() => void kv(ctx).get("x").then((v) => v.length), 0);
        return ctx.step.do(`work-${pass}`, () => sleep(5));
      },
      named: "env.KV.get",
    },
    "a queued microtask": {
      start: (ctx, pass) => {
        queueMicrotask(() => void kv(ctx).get("x"));
        return ctx.step.do(`work-${pass}`, () => 1);
      },
      named: "env.KV.get",
    },
    "Promise.allSettled nothing waits on": {
      start: async (ctx) => void Promise.allSettled([kv(ctx).get("a"), kv(ctx).get("b")]),
      named: "env.KV.get",
    },
    "a JavaScript waitUntil": { start: async (ctx) => waitUntil(kv(ctx).get("x")), named: "env.KV.get" },
    "a wrapper that awaits the call inside, not waited on": {
      start: async (ctx) => void cachedGet(ctx, "x"),
      named: "env.KV.get",
    },
  };
  for (const [what, { start, named }] of Object.entries(shapes)) {
    it(`${what}: one child, warned, and the run completes`, async () => {
      let pass = 0;
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        await start(ctx, pass);
        await d.fire(ctx, "leaf", { pass });
        await ctx.wait.for(100);
        await ctx.wait.for(100);
        return "done";
      });
      const end = await d.finish();
      expect(failure(end)).toBe("");
      expect(end.type).toBe("completed");
      expect(d.ran()).toEqual([{ pass: 1 }]);
      const warned = outsideWarnings(d.warnings);
      expect(warned.length).toBeGreaterThan(0);
      expect(warned.length).toBeLessThanOrEqual(d.passes());
      for (const w of warned) expect(w).toContain(`the task body called ${named} outside a step`);
    });
  }

  it("two passes at once in one isolate: each is warned about its own body's calls only", async () => {
    let passA = 0;
    const a = driver(new MemoryMemoStore(), async (_p, ctx) => {
      passA += 1;
      // Called while B's body is running its own step.
      setTimeout(() => void kv(ctx).get("a"), 2);
      await ctx.step.do(`work-${passA}`, () => sleep(10));
      await a.fire(ctx, "leaf", { pass: passA });
      await ctx.wait.for(100);
      return "done";
    });
    let passB = 0;
    const b = driver(new MemoryMemoStore(), async (_p, ctx) => {
      passB += 1;
      await ctx.step.do(`work-${passB}`, () => sleep(10));
      await b.fire(ctx, "leaf", { pass: passB });
      await ctx.wait.for(100);
      return "done";
    });
    const [endA, endB] = await Promise.all([a.finish(), b.finish()]);
    expect([endA.type, endB.type]).toEqual(["completed", "completed"]);
    expect(outsideWarnings(a.warnings).length).toBeGreaterThan(0);
    expect(outsideWarnings(b.warnings)).toEqual([]);
  });
});

describe("calls through ctx.env that are not the body's work outside the engine", () => {
  // Each body below reaches its trigger with a payload that changes on every
  // pass, after a call through its bindings that is not the body's own: the
  // trigger keeps its child by order, with the changed-payload warning, and
  // the run completes, with no warning about a call outside a step.
  const shapes: Record<string, (ctx: TaskContext, pass: number) => Promise<unknown>> = {
    // A new id on every pass, so the step runs for real on the replay pass
    // that matches the trigger, as a step a deploy adds would.
    "a Durable Object call in a step that runs on this pass": (ctx, pass) =>
      ctx.step.do(`read-${pass}`, () => instantRpc(ctx)),
    "a binding call in a step that runs on this pass": (ctx, pass) =>
      ctx.step.do(`read-${pass}`, () => (ctx.env as BodyEnv).KV.get("plan")),
    "a stub and an id made outside a step, with no call through them": async (ctx) => {
      const stub = probe(ctx);
      return stub.id.toString();
    },
    "a plain variable read from env": async (ctx) =>
      (ctx.env as { CONFIG: { plans: string[] } }).CONFIG.plans.map((p) => p.toUpperCase()),
    // Started by a timer the step set, after the step returned, while the
    // trigger below waits its macrotask before it is matched by order: the
    // step's by its async context, though no step is executing by then.
    "a binding call a step left running": (ctx, pass) =>
      ctx.step.do(`read-${pass}`, async () => {
        setTimeout(() => void (ctx.env as BodyEnv).KV.get("late").then((v) => v.length), 0);
        return 1;
      }),
  };
  for (const [what, shape] of Object.entries(shapes)) {
    it(`${what}: one child, and the run completes`, async () => {
      let pass = 0;
      const d = driver(
        new MemoryMemoStore(),
        async (_p, ctx) => {
          pass += 1;
          await shape(ctx, pass);
          await d.fire(ctx, "leaf", { pass });
          await ctx.wait.for(100);
          await ctx.wait.for(100);
          return "done";
        },
        { ...bodyEnv, CONFIG: { plans: ["trial", "paid"] } }
      );
      const end = await d.finish();
      expect(failure(end)).toBe("");
      expect(end.type).toBe("completed");
      expect(d.ran()).toEqual([{ pass: 1 }]);
      expect(changed(d.warnings).length).toBeGreaterThan(0);
      expect(outsideWarnings(d.warnings)).toEqual([]);
    });
  }

  it("the SDK's enqueue of a trigger, through the body's bindings: the call after it keeps its child", async () => {
    // A deploy adds a trigger ahead of the recorded one. Starting its child
    // calls a Durable Object through `ctx.env`, as the SDK's enqueue does
    // through the Runmill binding; that is the engine's work.
    let pass = 0;
    let deployed = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      if (deployed) {
        await ctx.recordTrigger!("other", { payload: superjson.stringify({ x: 1 }) }, async (childKey) => {
          await instantRpc(ctx);
          const runId = (await deriveTriggeredRunId(PARENT, "other", childKey)) as RunId;
          d.children.set(runId, { x: 1 });
          return { runId, deduplicated: false };
        });
      }
      await d.fire(ctx, "leaf", { pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(d.ran()).toEqual([{ pass: 1 }, { x: 1 }]);
    expect(outsideWarnings(d.warnings)).toEqual([]);
  });
});

describe("the env a body is handed across passes", () => {
  it("is the same object on every pass, so a cache keyed by it hits", async () => {
    const cache = new WeakMap<object, number>();
    const seen: (number | undefined)[] = [];
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const e = ctx.env as object;
      seen.push(cache.get(e));
      if (!cache.has(e)) cache.set(e, pass);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(seen).toEqual([undefined, 1]);
  });

  for (const kind of ["trigger", "triggerAndWait"] as const) {
    it(`${kind} after a call through a client cached on an earlier pass: the call is this pass's, and is warned about`, async () => {
      // The client keeps the binding it was built from on the first pass,
      // as `db ??= drizzle(ctx.env.DB)` does. The call is told to the pass
      // that makes it, not to the one that built the client.
      let kv: InstantKv | undefined;
      let pass = 0;
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        pass += 1;
        kv ??= (ctx.env as BodyEnv).KV;
        await kv.get("plan");
        if (kind === "trigger") await d.fire(ctx, "leaf", { pass });
        else await ctx.triggerAndWait("leaf", { pass });
        await ctx.wait.for(100);
        return "done";
      });
      const end = await d.finish();
      expect(end.type).toBe("completed");
      expect(outsideWarnings(d.warnings)).toHaveLength(d.passes());
      expect(outsideWarnings(d.warnings)[0]).toContain("the task body called env.KV.get outside a step");
      expect(d.ran()).toEqual([{ pass: 1 }]);
    });
  }

  it("can be frozen by the body, as the env itself could, and its calls are still seen", async () => {
    const frozen = { RUNMILL: env.RUNMILL, KV: new InstantKv() };
    let pass = 0;
    const d = driver(
      new MemoryMemoStore(),
      async (_p, ctx) => {
        pass += 1;
        Object.freeze(ctx.env);
        await (ctx.env as BodyEnv).KV.get("plan");
        await d.fire(ctx, "leaf", { pass });
        await ctx.wait.for(100);
        return "done";
      },
      frozen
    );
    const end = await d.finish();
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(end.type).toBe("completed");
    expect(outsideWarnings(d.warnings)[0]).toContain("the task body called env.KV.get outside a step");
    expect(d.ran()).toEqual([{ pass: 1 }]);
  });
});

describe("a recorded call that finds its child taken by order", () => {
  for (const kind of ["trigger", "triggerAndWait"] as const) {
    it(`${kind}: a known limit, a retried body that adds a call ahead runs the work twice`, async () => {
      // The retry runs a cleanup call of the same task ahead of the recorded
      // one, and the cleanup takes the recorded child by order. That child
      // was recorded by the attempt before, which may take another path on
      // purpose, so the recorded call finding it taken is no evidence of a
      // fault: it starts its own child, as before this check existed.
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        const call = (payload: object) =>
          kind === "trigger" ? d.fire(ctx, "work", payload) : ctx.triggerAndWait("work", payload);
        if (ctx.run.attempt > 1) await call({ op: "cleanup" });
        await call({ op: "work" });
        if (ctx.run.attempt === 1) throw new Error("flaky after the call");
        return "done";
      });
      expect((await d.finish()).type).toBe("completed");
      expect(d.ran()).toEqual([{ op: "work" }, { op: "work" }]);
    });
  }

  it("a waited call whose payload twin went to the call a deploy changed: the message holds though it never had a child", async () => {
    // Parked on the first call when the deploy lands, so the second call
    // never started a child of its own.
    let deployed = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await ctx.triggerAndWait("leaf", { id: 1, ...(deployed ? { priority: "high" } : {}) });
      await ctx.triggerAndWait("leaf", { id: 1 });
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    d.settle();
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ id: 1 }]);
    const message = failure(end);
    expect(message).toContain("instead of starting a second child for this payload");
    expect(message).not.toContain("a second time");
  });

  it("two identical calls, and a deploy changes only the first: each keeps its own child", async () => {
    let deployed = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await d.fire(ctx, "leaf", { id: 1, ...(deployed ? { priority: "high" } : {}) });
      await d.fire(ctx, "leaf", { id: 1 });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual([{ id: 1 }, { id: 1 }]);
  });

  it("values that slide between calls (passes that straddle midnight): one child per call", async () => {
    let today = 10;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      for (const day of [today, today - 1]) await d.fire(ctx, "report", { day });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    today = 11;
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual([{ day: 10 }, { day: 9 }]);
  });

  it("with an idempotencyKey on the calls each keeps its own child", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      if (ctx.run.attempt > 1) await d.fire(ctx, "work", { op: "cleanup" }, { idempotencyKey: "cleanup" });
      await d.fire(ctx, "work", { op: "work" }, { idempotencyKey: "work" });
      if (ctx.run.attempt === 1) throw new Error("flaky after the call");
      return "done";
    });
    expect((await d.finish()).type).toBe("completed");
    expect(d.ran()).toEqual([{ op: "work" }, { op: "cleanup" }]);
  });
});

describe("what counts as evidence that a call after work outside a step was made differently", () => {
  it("a body retry that asks for a different child starts it, and the run completes", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await rpc(ctx); // a config read outside a step
      const r = (await ctx.triggerAndWait("work", { id: 7, attempt: ctx.run.attempt })) as { ok: boolean };
      if (!r.ok || ctx.run.attempt === 1) throw new Error("child failed");
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(d.ran()).toEqual([
      { id: 7, attempt: 1 },
      { id: 7, attempt: 2 },
    ]);
  });

  it("a retried body that runs a cleanup call ahead of the recorded one, after a read outside a step", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await sleep(1);
      if (ctx.run.attempt > 1) await d.fire(ctx, "work", { op: "cleanup" });
      await d.fire(ctx, "work", { op: "send" });
      if (ctx.run.attempt === 1) throw new Error("flaky after the call");
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual([{ op: "send" }, { op: "cleanup" }]);
  });

  it("a deploy that adds a call ahead of a recorded one, after a read outside a step, starts only the new child", async () => {
    let deployed = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await sleep(1);
      if (deployed) await d.fire(ctx, "leaf", "start");
      await d.fire(ctx, "leaf", "end");
      await ctx.wait.for(100);
      return "done";
    });
    d.deploy("v1");
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    d.deploy("v2");
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual(["end", "start"]);
  });

  it("a deploy that adds a field to a payload after a read outside a step starts one more child, and the run completes", async () => {
    let deployed = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await sleep(1);
      await d.fire(ctx, "leaf", { order: 7, ...(deployed ? { channel: "email" } : {}) });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    d.deploy("v1");
    expect((await d.pass()).type).toBe("suspended");
    deployed = true;
    d.deploy("v2");
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual([{ order: 7 }, { order: 7, channel: "email" }]);
  });

  it("the same body on unchanged code fails on its first replay instead", async () => {
    let added = false;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await sleep(1);
      await d.fire(ctx, "leaf", { order: 7, ...(added ? { channel: "email" } : {}) });
      await ctx.wait.for(100);
      return "done";
    });
    d.deploy("v1");
    expect((await d.pass()).type).toBe("suspended");
    added = true;
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ order: 7 }]);
  });

  it("a cache cold on the first pass and warm after: an in-order pass keeps the child the cold pass recorded", async () => {
    let config: string | undefined;
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      config ??= await sleep(1).then(() => "loaded");
      await ctx.triggerAndWait("leaf", { config, at: pass });
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(d.ran()).toEqual([{ config: "loaded", at: 1 }]);
  });

  it("a cache warm on the first pass and cold after (an evicted isolate) fails on that pass, by design", async () => {
    let warm = true;
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      const config = warm ? "loaded" : await sleep(1).then(() => "loaded");
      await ctx.triggerAndWait("leaf", { config, at: pass });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    warm = false;
    d.settle();
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ config: "loaded", at: 1 }]);
    expect(failure(end)).toContain("awaited something outside a step");
  });

  it("branches that finish their lookups in another order: the error says so", async () => {
    const delays: Record<number, Record<string, number>> = { 1: { a: 1, b: 15 }, 2: { a: 15, b: 1 } };
    let pass = 0;
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      pass += 1;
      await Promise.all(
        ["a", "b"].map(async (item) => {
          await sleep(delays[Math.min(pass, 2)]![item]!);
          await d.fire(ctx, "leaf", { item });
          await ctx.wait.for(100);
        })
      );
      return "done";
    });
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(failure(end)).toContain("finished in another order");
    expect(failure(end)).toContain("branches of a Promise.all");
  });
});

describe("bodies whose read outside a step decides their calls fail on their first replay, by design", () => {
  it("a condition: the read decides whether a call is made", async () => {
    const user = { welcomed: false };
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const found = await sleep(1).then(() => ({ ...user })); // db.users.find outside a step
      if (!found.welcomed) await ctx.triggerAndWait("email", { kind: "welcome" });
      await ctx.triggerAndWait("email", { kind: "digest" });
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    user.welcomed = true; // the welcome email marks the user
    d.settle();
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ kind: "welcome" }]);
    const message = failure(end);
    expect(message).toContain('triggerAndWait of "email"');
    expect(message).toContain("made a call the earlier pass did not make at this point");
    expect(message).toContain("decides which calls the body makes");
    expect(message).toContain("step.do");
    expect(message).not.toContain("payload changed");
  });

  it("a loop: the read decides how many calls are made, and with what", async () => {
    const pending = [{ id: 1 }, { id: 2 }];
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      const jobs = await sleep(1).then(() => [...pending]); // db.pending() outside a step
      for (const j of jobs) await ctx.triggerAndWait("process", { id: j.id });
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    pending.shift(); // the child removed its job
    d.settle();
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ id: 1 }]);
    const message = failure(end);
    expect(message).toContain('triggerAndWait of "process"');
    expect(message).toContain("made it with a different payload");
    expect(message).toContain("Read or compute that value in a step.do");
  });

  for (const shape of ["condition", "loop"] as const) {
    it(`the ${shape} with its read in a step.do completes`, async () => {
      const state = { welcomed: false, pending: [{ id: 1 }, { id: 2 }] };
      const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
        if (shape === "condition") {
          const found = await ctx.step.do("find", async () => (await sleep(1), { welcomed: state.welcomed }));
          if (!found.welcomed) await ctx.triggerAndWait("email", { kind: "welcome" });
          await ctx.triggerAndWait("email", { kind: "digest" });
        } else {
          const jobs = await ctx.step.do("pending", async () => (await sleep(1), [...state.pending]));
          for (const j of jobs) await ctx.triggerAndWait("process", { id: j.id });
        }
        return "done";
      });
      expect((await d.pass()).type).toBe("suspended");
      state.welcomed = true;
      state.pending.shift();
      const end = await d.finish();
      expect(failure(end)).toBe("");
      expect(d.ran()).toHaveLength(2);
    });
  }
});
