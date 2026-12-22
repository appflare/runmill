/** Test worker that exports a task registry and engine class for Miniflare. */
import { defineRunmill } from "../../src/do/index";
import superjson from "superjson";
import { metered, meterMark } from "../meter";
import { depthLimited } from "./depth";
import {
  AbortRunError,
  FRAME_CONTENT_TYPE,
  HEADERS,
  queueDOName,
  runDOName,
  runPass,
  verifySignature,
  type BatchOutcomePageRaw,
  type PassBegin,
  type WaitPollResult,
  type AlertChannel,
  type AlertDelivery,
  type BatchRunResult,
  type RunId,
  type TaskRegistry,
  type TaskContext,
  type MemoEntry,
  StepOutcomeUnknown,
} from "../../src/index";

/**
 * Walk every page of a settled batch's outcomes and report them the way the
 * old array return did, so fixtures can assert on member order. Real callers
 * page as far as they need; a fixture wants the lot.
 */
export async function batchOutputs(result: BatchRunResult): Promise<unknown[]> {
  const outputs: unknown[] = [];
  let cursor: number | undefined;
  for (;;) {
    const page = await result.outcomes({ cursor, limit: 50 });
    for (const outcome of page.outcomes) {
      outputs.push(outcome.ok ? outcome.output : `err:${outcome.error.name}`);
    }
    if (page.cursor === undefined) return outputs;
    cursor = page.cursor;
  }
}

// Module state lets fixtures simulate flaky externals and observe execution
// across replay passes (singleWorker keeps one isolate per test run).
export const counters: Record<string, number> = {};
export const events: Array<{ tag: string; at: number; kind: "start" | "end" }> = [];
export const laneEvents: Array<{ tag: string; at: number; kind: "start" | "end" }> = [];
export const shardEvents: Array<{ tag: string; at: number; kind: "start" | "end" }> = [];
const bump = (k: string) => (counters[k] = (counters[k] ?? 0) + 1);

/**
 * Control for the "gate-hold" task below. `holdPass` names the pass number (per
 * run id) whose body stops at `release`; `reached` fires when that pass gets
 * there, so a test can act while the pass is parked inside the task body.
 */
export const passHold: {
  holdPass: number;
  passes: Map<string, number>;
  release: Promise<void> | undefined;
  reached: (() => void) | undefined;
} = { holdPass: 0, passes: new Map(), release: undefined, reached: undefined };

/**
 * Points in the `reset-points` body where a test can stop a pass, by the
 * `key` in its payload: `reached` fires when the pass gets there, and the
 * pass then never goes on, so the test can reset the object at that point.
 * Each hold is taken once. `bodies` counts the runs of each step body.
 */
export const resetHold: {
  holds: Map<string, { at: string; reached: () => void }>;
  bodies: Map<string, number>;
} = { holds: new Map(), bodies: new Map() };

const holdAt = async (key: string, point: string): Promise<void> => {
  const hold = resetHold.holds.get(key);
  if (hold?.at !== point) return;
  resetHold.holds.delete(key);
  hold.reached();
  await new Promise<never>(() => {});
};

const countBody = (key: string, step: string) => {
  const k = `${key}:${step}`;
  resetHold.bodies.set(k, (resetHold.bodies.get(k) ?? 0) + 1);
};

/**
 * Latch for `hold-slot`. A cancel aimed at a backlog needs a run that is
 * genuinely occupying a narrow queue, and a task that parks on a waitpoint
 * cannot provide one: parking releases the slot, which is the opposite of what
 * the test needs. This task holds the slot until the test lets go.
 */
export const slotHold: { release: (() => void) | undefined } = { release: undefined };

/**
 * Which shape of `drift-shape` (and `app-shape`) is "deployed" for a run, by
 * the `key` in its payload. Flipping a key between passes is a deploy that
 * changed the task under an in-flight run. Keyed so tests never share state.
 */
export const deployedShape = new Map<string, "v1" | "v2">();

/**
 * `v1` records "a" and parks; `v2` dropped "a", and after the same sleep does
 * "c", parks again, and does "d". Any test can tell the two apart.
 */
const shapedBody = async (payload: { key: string }, { step, wait }: TaskContext) => {
  if ((deployedShape.get(payload.key) ?? "v1") === "v1") {
    await step.do("a", () => "a");
    await wait.for("1h");
    await step.do("b", () => "b");
    return "v1";
  }
  await wait.for("1h");
  await step.do("c", () => "c");
  await wait.for("1h");
  await step.do("d", () => "d");
  return "v2";
};

/**
 * Keys whose upstream is failing for `compensate-*`. The task code does not
 * change; only what it meets at run time does.
 */
export const failingUpstream = new Set<string>();

/**
 * Unchanged code that catches an error outside a step, records a new
 * compensation step, and rethrows. Once "b" and the second sleep are
 * recorded, a pass that meets the error skips them.
 */
const compensatingBody = async (payload: { key: string }, { step, wait }: TaskContext) => {
  await step.do("a", () => "a");
  await wait.for("1h");
  try {
    if (failingUpstream.has(payload.key)) throw new Error("upstream 503");
    await step.do("b", () => "b");
    await wait.for("1h");
  } catch (err) {
    await step.do("compensate", () => "undone");
    throw err;
  }
  return "done";
};

/**
 * `v1` records "a", "b" and "c", and "c" needs three tries, so the run sits in
 * "c"'s retry backoff for two passes. `v2` dropped "a". The first pass on
 * `v2` retries "c" without getting past it, so it can only see the reorder;
 * the pass after it is the first to see "a" is gone.
 */
/**
 * Read something outside a step, then wait on a child; `v2` adds a field to
 * the child's payload. Then sleep, so a test can deploy before the next pass
 * reaches the call again.
 */
const outsideBody = async (payload: { key: string }, ctx: TaskContext) => {
  await new Promise((r) => setTimeout(r, 1));
  const v2 = (deployedShape.get(payload.key) ?? "v1") === "v2";
  const child = await ctx.triggerAndWait("count-only", { tag: payload.key, ...(v2 ? { channel: "email" } : {}) });
  await ctx.wait.for("1h");
  return child.ok ? "done" : "child failed";
};

const lateBody = async (payload: { key: string }, { step }: TaskContext) => {
  if ((deployedShape.get(payload.key) ?? "v1") === "v1") await step.do("a", () => "a");
  await step.do("b", () => "b");
  await step.do("c", { retry: { maxAttempts: 5, minDelay: "1s", backoff: "fixed" } }, ({ attempt }) => {
    if (attempt < 3) throw new Error(`c attempt ${attempt}`);
    return "c";
  });
  return "done";
};

/**
 * Which of three shapes `drift-overlap` runs, by payload key. Shape 2 drops
 * "a" and "b"; shape 3 brings "b" back, so it skips a subset of what shape 2
 * skipped.
 */
export const overlapShape = new Map<string, 1 | 2 | 3>();

const overlapBody = async (payload: { key: string }, { step, wait }: TaskContext) => {
  const shape = overlapShape.get(payload.key) ?? 1;
  if (shape === 1) {
    await step.do("a", () => "a");
    await step.do("b", () => "b");
    await wait.for("1h");
    return "v1";
  }
  if (shape === 3) await step.do("b", () => "b");
  await wait.for("1h");
  await step.do("c", () => "c");
  await wait.for("1h");
  await step.do("d", () => "d");
  return `v${shape}`;
};

