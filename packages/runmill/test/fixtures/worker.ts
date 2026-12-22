/**
 * Worker fixture with registered tasks, schedules, queues, alerts, and an
 * HTTP handler wrapped in ambient Runmill context.
 */
import { z } from "zod";
import {
  task,
  queue,
  schedule,
  batch,
  createRunmill,
  createRunmillHandler,
  withRunmill,
  logger,
  metadata,
  wait,
  stream,
  AbortRunError,
  TaskDisabledError,
  type ScheduleInfo,
} from "../../src/worker";
import { HEADERS } from "@runmill/engine";
import { createServeHandler } from "../../src/serve/index";
import type { AlertChannel, AlertDelivery } from "../../src/alerts";
import { effectAppTasks, effectTasks } from "./effect";
import { effectRetryTasks } from "./effect-retry";

export const receipts: string[] = [];

export const sendReceipt = task({
  id: "send-receipt",
  queue: "emails",
  run: async (payload: { orderId: string; to: string }) => {
    receipts.push(payload.orderId);
    return { sent: true, to: payload.to };
  },
});

export const doomed = task({
  id: "doomed",
  // Its own failed-run period; its completed runs (it has none) would use the global one.
  retention: { failedRuns: "2h" },
  run: async (_payload: { key: string }) => {
    throw new AbortRunError("always fails");
  },
});

export const prodOnly = task({
  id: "prod-only",
  enabled: (env) => env.isProduction,
  run: async () => "should not run in tests",
});

export const slowGreet = task({
  id: "slow-greet",
  run: async (payload: { name: string }, { step, wait }) => {
    const upper = await step.do("shout", () => payload.name.toUpperCase());
    await wait.for("1s");
    return `HELLO ${upper}`;
  },
});

export const digests: string[] = [];

export const sendDigest = task({
  id: "send-digest",
  run: async (payload: { userId: string }) => {
    digests.push(payload.userId);
    return `digest:${payload.userId}`;
  },
});

export const onboardingDrip = task({
  id: "onboarding-drip",
  run: async (payload: { userId: string }, { step, wait }) => {
    await step.do("welcome-email", () => `welcome:${payload.userId}`);
    await wait.for("2 days");
    await step.do("nudge-email", () => `nudge:${payload.userId}`);
    return { done: true };
  },
});

/**
 * Start a drip as a child and wait for it. The child's timed wait parks it,
 * and the test engine only finds a run another run started through the run
 * index, so this settles under a virtual clock only when the engine reads the
 * index by the configured layout.
 */
export const dripParent = task({
  id: "drip-parent",
  run: async (payload: { userId: string }) => {
    const child = await onboardingDrip.triggerAndWait({ userId: payload.userId });
    return child.ok ? child.output : { done: false };
  },
});

export const expense = task({
  id: "expense",
  run: async (payload: { key: string; amount: number }) => {
    const decision = await wait.forToken<{ approved: boolean; by: string }>({ id: payload.key });
    return decision.approved ? `approved by ${decision.by}` : "rejected";
  },
});

/** Append metadata after resuming so subscribers receive append deltas. */
export const auditTrail = task({
  id: "audit-trail",
  run: async (payload: { key: string }) => {
    const decision = await wait.forToken<{ ok: boolean }>({ id: payload.key });
    metadata.append("events", "resumed");
    metadata.append("events", decision.ok ? "approved" : "rejected");
    return "done";
  },
});

export const batchImport = task({
  id: "batch-import",
  run: async (payload: { orgId: string; values: number[] }) => {
    // Bind typed payloads, start every child, and wake once for the lot.
    const result = await batch.triggerAndWait(
      payload.values.map((value) => upsertRow.with({ orgId: payload.orgId, value }))
    );
    const page = await result.outcomes({ limit: 100 });
    return page.outcomes.map((r) => (r.ok ? r.output.contactId : "failed"));
  },
});

export const reporter = task({
  id: "reporter",
  run: async (payload: { userId: string }) => {
    // These module-level APIs read the current task context.
    logger.info("gathering", { userId: payload.userId });
    metadata.set("phase", "waiting");
    await wait.for("1s");
    metadata.set("phase", "done");
    logger.info("finished");
    return `report for ${payload.userId}`;
  },
});

export const upsertRow = task({
  id: "upsert-row",
  queue: "imports",
  run: async (payload: { orgId: string; value: number }) => ({
    contactId: `${payload.orgId}-${payload.value}`,
  }),
});

export const importContacts = task({
  id: "import-contacts",
  queue: "imports",
  run: async (payload: { orgId: string; values: number[] }) => {
    const ids: string[] = [];
    let failed = 0;
    for (const value of payload.values) {
      // The task handle reads the current parent context.
      const result = await upsertRow.triggerAndWait({ orgId: payload.orgId, value });
      if (result.ok) ids.push(result.output.contactId);
      else failed++;
    }
    return { ids, failed };
  },
});

export const ticks: string[] = [];
/** `ctx.schedule` of every heartbeat run, by run id. */
export const heartbeatSchedules = new Map<string, ScheduleInfo | undefined>();

export const heartbeat = schedule({
  id: "heartbeat",
  every: "15m",
  // A frequent schedule's ticks need not be kept the default 14 days.
  retention: { completedRuns: "1h" },
  // Without `enabled`, recurrence runs in every environment.
  run: async ({ scheduledAt }, ctx) => {
    ticks.push(scheduledAt.toISOString());
    heartbeatSchedules.set(ctx.run.id, ctx.schedule);
    return scheduledAt.toISOString();
  },
});

/** What each run of `sched-echo` saw, by run id. */
export const schedEchoSeen = new Map<
  string,
  {
    payload: unknown;
    schedule: ScheduleInfo | undefined;
    tags: string[];
    concurrencyKey: string | undefined;
  }
>();

