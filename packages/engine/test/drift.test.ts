/**
 * Replay drift: what a pass reports when the task's code changed shape under
 * a run that was already in flight, and, just as much, what it must not
 * report on a run whose code did not change.
 *
 * A drift finding never changes execution. Every test here that finds drift
 * also checks the run still proceeds the way it always has: results matched
 * by id, the outcome unchanged.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  completeToken,
  deriveChildRunId,
  executeReplay,
  hashStepId,
  MemoryMemoStore,
  newBatchId,
  newRunId,
  type BatchId,
  type BatchOutcomePageRaw,
  type MemoEntry,
  type MemoStore,
  type ReplayOptions,
  type ReplayOutcome,
  type ResidentWaitResult,
  type RunId,
  type TaskContext,
  UNORDERED_SEQ,
} from "../src/index";
import { createHarness } from "./harness";

type Body = (payload: null, ctx: TaskContext) => unknown;

const kinds = (outcome: ReplayOutcome) => (outcome.drift ?? []).map((d) => d.kind).sort();
const finding = (outcome: ReplayOutcome, kind: "missing" | "reordered") =>
  outcome.drift?.find((d) => d.kind === kind);

/**
 * A memo store with SQLite's write semantics: an upsert never rewrites `seq`,
 * so a pre-created entry keeps -1 for good. The in-memory store rewrites it,
 * which hides a whole class of false positive the Durable Object would hit.
 */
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
 * Drive one body to a stop against any store, with the child and batch hooks
 * the Durable Object would supply, collecting every pass's outcome.
 */
function driver(store: MemoStore, run: Body, extra: Partial<ReplayOptions<null, undefined>> = {}) {
  let clock = 1_000_000;
  let runAttempts = 0;
  let body = run;
  const spawned: RunId[] = [];
  const batches: BatchId[] = [];
  const outcomes: ReplayOutcome[] = [];
  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, undefined>({
      run: body,
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      runInfo: {
        id: "run_drift",
        taskId: "drift",
        queue: "drift",
        createdAt: 0,
        tags: [],
        env: "test",
      },
      spawnChildren: async (items) => {
        for (const item of items) spawned.push(item.childRunId);
      },
      createBatch: async (args) => {
        batches.push(args.batchId);
      },
      readBatchOutcomes: async (): Promise<BatchOutcomePageRaw> => ({ outcomes: [] }),
      ...extra,
    });
    runAttempts = outcome.runAttempts;
    outcomes.push(outcome);
    return outcome;
  }
  return {
    pass,
    outcomes,
    spawned,
    batches,
    advance: (ms: number) => (clock += ms),
    setRun: (next: Body) => (body = next),
    complete: (tokenId: string, value: unknown) =>
      completeToken(store, tokenId, superjson.stringify(value)),
    /** Every finding across every pass so far. */
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

describe("drift a deploy causes", () => {
  it("reports a removed step as missing once the run moves past it", async () => {
    const calls = { a: 0, c: 0 };
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => calls.a++);
        await wait.for("1h");
        return "v1";
      },
      { payload: null }
    );
    const first = await h.pass();
    expect(first.type).toBe("suspended");
    expect(first.drift).toBeUndefined();

    // The new code dropped "a" and does "c" after the sleep instead.
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await wait.for("1h");
      await step.do("c", () => calls.c++);
      return "v2";
    });
    h.advance("1h");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("v2");
    expect(calls).toEqual({ a: 1, c: 1 });
    expect(finding(outcome, "missing")).toEqual({ kind: "missing", stepIds: ["a"], count: 1 });
    // The sleep moved from position 1 to 0 when "a" went away.
    expect(finding(outcome, "reordered")).toEqual({ kind: "reordered", stepIds: ["$sleep"], count: 1 });
    expect(h.warnings.some((w) => w.includes("replay drift"))).toBe(true);
  });

  it("reports a removed pending waitpoint when the run finishes without it", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("prepare", () => "ready");
        await wait.forToken({ id: "approval" });
        return "v1";
      },
      { payload: null }
    );
    expect((await h.pass()).type).toBe("suspended");
    h.setRun(async (_p: null, { step }: TaskContext) => {
      await step.do("prepare", () => "ready");
      return "v2";
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(outcome.drift).toEqual([{ kind: "missing", stepIds: ["$token:approval"], count: 1 }]);
  });

  it("reports swapped steps as reordered, and nothing as missing", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => 1);
        await step.do("b", () => 2);
        await wait.for("1h");
        return "v1";
      },
      { payload: null }
    );
    await h.pass();
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      const b = await step.do("b", () => 20);
      const a = await step.do("a", () => 10);
      await wait.for("1h");
      return a + b;
    });
    h.advance("1h");
    const outcome = await h.pass();
    // Results are still matched by id: the swap returns the recorded values.
    expect(h.output(outcome)).toBe(3);
    expect(kinds(outcome)).toEqual(["reordered"]);
    expect(finding(outcome, "reordered")?.stepIds).toEqual(["b", "a"]);
  });

  it("reports a step inserted ahead of recorded work as a reorder", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => 1);
        await wait.for("2 days");
        return "v1";
      },
      { payload: null }
    );
    await h.pass();
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await step.do("a", () => 1);
      await step.do("b", () => 2);
      await wait.for("2 days");
      return "v2";
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("suspended");
    expect(outcome.drift).toEqual([{ kind: "reordered", stepIds: ["$sleep"], count: 1 }]);
  });

  it("does not report missing steps on a pass that is still behind the frontier", async () => {
    // The new code removed "b", but the pass parks on the recorded sleep
    // before it could reach anything new. Nothing can be said yet.
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await wait.for("1h");
        await step.do("b", () => 1);
        await wait.for("1h");
        return "v1";
      },
      { payload: null }
    );
    await h.pass(); // parks on the first sleep
    h.advance("1h");
    await h.pass(); // runs "b", parks on the second sleep
    h.setRun(async (_p: null, { wait }: TaskContext) => {
      await wait.for("1h");
      await wait.for("1h");
      return "v2";
    });
    // The second sleep is reached as occurrence 1 of `$sleep`, recorded
    // at position 2 and now at 1: a reorder, but "b" is not judged yet.
    const parked = await h.pass();
    expect(parked.type).toBe("suspended");
    expect(finding(parked, "missing")).toBeUndefined();
    h.advance("1h");
    const done = await h.pass();
    expect(done.type).toBe("completed");
    expect(finding(done, "missing")?.stepIds).toEqual(["b"]);
  });

  it("caps the step ids a finding names but keeps the count", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        for (let i = 0; i < 30; i++) await step.do(`s${i}`, () => i);
        await wait.for("1h");
        return "v1";
      },
      { payload: null }
    );
    await h.pass();
    h.setRun(async (_p: null, { wait }: TaskContext) => {
      await wait.for("1h");
      return "v2";
    });
    h.advance("1h");
    const outcome = await h.pass();
    const missing = finding(outcome, "missing");
    expect(missing?.count).toBe(30);
    expect(missing?.stepIds).toHaveLength(20);
    expect(missing?.stepIds[0]).toBe("s0");
  });
});

