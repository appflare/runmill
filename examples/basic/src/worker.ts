/**
 * A complete Runmill Worker with tasks, one Durable Object class, the
 * dashboard and API handler, and application routes that trigger work.
 *
 * Run `bun install && bun run dev`, then open
 * http://localhost:8787/admin/runmill.
 *
 * Runmill replays a task from the start after a wait, retry, restart, or
 * deployment. A completed `step.do` returns its stored result during replay.
 * Code outside steps may run again, so put emails, charges, API calls, and
 * other side effects inside steps.
 */
import { z } from "zod";
import {
  createRunmill,
  createRunmillHandler,
  logger,
  metadata,
  queue,
  batch,
  reconcileSchedules,
  schedule,
  stream,
  task,
  wait,
  withRunmill,
} from "runmill/worker";
import { webhook } from "runmill/alerts";


// Tasks can share these queue handles, use an inline concurrency setting, or
// use their default per-task queue.
// The rate limit caps how fast the queue starts runs, whatever the
// concurrency budget allows.
export const emails = queue({
  name: "emails",
  concurrency: 10,
  rateLimit: { max: 20, per: "10s" },
});
export const priority = queue({ name: "priority", concurrency: 50, shards: 10 });

export const sendReceipt = task({
  id: "send-receipt",
  queue: emails,
  // Runmill validates this Standard Schema before enqueueing. Invalid direct
  // triggers throw, and invalid HTTP triggers return 400. The task receives
  // the parsed value with defaults applied.
  schema: z.object({
    orderId: z.string(),
    to: z.string().includes("@"),
    locale: z.enum(["en", "he"]).default("en"),
  }),
  run: async (payload, ctx) => {
    logger.info("sending receipt", { orderId: payload.orderId, attempt: ctx.run.attempt });
    return { sent: true, to: payload.to, locale: payload.locale };
  },
});

export const onboardingDrip = task({
  id: "onboarding-drip",
  run: async (payload: { userId: string }, { step }) => {
    // Step results persist across the wait and replay.
    await step.do("welcome-email", () => `welcome:${payload.userId}`);
    await wait.for("2 minutes"); // the run parks without keeping a process active
    await step.do("nudge-email", () => `nudge:${payload.userId}`);
    return { done: true };
  },
});

export const generateReport = task({
  id: "generate-report",
  run: async (payload: { prompt: string }, { step }) => {
    const words = await step.do("gather", () => payload.prompt.split(" "));
    metadata.set("phase", "generating");
    for (const word of words) {
      // Stream chunks persist and also reach current dashboard subscribers.
      await stream("report", [`${word} `]);
      await new Promise((r) => setTimeout(r, 150));
    } 
    metadata.set("phase", "done");
    metadata.append("timeline", "report-finished");
    logger.error("report-finished");
    logger.info("report-finished");
    logger.warn("report-finished");
    logger.debug("report-finished");

    return { words: words.length, phase: metadata.get("phase") };
  },
});

export const approveExpense = task({
  id: "approve-expense",
  run: async (payload: { amount: number }) => {
    // Send this URL to the person or service that should resume the run.
    // A JSON POST to the URL becomes the result of wait.forToken.
    const token = await wait.createToken({ timeout: "7 days" });
    metadata.set("approveUrl", token.url);
    const decision = await wait.forToken<{ approved: boolean; by: string }>(token);
    return decision.approved
      ? `$${payload.amount} approved by ${decision.by}`
      : `$${payload.amount} rejected`;
  },
});

export const flaky = task({
  id: "flaky-import",
  retry: { maxAttempts: 3, minDelay: "5s" },
  run: async (payload: { rows: number }, { step }) =>
    step.do("upsert", ({ attempt }) => {
      // The step callback sees its own attempt number.
      if (attempt < 2 && Math.random() < 0.8) throw new Error("transient database hiccup");
      return { imported: payload.rows, attempts: attempt };
    }),
});

export const alwaysFails = task({
  id: "always-fails",
  retry: { maxAttempts: 2, minDelay: "2s" },
  run: async (_p: void, { step }) =>
    step.do("call-legacy-api", () => {
      throw new Error("legacy API returned 500");
    }),
});

