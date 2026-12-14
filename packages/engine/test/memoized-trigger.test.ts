/**
 * A `trigger` inside a task body is recorded, so replay returns the same run.
 *
 * The SDK's `task.trigger` hands the executor a `start` callback through
 * `ctx.recordTrigger`. These tests drive the executor directly with a `start`
 * that stands in for the queue: it remembers every key it was asked for and
 * answers with the run id the key derives to, which is what the SDK enqueues.
 * The Worker and app paths end to end are in `packages/runmill/test`.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  deriveTriggeredRunId,
  digest128,
  executeReplay,
  hashStepId,
  MemoryMemoStore,
  stepRecordTrigger,
  type MemoEntry,
  type MemoStore,
  type ReplayOutcome,
  type StepContext,
  type TaskContext,
  type TriggeredChild,
  UNORDERED_SEQ,
} from "../src/index";

type Body = (payload: null, ctx: TaskContext) => unknown;

const PARENT = "run_parent";
/** The name of the `n`th call of `taskId` with `payload` in a scope. */
const callName = (payload: unknown = null, n = 0) => `p:${digest128(superjson.stringify(payload))}#${n}`;
/** The child key of such a call in the run body. */
const triggerKey = (payload: unknown = null, n = 0) => `body/${callName(payload, n)}`;
/** Its memo key. */
const entryKey = (taskId: string, payload: unknown = null, n = 0) => `$trigger:${taskId}/${callName(payload, n)}`;