/** A task for dynamic schedules that records its payload and context. */
export const schedEcho = task({
  id: "sched-echo",
  run: async (payload: { userId: string; at?: Date }, ctx) => {
    schedEchoSeen.set(ctx.run.id, {
      payload,
      schedule: ctx.schedule,
      tags: ctx.run.tags,
      concurrencyKey: ctx.run.concurrencyKey,
    });
    return { userId: payload.userId, scheduledAt: ctx.schedule?.scheduledAt };
  },
});

/** A task with a schema, so a schedule's payload is checked at create. */
export const schedStrict = task({
  id: "sched-strict",
  schema: z.object({ userId: z.string().min(1) }),
  run: async (payload) => payload.userId,
});

export const nightlyCleanup = schedule({
  id: "nightly-cleanup",
  cron: "0 3 * * *",
  timezone: "Asia/Jerusalem",
  enabled: (env) => env.isProduction,
  run: async () => "cleaned",
});

export const echoWhen = task({
  id: "echo-when",
  run: async (payload: { when: Date; label: string }) => ({
    // The client test verifies that SuperJSON preserves this Date over HTTP.
    isDate: payload.when instanceof Date,
    iso: payload.when instanceof Date ? payload.when.toISOString() : "not-a-date",
    label: payload.label,
  }),
});

export const generateReport = task({
  id: "generate-report",
  run: async (payload: { prompt: string }, { step }) => {
    // Stream chunks persist on the run and reach live subscribers.
    const words = await step.do("gather", () => payload.prompt.split(" "));
    metadata.set("phase", "generating");
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const word of words) controller.enqueue(encoder.encode(`${word} `));
        controller.close();
      },
    });
    await stream("report", source);
    const saved = await step.do("save", () => `report-${words.length}`);
    return { reportId: saved };
  },
});

/** Queue shared by tasks that need the same concurrency limit. */
export const bulk = queue({ name: "bulk", concurrency: 2 });

export const bulkNoop = task({
  id: "bulk-noop",
  queue: bulk,
  run: async () => "ok",
});

/**
 * One member of a batch. Both batch fixtures share the `bulk` queue rather
 * than each bringing a queue of its own, because every queue in this fixture is
 * swept by the environment listing, the depth metrics, and the destroy tests.
 */
export const batchLeaf = task({
  id: "batch-leaf",
  queue: bulk,
  run: async (payload: { row: number }) => ({ doubled: payload.row * 2 }),
});

/**
 * Report the id the batch call minted, the totals the parent woke with, and
 * the member outputs read back a page at a time.
 */
export const batchEcho = task({
  id: "batch-echo",
  queue: bulk,
  run: async (payload: { rows: number[] }) => {
    const result = await batch.triggerAndWait(payload.rows.map((row) => batchLeaf.with({ row })));
    const outputs: number[] = [];
    let cursor: number | undefined;
    for (;;) {
      // A page size below the member count walks the cursor, which is how a
      // caller reads a batch too large to hold in memory.
      const page = await result.outcomes({ cursor, limit: 2 });
      for (const outcome of page.outcomes) outputs.push(outcome.ok ? outcome.output.doubled : -1);
      if (page.cursor === undefined) break;
      cursor = page.cursor;
    }
    return {
      batchId: result.batchId,
      total: result.total,
      succeeded: result.succeeded,
      failed: result.failed,
      canceled: result.canceled,
      outputs,
    };
  },
});

/**
 * Start a batch from inside a run without waiting for it. The call returns as
 * soon as the batch is sealed; its object creates the children afterwards.
 */
export const batchFire = task({
  id: "batch-fire",
  queue: bulk,
  run: async (payload: { rows: number[] }) => {
    const started = await batch.trigger(payload.rows.map((row) => batchLeaf.with({ row })));
    return started;
  },
});

/**
 * Target of the bulk action tests. Nothing else triggers it, so a filter on
 * this task id resolves to exactly the runs those tests started. It shares the
 * `bulk` queue rather than bringing one of its own, so the queue listings and
 * depth metrics other files assert on do not change.
 */
export const bulkTarget = task({
  id: "bulk-target",
  queue: bulk,
  run: async (payload: { tag: string }) => `bulk:${payload.tag}`,
});

/** Bulk cancel target: parks on a token, so a cancel has something live to stop. */
export const bulkGate = task({
  id: "bulk-gate",
  queue: bulk,
  run: async (payload: { key: string }) => {
    const decision = await wait.forToken<{ ok: boolean }>({ id: payload.key });
    return decision.ok;
  },
});

/** Queue reserved for pause tests so other files keep draining. */
export const controlled = queue({ name: "controlled", concurrency: 5 });

export const controlledNoop = task({
  id: "controlled-noop",
  queue: controlled,
  run: async (payload: { tag: string }) => `ok:${payload.tag}`,
});

/** Sharded queue: two Durable Objects share the queue's total budget. */
export const spread = queue({ name: "spread", concurrency: 4, shards: 2 });

export const spreadNoop = task({
  id: "spread-noop",
  queue: spread,
  run: async (payload: { tag: string }) => `ok:${payload.tag}`,
});

export const spreadTicks: string[] = [];

/** Recurrence whose runs dispatch through a sharded queue. */
export const spreadBeat = schedule({
  id: "spread-beat",
  every: "15m",
  queue: "spread",
  run: async ({ scheduledAt }) => {
    spreadTicks.push(scheduledAt.toISOString());
    return scheduledAt.toISOString();
  },
});

/** Standard Schema payload with a default applied before the task runs. */
export const signup = task({
  id: "signup",
  schema: z.object({
    email: z.string().includes("@"),
    plan: z.enum(["free", "pro"]).default("free"),
  }),
  run: async (payload) => ({ email: payload.email, plan: payload.plan }),
});