// The same task as examples/cf, which the end-to-end test in
// packages/runmill/test-e2e drives under both dev servers: it fails its first
// step attempt, retries a second later, sleeps, then parks on a token whose
// id comes from the order, completed by
// POST /admin/runmill/api/waitpoints/approve-<orderId>/complete.
export const approveOrder = task({
  id: "approve-order",
  retry: { maxAttempts: 3, minDelay: "1s", backoff: "fixed" },
  run: async (payload: { orderId: string }, { step }) => {
    const reserved = await step.do("reserve-stock", ({ attempt }) => {
      if (attempt === 1) throw new Error("stock service timed out");
      return { orderId: payload.orderId, attempts: attempt };
    });
    await wait.for("2 seconds");
    const decision = await wait.forToken<{ approved: boolean }>({
      id: `approve-${payload.orderId}`,
      timeout: "1 day",
    });
    return { ...reserved, approved: decision.approved };
  },
});

export const heartbeat = schedule({
  id: "heartbeat",
  every: "1.5m",
  // Schedules run in every environment by default. Use
  // `enabled: (env) => env.isProduction` for production-only work.
  run: async ({ scheduledAt }) => scheduledAt.toISOString(),
});

export const mendy = task({
  id: "mendy",
  run: async () => {
    const stopLogAfterXAmountOfLogs = 10;
    let logsCount = 0;
    const startTime = new Date();
    while (true) {
      await wait.for("1s");
      logger.info(`mendy: ${new Date().toISOString()}`);
      logsCount++;
      if (logsCount >= stopLogAfterXAmountOfLogs) {
        break;  
      }
    }
    const endTime = new Date();
    const duration = endTime.getTime() - startTime.getTime();
    logger.info(`mendy: duration: ${duration}ms`);
  }
});

export const Runmill = createRunmill({
  tasks: [
    sendReceipt,
    onboardingDrip,
    generateReport,
    approveExpense,
    flaky,
    alwaysFails,
    approveOrder,
    heartbeat,
    mendy,
  ],
  // sendReceipt registers `emails`. The trigger-time override is the only
  // use of `priority`, so it must be listed here.
  queues: [priority],
  alerts: {
    channels: {
      // Set RUNMILL_ALERT_WEBHOOK to a receiver URL. Without it, the activity
      // log records each attempted delivery as failed.
      ops: webhook({ url: { secret: "RUNMILL_ALERT_WEBHOOK" } }),
    },
    rules: [{ on: "run.failed", channels: ["ops"], throttle: "15m" }],
  },
});

const runmillApi = createRunmillHandler();

// The first request in each isolate reconciles schedules, and tries again a
// minute after a refusal (an object still on another Worker version) or a
// failure. Reconciliation is idempotent.
let nextReconcile = 0;

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    if (Date.now() >= nextReconcile) {
      nextReconcile = Infinity;
      ctx.waitUntil(
        reconcileSchedules(env).then(
          (r) => { nextReconcile = r.refused.length + r.failed.length > 0 ? Date.now() + 60_000 : Infinity; },
          () => { nextReconcile = Date.now() + 60_000; }
        )
      );
    }
    return withRunmill(env, ctx, async () => {
      const handled = await runmillApi(req, env);
      if (handled) return handled;

      const url = new URL(req.url);

      if (url.pathname === "/checkout") {
        const vip = url.searchParams.get("vip") === "1";
        const run = await sendReceipt.trigger(
          { orderId: crypto.randomUUID().slice(0, 8), to: "customer@example.com" },
          // VIP checkouts override the task's default queue.
          vip ? { queue: priority } : {}
        );
        // A browser can pass publicAccessToken to runmill/react to follow this
        // run without receiving the API key.
        return Response.json({ runId: run.runId, token: run.publicAccessToken });
      }

      if (url.pathname === "/demo") {
        // Create one run for each example task.
        const [receipt, drip, report, expense, imported, failing] = await Promise.all([
          sendReceipt.trigger({ orderId: "demo-1", to: "a@example.com" }),
          onboardingDrip.trigger({ userId: "user-42" }, { idempotencyKey: "demo-1", tags: ["demo"] }),
          generateReport.trigger({ prompt: "quarterly revenue is up and to the right" }),
          approveExpense.trigger({ amount: 120 }),
          flaky.trigger({ rows: 500 }),
          alwaysFails.trigger(),
        ]);
        return Response.json({
          seeded: {
            receipt: receipt.runId,
            drip: drip.runId,
            report: report.runId,
            expense: expense.runId,
            imported: imported.runId,
            failing: failing.runId,
          },
          // Once parked, the expense run stores its approval URL in metadata.
          // Read the run, then POST {"approved":true,"by":"you"} to that URL.
          expenseRun: expense.runId,
        });
      }

      return new Response("Runmill example. Open /admin/runmill or GET /demo.", {
        status: 404,
      });
    });
  },
};