export const registry: TaskRegistry = {
  "drift-shape": { id: "drift-shape", run: shapedBody },
  "drift-overlap": { id: "drift-overlap", run: overlapBody },
  "drift-late": { id: "drift-late", run: lateBody },
  "drift-outside": { id: "drift-outside", run: outsideBody },
  "compensate-fail": { id: "compensate-fail", retry: { maxAttempts: 1 }, run: compensatingBody },
  "compensate-retry": {
    id: "compensate-retry",
    retry: { maxAttempts: 2, minDelay: "1s" },
    run: compensatingBody,
  },
  /** One sleep per pass, sixty times: a run with a long version history. */
  "many-passes": {
    id: "many-passes",
    run: async (_p: unknown, { wait }: TaskContext) => {
      for (let i = 0; i < 60; i++) await wait.for("1m");
      return "done";
    },
  },

  simple: {
    id: "simple",
    run: async (payload: { n: number }) => payload.n * 2,
  },

  /** Occupies its queue slot until `slotHold.release` is called. */
  "hold-slot": {
    id: "hold-slot",
    run: async () => {
      bump("hold-slot.runs");
      await new Promise<void>((resolve) => {
        slotHold.release = resolve;
      });
      return "released";
    },
  },

  /**
   * Records that it ran, and nothing else. A run that must never execute is
   * proved by this counter staying where it was.
   */
  "count-only": {
    id: "count-only",
    run: async (payload: { tag: string }) => {
      bump(`count-only.${payload.tag}`);
      return payload.tag;
    },
  },

  drip: {
    id: "drip",
    run: async (_p: null, { step, wait }: TaskContext) => {
      const a = await step.do("a", () => {
        bump("drip.a");
        return "A";
      });
      await wait.for("2 days");
      const b = await step.do("b", () => {
        bump("drip.b");
        return a + "B";
      });
      return b;
    },
  },

  // Sleeps like `drip`, but counts every entry into the body rather than only
  // the memoized steps. A replay pass always re-enters the body from the top,
  // so this counter is how a test tells "the run was woken" from "the run was
  // left alone", which `drip` cannot show: a run woken too early simply parks
  // again and looks identical from the outside.
  "parked-probe": {
    id: "parked-probe",
    run: async (_p: null, { step, wait }: TaskContext) => {
      bump("parked-probe.body");
      await wait.for("2 days");
      return step.do("after", () => "woke");
    },
  },

  // Fails its step once and backs off for a long, exact interval. A run in a
  // step retry backoff parks its queue item while reporting `running`, with its
  // lease already released, which is the shape the lease watchdog cannot see.
  "retry-probe": {
    id: "retry-probe",
    retry: { maxAttempts: 5, minDelay: "30m", backoff: "fixed" },
    run: async (_p: null, { step }: TaskContext) => {
      bump("retry-probe.body");
      return step.do("once", () => {
        if (bump("retry-probe.attempts") < 2) throw new Error("transient outage");
        return "recovered";
      });
    },
  },

  /**
   * Run data of every kind behind a token, for the redacted views: a log
   * line, metadata, a stream and an output, each holding a marker, once
   * `tok-data` completes. Only admins see its data.
   */
  "secret-data": {
    id: "secret-data",
    dataRole: "admin",
    run: async (_p: unknown, { wait, logger, metadata, stream, step }: TaskContext) => {
      await step.do("first", () => "SECRET-step");
      await wait.forToken({ id: "tok-data" });
      logger.info("SECRET-log");
      metadata.set("SECRET-key", "SECRET-meta");
      await stream("SECRET-stream", ["SECRET-chunk"]);
      return "SECRET-output";
    },
  },

  /** A task every signed-in role sees. */
  "open-data": {
    id: "open-data",
    dataRole: "viewer",
    run: async (payload: unknown) => payload,
  },

  approval: {
    id: "approval",
    run: async (_p: null, { wait }: TaskContext) => {
      const decision = await wait.forToken<{ ok: boolean; by: string }>({ id: "tok-1" });
      return decision.ok ? `approved by ${decision.by}` : "rejected";
    },
  },

  flaky: {
    id: "flaky",
    retry: { maxAttempts: 5, minDelay: "1s" },
    run: async (_p: null, { step }: TaskContext) =>
      step.do("unreliable", () => {
        if (bump("flaky.attempts") < 3) throw new Error("transient outage");
        return "recovered";
      }),
  },

  "catch-sleep": {
    id: "catch-sleep",
    run: async (_p: null, { wait }: TaskContext) => {
      try {
        await wait.for("1 day");
      } catch {
        bump("catch-sleep.caught"); // must never happen
      }
      return "woke";
    },
  },

  // Queue fixtures

  /** Hold a queue slot for a fixed amount of wall time. */
  slow: {
    id: "slow",
    run: async (payload: { tag: string }) => {
      events.push({ tag: payload.tag, at: Date.now(), kind: "start" });
      await new Promise((r) => setTimeout(r, 50));
      events.push({ tag: payload.tag, at: Date.now(), kind: "end" });
      return payload.tag;
    },
  },

  /**
   * Hold a slot for a configurable amount of wall time and record its window
   * in a log of its own, so concurrency key tests never race the `events` log.
   */
  lane: {
    id: "lane",
    run: async (payload: { tag: string; ms?: number }) => {
      laneEvents.push({ tag: payload.tag, at: Date.now(), kind: "start" });
      await new Promise((r) => setTimeout(r, payload.ms ?? 50));
      laneEvents.push({ tag: payload.tag, at: Date.now(), kind: "end" });
      return payload.tag;
    },
  },

  /** Hold a slot and record its window in a log of its own, for shard tests. */
  "shard-work": {
    id: "shard-work",
    run: async (payload: { tag: string; ms?: number }) => {
      shardEvents.push({ tag: payload.tag, at: Date.now(), kind: "start" });
      await new Promise((r) => setTimeout(r, payload.ms ?? 50));
      shardEvents.push({ tag: payload.tag, at: Date.now(), kind: "end" });
      return payload.tag;
    },
  },

  /** Child of `shard-parent`, dispatched through a sharded queue. */
  "shard-child": {
    id: "shard-child",
    queue: "sharded-kids",
    run: async (payload: { row: number }) => payload.row * 2,
  },

  /** Spawn a batch of children onto a sharded queue and collect their output. */
  "shard-parent": {
    id: "shard-parent",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.rows.map((row) => ({ taskId: "shard-child", payload: { row } }))
      );
      return batchOutputs(result);
    },
  },

  /** Report the concurrency key the run dispatched under. */
  "lane-info": {
    id: "lane-info",
    run: async (_p: null, ctx: TaskContext) => ctx.run.concurrencyKey ?? "none",
  },

  /** Park on a token derived from the run id. */
  gate: {
    id: "gate",
    run: async (payload: { token: string }, { wait }: TaskContext) => {
      await wait.forToken({ id: payload.token });
      return `gated:${payload.token}`;
    },
  },

  /** Park on a token from the payload and return the value it completed with. */
  "gate-echo": {
    id: "gate-echo",
    run: async (payload: { token: string }, { wait }: TaskContext) => {
      const decision = await wait.forToken<{ note: string }>({ id: payload.token });
      return { token: payload.token, decision };
    },
  },

  /** Run `n` steps, then wait on the token `token`. */
  "steps-then-gate": {
    id: "steps-then-gate",
    run: async (payload: { n: number; token: string }, { step, wait }: TaskContext) => {
      for (let i = 0; i < payload.n; i++) await step.do(`s${i}`, async () => i);
      return wait.forToken<{ note: string }>({ id: payload.token });
    },
  },

  /** Wait on the same token id twice and return both results, in order. */
  "gate-twice": {
    id: "gate-twice",
    run: async (payload: { token: string }, { wait }: TaskContext) => {
      const first = await wait.forToken<{ note: string }>({ id: payload.token });
      const second = await wait.forToken<{ note: string }>({ id: payload.token });
      return [first, second];
    },
  },

  /** Park on a token that gives up after a timeout instead of waiting forever. */
  "gate-timeout": {
    id: "gate-timeout",
    run: async (payload: { token: string; timeout: string }, { wait }: TaskContext) => {
      try {
        await wait.forToken({ id: payload.token, timeout: payload.timeout });
        return "completed";
      } catch {
        return "timed-out";
      }
    },
  },

  /**
   * Park on a token, with one chosen replay pass held inside the body first.
   * Holding a pass lets a test overlap two passes of the same run on purpose:
   * the held pass keeps the memo snapshot it took when it started, which is
   * what a pass whose cross-object calls are slow has in production.
   */
  "gate-hold": {
    id: "gate-hold",
    run: async (payload: { token: string }, { wait, run }: TaskContext) => {
      const seen = (passHold.passes.get(run.id) ?? 0) + 1;
      passHold.passes.set(run.id, seen);
      if (seen === passHold.holdPass) {
        passHold.reached?.();
        await passHold.release;
      }
      await wait.forToken({ id: payload.token });
      return `held:${payload.token}`;
    },
  },

  /** Write logs and metadata for snapshot tests. */
  observant: {
    id: "observant",
    run: async (_p: null, { step, logger, metadata }: TaskContext) => {
      logger.info("starting", { n: 1 });
      metadata.set("progress", 0.5);
      await step.do("work", () => 1);
      metadata.append("events", "worked");
      metadata.append("events", "again");
      logger.warn("done");
      return "ok";
    },
  },

  /** Log lines and stream chunks past the capped test class's limits. */
  chatty: {
    id: "chatty",
    run: async (payload: { lines: number; chunks: number }, ctx: TaskContext) => {
      for (let i = 0; i < payload.lines; i++) ctx.logger.info(`line ${i}`);
      await ctx.stream(
        "out",
        Array.from({ length: payload.chunks }, (_, i) => `c${i}`)
      );
      return "ok";
    },
  },

  /** Run one step per index, past the capped test class's span limit. */
  "many-steps": {
    id: "many-steps",
    run: async (payload: { steps: number }, { step }: TaskContext) => {
      for (let i = 0; i < payload.steps; i++) await step.do(`s${i}`, () => i);
      return payload.steps;
    },
  },

  /**
   * Fail the body on this run's first attempt only. The counter is keyed by
   * payload, so each run retries once however many runs came before it.
   */
  "retry-once": {
    id: "retry-once",
    retry: { maxAttempts: 3, minDelay: "50ms" },
    run: async (payload: { key: string }) => {
      if (bump(`retry-once.${payload.key}`) < 2) throw new Error("first attempt fails");
      return `ok:${payload.key}`;
    },
  },

  /** Two steps, with places to stop the pass between them (see `resetHold`). */
  "reset-points": {
    id: "reset-points",
    run: async (payload: { key: string }, { step }: TaskContext) => {
      await holdAt(payload.key, "pass open");
      const one = await step.do("one", async () => {
        countBody(payload.key, "one");
        await holdAt(payload.key, "in step one");
        return 1;
      });
      await holdAt(payload.key, "after step one");
      const two = await step.do("two", () => {
        countBody(payload.key, "two");
        return 2;
      });
      return one + two;
    },
  },

  /**
   * A `once` step, with a place to stop inside its callback (`in once step`,
   * on the attempt `holdOn` names, the first by default; see `resetHold`).
   * `failFirst` throws from the first attempt. A `StepOutcomeUnknown` is the
   * output, unless `uncaught` leaves it to fail the run.
   */
  "once-points": {
    id: "once-points",
    run: async (
      payload: { key: string; failFirst?: boolean; holdOn?: number; uncaught?: boolean },
      { step }: TaskContext
    ) => {
      try {
        return await step.do(
          "charge",
          { once: true, retry: { maxAttempts: 3, backoff: "fixed", minDelay: 10 } },
          async ({ attempt }) => {
            countBody(payload.key, "charge");
            if (payload.failFirst && attempt === 1) throw new Error("declined");
            if (attempt === (payload.holdOn ?? 1)) await holdAt(payload.key, "in once step");
            return `charged:${attempt}`;
          }
        );
      } catch (err) {
        if (!payload.uncaught && err instanceof StepOutcomeUnknown) return `unknown:${err.stepId}:${err.attempt}`;
        throw err;
      }
    },
  },

  /** Append metadata after resuming so a live tail sees the append delta. */
  appender: {
    id: "appender",
    run: async (payload: { token: string }, { wait, metadata }: TaskContext) => {
      await wait.forToken({ id: payload.token });
      metadata.append("events", "resumed");
      return "ok";
    },
  },

  /** Stream byte chunks, then return the chunk count. */
  streamer: {
    id: "streamer",
    run: async (payload: { chunks: string[] }, ctx: TaskContext) => {
      const encoder = new TextEncoder();
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of payload.chunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      const count = await ctx.stream("out", source);
      return { count };
    },
  },

  /** Wait on a token before streaming so tests can subscribe first. */
  "stream-after-gate": {
    id: "stream-after-gate",
    run: async (payload: { token: string }, ctx: TaskContext) => {
      await ctx.wait.forToken({ id: payload.token });
      await ctx.stream("live", ["hel", "lo"]);
      return "streamed";
    },
  },

  /**
   * Stream before a flaky step. Replay consumes a new source and overwrites
   * stored chunks at the same indices. A shorter second pass must also trim
   * the first pass's remaining chunks.
   */
  "stream-then-flaky": {
    id: "stream-then-flaky",
    retry: { minDelay: "50ms" },
    run: async (_p: null, ctx: TaskContext) => {
      const pass = bump("stream-then-flaky.pass");
      await ctx.stream("gen", pass === 1 ? ["a", "b", "c"] : ["x", "y"]);
      await ctx.step.do("save", () => {
        if (bump("stream-then-flaky.save") < 2) throw new Error("flaky save");
        return "saved";
      });
      return "done";
    },
  },

  /** Child task used by trigger tests. */
  "import-row": {
    id: "import-row",
    queue: "solo", // Share the parent's single-slot queue.
    run: async (payload: { row: number }) => {
      if (payload.row === 13) throw new AbortRunError("unlucky row");
      bump("import-row.runs");
      return payload.row * 100;
    },
  },

  /** Spawn all gate children before awaiting their results. */
  gather: {
    id: "gather",
    queue: "solo",
    run: async (payload: { tokens: string[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.tokens.map((token) => ({ taskId: "gate", payload: { token } }))
      );
      return batchOutputs(result);
    },
  },

  /** One member of a batch. A negative row fails without retrying. */
  "batch-leaf": {
    id: "batch-leaf",
    queue: "batch-kids",
    run: async (payload: { row: number }) => {
      if (payload.row < 0) throw new AbortRunError("negative row");
      return payload.row * 2;
    },
  },

  /**
   * Batch children and report the id the batch call minted alongside the
   * totals and the member outputs, so a test can follow the id from the parent
   * to the members and check the summary the parent woke with.
   */
  "batch-echo": {
    id: "batch-echo",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.rows.map((row) => ({ taskId: "batch-leaf", payload: { row } }))
      );
      return {
        batchId: result.batchId,
        total: result.total,
        succeeded: result.succeeded,
        failed: result.failed,
        canceled: result.canceled,
        outputs: await batchOutputs(result),
      };
    },
  },

  /**
   * Await a batch, then park on a token. The parent stays alive after it has
   * taken the batch's completion, which is what lets a test see whether the
   * batch was told it was taken, rather than learning it from a parent that
   * already settled.
   */
  "batch-then-gate": {
    id: "batch-then-gate",
    run: async (payload: { rows: number[]; token: string }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.rows.map((row) => ({ taskId: "batch-leaf", payload: { row } }))
      );
      await ctx.wait.forToken({ id: payload.token });
      return { batchId: result.batchId, succeeded: result.succeeded };
    },
  },

  /**
   * Batch children and report only the summary, plus how many replay passes
   * the parent took. The pass count is what the wake-once test reads: it must
   * not grow with the member count.
   */
  "batch-wake": {
    id: "batch-wake",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      ctx.logger.info("pass");
      const result = await ctx.batchTriggerAndWait(
        payload.rows.map((row) => ({ taskId: "batch-leaf", payload: { row } }))
      );
      return {
        batchId: result.batchId,
        total: result.total,
        succeeded: result.succeeded,
        failed: result.failed,
        canceled: result.canceled,
      };
    },
  },

  /** A batch with one member naming a task the registry does not hold. */
  "batch-unknown": {
    id: "batch-unknown",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait([
        ...payload.rows.map((row) => ({ taskId: "batch-leaf", payload: { row } })),
        { taskId: "no-such-task", payload: {} },
      ]);
      const page = await result.outcomes({ limit: 50 });
      return {
        total: result.total,
        succeeded: result.succeeded,
        failed: result.failed,
        errors: page.outcomes.filter((o) => !o.ok).map((o) => (o.ok ? "" : o.error.name)),
      };
    },
  },

  /** Start a batch without waiting for it and report the id straight away. */
  "batch-fire": {
    id: "batch-fire",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      const started = await ctx.batchTrigger(
        payload.rows.map((row) => ({ taskId: "batch-leaf", payload: { row } }))
      );
      return started;
    },
  },

  /** Batch members that park on a token, so a test can cancel the parent. */
  "batch-gate": {
    id: "batch-gate",
    run: async (payload: { tokens: string[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.tokens.map((token) => ({ taskId: "gate", payload: { token } }))
      );
      return { total: result.total, canceled: result.canceled };
    },
  },

  /**
   * A batch of gated children, with one chosen replay pass held before the
   * batch call. The parent parks on `$batch:<id>`, so a held pass reaches its
   * suspension with a batch token its snapshot still calls pending.
   */
  "batch-gate-hold": {
    id: "batch-gate-hold",
    run: async (payload: { tokens: string[] }, ctx: TaskContext) => {
      const seen = (passHold.passes.get(ctx.run.id) ?? 0) + 1;
      passHold.passes.set(ctx.run.id, seen);
      if (seen === passHold.holdPass) {
        passHold.reached?.();
        await passHold.release;
      }
      const result = await ctx.batchTriggerAndWait(
        payload.tokens.map((token) => ({ taskId: "gate", payload: { token } }))
      );
      return { total: result.total, succeeded: result.succeeded };
    },
  },

  /** Await children on the same single-slot queue as their parent. */
  "import-csv": {
    id: "import-csv",
    queue: "solo",
    run: async (payload: { rows: number[] }, ctx: TaskContext) => {
      const results = [];
      for (const row of payload.rows) {
        results.push(await ctx.triggerAndWait("import-row", { row }));
      }
      const ok = results.filter((r) => r.ok).map((r) => (r as { output: number }).output);
      const failed = results.filter((r) => !r.ok).length;
      return { ok, failed };
    },
  },

  /** Bottom of the three-level chain used by parentage tests. */
  "chain-leaf": {
    id: "chain-leaf",
    run: async () => "leaf",
  },

  /** Middle of the chain: a child that awaits a child of its own. */
  "chain-mid": {
    id: "chain-mid",
    run: async (_p: null, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("chain-leaf", null);
      return result.ok ? `mid:${String(result.output)}` : "mid:failed";
    },
  },

  /** Top of the chain, and the root every run under it should report. */
  "chain-top": {
    id: "chain-top",
    run: async (_p: null, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("chain-mid", null);
      return result.ok ? `top:${String(result.output)}` : "top:failed";
    },
  },

  /** Call a Date method on the schedule tick payload. */
  "tick-log": {
    id: "tick-log",
    run: async (payload: { scheduledAt: Date }) => payload.scheduledAt.toISOString(),
  },

  /** Keeps its completed and canceled runs for an hour, its failed ones on the global period. */
  "retain-short": {
    id: "retain-short",
    retention: { completedRuns: "1h" },
    run: async (payload: { fail?: boolean; park?: boolean }, { wait }: TaskContext) => {
      if (payload.park) await wait.for("1h");
      if (payload.fail) throw new AbortRunError("retain-short failed");
      return "ok";
    },
  },

  /** Keeps its failed runs for two hours, its completed ones on the global period. */
  "retain-failed": {
    id: "retain-failed",
    retention: { failedRuns: "2h" },
    run: async () => {
      throw new AbortRunError("retain-failed failed");
    },
  },

  /** Fail immediately to add a row to failed-run listings. */
  boom: {
    id: "boom",
    run: async () => {
      throw new AbortRunError("kaboom");
    },
  },

  /** Report the size of the payload the body actually received. */
  "payload-size": {
    id: "payload-size",
    run: async (payload: { blob: string }) => payload.blob.length,
  },

  /** Fail with an error whose message is not text. */
  "odd-error": {
    id: "odd-error",
    retry: { maxAttempts: 1 },
    run: async () => {
      const err = new Error("odd");
      Object.defineProperty(err, "message", { value: () => "a function" });
      throw err;
    },
  },

  /**
   * Throw an error whose message is 400,000 characters with one outside
   * Latin-1, from the body or (`inStep`) from a step: stored whole, it would
   * be about 800 KB, twice that with its stack.
   */
  "huge-error": {
    id: "huge-error",
    retry: { maxAttempts: 1 },
    run: async (payload: { inStep?: boolean }, { step }: TaskContext) => {
      const fail = () => {
        throw new Error(`${"x".repeat(399_999)}€`);
      };
      if (payload.inStep) await step.do("fails", { retry: { maxAttempts: 1 } }, fail);
      fail();
    },
  },

  /**
   * Throw a value that cannot be read the usual way: an object with no
   * prototype, which `String` refuses, or an Error whose `stack` getter
   * throws. From the body, or from a step when `inStep`.
   */
  "odd-throw": {
    id: "odd-throw",
    retry: { maxAttempts: 1 },
    run: async (payload: { kind: "null-proto" | "stack-getter"; inStep?: boolean }, { step }: TaskContext) => {
      const fail = () => {
        if (payload.kind === "null-proto") {
          const value = Object.create(null) as Record<string, unknown>;
          value.note = "no prototype";
          throw value;
        }
        const err = new Error("a stack that throws");
        Object.defineProperty(err, "stack", {
          get() {
            throw new Error("stack getter");
          },
        });
        throw err;
      };
      if (payload.inStep) await step.do("fails", { retry: { maxAttempts: 1 } }, fail);
      fail();
    },
  },

  /** Return the payload's blob: an output as large as the payload. */
  "echo-blob": {
    id: "echo-blob",
    run: async (payload: { blob: string }) => payload.blob,
  },

  /** Return a value of the requested size. */
  "big-output": {
    id: "big-output",
    run: async (payload: { size: number }) => "y".repeat(payload.size),
  },

  /**
   * Memoize a large step result, sleep, and report the result read back on the
   * next pass.
   */
  "big-step": {
    id: "big-step",
    run: async (payload: { size: number }, { step, wait }: TaskContext) => {
      const blob = await step.do("blob", () => "z".repeat(payload.size));
      await wait.for("1h");
      return { length: blob.length, head: blob.slice(0, 4) };
    },
  },

  /** Record when the queue dispatches this task. */
  record: {
    id: "record",
    run: async (payload: { tag: string }) => {
      events.push({ tag: payload.tag, at: Date.now(), kind: "start" });
      return payload.tag;
    },
  },

  /** Retry one step once, so a trace holds two executions of the same step. */
  "trace-steps": {
    id: "trace-steps",
    retry: { maxAttempts: 3, minDelay: "50ms" },
    run: async (_p: null, { step }: TaskContext) =>
      step.do("unreliable", () => {
        if (bump("trace-steps.attempts") < 2) throw new Error("transient outage");
        return "recovered";
      }),
  },

  /** Park between two steps, so a trace holds one wait span. */
  "trace-wait": {
    id: "trace-wait",
    run: async (_p: null, { step, wait }: TaskContext) => {
      await step.do("prep", () => "ready");
      await wait.for("2 days");
      return step.do("after", () => "done");
    },
  },

  /** Fail the task body twice, outside any step, then succeed. */
  "body-flaky": {
    id: "body-flaky",
    retry: { maxAttempts: 3, minDelay: "50ms" },
    run: async () => {
      const attempt = bump("body-flaky.attempts");
      if (attempt < 3) throw new Error(`body outage ${attempt}`);
      return `recovered on ${attempt}`;
    },
  },

  /**
   * Await one child that counts its own executions, so a test can tell one
   * child from two however the spawn was interrupted.
   */
  "spawn-counted": {
    id: "spawn-counted",
    run: async (payload: { tag: string }, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("count-only", { tag: payload.tag });
      return result.ok ? result.output : `err:${result.error.name}`;
    },
  },

  /**
   * Counts its executions and fails, on a queue of one slot, so a test can
   * tell whether an item left behind for it holds that slot.
   */
  "fail-counted": {
    id: "fail-counted",
    queue: "solo",
    retry: { maxAttempts: 1 },
    run: async (payload: { tag: string }) => {
      bump(`fail-counted.${payload.tag}`);
      throw new Error("child fails");
    },
  },

  /** Await one child that fails. */
  "spawn-failing": {
    id: "spawn-failing",
    run: async (payload: { tag: string }, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("fail-counted", { tag: payload.tag });
      return result.ok ? result.output : `err:${result.error.name}`;
    },
  },

  /** The same, failing the body once outside any step after the child returned. */
  "spawn-then-throw": {
    id: "spawn-then-throw",
    retry: { maxAttempts: 2, minDelay: "50ms" },
    run: async (payload: { tag: string }, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("count-only", { tag: payload.tag });
      if (ctx.run.attempt === 1) throw new Error("body outage");
      return result.ok ? result.output : `err:${result.error.name}`;
    },
  },

  /** A waited batch of counted members, tagged `<tag>-<i>`. */
  "batch-counted": {
    id: "batch-counted",
    run: async (payload: { tag: string; size: number }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        Array.from({ length: payload.size }, (_, i) => ({
          taskId: "count-only",
          payload: { tag: `${payload.tag}-${i}` },
        }))
      );
      return { total: result.total, succeeded: result.succeeded };
    },
  },

  /** Await one child, for the smallest parent-child trace. */
  "parent-one": {
    id: "parent-one",
    run: async (payload: { n: number }, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("simple", { n: payload.n });
      return result.ok ? result.output : `err:${result.error.name}`;
    },
  },

  /**
   * Trigger a child without awaiting it, the way the SDK does from inside a
   * task body: straight to the queue, naming this run as the parent.
   */
  "fire-and-forget": {
    id: "fire-and-forget",
    run: async (payload: { n: number }, ctx: TaskContext<{ RUNMILL: DurableObjectNamespace }>) => {
      const envName = ctx.environment.name;
      const ns = ctx.env.RUNMILL;
      const stub = ns.get(ns.idFromName(queueDOName(envName, "ff-kids"))) as unknown as {
        enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
      };
      const { runId } = await stub.enqueue({
        env: envName,
        queue: "ff-kids",
        taskId: "simple",
        payload: superjson.stringify({ n: payload.n }),
        parentRunId: ctx.run.id,
      });
      return runId;
    },
  },

  /** Exhaust retries so alert tests can count final-failure events. */
  "always-broken": {
    id: "always-broken",
    retry: { maxAttempts: 2, minDelay: "50ms" },
    run: async (_p: null, { step }: TaskContext) =>
      step.do("call", () => {
        bump("always-broken.attempts");
        throw new Error("permanent outage");
      }),
  },
};