/** Return task context values for assertions. */
export const introspect = task({
  id: "introspect",
  run: async (_p: void, ctx) => {
    ctx.metadata.set("who", ctx.run.taskId);
    ctx.metadata.append("log", "a");
    ctx.metadata.append("log", "b");
    return {
      runId: ctx.run.id,
      taskId: ctx.run.taskId,
      queue: ctx.run.queue,
      attempt: ctx.run.attempt,
      tags: ctx.run.tags,
      idempotencyKey: ctx.run.idempotencyKey,
      concurrencyKey: ctx.run.concurrencyKey,
      createdAtIsDate: ctx.run.createdAt instanceof Date,
      envName: ctx.environment.name,
      metaWho: ctx.metadata.get("who"),
      metaLog: ctx.metadata.get("log"),
      metaKeys: Object.keys(ctx.metadata.current()).sort(),
    };
  },
});

/** Return the attempt on which this step succeeds. */
export const stubbornStep = task({
  id: "stubborn-step",
  run: async (_p: void, { step }) =>
    step.do("wobble", { retry: { maxAttempts: 3, minDelay: "1s" } }, ({ attempt }) => {
      if (attempt < 2) throw new Error(`attempt ${attempt} failed`);
      return attempt;
    }),
});

/** Create a waitpoint with a URL that an external caller can complete. */
export const approvals = task({
  id: "approvals",
  run: async (_p: void) => {
    const token = await wait.createToken({ timeout: "1h" });
    metadata.set("approvalId", token.id);
    metadata.set("approvalUrl", token.url);
    const decision = await wait.forToken<{ ok: boolean }>(token);
    return { approved: decision.ok, hadJwt: typeof token.publicAccessToken === "string" };
  },
});

/**
 * Run data of every kind, each holding the payload's marker, for the role
 * and redaction tests: a log line, metadata, an output or an error message.
 * `token` parks the run on a token first, for a live tail to watch.
 */
const markedBody = async (payload: { marker: string; fail?: boolean; token?: string }) => {
  logger.info(`${payload.marker}-log`);
  metadata.set("k", `${payload.marker}-meta`);
  if (payload.token !== undefined) await wait.forToken({ id: payload.token });
  if (payload.fail === true) throw new AbortRunError(`${payload.marker}-error`);
  return { out: `${payload.marker}-output` };
};

/** Only admins see its data. */
export const rdSecret = task({ id: "rd-secret", dataRole: "admin", run: markedBody });
/** Its data is seen at the environment's default, `operator`. */
export const rdDefault = task({ id: "rd-default", run: markedBody });
/** Every role sees its data. */
export const rdOpen = task({ id: "rd-open", dataRole: "viewer", run: markedBody });

/** Wait on a token that was created outside the run and sent in the payload. */
export const awaitToken = task({
  id: "await-token",
  run: async (payload: { token: { id: string } }) => {
    const decision = await wait.forToken<{ ok: boolean; by: string }>(payload.token);
    return decision.ok ? `approved by ${decision.by}` : "rejected";
  },
});

/**
 * The code "deployed" for each `drift-shape` run, keyed by its payload key. A
 * test flips an entry between passes to stand in for a deploy that changed the
 * task's shape under a parked run: v1 records `a` and parks on a token, v2
 * goes straight to `c`, leaving both recorded entries unreached.
 */
export const driftShapes = new Map<string, "v1" | "v2">();

export const driftShape = task({
  id: "drift-shape",
  run: async (payload: { key: string }, { step, wait }) => {
    if ((driftShapes.get(payload.key) ?? "v1") === "v1") {
      await step.do("a", () => "a");
      await wait.forToken({ id: payload.key });
      await step.do("b", () => "b");
      return "v1";
    }
    await step.do("c", () => "c");
    return "v2";
  },
});

/** Capture alerts in memory because tests and Durable Objects share an isolate. */
export const alertCaptures: Array<{ channel: string; delivery: AlertDelivery }> = [];
const captureChannel = (name: string): AlertChannel => ({
  type: "capture",
  send: async (delivery) => {
    alertCaptures.push({ channel: name, delivery });
  },
});

/** Executions of `trig-leaf` per tag, so a test can tell one child from two. */
export const trigCounts: Record<string, number> = {};
/** What `trigger` returned to each pass of a triggering parent, per tag. */
export const trigSeen: Record<string, string[]> = {};
/**
 * Faults on the enqueue behind a trigger, for parents that pass `lossy`. The
 * engine's chaos injector wraps only the stubs the engine itself makes, and a
 * trigger's enqueue goes through the SDK's own stub, so the fault sits on the
 * namespace the task passes as `env`. `drop` lets the enqueue land and then
 * throws in place of its reply; `holdMs` lets it land and holds the reply,
 * the window a reset has to fall in, with `held` set while it waits.
 */
export const trigControl = { drop: 0, holdMs: 0, held: false };

export const trigLeaf = task({
  id: "trig-leaf",
  run: async (payload: { tag: string }) => {
    trigCounts[payload.tag] = (trigCounts[payload.tag] ?? 0) + 1;
    return payload.tag;
  },
});