/** An upsert that never rewrites `seq`, as SQLite storage behaves. */
class StickySeqStore implements MemoStore {
  #rows = new Map<string, MemoEntry>();
  all(): MemoEntry[] {
    return [...this.#rows.values()].sort((a, b) => a.seq - b.seq).map((e) => ({ ...e }));
  }
  put(entry: MemoEntry): void {
    const prior = this.#rows.get(entry.key);
    this.#rows.set(entry.key, { ...entry, seq: prior?.seq ?? entry.seq });
  }
}

/**
 * Drive a body pass by pass. `start` records the key and answers with the
 * derived id; `fail` makes the next start land and then throw, the shape of a
 * reply lost after the enqueue landed.
 */
function driver(store: MemoStore, body: Body) {
  let clock = 1_000_000;
  let runAttempts = 0;
  const keys: string[] = [];
  const created = new Set<string>();
  const outcomes: ReplayOutcome[] = [];
  const warnings: string[] = [];
  let failNext = 0;
  let holdNext: Promise<void> | undefined;
  const start = async (taskId: string, childKey: string): Promise<TriggeredChild> => {
    keys.push(childKey);
    const runId = await deriveTriggeredRunId(PARENT, taskId, childKey);
    created.add(runId);
    if (holdNext) {
      const hold = holdNext;
      holdNext = undefined;
      await hold;
    }
    if (failNext > 0) {
      failNext -= 1;
      throw new Error("reply lost");
    }
    return { runId, deduplicated: false };
  };
  let run = body;
  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, undefined>({
      run: (p, ctx) =>
        run(p, {
          ...ctx,
          // What the SDK's `trigger` does with the context: hand over the
          // call and a start, to the step's own scope inside a step.
          trigger: (taskId: string, payload: unknown = null, step?: StepContext) =>
            (step ? stepRecordTrigger(step)! : ctx.recordTrigger!)(
              taskId,
              { payload: superjson.stringify(payload) },
              (childKey) => start(taskId, childKey)
            ),
        } as WithTrigger),
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      retry: { maxAttempts: 3, minDelay: 10 },
      warn: (m) => warnings.push(m),
      runInfo: { id: PARENT, taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    outcomes.push(outcome);
    return outcome;
  }
  return {
    pass,
    keys,
    created,
    warnings,
    advance: (ms: number) => (clock += ms),
    setRun: (next: Body) => (run = next),
    failNext: (n = 1) => (failNext = n),
    holdNext: (p: Promise<void>) => (holdNext = p),
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

type WithTrigger = TaskContext & {
  trigger: (taskId: string, payload?: unknown, step?: StepContext) => Promise<TriggeredChild>;
};
const t = (ctx: TaskContext) => (ctx as WithTrigger).trigger;

describe("a trigger in the body", () => {
  it("starts its child on the first pass and returns that run on every pass after", async () => {
    const seen: string[] = [];
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      const child = await t(ctx)("leaf");
      seen.push(child.runId);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return child.runId;
    });
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    const done = await d.pass();
    expect(done.type).toBe("completed");

    const expected = await deriveTriggeredRunId(PARENT, "leaf", triggerKey());
    expect(d.keys).toEqual([triggerKey()]);
    expect(seen).toEqual([expected, expected, expected]);
    const entry = store.all().find((e) => e.id === "$trigger:leaf")!;
    expect(entry.key).toBe(entryKey("leaf"));
    expect(entry.status).toBe("completed");
    // `order`: the call was the body's first, made while nothing else ran.
    expect(superjson.parse(entry.result!)).toEqual({ runId: expected, deduplicated: false, order: 0 });
    expect(d.drift()).toEqual([]);
  });

  it("names identical calls by occurrence, and others by payload", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await t(ctx)("leaf", 1);
      await t(ctx)("other", 1);
      await t(ctx)("leaf", 1);
      await t(ctx)("leaf", 2);
      return "done";
    });
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey(1, 0), triggerKey(1, 0), triggerKey(1, 1), triggerKey(2, 0)]);
    // The task id is in the derivation, so "leaf" and "other" are two runs.
    expect(d.created.size).toBe(4);
  });

  it("records nothing when start throws, and the caller sees the error as it was", async () => {
    // A lost reply: the child landed, the call threw. The body does not catch
    // it, so the attempt fails and the retry reaches the same call with the
    // same key, which is what lets the queue answer with the run that exists.
    const errors: unknown[] = [];
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      try {
        return (await t(ctx)("leaf")).runId;
      } catch (err) {
        errors.push(err);
        throw err;
      }
    });
    d.failNext();
    const first = await d.pass();
    expect(first).toMatchObject({ type: "suspended", reason: "run-retry" });
    expect((errors[0] as Error).message).toBe("reply lost");
    expect(store.all().some((e) => e.id === "$trigger:leaf")).toBe(false);
    d.advance(1_000);
    const done = await d.pass();
    expect(done.type).toBe("completed");
    expect(d.keys).toEqual([triggerKey(), triggerKey()]);
    expect(d.created.size).toBe(1);
  });

  it("asks for the same child when the pass ended before the reply came back", async () => {
    // An unawaited trigger, then a wait: the pass parks before the start
    // answers, so nothing is recorded. The next pass derives the same key.
    let release!: () => void;
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      void t(ctx)("leaf");
      await ctx.wait.for(100);
      return "done";
    });
    d.holdNext(new Promise<void>((r) => (release = r)));
    expect((await d.pass()).type).toBe("suspended");
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.all().some((e) => e.id === "$trigger:leaf")).toBe(false);
    d.advance(200);
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey(), triggerKey()]);
    expect(d.created.size).toBe(1);
  });

  it("records an unawaited trigger whose reply arrives while the pass runs", async () => {
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      void t(ctx)("leaf");
      await ctx.step.do("later", async () => {
        await new Promise((r) => setTimeout(r, 5));
        return 1;
      });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey()]);
    expect(d.drift()).toEqual([]);
  });

  it("stores its entry unordered, at no position of its own", async () => {
    const store = new StickySeqStore();
    const d = driver(store, async (_p, ctx) => {
      await ctx.step.do("a", () => 1);
      await t(ctx)("leaf");
      await ctx.step.do("b", () => 2);
      return "done";
    });
    expect((await d.pass()).type).toBe("completed");
    const bySeq = Object.fromEntries(store.all().map((e) => [e.id, e.seq]));
    expect(bySeq.a).toBe(0);
    expect(bySeq.b).toBe(1);
    expect(bySeq["$trigger:leaf"]).toBeGreaterThanOrEqual(UNORDERED_SEQ);
  });
});

describe("a trigger inside a step", () => {
  it("asks for the same child on every attempt of the step and records no entry of its own", async () => {
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      return ctx.step.do("send", async (step) => {
        const first = await t(ctx)("leaf", null, step);
        await t(ctx)("leaf", null, step);
        await t(ctx)("other", null, step);
        if (step.attempt === 1) throw new Error("flaky");
        return first.runId;
      });
    });
    expect((await d.pass())).toMatchObject({ type: "suspended", reason: "retry" });
    d.advance(1_000);
    const done = await d.pass();
    expect(done.type).toBe("completed");

    const stepKey = `${hashStepId("send")}#0`;
    const inStep = [
      `${stepKey}/${callName(null, 0)}`,
      `${stepKey}/${callName(null, 1)}`,
      `${stepKey}/${callName(null, 0)}`,
    ];
    expect(d.keys).toEqual([...inStep, ...inStep]);
    expect(d.created.size).toBe(3);
    expect(store.all().map((e) => e.id)).toEqual(["send"]);
    expect(superjson.parse(store.all()[0]!.result!)).toBe(
      await deriveTriggeredRunId(PARENT, "leaf", inStep[0]!)
    );
  });
});