export const TestRunmill = defineRunmill(registry, {
  binding: "RUNMILL",
  queues: {
    solo: { concurrency: 1 },
    duo: { concurrency: 2 },
    throttled: { rateLimit: { max: 2, per: 10_000 } },
    "throttled-solo": { concurrency: 1, rateLimit: { max: 10, per: 10_000 } },
    "throttled-one": { rateLimit: { max: 1, per: 10_000 } },
    // Two shards with a total concurrency of 2, so each shard runs one at a time.
    sharded: { concurrency: 2, shards: 2 },
    "sharded-kids": { concurrency: 4, shards: 2 },
    "batch-kids": { concurrency: 4 },
  },
  leaseTimeoutMs: 1_000, // fast zombie recovery under test reloads
});

/**
 * Batch pacing turned down to nothing: three members per append RPC and two
 * per drain tick. A batch of a handful of members then exercises several
 * appends and several alarm ticks, which is what the chunking path needs
 * proving and what thousands of real runs would otherwise cost.
 */
export const TestRunmillBatch = defineRunmill(registry, {
  binding: "RUNMILL_BATCH",
  leaseTimeoutMs: 1_000,
  queues: { "batch-kids": { concurrency: 4 } },
  batch: { appendChunk: 3, createChunk: 2 },
});