/** The run's bindings with the enqueue reply subject to `trigControl`. */
function lossyEnv(env: unknown): Record<string, unknown> {
  const vars = env as Record<string, unknown>;
  const ns = vars.RUNMILL as DurableObjectNamespace;
  const wrap = (stub: DurableObjectStub) =>
    new Proxy(stub, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "enqueue") return value;
        return async (...args: unknown[]) => {
          const reply = await (target as unknown as { enqueue(...a: unknown[]): Promise<unknown> }).enqueue(...args);
          if (trigControl.drop > 0) {
            trigControl.drop -= 1;
            throw new Error("enqueue reply lost (test)");
          }
          if (trigControl.holdMs > 0) {
            const ms = trigControl.holdMs;
            trigControl.holdMs = 0;
            trigControl.held = true;
            await new Promise((r) => setTimeout(r, ms));
          }
          return reply;
        };
      },
    });
  const lossy = new Proxy(ns, {
    get(target, prop) {
      if (prop === "get") return (id: DurableObjectId) => wrap(target.get(id));
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...vars, RUNMILL: lossy };
}

interface TrigOptions {
  key?: string;
  delay?: string;
  tags?: string[];
  concurrencyKey?: string;
  queue?: string;
}

/**
 * Trigger a counted child and then wait `waits` times, one pass per wait. A
 * body attempt that lost its trigger's reply throws, and the retry is the
 * next pass. Returns the handle the last pass saw.
 */
export const trigThenWait = task({
  id: "trig-then-wait",
  retry: { maxAttempts: 3, minDelay: "20ms" },
  run: async (
    payload: { tag: string; waits: number; lossy?: boolean; opts?: TrigOptions },
    ctx
  ) => {
    const o = payload.opts ?? {};
    const handle = await trigLeaf.trigger(
      { tag: payload.tag },
      {
        env: payload.lossy ? lossyEnv(ctx.env) : ctx.env,
        idempotencyKey: o.key,
        delay: o.delay,
        tags: o.tags,
        concurrencyKey: o.concurrencyKey,
        queue: o.queue,
      }
    );
    (trigSeen[payload.tag] ??= []).push(handle.runId);
    try {
      void handle.publicAccessToken;
      (trigSeen[`${payload.tag}/token`] ??= []).push("eager");
    } catch {
      (trigSeen[`${payload.tag}/token`] ??= []).push("on demand");
    }
    for (let i = 0; i < payload.waits; i++) await wait.for(30);
    return { runId: handle.runId, deduplicated: handle.deduplicated, token: await handle.publicToken() };
  },
});

/** Trigger inside a step whose first attempt fails after the trigger. */
export const trigInStep = task({
  id: "trig-in-step",
  run: async (payload: { tag: string }, ctx) => {
    return ctx.step.do("send", { retry: { maxAttempts: 3, minDelay: "20ms" } }, async ({ attempt }) => {
      const handle = await trigLeaf.trigger({ tag: payload.tag }, { env: ctx.env });
      (trigSeen[payload.tag] ??= []).push(handle.runId);
      if (attempt === 1) throw new Error("flaky after the trigger");
      return handle.runId;
    });
  },
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A step that fans out a trigger per item after a lookup whose timing
 * depends on the attempt. The first attempt triggers b and a, then fails
 * looking up c; the retry reaches c, a, b in that order.
 */
export const trigFanOut = task({
  id: "trig-fan-out",
  run: async (payload: { tag: string }, ctx) => {
    const order: Record<number, Record<string, number>> = {
      1: { b: 0, a: 15, c: 30 },
      2: { c: 0, a: 15, b: 30 },
    };
    return ctx.step.do("fan-out", { retry: { maxAttempts: 3, minDelay: "20ms" } }, async ({ attempt }) => {
      const handles = await Promise.all(
        ["a", "b", "c"].map(async (item) => {
          await pause(order[attempt]![item]!);
          if (attempt === 1 && item === "c") throw new Error("lookup of c failed");
          return trigLeaf.trigger({ tag: `${payload.tag}:${item}` }, { env: ctx.env });
        })
      );
      return handles.map((h) => h.runId);
    });
  },
});

/** A trigger made beside a step that is still running, then two waits. */
export const trigBesideStep = task({
  id: "trig-beside-step",
  run: async (payload: { tag: string }, ctx) => {
    const [, handle] = await Promise.all([
      ctx.step.do("save", async () => {
        await pause(30);
        return "saved";
      }),
      trigLeaf.trigger({ tag: payload.tag }, { env: ctx.env }),
    ]);
    (trigSeen[payload.tag] ??= []).push(handle.runId);
    await wait.for(30);
    await wait.for(30);
    return handle.runId;
  },
});

/**
 * Two identical triggers, then waits. With `vary`, every pass changes the
 * options (and, with a key, the payload) the calls are made with.
 */
export const trigTwice = task({
  id: "trig-twice",
  run: async (payload: { tag: string; key?: string }, ctx) => {
    const pass = (trigSeen[`${payload.tag}/passes`] ??= []);
    pass.push("x");
    const n = pass.length;
    const opts = { env: ctx.env, tags: [`pass-${n}`], delay: `${n * 10}ms` };
    const handles = payload.key
      ? [await trigLeaf.trigger({ tag: payload.tag, n } as { tag: string }, { ...opts, idempotencyKey: payload.key })]
      : [await trigLeaf.trigger({ tag: payload.tag }, opts), await trigLeaf.trigger({ tag: payload.tag }, opts)];
    (trigSeen[payload.tag] ??= []).push(handles.map((h) => h.runId).join());
    await wait.for(30);
    await wait.for(30);
    return handles.map((h) => h.runId);
  },
});

/** Runs whose second branch has had its call return in an earlier pass in this isolate. */
const forkBReturned = new Set<string>();

/**
 * Two branches that each make a call of trig-leaf; the second also waits
 * after its call. Until the second branch's call has returned in an earlier
 * pass, the first branch holds until that call returns in this pass and a
 * moment more, so the pass parks before the first branch makes its own call
 * (two spawns that are both new in one pass may not overlap). Once it has,
 * which means its spawn is recorded, the first branch reaches its call first.
 * The rule reads only this isolate's memory, so a run that moves to a fresh
 * isolate holds again rather than risk two new spawns at once. `mode` picks
 * the call: `wait` and `keyed` are `triggerAndWait` (`keyed` with a key per
 * branch and a payload that changes on every pass), `batch` and `batch-wait`
 * are one-member batches.
 */
export const spawnFork = task({
  id: "spawn-fork",
  run: async (payload: { tag: string; mode: "wait" | "keyed" | "batch" | "batch-wait" }, ctx) => {
    const runId = ctx.run.id;
    const bFirst = !forkBReturned.has(runId);
    let bReturned!: () => void;
    const bCalled = new Promise<void>((resolve) => (bReturned = resolve));
    const stamp = Date.now();
    const call = async (item: "a" | "b"): Promise<string> => {
      const tag = `${payload.tag}:${item}`;
      switch (payload.mode) {
        case "wait": {
          const r = await trigLeaf.triggerAndWait({ tag });
          return r.ok ? r.output : "failed";
        }
        case "keyed": {
          const r = await trigLeaf.triggerAndWait({ tag, stamp } as { tag: string }, { idempotencyKey: tag });
          return r.ok ? r.output : "failed";
        }
        case "batch":
          return (await batch.trigger([trigLeaf.with({ tag })])).batchId;
        case "batch-wait": {
          const r = await batch.triggerAndWait([trigLeaf.with({ tag })]);
          const [row] = (await r.outcomes()).outcomes;
          return row?.ok ? (row.output as string) : "failed";
        }
      }
    };
    const [a, b] = await Promise.all([
      (async () => {
        if (bFirst) {
          await bCalled;
          await pause(200);
        }
        return call("a");
      })(),
      (async () => {
        const out = await call("b");
        forkBReturned.add(runId);
        bReturned();
        await wait.for("50ms");
        return out;
      })(),
    ]);
    return { a, b };
  },
});

/** A triggerAndWait whose payload is made afresh on every pass. */
export const spawnDrifting = task({
  id: "spawn-drifting",
  run: async (payload: { tag: string; beside?: boolean }) => {
    const call = () => trigLeaf.triggerAndWait({ tag: payload.tag, at: Date.now() } as { tag: string });
    // Beside a wait the call is concurrent code, where only a key or an
    // exact payload matches; on its own it is matched by its order.
    const r = payload.beside ? (await Promise.all([wait.for(0), call()]))[1] : await call();
    await wait.for(30);
    await wait.for(30);
    return r.ok ? r.output : "failed";
  },
});

/**
 * A trigger whose payload carries a time, in a sequential body, after a
 * token created in the body when `token` is set. Signing the token and
 * listing it are engine work, so the call after them is still matched by its
 * order and keeps its child.
 */
export const spawnAfterToken = task({
  id: "spawn-after-token",
  run: async (payload: { tag: string; token: boolean }, ctx) => {
    const token = payload.token ? (await wait.createToken({ timeout: "1h" })).id : undefined;
    await trigLeaf.trigger({ tag: payload.tag, at: Date.now(), token } as { tag: string }, { env: ctx.env });
    await wait.for(30);
    await wait.for(30);
    return token;
  },
});

/** The completion URL each pass of `approval-flow` made, per tag. */
export const approvalUrls: Record<string, string[]> = {};

/**
 * Sends the link a human approves with: here, it only counts. It takes over
 * a second, so the parent's next pass signs a token with another `iat`, and
 * the URL it hands this call differs.
 */
export const approvalSender = task({
  id: "approval-sender",
  run: async (payload: { tag: string; tokenId: string; url: string }) => {
    trigCounts[payload.tag] = (trigCounts[payload.tag] ?? 0) + 1;
    await new Promise((r) => setTimeout(r, 1_100));
    return payload.tokenId;
  },
});

/**
 * The human-approval flow: create a token, have a child send its link, wait
 * for the token. The token's URL is signed again on every pass, so the
 * child's payload differs on every pass.
 */
export const approvalFlow = task({
  id: "approval-flow",
  run: async (payload: { tag: string }) => {
    const token = await wait.createToken({ timeout: "1h" });
    (approvalUrls[payload.tag] ??= []).push(token.url);
    const sent = await approvalSender.triggerAndWait({ tag: payload.tag, tokenId: token.id, url: token.url });
    const decision = await wait.forToken<{ ok: boolean }>(token);
    return { sent: sent.ok ? sent.output : "failed", approved: decision.ok };
  },
});

/**
 * A child whose payload carries a time, in a sequential body, after a call
 * to a Durable Object made directly in the body rather than in a step.
 */
export const spawnAfterRpc = task({
  id: "spawn-after-rpc",
  run: async (payload: { tag: string; waited: boolean }, ctx) => {
    const ns = (ctx.env as { RUNMILL: DurableObjectNamespace }).RUNMILL;
    try {
      await (await ns.get(ns.idFromName("spawn-after-rpc-probe")).fetch("https://probe/")).arrayBuffer();
    } catch {
      // Only that the body awaited it matters.
    }
    const child = { tag: payload.tag, at: Date.now() } as { tag: string };
    if (payload.waited) await trigLeaf.triggerAndWait(child);
    else await trigLeaf.trigger(child, { env: ctx.env });
    await wait.for(30);
    await wait.for(30);
    return "done";
  },
});

/**
 * Two run tokens minted side by side in a Worker body, then a trigger whose
 * payload carries a time. A Worker's mint is local signing, not engine work,
 * so the two do not count as concurrent and the trigger keeps its child.
 */
export const tokensThenTrigger = task({
  id: "tokens-then-trigger",
  run: async (payload: { tag: string }, ctx) => {
    const a = await trigLeaf.trigger({ tag: `${payload.tag}:a` }, { env: ctx.env });
    const b = await trigLeaf.trigger({ tag: `${payload.tag}:b` }, { env: ctx.env });
    await Promise.all([a.publicToken(), b.publicToken()]);
    await trigLeaf.trigger({ tag: payload.tag, at: Date.now() } as { tag: string }, { env: ctx.env });
    await wait.for(30);
    await wait.for(30);
    return "done";
  },
});

/** What a handle looks like in a body, and after a step returned it, on each pass. */
export const handleShapes: Record<string, unknown[]> = {};
export const handleShape = task({
  id: "handle-shape",
  run: async (payload: { tag: string }, ctx) => {
    const shape = (h: object) => {
      let read: string;
      try {
        read = typeof (h as { publicAccessToken?: unknown }).publicAccessToken;
      } catch {
        read = "throws";
      }
      return { keys: Object.keys(h).sort(), json: JSON.parse(JSON.stringify(h)), read };
    };
    const inBody = await trigLeaf.trigger({ tag: `${payload.tag}/body` }, { env: ctx.env });
    const kept = await ctx.step.do("keep", () => trigLeaf.trigger({ tag: `${payload.tag}/step` }, { env: ctx.env }));
    (handleShapes[payload.tag] ??= []).push({
      body: shape(inBody),
      kept: { ...shape(kept), handle: kept.constructor.name },
    });
    await wait.for(30);
    return "done";
  },
});

/** Two identical triggerAndWait calls, then waits, reporting the children. */
export const spawnTwice = task({
  id: "spawn-twice",
  run: async (payload: { tag: string }) => {
    const first = await trigLeaf.triggerAndWait({ tag: payload.tag });
    const second = await trigLeaf.triggerAndWait({ tag: payload.tag });
    await wait.for(30);
    await wait.for(30);
    return [first.ok, second.ok];
  },
});

/** A counted child that fails, alone on a queue of one slot. */
export const trigFailLeaf = task({
  id: "trig-fail-leaf",
  queue: { name: "trig-fail-solo", concurrency: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload: { tag: string }) => {
    trigCounts[payload.tag] = (trigCounts[payload.tag] ?? 0) + 1;
    throw new Error("child fails");
  },
});

/**
 * Trigger a child that fails inside a step whose first attempt fails after
 * the trigger, so the second attempt repeats a trigger whose child has
 * already settled.
 */
export const trigFailInStep = task({
  id: "trig-fail-in-step",
  run: async (payload: { tag: string; key?: string }, ctx) => {
    return ctx.step.do("send", { retry: { maxAttempts: 3, minDelay: "1500ms" } }, async ({ attempt }) => {
      const handle = await trigFailLeaf.trigger(
        { tag: payload.tag },
        { env: ctx.env, idempotencyKey: payload.key }
      );
      (trigSeen[payload.tag] ??= []).push(handle.runId);
      if (attempt === 1) throw new Error("flaky after the trigger");
      return handle.runId;
    });
  },
});

// An app that serves task code over HTTP, run in this isolate. Nothing below
// registers `appEcho` or `appParent` in the Worker: the engine reaches them
// through the app's route, and the route reaches the engine back through the
// Worker's own handler. `appControl.env` carries the bindings the test
// received, because a module has no bindings of its own.
export const appControl: {
  env?: unknown;
  passes: number;
  approvalPasses: number;
  /** `ctx.schedule` of each app-echo pass, by run id. */
  schedules: Map<string, ScheduleInfo | undefined>;
  /** Let the next trigger call from the app land, then throw in place of its reply. */
  dropTriggerReply?: boolean;
  /** Calls the app made to the engine to mint a token. */
  tokenCalls: number;
} = {
  tokenCalls: 0,
  passes: 0,
  approvalPasses: 0,
  schedules: new Map(),
};

export const appEcho = task({
  id: "app-echo",
  queue: { name: "app-lane", concurrency: 3 },
  run: async (payload: { text: string }, { step, logger, metadata, run, schedule }) => {
    appControl.passes += 1;
    appControl.schedules.set(run.id, schedule);
    logger.info("echoing", { text: payload.text });
    metadata.set("seen", payload.text);
    const upper = await step.do("upper", () => payload.text.toUpperCase());
    return { echoed: upper };
  },
});

/** An app task on a queue of two shards, so a registration has to find the right one. */
export const appFanout = task({
  id: "app-fanout",
  queue: { name: "app-fan", concurrency: 2, shards: 2 },
  run: async (payload: { n: number }, { step }) => {
    const doubled = await step.do("double", () => payload.n * 2);
    return { doubled };
  },
});

/**
 * An app task on a queue it names but does not configure. The Worker
 * configures that queue with three shards, which is the count a trigger routes
 * by and the count a registration has to wake.
 */
export const appWide = task({
  id: "app-wide",
  queue: "app-wide",
  run: async (payload: { n: number }, { step }) => {
    const tripled = await step.do("triple", () => payload.n * 3);
    return { tripled };
  },
});

export const appApproval = task({
  id: "app-approval",
  run: async (payload: { key: string }, { step, wait }) => {
    appControl.approvalPasses += 1;
    await step.do("ask", () => "asked");
    const decision = await wait.forToken<{ approved: boolean }>({ id: payload.key, timeout: "1m" });
    return decision.approved ? "approved" : "rejected";
  },
});

/** Served only by a connected runner a test starts. Not in any manifest here. */
export const gpuTask = task({
  id: "gpu-task",
  run: async (payload: { n: number; holdMs?: number }, { step, logger }) => {
    logger.info("gpu task", { n: payload.n });
    const squared = await step.do("square", async () => {
      if (payload.holdMs) await new Promise((r) => setTimeout(r, payload.holdMs));
      return payload.n * payload.n;
    });
    return { squared };
  },
});

/**
 * Holds the pass numbered `holdPass` (counted per run) of `gpu-queued` at its
 * start until `release` settles; `reached` fires when that pass gets there.
 * `step`, when set, also holds the "hold" step until it settles.
 */
export const gpuHold: {
  holdPass: number;
  passes: Map<string, number>;
  release: Promise<void> | undefined;
  reached: (() => void) | undefined;
  step: Promise<void> | undefined;
} = { holdPass: 0, passes: new Map(), release: undefined, reached: undefined, step: undefined };

/**
 * Served only by a connected runner, on a queue with one slot: holds a step,
 * then waits (on a token when given one), so the pass gives its slot back by
 * parking.
 */
export const gpuQueued = task({
  id: "gpu-queued",
  queue: queue({ name: "gpu-solo", concurrency: 1 }),
  run: async (payload: { holdMs: number; waitFor?: string; token?: string }, { step, run }) => {
    const seen = (gpuHold.passes.get(run.id) ?? 0) + 1;
    gpuHold.passes.set(run.id, seen);
    if (seen === gpuHold.holdPass) {
      gpuHold.reached?.();
      await gpuHold.release;
    }
    await step.do("hold", async () => {
      await Promise.all([new Promise((r) => setTimeout(r, payload.holdMs)), gpuHold.step]);
      return "held";
    });
    if (payload.token) return await wait.forToken<{ ok: boolean }>({ id: payload.token, timeout: "1m" });
    await wait.for(payload.waitFor ?? "1s");
    return "done";
  },
});

export const appParent = task({
  id: "app-parent",
  run: async (payload: { orderId: string }, ctx) => {
    // A child the Worker registers, and a plain trigger from an app pass.
    const child = await ctx.triggerAndWait("send-receipt", { orderId: payload.orderId, to: "a@b.c" });
    const fired = await sendDigest.trigger({ userId: `from-${payload.orderId}` });
    return { child, fired: fired.runId };
  },
});

/**
 * Trigger a Worker child from an app pass, then fail the body until its third
 * attempt, so the trigger line runs on three passes.
 */
export const appTrigRetry = task({
  id: "app-trig-retry",
  retry: { maxAttempts: 3, minDelay: "20ms" },
  run: async (payload: { tag: string }, ctx) => {
    const fired = await sendDigest.trigger({ userId: payload.tag });
    (trigSeen[payload.tag] ??= []).push(fired.runId);
    if (ctx.run.attempt < 3) throw new Error(`attempt ${ctx.run.attempt} fails`);
    return { runId: fired.runId, deduplicated: fired.deduplicated };
  },
});

/**
 * Mint a run token over HTTP from an app pass, then trigger a child whose
 * payload carries a time. The mint is engine work, so the trigger after it
 * is still matched by its order and keeps its child.
 */
export const appTokenThenTrigger = task({
  id: "app-token-then-trigger",
  retry: { maxAttempts: 3, minDelay: "20ms" },
  run: async (payload: { tag: string }, ctx) => {
    const first = await sendDigest.trigger({ userId: payload.tag });
    await first.publicToken();
    await sendDigest.trigger({ userId: `${payload.tag}:after`, at: Date.now() } as { userId: string });
    // Fail until the third attempt, so the calls run on three app passes.
    if (ctx.run.attempt < 3) throw new Error(`attempt ${ctx.run.attempt} fails`);
    return "done";
  },
});

export const ENGINE_URL = "https://app/admin/runmill";
const APP_URL = "https://bots.local/api/runmill";

/** The Worker's own handler, called in process, as the app's fetch. */
export const inProcessEngineFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const isTrigger = /\/api\/tasks\/[^/]+\/trigger$/.test(new URL(url).pathname);
  if (new URL(url).pathname.endsWith("/api/tokens")) {
    appControl.tokenCalls += 1;
    // A mint over the network settles in a later event-loop task; in
    // process it would not, and the body could not tell it from no I/O.
    await new Promise((r) => setTimeout(r, 1));
  }
  const res = await worker.fetch(new Request(url, init), appControl.env, ctx);
  if (isTrigger && appControl.dropTriggerReply && res.ok) {
    appControl.dropTriggerReply = false;
    throw new Error("trigger reply lost (test)");
  }
  return res;
};

export const appHandler = createServeHandler({
  tasks: [appEcho, appParent, appApproval, appFanout, appWide, appTrigRetry, appTokenThenTrigger, ...effectAppTasks],
  url: ENGINE_URL,
  apiKey: "rm_test_key",
  app: "bots",
  appUrl: APP_URL,
  region: "test",
  residentWaits: "10s",
  fetch: inProcessEngineFetch,
  env: { RUNMILL_URL: ENGINE_URL, RUNMILL_API_KEY: "rm_test_key", RUNMILL_APP_URL: APP_URL, RUNMILL_FETCH: inProcessEngineFetch },
});

/**
 * A second app, `once-app`, with one `once` step that holds inside its
 * callback until the test releases it. The engine reaches it through the
 * `apps.fetch` below, which keeps each signed pass request it sends, so a
 * test can deliver one pass to the app a second time, as a duplicate
 * delivery or a second runner would. Its engine calls go through the real
 * routes, and the `/starts` answers are recorded.
 */
const ONCE_APP_URL = "https://once.local/api/runmill";
export const onceControl: {
  /** Callback runs, by payload key. */
  runs: Record<string, number>;
  /** Called each time the callback starts. */
  reached?: () => void;
  /** Releases every callback held so far. */
  releases: Array<() => void>;
  /** Pass requests the engine sent to the app: body and signature. */
  dispatched: Array<{ body: string; signature: string }>;
  /** Status of each `/starts` answer. */
  startStatuses: number[];
  /** Set every start the app sends to this start time, so two starts collide. */
  startAt?: number;
} = { runs: {}, releases: [], dispatched: [], startStatuses: [] };

export const onceCharge = task({
  id: "once-charge",
  run: async (payload: { key: string }, { step }) =>
    step.do("charge", { once: true, retry: { maxAttempts: 1 } }, async () => {
      onceControl.runs[payload.key] = (onceControl.runs[payload.key] ?? 0) + 1;
      onceControl.reached?.();
      await new Promise<void>((r) => onceControl.releases.push(r));
      return "charged";
    }),
});

const onceEngineFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  if (!new URL(url).pathname.endsWith("/starts")) return inProcessEngineFetch(url, init);
  let body = init?.body;
  if (onceControl.startAt !== undefined) {
    const sent = JSON.parse(String(body)) as { entry: { startedAt: number } };
    sent.entry.startedAt = onceControl.startAt;
    body = JSON.stringify(sent);
  }
  const res = await inProcessEngineFetch(url, { ...init, body });
  onceControl.startStatuses.push(res.status);
  return res;
};

export const onceAppHandler = createServeHandler({
  tasks: [onceCharge],
  url: ENGINE_URL,
  apiKey: "rm_test_key",
  app: "once-app",
  appUrl: ONCE_APP_URL,
  region: "test",
  residentWaits: false,
  fetch: onceEngineFetch,
  env: { RUNMILL_URL: ENGINE_URL, RUNMILL_API_KEY: "rm_test_key", RUNMILL_APP_URL: ONCE_APP_URL, RUNMILL_FETCH: onceEngineFetch },
});

/** The engine's fetch to its apps: `once-app` by its URL, `bots` otherwise. */
async function appsFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!url.startsWith(ONCE_APP_URL)) return appHandler.fetch(new Request(url, init));
  const req = new Request(url, init);
  if (req.method === "POST") {
    onceControl.dispatched.push({ body: await req.clone().text(), signature: req.headers.get(HEADERS.signature) ?? "" });
  }
  return onceAppHandler.fetch(req);
}

