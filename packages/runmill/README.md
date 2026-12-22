<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/appflare/runmill/main/docs/brand/logo-dark.svg">
    <img alt="Runmill" src="https://raw.githubusercontent.com/appflare/runmill/main/docs/brand/logo-light.svg" height="56">
  </picture>
</h1>

Runmill runs background tasks, schedules, and durable workflows on Cloudflare
Workers. Workflow state stays in Durable Objects in your Cloudflare account.

Runmill is a preview. Its APIs may change before 1.0.

## Requirements

- A Cloudflare Workers project with Durable Objects, configured by a
  `cloudflare.config.ts` (the `cf` CLI), a Wrangler config, or an Alchemy v2
  stack (`alchemy.run.ts`)
- The `nodejs_compat` compatibility flag
- Node.js 18 or newer when running the CLI

## Install

```sh
npm install runmill@next
npx runmill init
```

In a project with a `cloudflare.config.ts` (the `cf` CLI), `runmill init`
prints the lines to add: `runmill/cf` declares the Runmill class and the
variables Runmill reads, and the config needs `nodejs_compat` and a
compatibility date of 2025-11-17 or later. Otherwise it adds the `RUNMILL`
Durable Object binding, a SQLite migration, and `nodejs_compat` to a JSON
Wrangler config. It also creates a starter task
under `src/jobs`, or `jobs` when the project has no `src` directory. The
command leaves existing files alone. If `wrangler.jsonc` contains comments,
it writes the proposed config to `wrangler.runmill.jsonc` for you to review.
In an Alchemy project (an `alchemy.run.ts`), it prints the `runmill/alchemy`
lines for an Effect-native or an async Worker instead; see the
[Alchemy guide](https://runmill.dev/docs/guides/alchemy).

## Define a task

```ts
import { task, wait } from "runmill";

export const sendReceipt = task({
  id: "send-receipt",
  queue: "email",
  run: async (payload: { orderId: string; to: string }, { step }) => {
    await step.do("send", () => sendEmail(payload.to, payload.orderId));
    await wait.for("30 days");
    return { sent: true };
  },
});
```

`step.do` stores its result and reuses it when a run resumes. `wait.for`
persists the wake time, so the Worker invocation does not stay open while the
run waits.

Register every task and export the returned Durable Object class:

```ts
import { withRunmill } from "runmill";
import { createRunmill, createRunmillHandler } from "runmill/worker";
import { sendReceipt } from "./send-receipt";

export const Runmill = createRunmill({ tasks: [sendReceipt] });
const runmillHandler = createRunmillHandler();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return withRunmill(env, ctx, async () => {
      const response = await runmillHandler(request, env);
      if (response) return response;
      return new Response("Not found", { status: 404 });
    });
  },
};
```

The default handler path is `/admin/runmill`. It returns `undefined` for
requests outside that path, which lets the rest of your Worker handle them.

## Trigger and inspect runs

```ts
const run = await sendReceipt.trigger({
  orderId: "order_123",
  to: "customer@example.com",
});

console.log(run.runId);
const output = await run.result();
```

`trigger` needs the ambient context created by `withRunmill`. Code outside a
request or task can pass `{ env }` in the trigger options. `run.result()`
polls until the run completes, fails, or reaches its 30-second default
timeout. Browser clients should use the realtime APIs instead.

Trigger options include `delay`, `idempotencyKey`, `tags`, `queue`, and
`force`. Tasks can declare a Standard Schema-compatible `schema` to validate
and transform every payload before the run starts.

## Authentication and environments

Set `RUNMILL_API_KEY` for deployed Workers. Under `cf`, the first deploy
passes it with `cf deploy --secrets-file`. Production API routes return 403
when neither `RUNMILL_API_KEY` nor `RUNMILL_SIGNING_KEY` is configured.
Non-production environments without an API key run in open mode;
`RUNMILL_OPEN=loopback` limits that to requests to `localhost`.

Use `publicToken` or `RunHandle.publicToken()` to give a browser access to one
run, tag, task trigger, or waitpoint. Public tokens use
`RUNMILL_SIGNING_KEY`, falling back to `RUNMILL_API_KEY`.

Runmill selects the environment name from `RUNMILL_ENV`, then
`WORKERS_CI_BRANCH`, then `"production"`. Under `cf`, set `RUNMILL_ENV` with
`runmill/cf`'s `environment` option: `cf` drops variables its config does not
declare, including a `RUNMILL_ENV` line in `.dev.vars`.

## Package entry points

| Import | Purpose |
| --- | --- |
| `runmill` | Tasks, schedules, queues, handlers, tokens, and run queries |
| `runmill/worker` | `createRunmill` and `createRunmillHandler`, which need the Workers runtime |
| `runmill/cf` | Runmill's `exports` and `env` entries for a `cloudflare.config.ts` |
| `runmill/alchemy` | Runmill's bindings for an Alchemy v2 Worker, and the Effect Durable Object that hosts it in an Effect-native one |
| `runmill/alerts` | Slack, Discord, webhook, and email alert channels |
| `runmill/client` | Typed HTTP client and realtime subscriptions |
| `runmill/react` | React hooks for run and tag subscriptions |
| `runmill/test` | Test engine with virtual time and failure injection |
| `runmill/effect` | Tasks, steps, waits, and triggers as Effect v4 programs (needs `effect` `>=4.1 <5`) |
| `runmill/effect/test` | The test engine as an Effect layer, with its controls as Effects |

[Documentation](https://runmill.dev)

## License

MIT