/**
 * A fast batch reconcile in a namespace of its own, so a batch can be watched
 * healing on its own alarm rather than on a nudge from the test. The production
 * cadence starts at thirty seconds, which is right for a path that only matters
 * when a member's report was lost and wrong for a suite: waiting it out would
 * cost more than the rest of these tests combined, and advancing a clock to
 * skip it would replace the thing under test (does the batch wake itself?) with
 * a weaker one (does a tick do the right work?).
 *
 * Its own binding, because a cadence this short would have every other batch
 * test polling its members in the background.
 */
export const TestRunmillBatchHeal = defineRunmill(registry, {
  binding: "RUNMILL_BATCH_HEAL",
  leaseTimeoutMs: 1_000,
  queues: { "batch-kids": { concurrency: 4 } },
  batch: { reconcileMs: 150 },
});

/**
 * A fast parent-notify ceiling in a namespace of its own, so the ladder a
 * settled batch climbs at a parent it cannot reach can be watched end to end.
 * Production tops out at ten minutes, which is right for a poll that only runs
 * while a transport is down and impossible to wait out in a suite.
 *
 * Its own binding, because a ceiling this short would have every other batch
 * test's unnotified batches ticking in the background.
 */
export const TestRunmillBatchNotify = defineRunmill(registry, {
  binding: "RUNMILL_BATCH_NOTIFY",
  leaseTimeoutMs: 1_000,
  queues: { "batch-kids": { concurrency: 4 } },
  batch: { notifyCeilMs: 250 },
});