// Chains a body makes through the SDK, under an emulated depth limit.
export { RunmillChain } from "./chain";

export const Runmill = createRunmill({
  // Longer than the five second keepalive a pass sends while a step runs,
  // so a slow step is not mistaken for a dead pass.
  apps: { fetch: appsFetch, sessionGraceMs: 8_000 },
  tasks: [
    sendReceipt,
    doomed,
    prodOnly,
    slowGreet,
    heartbeat,
    nightlyCleanup,
    upsertRow,
    importContacts,
    reporter,
    expense,
    auditTrail,
    batchImport,
    batchLeaf,
    batchEcho,
    batchFire,
    onboardingDrip,
    dripParent,
    sendDigest,
    schedEcho,
    schedStrict,
    generateReport,
    echoWhen,
    bulkNoop,
    bulkTarget,
    bulkGate,
    controlledNoop,
    spreadNoop,
    spreadBeat,
    signup,
    introspect,
    stubbornStep,
    approvals,
    awaitToken,
    rdSecret,
    rdDefault,
    rdOpen,
    driftShape,
    trigLeaf,
    trigThenWait,
    trigInStep,
    trigFailLeaf,
    trigFailInStep,
    trigFanOut,
    trigBesideStep,
    trigTwice,
    spawnFork,
    spawnDrifting,
    spawnAfterToken,
    approvalSender,
    approvalFlow,
    spawnAfterRpc,
    tokensThenTrigger,
    handleShape,
    spawnTwice,
    ...effectTasks,
    ...effectRetryTasks,
  ],
  queues: {
    emails: { concurrency: 10 },
    imports: { concurrency: 1 },
    // Configured without a task, so listings report it with zero depth.
    metered: { concurrency: 5, rateLimit: { max: 2, per: "1m" } },
    // Used only by the app's `app-wide` task, whose manifest leaves it at
    // its defaults: the shard count comes from here.
    "app-wide": { concurrency: 2, shards: 3 },
  },
  leaseTimeoutMs: 1_000, // Keep lease recovery short during test reloads.
  // A run index layout off the defaults (4 shards, 1h buckets) on purpose:
  // every reader of the index must read by the configured layout, and with
  // the defaults a reader that ignored it would still pass.
  index: { shards: 6, bucketMs: 2 * 3_600_000 },
  // Batch pacing turned right down, so every batch in these tests streams
  // through several append calls and drains over several alarm ticks without
  // needing thousands of runs to reach the real chunk sizes.
  batch: { appendChunk: 2, createChunk: 2 },
  // Bulk pacing turned down for the same reason: every action in these tests
  // resolves over several index scans and drains over several alarm ticks
  // without needing thousands of runs to reach the real slice sizes.
  bulk: { resolveSlice: 2, actChunk: 2 },
  alerts: {
    channels: { ops: captureChannel("ops"), oncall: captureChannel("oncall") },
    rules: [
      // Deliver every final failure so tests can match by run ID.
      { on: "run.failed", channels: ["ops"] },
      // A throttled rule keeps a group the ack and snooze routes can act on.
      { on: "run.failed", channels: ["oncall"], throttle: "1h" },
      { on: "queue.depth", channels: ["ops"], queue: "metered", threshold: 100 },
      { on: "run.drifted", channels: ["ops"] },
    ],
  },
});