describe("runs whose code did not change report no drift", () => {
  it("a poll loop with sleeps across many passes", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        for (let i = 0; i < 5; i++) {
          const done = await step.do("poll", () => i === 4);
          if (done) break;
          await wait.for("1m");
        }
        return "done";
      },
      { payload: null }
    );
    const outcomes: ReplayOutcome[] = [];
    let outcome = await h.pass();
    outcomes.push(outcome);
    while (outcome.type === "suspended") {
      h.advance("1m");
      outcome = await h.pass();
      outcomes.push(outcome);
    }
    expect(outcome.type).toBe("completed");
    expect(outcomes.length).toBe(5);
    expect(outcomes.every((o) => o.drift === undefined)).toBe(true);
    expect(h.warnings).toEqual([]);
  });

  it("per-step retries, including a retry that parks on an earlier step", async () => {
    let tries = 0;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("first", () => "ok");
        await step.do("flaky", () => {
          if (++tries < 3) throw new Error("not yet");
          return "ok";
        });
        await wait.for("1m");
        await step.do("last", () => "ok");
        return "done";
      },
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s" } }
    );
    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(tries).toBe(3);
    expect(h.warnings.filter((w) => w.includes("drift"))).toEqual([]);
  });

  it("a body that fails outside a step before reaching recorded work, through its last attempt", async () => {
    // A bare fetch that starts failing after the run already recorded steps:
    // every later pass stops early. That is a failing run, not a changed one.
    let failing = false;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        if (failing) throw new Error("upstream 503");
        await step.do("a", () => 1);
        await step.do("b", () => 2);
        await wait.for("1h");
        return "done";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    expect((await h.pass()).type).toBe("suspended");
    failing = true;
    h.advance("1h");
    const outcomes: ReplayOutcome[] = [];
    let outcome = await h.pass();
    outcomes.push(outcome);
    while (outcome.type === "suspended") {
      h.advance("1h");
      outcome = await h.pass();
      outcomes.push(outcome);
    }
    expect(outcome.type).toBe("failed");
    expect(outcomes.every((o) => o.drift === undefined)).toBe(true);
  });

  it("a body retry that succeeds without reaching the compensation the failed attempt ran", async () => {
    let failing = false;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => "a");
        await wait.for("1h");
        try {
          if (failing) throw new Error("upstream 503");
          await step.do("b", () => "b");
          await wait.for("1h");
        } catch (err) {
          await step.do("compensate", () => "undone");
          throw err;
        }
        return "done";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    await h.pass(); // a, first sleep
    h.advance("1h");
    await h.pass(); // b, second sleep
    failing = true;
    h.advance("1h");
    const threw = await h.pass();
    expect(threw).toMatchObject({ type: "suspended", reason: "run-retry" });
    expect(h.store.all().map((e) => e.id)).toContain("compensate");
    failing = false;
    h.advance("1m");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect([threw, outcome].flatMap((o) => o.drift ?? [])).toEqual([]);
  });

  it("a body that branches on ctx.run.attempt on its retry", async () => {
    let failing = true;
    const h = createHarness(
      async (_p: null, { step, wait, run }: TaskContext) => {
        if (run.attempt > 1) await step.do("cleanup", () => "cleaned");
        await step.do("a", () => "a");
        if (failing) {
          failing = false;
          throw new Error("transient");
        }
        await step.do("b", () => "b");
        await wait.for("1h");
        return "done";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    const outcomes: ReplayOutcome[] = [await h.pass()]; // a, then throws
    expect(outcomes[0]).toMatchObject({ type: "suspended", reason: "run-retry" });
    h.advance("1m");
    outcomes.push(await h.pass()); // cleanup, a moves to position 1, b, sleep
    h.advance("1h");
    outcomes.push(await h.pass());
    expect(outcomes[2]?.type).toBe("completed");
    expect(outcomes.flatMap((o) => o.drift ?? [])).toEqual([]);
  });

  it("a transient failure with compensation, through its last attempt", async () => {
    let failing = false;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => "a");
        await wait.for("1h");
        try {
          if (failing) throw new Error("upstream 503");
          await step.do("b", () => "b");
          await wait.for("1h");
        } catch (err) {
          await step.do("compensate", () => "undone");
          throw err;
        }
        return "done";
      },
      { payload: null, retry: { maxAttempts: 2, minDelay: "1s" } }
    );
    await h.pass();
    h.advance("1h");
    await h.pass(); // b, second sleep
    failing = true;
    h.advance("1h");
    const outcomes: ReplayOutcome[] = [await h.pass()]; // compensate, throws, retries
    h.advance("1m");
    outcomes.push(await h.pass()); // throws again, fails
    expect(outcomes.map((o) => o.type)).toEqual(["suspended", "failed"]);
    expect(outcomes.flatMap((o) => o.drift ?? [])).toEqual([]);
  });

  it("a timed-out waitpoint caught by a compensating step", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        try {
          await wait.forToken({ id: "approve", timeout: "1h" });
          return "approved";
        } catch {
          await step.do("expire", () => "expired");
          return "expired";
        }
      },
      { payload: null }
    );
    const outcome = await h.settle();
    expect(h.output(outcome)).toBe("expired");
    expect(h.warnings.filter((w) => w.includes("drift"))).toEqual([]);
  });

  it("two waitpoints awaited together, completed in either order", async () => {
    const h = createHarness(
      async (_p: null, { wait }: TaskContext) => {
        const [a, b] = await Promise.all([
          wait.forToken<number>({ id: "x" }),
          wait.forToken<number>({ id: "y" }),
        ]);
        return a + b;
      },
      { payload: null }
    );
    expect((await h.pass()).type).toBe("suspended"); // parks on x; y is never reached
    expect(h.completeToken("x", 1)).toBe(true);
    const second = await h.pass(); // x resolves, y is new
    expect(second.type).toBe("suspended");
    expect(second.drift).toBeUndefined();
    expect(h.completeToken("y", 2)).toBe(true);
    const done = await h.pass();
    expect(h.output(done)).toBe(3);
    expect(done.drift).toBeUndefined();
  });

  it("a step raced against a sleep, whose result the suspension discards", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await Promise.all([step.do("x", async () => 1), wait.for("1h")]);
        await step.do("after", () => 2);
        return "done";
      },
      { payload: null }
    );
    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.warnings.filter((w) => w.includes("drift"))).toEqual([]);
  });

  it("a child run's tokens, under both store semantics", async () => {
    for (const store of [new MemoryMemoStore(), new StickySeqStore()]) {
      const d = driver(store, async (_p, ctx) => {
        const child = await ctx.triggerAndWait("leaf", { n: 1 });
        await ctx.step.do("after", () => child.ok);
        await ctx.wait.for("1m");
        return "done";
      });
      expect((await d.pass()).type).toBe("suspended"); // parked on the child
      expect(d.complete(`$child:${d.spawned[0]}`, { ok: true, output: 2 })).toBe(true);
      expect((await d.pass()).type).toBe("suspended"); // "after", then the sleep
      d.advance(60_000);
      expect((await d.pass()).type).toBe("completed");
      expect(d.drift()).toEqual([]);
    }
  });

  it("a batch the run waits on, and one it fires and forgets", async () => {
    for (const store of [new MemoryMemoStore(), new StickySeqStore()]) {
      const d = driver(store, async (_p, ctx) => {
        await ctx.batchTrigger([{ taskId: "leaf", payload: 1 }]);
        const result = await ctx.batchTriggerAndWait([
          { taskId: "leaf", payload: 1 },
          { taskId: "leaf", payload: 2 },
        ]);
        await result.outcomes({ limit: 10 });
        await ctx.step.do("after", () => result.total);
        await ctx.wait.for("1m");
        return "done";
      });
      expect((await d.pass()).type).toBe("suspended");
      expect(d.batches).toHaveLength(2);
      const waited = d.batches[1]!;
      expect(d.complete(`$batch:${waited}`, { total: 2, succeeded: 2, failed: 0, canceled: 0 })).toBe(true);
      expect((await d.pass()).type).toBe("suspended");
      d.advance(60_000);
      expect((await d.pass()).type).toBe("completed");
      expect(d.drift()).toEqual([]);
    }
  });

  it("a pass a host detaches before a step", async () => {
    const store = new MemoryMemoStore();
    let detach = false;
    const d = driver(
      store,
      async (_p, ctx) => {
        await ctx.step.do("a", () => 1);
        await ctx.wait.for("1m");
        await ctx.step.do("b", () => 2);
        return "done";
      },
      { beforeStep: () => (detach ? "detach" : "run") }
    );
    await d.pass();
    d.advance(60_000);
    detach = true;
    const detached = await d.pass();
    expect(detached.type).toBe("suspended");
    detach = false;
    expect((await d.pass()).type).toBe("completed");
    expect(d.drift()).toEqual([]);
  });
});