/**
 * Short batch retention in a namespace of its own, so the prune that removes a
 * settled batch's storage can be watched without waiting fourteen days and
 * without deleting the batches every other test is asserting on. Three seconds
 * is long enough to read the live object first and short enough to wait out.
 */
export const TestRunmillBatchPrune = defineRunmill(registry, {
  binding: "RUNMILL_BATCH_PRUNE",
  leaseTimeoutMs: 1_000,
  queues: { "batch-kids": { concurrency: 4 } },
  retention: { completedRuns: "3s", failedRuns: "60d" },
});

/**
 * Bulk action pacing turned down to nothing: one index target scanned per
 * resolve tick and two targets acted on per drain tick. A handful of runs then
 * exercises several resolve ticks and several drain ticks, which is what the
 * paging and the resume cursor need proving.
 */
export const TestRunmillBulk = defineRunmill(registry, {
  binding: "RUNMILL_BULK",
  leaseTimeoutMs: 1_000,
  bulk: { resolveSlice: 1, actChunk: 2 },
});

/**
 * Bulk targets acted on several at a time: twelve a tick, four at once. A test
 * holds the calls in flight and counts them, so the bound is small enough to
 * fill with a handful of targets and the chunk is three rounds of it.
 */
export const TestRunmillBulkWide = defineRunmill(registry, {
  binding: "RUNMILL_BULK_WIDE",
  leaseTimeoutMs: 1_000,
  bulk: { actChunk: 12, actConcurrency: 4 },
});

/**
 * Cancel-before-dispatch, in a namespace of its own.
 *
 * `solo` runs one at a time, so a run holding the slot leaves everything behind
 * it pending with no run object at all, which is exactly the shape a bulk
 * cancel used to skip. `actChunk` is two so the cancel drains over several
 * ticks rather than one. Cancel records keep the default window here: a
 * canceled run waiting in line must find its record when it is dispatched.
 */
export const TestRunmillCancel = defineRunmill(registry, {
  binding: "RUNMILL_CANCEL",
  leaseTimeoutMs: 1_000,
  queues: { solo: { concurrency: 1 } },
  bulk: { actChunk: 2 },
});

/**
 * The same, with `cancelRecords` at three hundred milliseconds instead of
 * thirty days. A bulk cancel plants a record on every id it is given, so a
 * mistyped id leaves an object holding one row; the record arms its own prune
 * alarm when it is written, and a window this short is what lets a test watch
 * that alarm fire instead of taking the production window on faith. Its own
 * namespace, because in a busy run a backlog takes longer than that to drain.
 */
export const TestRunmillCancelExpiry = defineRunmill(registry, {
  binding: "RUNMILL_CANCEL_EXPIRY",
  leaseTimeoutMs: 1_000,
  bulk: { actChunk: 2 },
  retention: { cancelRecords: "300ms" },
});

/**
 * Lost dispatches, in a namespace of its own.
 *
 * The lease timeout is twelve seconds rather than one, which puts the fast
 * rescue at one second and the old stale-lease sweep at twelve. The gap is the
 * whole point of the test: a run recovered inside a few seconds was recovered
 * by the rescue, because the sweep could not have reached it yet.
 */
export const TestRunmillLostDispatch = defineRunmill(registry, {
  binding: "RUNMILL_LOST",
  leaseTimeoutMs: 12_000,
  queues: { solo: { concurrency: 1 }, duo: { concurrency: 2 } },
});

/**
 * Environment destroys, in a namespace of its own, paced down to nothing:
 * six object calls per tick instead of a hundred. A handful of runs then takes
 * the walk through several ticks and several phases, which is what the cursor
 * and the resumable work list need proving and what tens of thousands of real
 * runs would otherwise cost.
 */
export const TestRunmillDestroy = defineRunmill(registry, {
  binding: "RUNMILL_DESTROY",
  leaseTimeoutMs: 1_000,
  queues: { solo: { concurrency: 1 } },
  destroy: { tickCalls: 6 },
});

/**
 * Environment destroys at the slowest pacing the option accepts: two object
 * calls per tick, just room for the steps that cost two.
 */
export const TestRunmillDestroyTwo = defineRunmill(registry, {
  binding: "RUNMILL_DESTROY_TWO",
  leaseTimeoutMs: 1_000,
  queues: { solo: { concurrency: 1 } },
  destroy: { tickCalls: 2 },
});

/**
 * Pending-version recovery and the pre-deploy check, in a namespace of their
 * own. The queue shard's check ladder is on the queue's clock and minutes
 * long, so no check fires by itself during a test: a test steps it with
 * `advanceClock` on the queue. `solo` admits one run at a time; `keyed`
 * admits one per concurrency key; `metered` spends one rate token an hour.
 */
export const TestRunmillPending = defineRunmill(registry, {
  binding: "RUNMILL_PENDING",
  leaseTimeoutMs: 1_000,
  queues: {
    solo: { concurrency: 1 },
    keyed: { concurrency: 1 },
    spare: { concurrency: 4 },
    // One fresh admission an hour, on the queue's clock.
    metered: { concurrency: 4, rateLimit: { max: 1, per: 3_600_000 } },
  },
  pendingVersion: { firstCheck: "1m", maxCheck: "4m" },
});

/**
 * A second engine class has short retention periods and R2 archival in its own
 * namespace. This keeps retention from deleting runs created by other tests.
 */
export const TestRunmillPrune = defineRunmill(registry, {
  binding: "RUNMILL_PRUNE",
  leaseTimeoutMs: 1_000,
  retention: { completedRuns: "300ms", failedRuns: "600ms", archiveTo: "R2_ARCHIVE" },
});

/**
 * Spill tests use a low threshold so ordinary test payloads stay inline and
 * only the values a test makes large reach R2.
 */
export const TestRunmillSpill = defineRunmill(registry, {
  binding: "RUNMILL_SPILL",
  leaseTimeoutMs: 1_000,
  payloads: { spillTo: "R2_PAYLOADS", threshold: 256 },
  // For a schedule whose payload copy is gone, which reports it.
  alerts: {
    channels: {
      ops: { type: "capture", send: async (delivery) => void alertDeliveries.push({ channel: "ops", delivery }) },
    },
    rules: [{ on: "schedule.missed", channels: ["ops"] }],
  },
});

/** Reads version metadata under a name of its own, as `versionBinding` allows. */
export const TestRunmillVersionBinding = defineRunmill(registry, {
  binding: "RUNMILL_VERSION_BINDING",
  versionBinding: "DEPLOYED_VERSION",
});

/** Small log, stream, and span caps, so tests can watch rows drop. */
export const TestRunmillCaps = defineRunmill(registry, {
  binding: "RUNMILL_CAPS",
  leaseTimeoutMs: 1_000,
  logs: { keep: 3 },
  streams: { keep: 2 },
  trace: { keep: 3 },
});

/** Spilling plus short retention, to watch the vacuum remove R2 objects. */
export const TestRunmillSpillPrune = defineRunmill(registry, {
  binding: "RUNMILL_SPILL_PRUNE",
  leaseTimeoutMs: 1_000,
  payloads: { spillTo: "R2_PAYLOADS", threshold: 256 },
  retention: { completedRuns: "300ms", failedRuns: "600ms", archiveTo: "R2_ARCHIVE" },
});

/**
 * A third engine class uses capture channels and a short throttle window for
 * alert tests. Tests and Durable Objects share one isolate under `singleWorker`.
 */
export const alertDeliveries: Array<{ channel: string; delivery: AlertDelivery }> = [];
const capture = (name: string): AlertChannel => ({
  type: "capture",
  send: async (delivery) => {
    alertDeliveries.push({ channel: name, delivery });
  },
});

/** Failures the `flaky` alert channel raises before it starts capturing. */
export const flakyAlertFailures = { remaining: 0 };

/**
 * Two channels that do nothing unless a test arms them for its environment.
 * An armed channel records what it sent, and `hold` makes the next send on it
 * wait for a promise (the test resets the hub while the send is out).
 */