const runmillApi = createRunmillHandler();

const worker = {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const apiResponse = await runmillApi(req, env);
      if (apiResponse) return apiResponse;

      const url = new URL(req.url);

      if (url.pathname === "/checkout") {
        // withRunmill supplies Worker bindings to the task handle.
        const { orderId, to } = (await req.json()) as { orderId: string; to: string };
        const run = await sendReceipt.trigger({ orderId, to });
        return Response.json({ runId: run.runId });
      }

      if (url.pathname === "/checkout-fire-and-forget") {
        const { orderId, to } = (await req.json()) as { orderId: string; to: string };
        // The trigger is intentionally unawaited; waitUntil keeps enqueueing alive.
        void sendReceipt.trigger({ orderId, to });
        return Response.json({ ok: true });
      }

      if (url.pathname === "/batch-outside") {
        // A batch started from request code, with no run around it. The
        // bindings come from withRunmill, like every other ambient API.
        const { rows } = (await req.json()) as { rows: number[] };
        const started = await batch.trigger(rows.map((row) => batchLeaf.with({ row })));
        return Response.json(started);
      }

      if (url.pathname === "/prod-only") {
        try {
          await prodOnly.trigger(undefined as void);
          return Response.json({ triggered: true });
        } catch (err) {
          if (err instanceof TaskDisabledError) {
            return Response.json({ disabled: true }, { status: 403 });
          }
          throw err;
        }
      }

      return new Response("not found", { status: 404 });
    });
  },
};

export default worker;