describe("drift across body attempts", () => {
  it("is reported for a removal within one attempt", async () => {
    let failing = true;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        if (failing) {
          failing = false;
          throw new Error("transient");
        }
        await step.do("x", () => "x");
        await wait.for("1h");
        return "v1";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    expect((await h.pass()).type).toBe("suspended"); // throws, retries
    h.advance("1m");
    expect((await h.pass()).type).toBe("suspended"); // attempt 2 records x and the sleep
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await wait.for("1h");
      await step.do("y", () => "y");
      return "v2";
    });
    h.advance("1h");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(finding(outcome, "missing")?.stepIds).toEqual(["x"]);
  });

  it("is not reported for a removal only an earlier attempt's entries could reveal", async () => {
    // The accepted blind spot: entries an earlier body attempt recorded are
    // never judged, because a retry may take another path on purpose. A step
    // a deploy removed that only the first attempt reached goes unreported.
    let failing = false;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => "a");
        await wait.for("1h");
        if (failing) throw new Error("transient");
        return "v1";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    await h.pass(); // a, sleep
    failing = true;
    h.advance("1h");
    expect((await h.pass())).toMatchObject({ type: "suspended", reason: "run-retry" });
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await wait.for("1h");
      await step.do("c", () => "c");
      return "v2";
    });
    h.advance("1m");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("v2");
    expect(outcome.drift).toBeUndefined();
  });

  it("records the body attempt on every entry", async () => {
    let failing = true;
    const h = createHarness(
      async (_p: null, { step }: TaskContext) => {
        await step.do("first", () => 1);
        if (failing) {
          failing = false;
          throw new Error("transient");
        }
        await step.do("second", () => 2);
        return "done";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );
    await h.settle();
    const byId = Object.fromEntries(h.store.all().map((e) => [e.id, e.bodyAttempt]));
    expect(byId).toEqual({ first: 0, second: 1 });
  });

  it("is not reported on a pass that fails for good, even after new work", async () => {
    // A pass that ended because the body threw is never judged for skipped
    // entries. A removed waitpoint the run dies on goes unreported.
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("prepare", () => "ready");
        await wait.forToken({ id: "approval" });
        return "v1";
      },
      { payload: null, retry: { maxAttempts: 1 } }
    );
    expect((await h.pass()).type).toBe("suspended");
    h.setRun(async (_p: null, { step }: TaskContext) => {
      await step.do("prepare", () => "ready");
      await step.do("charge", () => "charged");
      throw new Error("boom");
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(outcome.drift).toBeUndefined();
  });
});