export const alertGate: {
  env?: string;
  sent: Array<{ channel: string; delivery: AlertDelivery }>;
  hold?: { channel: string; until: Promise<void>; entered: () => void };
} = { sent: [] };
const gate = (name: string): AlertChannel => ({
  type: "gate",
  send: async (delivery) => {
    if (delivery.env !== alertGate.env) return;
    const hold = alertGate.hold;
    if (hold && hold.channel === name) {
      alertGate.hold = undefined;
      hold.entered();
      await hold.until;
      throw new Error("the send never went out");
    }
    alertGate.sent.push({ channel: name, delivery });
  },
});

export const TestRunmillAlert = defineRunmill(registry, {
  binding: "RUNMILL_ALERT",
  leaseTimeoutMs: 1_000,
  queues: {
    // Two shards with a depth rule of 4, so each shard alerts at 2.
    "depth-shards": { shards: 2 },
  },
  alerts: {
    channels: {
      ops: capture("ops"),
      team: capture("team"),
      broken: {
        type: "broken",
        send: async () => {
          throw new Error("webhook down");
        },
      },
      flaky: {
        type: "flaky",
        send: async (delivery) => {
          if (flakyAlertFailures.remaining > 0) {
            flakyAlertFailures.remaining--;
            throw new Error("flaky webhook down");
          }
          alertDeliveries.push({ channel: "flaky", delivery });
        },
      },
      gate1: gate("gate1"),
      gate2: gate("gate2"),
    },
    rules: [
      { on: "run.failed", channels: ["ops"], throttle: "400ms" },
      { on: "schedule.missed", channels: ["ops", "team"] },
      { on: "queue.depth", channels: ["ops"], queue: "depthq", threshold: 3 },
      { on: "queue.depth", channels: ["ops"], queue: "depth-shards", threshold: 4 },
      { on: "queue.depth", channels: ["flaky"], queue: "outboxq", threshold: 1 },
      { on: "queue.depth", channels: ["broken"], queue: "deadq", threshold: 1 },
      // A threshold far above every other rule, for the depth check's read cost.
      { on: "queue.depth", channels: ["ops"], queue: "deepq", threshold: 3_000 },
      { on: "run.drifted", channels: ["ops"], throttle: "400ms" },
      { on: "task.missing", channels: ["ops"], throttle: "400ms" },
      // Unthrottled, for the hub's occurrence keys. Silent unless armed.
      { on: "run.failed", channels: ["gate1", "gate2"] },
      { on: "engine.fault", channels: ["ops"] },
      // For the audit log's cap and the sign-in hub's new keys.
      { on: "audit.full", channels: ["ops"] },
      { on: "auth.key-created", channels: ["ops"] },
    ],
  },
});

/**
 * Tasks for the write meter (`write-costs.test.ts`). Each marks the part of
 * its body that runs next with `meterMark`, so the writes a pass makes can be
 * told apart step by step: `step i` covers the step's start, `step i done`
 * (set inside the step's function) its finish, `finish` what follows the body.
 */
/**
 * Gates for `meter-busy`: the resolvers of the runs holding their slot under
 * each key, which a busy scenario opens to let its backlog through.
 */
export const meterHolds = new Map<string, Array<() => void>>();

const meterTasks: TaskRegistry = {
  // With `hold`, occupies its queue slot until the test opens that gate, as
  // a long run does; without, a trivial run on the same queue.
  "meter-busy": {
    id: "meter-busy",
    run: async (payload: { hold?: string } | null) => {
      const hold = payload?.hold;
      if (hold !== undefined) {
        await new Promise<void>((resolve) => meterHolds.set(hold, [...(meterHolds.get(hold) ?? []), resolve]));
      }
      meterMark("finish");
      return 1;
    },
  },
  "meter-trivial": {
    id: "meter-trivial",
    run: async () => {
      meterMark("finish");
      return 1;
    },
  },
  "meter-steps": {
    id: "meter-steps",
    run: async (payload: { n: number }, { step }: TaskContext) => {
      let sum = 0;
      for (let i = 1; i <= payload.n; i++) {
        meterMark(`step ${i}`);
        sum += await step.do(`s${i}`, () => {
          meterMark(`step ${i} done`);
          return i;
        });
      }
      meterMark("finish");
      return sum;
    },
  },
  "meter-sleep": {
    id: "meter-sleep",
    run: async (payload: { ms: number }, { step, wait }: TaskContext) => {
      meterMark("step 1");
      await step.do("before", () => {
        meterMark("step 1 done");
        return 1;
      });
      meterMark("park");
      await wait.for(payload.ms);
      meterMark("after wait");
      await step.do("after", () => 2);
      meterMark("finish");
      return "slept";
    },
  },
  // Many steps, then a sleep: the wake replays every one of them.
  "meter-steps-sleep": {
    id: "meter-steps-sleep",
    run: async (payload: { n: number; ms: number }, { step, wait }: TaskContext) => {
      let sum = 0;
      for (let i = 1; i <= payload.n; i++) sum += await step.do(`s${i}`, () => i);
      meterMark("park");
      await wait.for(payload.ms);
      meterMark("after wait");
      sum += await step.do("after", () => 1);
      meterMark("finish");
      return sum;
    },
  },
  "meter-token": {
    id: "meter-token",
    run: async (payload: { token: string }, { wait }: TaskContext) => {
      meterMark("park");
      const value = await wait.forToken<{ ok: boolean }>({ id: payload.token });
      meterMark("finish");
      return value;
    },
  },
  "meter-parent": {
    id: "meter-parent",
    run: async (_p: null, ctx: TaskContext) => {
      meterMark("park");
      const child = await ctx.triggerAndWait("meter-trivial", null);
      meterMark("finish");
      return child.ok;
    },
  },
  // Children awaited one at a time.
  "meter-children": {
    id: "meter-children",
    run: async (payload: { n: number }, ctx: TaskContext) => {
      let ok = 0;
      for (let i = 0; i < payload.n; i++) {
        meterMark(`child ${i + 1}`);
        if ((await ctx.triggerAndWait("meter-trivial", null)).ok) ok++;
      }
      meterMark("finish");
      return ok;
    },
  },
  "meter-batch": {
    id: "meter-batch",
    run: async (_p: null, ctx: TaskContext) => {
      meterMark("park");
      const result = await ctx.batchTriggerAndWait([
        { taskId: "meter-trivial", payload: null },
        { taskId: "meter-trivial", payload: null },
        { taskId: "meter-trivial", payload: null },
      ]);
      meterMark("finish");
      return result.succeeded;
    },
  },
  "meter-labels": {
    id: "meter-labels",
    run: async (_p: null, { step, metadata, logger }: TaskContext) => {
      meterMark("metadata");
      metadata.set("progress", 0.5);
      metadata.set("stage", "one");
      meterMark("log");
      logger.info("working", { n: 1 });
      meterMark("step 1");
      await step.do("s1", () => {
        meterMark("step 1 done");
        return 1;
      });
      meterMark("finish");
      return "labeled";
    },
  },
};

const meterRegistry: TaskRegistry = { ...registry, ...meterTasks };

/**
 * The write meter's engine: production defaults (no shortened lease or
 * retention), counted by `metered`. Its own namespace, so nothing else in the
 * suite writes through it.
 */
export const TestRunmillMeter = metered(defineRunmill(meterRegistry, { binding: "RUNMILL_METER" }));

/** The same with one-second retention and an archive, to count the prune. */
export const TestRunmillMeterPrune = metered(
  defineRunmill(meterRegistry, {
    binding: "RUNMILL_METER_PRUNE",
    retention: { completedRuns: "1s", failedRuns: "1s", archiveTo: "R2_ARCHIVE" },
  })
);

/** The cost ledger's engine (`../ledger/worker.ts`), for its budget in `write-budget.test.ts`. */
export { LedgerRunmill } from "../ledger/worker";

/**
 * Tasks for the dispatch chain tests (`dispatch-chain.test.ts`): a parent
 * awaiting its children one at a time or batches of two one at a time, and a
 * task that triggers its successor without waiting, through its run's env as
 * a task body does with `trigger(payload, { env })`.
 */
const chainTasks: TaskRegistry = {
  "serial-parent": {
    id: "serial-parent",
    queue: "chain-ten",
    run: async (payload: { children: number; batches?: boolean; batchFirst?: number }, ctx: TaskContext) => {
      let sum = 0;
      if (payload.batchFirst) {
        const result = await ctx.batchTriggerAndWait(
          Array.from({ length: payload.batchFirst }, () => ({ taskId: "serial-child", payload: { n: 0 } }))
        );
        await batchOutputs(result);
      }
      for (let i = 0; i < payload.children; i++) {
        if (payload.batches) {
          const result = await ctx.batchTriggerAndWait([
            { taskId: "serial-child", payload: { n: i } },
            { taskId: "serial-child", payload: { n: i } },
          ]);
          for (const output of await batchOutputs(result)) sum += output as number;
        } else {
          const result = await ctx.triggerAndWait("serial-child", { n: i });
          if (result.ok) sum += result.output as number;
        }
      }
      return sum;
    },
  },
  "serial-child": {
    id: "serial-child",
    queue: "chain-one",
    run: async (payload: { n: number }) => payload.n,
  },
  nest: {
    id: "nest",
    queue: "chain-ten",
    run: async (payload: { n: number }, ctx: TaskContext) => {
      if (payload.n <= 0) return 0;
      const result = await ctx.triggerAndWait("nest", { n: payload.n - 1 });
      return result.ok ? (result.output as number) + 1 : -1;
    },
  },
  varied: {
    id: "varied",
    queue: "chain-mixed",
    run: async (payload: { ms: number }) => {
      if (payload.ms > 0) await new Promise((r) => setTimeout(r, payload.ms));
      return payload.ms;
    },
  },
};

