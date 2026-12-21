/**
 * `once` steps in the executor alone, over a memory store: what happens to
 * an attempt when something fails around its callback. A failure after the
 * callback returned (encoding, spilling or storing its result) is not the
 * callback throwing: retrying it would run the callback a second time. A
 * failure to commit the start, before the callback ran, spends no attempt.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  executeReplay,
  MemoryMemoStore,
  StepError,
  StepOutcomeUnknown,
  type MemoEntry,
  type ReplayOptions,
  type ReplayOutcome,
  type TaskContext,
} from "../src/index";

/** Run passes until the run settles, moving the clock to each resume time. */
async function settle(opts: Omit<ReplayOptions<null, undefined>, "payload" | "now" | "runAttempts" | "env">) {
  let clock = 1_000_000;
  let runAttempts = 0;
  let outcome: ReplayOutcome | undefined;
  for (let passes = 0; passes < 10; passes++) {
    outcome = await executeReplay<null, undefined>({
      ...opts,
      payload: superjson.stringify(null),
      now: () => clock,
      runAttempts,
      env: undefined,
      warn: () => {},
    });
    runAttempts = outcome.runAttempts;
    if (outcome.type !== "suspended") return outcome;
    clock = Math.max(clock, outcome.resumeAt ?? clock);
  }
  throw new Error(`the run did not settle: ${JSON.stringify(outcome)}`);
}

/** A task with one `once` step that returns `value`, reporting how it ended. */
function charging(value: unknown, retry = { maxAttempts: 3 }) {
  const calls = { n: 0 };
  const run = async (_p: null, { step }: TaskContext) => {
    try {
      return await step.do("charge", { once: true, retry }, async () => {
        calls.n += 1;
        return value;
      });
    } catch (err) {
      // Tested first: a handler that compensates for a failed step must not
      // see a step that may have succeeded.
      if (err instanceof StepError) return `failed:${err.attempts}`;
      if (err instanceof StepOutcomeUnknown) return `unknown:${err.attempt}`;
      throw err;
    }
  };
  return { calls, run };
}

const output = (o: ReplayOutcome) => (o.type === "completed" ? superjson.parse(o.output) : o);

describe("a once step whose callback returned", () => {
  it("is not run again when spilling its result fails", async () => {
    const { calls, run } = charging("x".repeat(100));
    let spills = 0;
    const outcome = await settle({
      run,
      store: new MemoryMemoStore(),
      spillThreshold: 10,
      spillValue: async () => {
        spills += 1;
        if (spills === 1) throw new Error("the bucket is unreachable");
        return "ref";
      },
    });
    expect(calls.n).toBe(1);
    expect(output(outcome)).toBe("unknown:1");
  });

  it("is not run again when storing its result fails", async () => {
    const { calls, run } = charging("ok");
    const store = new MemoryMemoStore();
    let failed = false;
    const put = store.put.bind(store);
    store.put = (entry: MemoEntry) => {
      if (entry.status === "completed" && !failed) {
        failed = true;
        throw new Error("storage is unavailable");
      }
      put(entry);
    };
    const outcome = await settle({ run, store });
    expect(calls.n).toBe(1);
    expect(output(outcome)).toBe("unknown:1");
  });
});

describe("a once step whose start could not be committed", () => {
  /**
   * As in an app pass: the start reaches the engine only by `commitStart`,
   * never as a write to the pass's own store (see `FrameMemoStore`).
   */
  function appLike() {
    const engine = new MemoryMemoStore();
    const store = {
      all: () => engine.all(),
      put: (entry: MemoEntry) => {
        if (entry.status === "pending" && entry.startedAt !== undefined) return;
        engine.put(entry);
      },
    };
    return { engine, store };
  }

  it("spends no attempt, and the next pass runs the callback", async () => {
    const { calls, run } = charging("ok", { maxAttempts: 1 });
    const { engine, store } = appLike();
    let commits = 0;
    const outcome = await settle({
      run,
      store,
      commitStart: async (entry) => {
        commits += 1;
        if (commits === 1) throw new Error("engine call /starts failed (503): unavailable");
        engine.put(entry);
      },
    });
    expect(output(outcome)).toBe("ok");
    expect(calls.n).toBe(1);
    expect(engine.all().map((e) => [e.status, e.attempts, e.startedAt])).toEqual([["completed", 1, undefined]]);
  });
});