describe("drift that is not a deploy", () => {
  it("is reported for a step whose id changes every pass, with the same code", async () => {
    // Not a deploy, but the same hazard: the step re-runs on every pass. The
    // run's version history is what tells this case apart from a deploy.
    let n = 0;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do(`fetch-${n++}`, () => 1);
        await wait.for("1h");
        return "done";
      },
      { payload: null }
    );
    await h.pass();
    h.advance("1h");
    const outcome = await h.pass();
    expect(finding(outcome, "missing")?.stepIds).toEqual(["fetch-0"]);
  });
});

describe("app passes", () => {
  it("carries drift in the outcome frame", async () => {
    const { runPass } = await import("../src/index");
    const memo: MemoEntry[] = [
      {
        key: `${hashStepId("gone")}#0`,
        id: "gone",
        kind: "step",
        seq: 0,
        status: "completed",
        attempts: 1,
        result: superjson.stringify(1),
        createdAt: 1,
      },
    ];
    const running = runPass({
      begin: {
        version: 1,
        runId: "run_app",
        pass: 2,
        attempt: 1,
        ticket: "t",
        taskId: "app-task",
        payload: superjson.stringify(null),
        memo,
        runAttempts: 0,
        runInfo: { id: "run_app", taskId: "app-task", queue: "q", createdAt: 0, tags: [], env: "test" },
        initialMetadata: {},
        now: Date.now(),
      },
      run: async (_p, ctx) => {
        await ctx.step.do("new", () => 2);
        return "v2";
      },
      env: {},
      hello: { deploymentId: "dpl_2" },
      warn: () => {},
    });
    const text = await new Response(running.body).text();
    const frames = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { t: string; deploymentId?: string; outcome?: ReplayOutcome });
    expect(frames[0]).toMatchObject({ t: "hello", deploymentId: "dpl_2" });
    const last = frames[frames.length - 1]!;
    expect(last.t).toBe("outcome");
    expect(last.outcome?.drift).toEqual([{ kind: "missing", stepIds: ["gone"], count: 1 }]);
  });

  for (const deploymentId of ["dpl_2", ""]) {
    it(`notes the app's deployment on the calls it records only when it has one (${JSON.stringify(deploymentId)})`, async () => {
      // An empty deployment id is no version, as the engine reads the hello
      // frame (see `appCodeVersion`): a call is not stamped with it.
      const { runPass } = await import("../src/index");
      const running = runPass({
        begin: {
          version: 1,
          runId: "run_app_v",
          pass: 1,
          attempt: 1,
          ticket: "t",
          taskId: "app-task",
          payload: superjson.stringify(null),
          memo: [],
          runAttempts: 0,
          runInfo: { id: "run_app_v", taskId: "app-task", queue: "q", createdAt: 0, tags: [], env: "test" },
          initialMetadata: {},
          now: Date.now(),
        },
        run: async (_p, ctx) => {
          await ctx.recordTrigger!("leaf", { payload: superjson.stringify("x") }, async () => ({
            runId: "run_leaf" as RunId,
            deduplicated: false,
          }));
          return "done";
        },
        env: {},
        hello: { deploymentId },
        warn: () => {},
      });
      const text = await new Response(running.body).text();
      const frames = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { t: string; entry?: MemoEntry });
      const recorded = frames.find((f) => f.t === "step" && f.entry?.id === "$trigger:leaf")?.entry;
      expect(recorded).toBeDefined();
      const note = superjson.parse(recorded!.result!) as { v?: string };
      if (deploymentId === "") expect("v" in note).toBe(false);
      else expect(note.v).toBe("dpl_2");
    });
  }
});