/**
 * Call chains under the platform's subrequest depth limit, emulated (see
 * `depth.ts`), on the production lease (a five second lost-dispatch rescue),
 * with every object's writes metered.
 */
export const TestRunmillChain = depthLimited(
  metered(
    defineRunmill(
      { ...registry, ...chainTasks },
      {
        binding: "RUNMILL_CHAIN",
        queues: {
          "chain-one": { concurrency: 1 },
          "chain-ten": { concurrency: 10 },
          "chain-fifty": { concurrency: 50 },
          "chain-mixed": { concurrency: 10 },
        },
      }
    )
  )
);

export default {
  fetch: () => new Response("runmill test worker"),
};

// App-hosted passes
//
// The app half of the protocol, run in this isolate: the apps class below
// fetches through `appFetch`, which parses the pass request, runs the task
// with `runPass`, and returns the frame stream as the response body. This is
// the same code path an app on Vercel takes, minus the network.

/** What the fake app is doing, settable per test. */
export const appControl: {
  /**
   * `reject-once` answers 503 to the next request; `silent-once` attaches
   * and then sends nothing until the engine gives up on it. Both fall back to
   * `normal` after one request.
   */
  mode: "normal" | "reject-once" | "silent-once" | "redirect-once";
  /** The `redirect` option of every pass request, in order. */
  redirects?: Array<string | undefined>;
  /** Answer 503 to every request until cleared, as an app that is down does. */
  rejectAll?: boolean;
  /** Answer 503 to every pass of this task until cleared, and serve the rest. */
  rejectTask?: string;
  /** Say hello to every pass and close it at once, as an app that dies on start does. */
  dieAfterHello?: boolean;
  /** Invocation deadline handed to the next pass only. */
  deadlineOnce?: number;
  /** Every pass gets a deadline already inside the detach margin. */
  deadlineAlways?: boolean;
  /** Longest a pass stays resident in a wait. Zero parks every wait. */
  residentMs: number;
  /** The engine namespace, so host hooks can reach the run object. */
  ns?: DurableObjectNamespace;
  /** Every pass request the fake app received. */
  calls: PassBegin[];
  /** Deployment id the fake app reports in its first frame. */
  deploymentId?: string;
  /**
   * Replace the name and message of every error the app sends with text of
   * these lengths, as an app that does not cut them would send.
   */
  inflateErrors?: { name: number; message: number };
  /**
   * Move the clock the app stamps on its step frames by this much, as an app
   * whose clock is not the engine's would, and record each stamp sent.
   */
  stepClockShift?: number;
  /** The step frames sent while `stepClockShift` is set: key, status, stamp. */
  stepStamps: Array<{ key: string; status: string; at: number }>;
  /** Break the latest pass's response stream, as an app that died mid-pass would. */
  cut?: () => void;
  /** Fail the next `once` step start the app sends, as a network error would. */
  startFailOnce?: boolean;
} = { mode: "normal", calls: [], residentMs: 5_000, deploymentId: "dpl_test", stepStamps: [] };

/** Latch for `app-hang`, which stays inside its body until released. */
export const appHold: { release: (() => void) | undefined; reached: (() => void) | undefined } = {
  release: undefined,
  reached: undefined,
};

export const appCounters: Record<string, number> = {};
const appBump = (k: string) => (appCounters[k] = (appCounters[k] ?? 0) + 1);

/** Tasks the fake app serves. The apps class below registers none of these. */
export const appRegistry: TaskRegistry = {
  "app-shape": { id: "app-shape", run: shapedBody },
  /** Two branches of two token waits each, named after the payload. */
  "app-concurrent": {
    id: "app-concurrent",
    run: async (payload: { p: string }, { wait }: TaskContext) => {
      const branch = async (name: string) => {
        await wait.forToken({ id: `${payload.p}-${name}1` });
        await wait.forToken({ id: `${payload.p}-${name}2` });
      };
      await Promise.all([branch("a"), branch("b")]);
      return "done";
    },
  },
  /** `n` steps in a row. */
  "app-n-steps": {
    id: "app-n-steps",
    run: async (payload: { n: number }, { step }: TaskContext) => {
      let sum = 0;
      for (let i = 1; i <= payload.n; i++) sum += await step.do(`s${i}`, () => i);
      return sum;
    },
  },
  "app-observant": {
    id: "app-observant",
    run: async (payload: { n: number }, { step, logger, metadata, stream }: TaskContext) => {
      logger.info("app starting", { n: payload.n });
      metadata.set("phase", "working");
      const doubled = await step.do("double", () => payload.n * 2);
      await stream("progress", ["half", "done"]);
      metadata.append("events", "doubled");
      logger.warn("app done");
      return { doubled };
    },
  },
  "app-sleeper": {
    id: "app-sleeper",
    run: async (payload: { n: number }, { step, wait }: TaskContext) => {
      const first = await step.do("first", () => {
        appBump("app-sleeper.first");
        return payload.n + 1;
      });
      await wait.for("1s");
      const second = await step.do("second", () => {
        appBump("app-sleeper.second");
        return first + 1;
      });
      return second;
    },
  },
  "app-parent": {
    id: "app-parent",
    run: async (payload: { n: number }, ctx: TaskContext) => {
      // One child in the Worker's registry, one served by this app.
      const local = await ctx.triggerAndWait("simple", { n: payload.n });
      const remote = await ctx.triggerAndWait("app-observant", { n: payload.n });
      return { local, remote };
    },
  },
  "app-batch": {
    id: "app-batch",
    run: async (payload: { ns: number[] }, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait(
        payload.ns.map((n) => ({ taskId: "simple", payload: { n } }))
      );
      return { total: result.total, outputs: await batchOutputs(result) };
    },
  },
  "app-hang": {
    id: "app-hang",
    run: async (_p: null, { signal }: TaskContext) => {
      appHold.reached?.();
      await new Promise<void>((resolve) => {
        appHold.release = resolve;
        signal?.addEventListener("abort", () => resolve());
      });
      return signal?.aborted ? "aborted" : "released";
    },
  },
  /**
   * A `once` step whose callback stops for good on its first run, after
   * calling `appHold.reached`, so a test can cut the pass off there.
   */
  "app-once": {
    id: "app-once",
    run: async (payload: { key: string }, { step }: TaskContext) => {
      try {
        return await step.do("charge", { once: true }, async () => {
          appBump(`app-once.${payload.key}`);
          appHold.reached?.();
          await new Promise<never>(() => {});
        });
      } catch (err) {
        if (err instanceof StepOutcomeUnknown) return `unknown:${err.stepId}:${err.attempt}`;
        throw err;
      }
    },
  },
  /** A `once` step with one attempt, which returns at once. */
  "app-once-quick": {
    id: "app-once-quick",
    run: async (payload: { key: string }, { step }: TaskContext) =>
      step.do("charge", { once: true, retry: { maxAttempts: 1 } }, async ({ attempt }) => {
        appBump(`app-once-quick.${payload.key}`);
        return `charged:${attempt}`;
      }),
  },
  "app-steps": {
    id: "app-steps",
    run: async (_p: null, { step }: TaskContext) => {
      const a = await step.do("a", () => appBump("app-steps.a"));
      const b = await step.do("b", () => appBump("app-steps.b"));
      const c = await step.do("c", () => appBump("app-steps.c"));
      return [a, b, c];
    },
  },
  /** Login, then wait for a code the way a browser waits for a 2FA email. */
  "app-2fa": {
    id: "app-2fa",
    run: async (payload: { token: string; slowLogin?: boolean }, { step, wait }: TaskContext) => {
      await step.do("login", async () => {
        appBump("app-2fa.login");
        if (payload.slowLogin) await new Promise((r) => setTimeout(r, 400));
        return "logged-in";
      });
      const code = await wait.forToken<{ code: string }>({ id: payload.token, timeout: "5m" });
      return step.do("finish", () => `code:${code.code}`);
    },
  },
  /** A short sleep between two steps. */
  "app-nap": {
    id: "app-nap",
    run: async (_p: null, { step, wait }: TaskContext) => {
      const a = await step.do("a", () => appBump("app-nap.a"));
      await wait.for(300);
      const b = await step.do("b", () => appBump("app-nap.b"));
      return [a, b];
    },
  },
  /** One counted child in the Worker's registry, awaited from the app. */
  "app-spawn-counted": {
    id: "app-spawn-counted",
    run: async (payload: { tag: string }, ctx: TaskContext) => {
      const result = await ctx.triggerAndWait("count-only", { tag: payload.tag });
      return result.ok ? result.output : `err:${result.error.name}`;
    },
  },
  /** `gate-hold` served by the app: the same `passHold` latch, counted per run. */
  "app-gate-hold": {
    id: "app-gate-hold",
    run: async (payload: { token: string }, { wait, run }: TaskContext) => {
      const seen = (passHold.passes.get(run.id) ?? 0) + 1;
      passHold.passes.set(run.id, seen);
      if (seen === passHold.holdPass) {
        passHold.reached?.();
        await passHold.release;
      }
      await wait.forToken({ id: payload.token });
      return `held:${payload.token}`;
    },
  },
  "app-fails": {
    id: "app-fails",
    retry: { maxAttempts: 1 },
    run: async () => {
      throw new Error("app task failed");
    },
  },
  "app-step-fails": {
    id: "app-step-fails",
    retry: { maxAttempts: 1 },
    run: async (_payload: unknown, { step }: TaskContext) => {
      await step.do("fails", { retry: { maxAttempts: 1 } }, async () => {
        throw new Error("app step failed");
      });
    },
  },
  /** Throw from the body on its first attempt, and finish on its second. */
  "app-retries-once": {
    id: "app-retries-once",
    retry: { maxAttempts: 2, backoff: "fixed", minDelay: 10, maxDelay: 10 },
    run: async (payload: { key: string }) => {
      if (appBump(`retry:${payload.key}`) === 1) throw new Error("first attempt");
      return "second";
    },
  },
};