/** Every ordering of `items`. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])
  );
}

const macrotask = () => new Promise<void>((r) => setTimeout(r, 0));
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Drive a body with concurrent waits to completion, completing its tokens in
 * the priority `order` gives: whenever a token can complete, the first one in
 * `order` that exists completes. A pass `resident(n)` says is resident holds
 * its token waits open the way an app host does, and completes up to
 * `perPass` of them inside the pass before ending it, and lets its sleeps end
 * on their own; any other pass parks on its first wait, the way a Worker pass
 * does, and its sleeps elapse before the next one. The store has SQLite's
 * semantics.
 */
async function driveConcurrent(
  body: Body,
  order: string[],
  resident: (pass: number) => boolean,
  perPass = Infinity
) {
  const store = new StickySeqStore();
  let clock = 1_000_000;
  const outcomes: ReplayOutcome[] = [];
  const batches: BatchId[] = [];
  const todo = [...order];
  // "batch" names the token of the first batch the body waits on.
  const tokenOf = (id: string) => (id === "batch" ? `$batch:${batches[0]}` : id);
  const completeFirst = (accept: (tokenId: string) => boolean): string | undefined => {
    for (const id of todo) {
      const tokenId = tokenOf(id);
      if (!accept(tokenId)) continue;
      if (!completeToken(store, tokenId, superjson.stringify(id))) continue;
      todo.splice(todo.indexOf(id), 1);
      return tokenId;
    }
    return undefined;
  };
  for (let n = 1; n <= 60; n++) {
    const held = new Map<string, (r: ResidentWaitResult) => void>();
    let settled = false;
    const running = executeReplay<null, undefined>({
      run: body,
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runInfo: { id: "run_conc", taskId: "conc", queue: "conc", createdAt: 0, tags: [], env: "test" },
      createBatch: async (args) => {
        batches.push(args.batchId);
      },
      readBatchOutcomes: async (): Promise<BatchOutcomePageRaw> => ({ outcomes: [] }),
      // A resident sleep is a short one: it ends on its own a moment later.
      residentWait: resident(n)
        ? (entry) =>
            entry.kind === "token"
              ? new Promise<ResidentWaitResult>((r) => held.set(entry.tokenId!, r))
              : new Promise<ResidentWaitResult>((r) => setTimeout(() => r({ type: "completed" }), 0))
        : undefined,
    }).then((o) => {
      settled = true;
      return o;
    });
    await macrotask();
    for (let done = 0; done < perPass && !settled; done++) {
      const id = completeFirst((candidate) => held.has(candidate));
      if (id === undefined) break;
      held.get(id)!({ type: "completed", result: store.all().find((e) => e.tokenId === id)!.result });
      held.delete(id);
      await macrotask();
    }
    // End the pass. A sleep that ends meanwhile can open a new wait, which
    // is let go too.
    while (!settled) {
      for (const release of held.values()) release({ type: "detach" });
      held.clear();
      await macrotask();
    }
    const outcome = await running;
    outcomes.push(outcome);
    if (outcome.type !== "suspended") return { outcome, outcomes, store };
    completeFirst(() => true);
    if (outcome.resumeAt !== undefined) clock = Math.max(clock, outcome.resumeAt);
  }
  throw new Error(`run never finished; order ${order.join(",")}`);
}

const twoBranches: Body = async (_p, { wait }) => {
  const got: unknown[] = [];
  await Promise.all([
    (async () => {
      got.push(await wait.forToken({ id: "a1" }));
      got.push(await wait.forToken({ id: "a2" }));
    })(),
    (async () => {
      got.push(await wait.forToken({ id: "b1" }));
      got.push(await wait.forToken({ id: "b2" }));
    })(),
  ]);
  return [...got].sort();
};

/** Worker-style passes only, app-style resident passes only, and the two alternating. */
const passStyles: Array<[string, (n: number) => boolean]> = [
  ["parked", () => false],
  ["resident", () => true],
  ["alternating", (n) => n % 2 === 1],
];

describe("concurrent waits on unchanged code report no drift", () => {
  it("two branches of two tokens, under every completion order and pass style", async () => {
    for (const order of permutations(["a1", "a2", "b1", "b2"])) {
      for (const [style, resident] of passStyles) {
        for (const perPass of [1, 2, Infinity]) {
          const { outcome, outcomes } = await driveConcurrent(twoBranches, order, resident, perPass);
          const label = `${style} ${order.join(",")} perPass=${perPass}`;
          expect(outcome.type, label).toBe("completed");
          expect(superjson.parse((outcome as { output: string }).output), label).toEqual([
            "a1",
            "a2",
            "b1",
            "b2",
          ]);
          expect(outcomes.flatMap((o) => o.drift ?? []), label).toEqual([]);
        }
      }
    }
  });

  it("the case the reviewers reproduced: b1 completes first inside a resident pass", async () => {
    // a1 and b1 are recorded together at 0 and 1, b2 at 2 after b1 completes,
    // and a2 at 3. A replay from the top meets them as a1, b1, a2, b2.
    const { outcome, outcomes, store } = await driveConcurrent(
      twoBranches,
      ["b1", "b2", "a1", "a2"],
      (n) => n === 1,
      2
    );
    expect(outcome.type).toBe("completed");
    expect(outcomes.flatMap((o) => o.drift ?? [])).toEqual([]);
    // Everything after the first operation was created while another was open.
    const seqs = Object.fromEntries(store.all().map((e) => [e.id, e.seq]));
    expect(seqs["$token:a1"]).toBe(0);
    expect(seqs["$token:b1"]).toBeGreaterThanOrEqual(UNORDERED_SEQ);
    expect(seqs["$token:b2"]).toBeGreaterThanOrEqual(UNORDERED_SEQ);
  });

  it("a concurrent section followed by sequential steps and a sleep", async () => {
    const body: Body = async (_p, { step, wait }) => {
      await step.do("before", () => 1);
      const [x, y] = await Promise.all([wait.forToken<string>({ id: "x" }), wait.forToken<string>({ id: "y" })]);
      await step.do("after", () => 2);
      await wait.for("1m");
      await step.do("last", () => 3);
      return `${x}${y}`;
    };
    for (const order of permutations(["x", "y"])) {
      for (const [style, resident] of passStyles) {
        const { outcome, outcomes } = await driveConcurrent(body, order, resident, 1);
        expect(outcome.type, `${style} ${order}`).toBe("completed");
        expect(outcomes.flatMap((o) => o.drift ?? []), `${style} ${order}`).toEqual([]);
      }
    }
  });

  it("sleeps mixed with tokens across branches", async () => {
    const body: Body = async (_p, { wait }) => {
      await Promise.all([
        (async () => {
          await wait.forToken({ id: "a1" });
          await wait.for("1h");
          await wait.forToken({ id: "a2" });
        })(),
        (async () => {
          await wait.for("30m");
          await wait.forToken({ id: "b1" });
          await wait.for("10m");
          await wait.forToken({ id: "b2" });
        })(),
      ]);
      return "done";
    };
    for (const order of permutations(["a1", "a2", "b1", "b2"])) {
      for (const [style, resident] of passStyles) {
        const { outcome, outcomes } = await driveConcurrent(body, order, resident, 1);
        expect(outcome.type, `${style} ${order}`).toBe("completed");
        expect(outcomes.flatMap((o) => o.drift ?? []), `${style} ${order}`).toEqual([]);
      }
    }
  });

  it("a branch that reaches the engine only after non-engine awaits, racing a step", async () => {
    // On the pass that runs "fetch" for real, the second branch reaches "x"
    // while "fetch" is still executing; on a replay "fetch" is memoized and
    // "o" gets there first. Neither pass sees the two overlap on the replay,
    // so the entries have to say they were recorded out of order.
    const body: Body = async (_p, { step, wait }) => {
      await Promise.all([
        (async () => {
          await step.do("fetch", async () => {
            for (let i = 0; i < 20; i++) await null;
            return 1;
          });
          await wait.forToken({ id: "o" });
        })(),
        (async () => {
          for (let i = 0; i < 5; i++) await null;
          await wait.forToken({ id: "x" });
        })(),
      ]);
      return "done";
    };
    for (const order of permutations(["o", "x"])) {
      const { outcome, outcomes } = await driveConcurrent(body, order, () => false);
      expect(outcome.type).toBe("completed");
      expect(outcomes.flatMap((o) => o.drift ?? []), order.join(",")).toEqual([]);
    }
  });
});