interface PassRunStub {
  passAwaitWait(args: { pass: number; ticket: string; key: string; timeoutMs?: number }): Promise<WaitPollResult>;
  passSpawnChildren(args: {
    pass: number;
    ticket: string;
    items: Array<{ childRunId: RunId; taskId: string; payload: string }>;
  }): Promise<void>;
  passStartStep(args: { pass: number; ticket: string; entry: MemoEntry }): Promise<void>;
  passCreateBatch(args: Record<string, unknown>): Promise<void>;
  passBatchOutcomes(args: Record<string, unknown>): Promise<BatchOutcomePageRaw>;
}

/** The fake app's route: the engine's `fetch` for the apps class. */
export async function appFetch(url: string, init: RequestInit): Promise<Response> {
  const body = String(init.body);
  const headers = new Headers(init.headers);
  // The test worker has no API key, so the engine signs with the open-mode secret.
  if (!(await verifySignature("runmill-open-mode", body, headers.get(HEADERS.signature)))) {
    return new Response("bad signature", { status: 401 });
  }
  const begin = JSON.parse(body) as PassBegin;
  appControl.calls.push(begin);
  (appControl.redirects ??= []).push(init.redirect);
  const mode = appControl.mode;
  appControl.mode = "normal";
  // A route that sends the pass on elsewhere, which the engine must not follow.
  if (mode === "redirect-once") {
    return new Response(null, { status: 307, headers: { Location: "http://elsewhere.example/steal" } });
  }
  if (mode === "reject-once" || appControl.rejectAll || appControl.rejectTask === begin.taskId) {
    return new Response("busy", { status: 503 });
  }
  // `ns` is set by the test that starts the run. This module is loaded
  // afresh for each test file, so a pass that reaches it unset is for a run
  // an earlier file left behind: say so, rather than fail on `ns.get`.
  if (appControl.ns === undefined) {
    return new Response(`no test is serving app passes; run ${begin.runId} outlived the test that started it`, {
      status: 503,
    });
  }
  if (appControl.dieAfterHello) {
    const frame = new TextEncoder().encode(JSON.stringify({ t: "hello", region: "test" }) + "\n");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(frame);
          c.close();
        },
      }),
      { headers: { "content-type": FRAME_CONTENT_TYPE } }
    );
  }
  if (mode === "silent-once") {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ t: "hello", region: "test" }) + "\n"));
        init.signal?.addEventListener("abort", () => {
          try {
            c.error(new Error("aborted"));
          } catch {
            // Already closed.
          }
        });
      },
    });
    return new Response(stream, { headers: { "content-type": FRAME_CONTENT_TYPE } });
  }
  const task = appRegistry[begin.taskId];
  if (!task) return new Response(`unknown task ${begin.taskId}`, { status: 404 });
  const ns = appControl.ns;
  const envName = headers.get(HEADERS.env)!;
  const runStub = ns.get(ns.idFromName(runDOName(envName, begin.runId as RunId))) as unknown as PassRunStub;
  const deadline = appControl.deadlineAlways ? Date.now() + 1_000 : appControl.deadlineOnce;
  appControl.deadlineOnce = undefined;
  const { body: frames } = runPass({
    begin,
    run: task.run,
    retry: task.retry,
    env: {},
    hello: { region: "test", deploymentId: appControl.deploymentId },
    deadline,
    heartbeatMs: 200,
    signal: init.signal ?? undefined,
    residentWait:
      appControl.residentMs <= 0
        ? undefined
        : {
            maxMs: appControl.residentMs,
            poll: (key, timeoutMs) =>
              runStub.passAwaitWait({ pass: begin.pass, ticket: begin.ticket, key, timeoutMs }),
          },
    host: {
      commitStart: async (entry) => {
        if (appControl.startFailOnce) {
          appControl.startFailOnce = false;
          throw new Error("engine call /starts failed (503): unavailable");
        }
        await runStub.passStartStep({ pass: begin.pass, ticket: begin.ticket, entry });
      },
      spawnChildren: (items) =>
        runStub.passSpawnChildren({ pass: begin.pass, ticket: begin.ticket, items }),
      createBatch: (args) =>
        runStub.passCreateBatch({ pass: begin.pass, ticket: begin.ticket, ...args }),
      readBatchOutcomes: (batchId, query) =>
        runStub.passBatchOutcomes({
          pass: begin.pass,
          ticket: begin.ticket,
          batchId,
          cursor: query.cursor,
          limit: query.limit,
        }),
    },
  });
  let sent = frames;
  if (appControl.inflateErrors) sent = sent.pipeThrough(withInflatedErrors(appControl.inflateErrors));
  if (appControl.stepClockShift !== undefined) sent = sent.pipeThrough(withShiftedStepClock(appControl.stepClockShift));
  let breaker: TransformStreamDefaultController<Uint8Array> | undefined;
  sent = sent.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ start: (c) => void (breaker = c) }));
  appControl.cut = () => breaker?.error(new Error("the app died"));
  return new Response(sent, { headers: { "content-type": FRAME_CONTENT_TYPE } });
}

/** Frames whose errors carry a name and a message of the given lengths. */
function withInflatedErrors(size: { name: number; message: number }): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  const inflate = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (k === "error" && child !== null && typeof child === "object" && "message" in child) {
        Object.assign(child, { name: "N".repeat(size.name), message: "m".repeat(size.message) });
      } else {
        inflate(child);
      }
    }
  };
  return new TransformStream({
    transform(chunk, c) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        const frame = line ? (JSON.parse(line) as unknown) : undefined;
        inflate(frame);
        c.enqueue(encoder.encode((frame ? JSON.stringify(frame) : line) + "\n"));
      }
    },
    flush(c) {
      if (buffered) c.enqueue(encoder.encode(buffered));
    },
  });
}

/** Shift the `at` of every step frame by `shift`, recording each in `appControl.stepStamps`. */
function withShiftedStepClock(shift: number): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  return new TransformStream({
    transform(chunk, c) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        const frame = line ? (JSON.parse(line) as { t?: string; at?: number; entry?: { key: string; status: string } }) : undefined;
        if (frame?.t === "step" && frame.at !== undefined && frame.entry) {
          frame.at += shift;
          appControl.stepStamps.push({ key: frame.entry.key, status: frame.entry.status, at: frame.at });
        }
        c.enqueue(encoder.encode((frame ? JSON.stringify(frame) : line) + "\n"));
      }
    },
    flush(c) {
      if (buffered) c.enqueue(encoder.encode(buffered));
    },
  });
}

/**
 * Engine class whose registry holds one Worker task and whose passes for
 * everything else go to the fake app. A short grace makes a silent session
 * lost in a test's lifetime.
 */
export const TestRunmillApps = defineRunmill(
  { simple: registry.simple!, "count-only": registry["count-only"]! },
  {
    binding: "RUNMILL_APPS",
    leaseTimeoutMs: 1_000,
    queues: { "app-q": { concurrency: 2 } },
    apps: { fetch: appFetch, sessionGraceMs: 1_500 },
  }
);

/** App passes counted by the write meter. */
export const TestRunmillAppsMeter = metered(
  defineRunmill(
    { simple: registry.simple! },
    { binding: "RUNMILL_APPS_METER", apps: { fetch: appFetch, sessionGraceMs: 5_000 } }
  )
);

/**
 * App passes with the twelve second lease of `TestRunmillLostDispatch`, so a
 * test can tell a park that landed at once from one the lease watchdog
 * brought about. `solo` runs one at a time.
 */
export const TestRunmillAppsLost = defineRunmill(
  { simple: registry.simple! },
  {
    binding: "RUNMILL_APPS_LOST",
    leaseTimeoutMs: 12_000,
    queues: { solo: { concurrency: 1 } },
    apps: { fetch: appFetch, sessionGraceMs: 5_000 },
  }
);