describe("order drift around concurrent sections", () => {
  it("still reports steps a deploy swapped ahead of a concurrent section", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => 1);
        await step.do("b", () => 2);
        await Promise.all([wait.forToken({ id: "x" }), wait.for("1h")]);
        return "v1";
      },
      { payload: null }
    );
    expect((await h.pass()).type).toBe("suspended");
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await step.do("b", () => 2);
      await step.do("a", () => 1);
      await Promise.all([wait.forToken({ id: "x" }), wait.for("1h")]);
      return "v2";
    });
    const outcome = await h.pass();
    expect(finding(outcome, "reordered")?.stepIds).toEqual(["b", "a"]);
  });

  it("does not judge order inside or after a concurrent section", async () => {
    // A deploy that swaps two steps after a concurrent section is not
    // reported: positions past the first overlap depend on which branch
    // settled first, so they cannot tell a swap from a different race.
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await Promise.all([wait.forToken({ id: "x" }), wait.forToken({ id: "y" })]);
        await step.do("a", () => 1);
        await step.do("b", () => 2);
        await wait.for("1h");
        return "v1";
      },
      { payload: null }
    );
    await h.pass();
    h.completeToken("x", 1);
    await h.pass();
    h.completeToken("y", 2);
    expect((await h.pass()).type).toBe("suspended");
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await Promise.all([wait.forToken({ id: "x" }), wait.forToken({ id: "y" })]);
      await step.do("b", () => 2);
      await step.do("a", () => 1);
      await wait.for("1h");
      return "v2";
    });
    h.advance("1h");
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(finding(outcome, "reordered")).toBeUndefined();
  });
});

describe("missing judged around concurrent branches", () => {
  it("is withheld from a pass that parked while another branch was turned away", async () => {
    // A resident pass recorded b2 while a1 was still open. On a parked pass
    // a2 is new and parks first, and b2's call arrives after the pass ended.
    const { outcomes } = await driveConcurrent(twoBranches, ["b1", "a1", "a2", "b2"], (n) => n === 1, 1);
    expect(outcomes.flatMap((o) => o.drift ?? [])).toEqual([]);
  });

  it("is withheld from a pass that parked while a sibling branch was inside a non-engine await", async () => {
    // The slow step lets the second branch record its sleep on the first
    // pass. On the second pass the step is memoized, so the first branch
    // records t2 and parks while the second is still inside its delay: it
    // makes no engine call this pass, so nothing is turned away and the pass
    // looks sequential.
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await Promise.all([
          (async () => {
            await step.do("s1", async () => {
              await delay(30);
              return 1;
            });
            await wait.forToken({ id: "t1" });
            await wait.forToken({ id: "t2" });
          })(),
          (async () => {
            await delay(5); // a fetch outside a step
            await wait.for("0s");
          })(),
        ]);
        return "done";
      },
      { payload: null }
    );
    expect((await h.pass()).drift).toBeUndefined();
    h.completeToken("t1", 1);
    const parked = await h.pass();
    expect(parked.type).toBe("suspended");
    expect(parked.drift).toBeUndefined();
    await delay(20); // let the abandoned branch finish before the next test
  });

  it("is withheld from a pass that threw while a sibling branch was short of its recorded wait", async () => {
    let flaky = false;
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await Promise.all([
          (async () => {
            await wait.forToken({ id: "a1" });
            await delay(10);
            await wait.forToken({ id: "a2" });
          })(),
          (async () => {
            await wait.forToken({ id: "b1" });
            if (flaky) {
              await step.do("compensate", () => 1);
              throw new Error("transient");
            }
          })(),
        ]);
        return "done";
      },
      { payload: null, retry: { maxAttempts: 1 } }
    );
    // A parked pass records one new wait: a1, then b1, then a2.
    await h.pass();
    h.completeToken("a1", 1);
    await h.pass();
    h.completeToken("b1", 1);
    const third = await h.pass();
    expect(third.type).toBe("suspended");
    expect(h.store.all().map((e) => e.id)).toContain("$token:a2");
    await delay(20);
    // The last pass throws in the second branch while the first is still
    // inside its delay, short of a2.
    flaky = true;
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(outcome.drift).toBeUndefined();
    await delay(20);
  });

  it("reports a step removed ahead of a concurrent section as a reorder when the run dies inside it", async () => {
    // The pass that fails is not judged for skipped entries, but order is
    // judged entry by entry as the pass meets them, so the removal of
    // "audit" still shows: "x" moved up a position.
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("prepare", () => 1);
        await step.do("audit", () => 2);
        await Promise.all([wait.forToken({ id: "x" }), wait.forToken({ id: "y" })]);
        return "v1";
      },
      { payload: null, retry: { maxAttempts: 1 } }
    );
    await h.pass();
    h.completeToken("x", 1);
    await h.pass(); // records y
    h.completeToken("y", 1);
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await step.do("prepare", () => 1);
      await Promise.all([
        wait.forToken({ id: "x" }),
        (async () => {
          await wait.forToken({ id: "y" });
          await step.do("charge", () => 3);
          throw new Error("boom");
        })(),
      ]);
      return "v2";
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("failed");
    expect(finding(outcome, "missing")).toBeUndefined();
    expect(finding(outcome, "reordered")?.stepIds).toEqual(["$token:x"]);
  });

  it("is still judged when the run completes", async () => {
    const h = createHarness(
      async (_p: null, { wait }: TaskContext) => {
        await Promise.all([wait.forToken({ id: "x" }), wait.forToken({ id: "y" })]);
        return "v1";
      },
      { payload: null }
    );
    await h.pass();
    h.completeToken("x", 1);
    await h.pass(); // records y
    h.setRun(async (_p: null, { wait }: TaskContext) => {
      await Promise.all([wait.forToken({ id: "x" })]);
      return "v2";
    });
    const outcome = await h.pass();
    expect(outcome.type).toBe("completed");
    expect(finding(outcome, "missing")?.stepIds).toEqual(["$token:y"]);
  });
});

describe("a batch or child wait a deploy removed", () => {
  it("reports a batch the run waited on that now fires and forgets", async () => {
    for (const store of [new MemoryMemoStore(), new StickySeqStore()]) {
      const d = driver(store, async (_p, ctx) => {
        await ctx.batchTriggerAndWait([{ taskId: "leaf", payload: 1 }]);
        await ctx.step.do("after", () => 1);
        return "v1";
      });
      expect((await d.pass()).type).toBe("suspended");
      d.setRun(async (_p, ctx) => {
        await ctx.batchTrigger([{ taskId: "leaf", payload: 1 }]);
        await ctx.step.do("after", () => 1);
        return "v2";
      });
      const outcome = await d.pass();
      expect(outcome.type).toBe("completed");
      expect(outcome.drift).toEqual([
        { kind: "missing", stepIds: [`$token:$batch:${d.batches[0]}`], count: 1 },
      ]);
    }
  });

  it("reports a child the run waited on whose call is now a fire-and-forget batch", async () => {
    const store = new StickySeqStore();
    const d = driver(store, async (_p, ctx) => {
      await ctx.triggerAndWait("leaf", 1);
      await ctx.wait.for("1m");
      return "v1";
    });
    expect((await d.pass()).type).toBe("suspended");
    d.setRun(async (_p, ctx) => {
      await ctx.batchTrigger([{ taskId: "leaf", payload: 1 }]);
      await ctx.wait.for("1m");
      return "v2";
    });
    const outcome = await d.pass();
    expect(outcome.type).toBe("suspended");
    // A batch is a different call from the child it replaced, so it starts a
    // batch of its own and the spawn that started the child is what this pass
    // moved on without. The child's token goes with its spawn.
    expect(finding(outcome, "missing")?.stepIds).toEqual(["$spawn"]);
    expect(d.batches).toHaveLength(1);
  });

  it("says nothing on unchanged code that waits on a batch alongside a token", async () => {
    const body: Body = async (_p, ctx) => {
      const [batch] = await Promise.all([
        ctx.batchTriggerAndWait([{ taskId: "leaf", payload: 1 }]),
        ctx.wait.forToken({ id: "t" }),
      ]);
      await ctx.step.do("after", () => batch.total);
      return "done";
    };
    for (const order of permutations(["batch", "t"])) {
      for (const [style, resident] of passStyles) {
        const { outcome, outcomes } = await driveConcurrent(body, order, resident, 1);
        expect(outcome.type, `${style} ${order}`).toBe("completed");
        expect(outcomes.flatMap((o) => o.drift ?? []), `${style} ${order}`).toEqual([]);
      }
    }
  });
});

describe("a derived child id", () => {
  it("asks for the same ids on every pass that reaches an unrecorded spawn", async () => {
    // What the derivation is for: a pass whose spawn left no entry behind
    // spawns again with the ids the first pass used. Two children in one
    // spawn get two ids.
    const pairs: RunId[][] = [];
    for (let i = 0; i < 2; i++) {
      const store = new MemoryMemoStore();
      const d = driver(store, async (_p, ctx) => {
        await ctx.triggerAndWait("leaf", 1);
        await ctx.triggerAndWait("leaf", 2);
        return "done";
      });
      expect((await d.pass()).type).toBe("suspended");
      d.complete(`$child:${d.spawned[0]}`, { ok: true, output: 1 });
      expect((await d.pass()).type).toBe("suspended");
      pairs.push([...d.spawned]);
    }
    expect(pairs[0]).toEqual(pairs[1]);
    expect(new Set(pairs[0]).size).toBe(2);
  });
});
