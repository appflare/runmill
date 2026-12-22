<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img alt="Runmill" src="docs/brand/logo-light.svg" height="56">
  </picture>
</h1>

Runmill runs background jobs, schedules, and durable workflows inside your
Cloudflare account. Your Worker contains the execution engine, HTTP API, and
dashboard. Run state stays in Durable Object storage. Task code runs in the
Worker, or in any app that answers HTTP: a Next.js route on Vercel, a container
with Chromium in it, a Node.js server of your own.

> Runmill is pre-release software. The package and its APIs may change before
> 1.0, and it is not ready for production workloads yet.

## Quickstart

Install the package and initialize a Worker project, run by the `cf` CLI or by
Wrangler:

```bash
npm install runmill@next
npx runmill init
```

In a `cf` project, the initializer prints the lines `cloudflare.config.ts`
needs: `runmill/cf` declares the Runmill Durable Object class and the variables
Runmill reads, and Runmill reaches the class through `ctx.exports`, which needs
a compatibility date of 2025-11-17 or later. In a Wrangler project, it adds the
`RUNMILL` Durable Object binding, its SQLite migration, and the
`nodejs_compat` compatibility flag to your Wrangler config; if a JSONC config
contains comments, it writes its proposed config to `wrangler.runmill.jsonc`
so it does not overwrite those comments. Either way it creates a starter task
and the Runmill entry module.

The generated task looks like this:

```ts
import { task, wait } from "runmill";

export const sendReceipt = task({
  id: "send-receipt",
  queue: "emails",
  run: async (payload: { orderId: string; to: string }, { step }) => {
    const pdf = await step.do("render", () => renderPdf(payload.orderId));
    await step.do("send", () => sendEmail(payload.to, pdf));
    await wait.for("30 days"); // the run parks until its Durable Object alarm fires
    await step.do("follow-up", () => sendFollowUp(payload.to));
    return { sent: true };
  },
});
```

Export the generated `Runmill` class from your Worker entry with
`createRunmill` from `runmill/worker`, mount the Runmill handler, then start
local development:

```bash
npx cf dev       # cf with the Cloudflare Vite plugin
npx wrangler dev # Wrangler
```

The dashboard is available at
[`http://localhost:5173/admin/runmill`](http://localhost:5173/admin/runmill)
under `cf dev` with the Vite plugin, and at
[`http://localhost:8787/admin/runmill`](http://localhost:8787/admin/runmill)
under `wrangler dev` or `cf dev --mode development` on Wrangler's bundler.
Read the [quickstart](https://runmill.dev/docs/quickstart) for the Worker entry
code and deployment setup.

## Run tasks in your app

The Worker can be the engine alone. Serve tasks from a Next.js app with one
route file, and the Worker dispatches each pass to it over HTTP. Steps, logs,
spans, and streams land in the same run as they happen.

```ts
// app/api/runmill/route.ts
import { serve } from "runmill/next";
import * as jobs from "@/jobs";
export const { GET, POST, PUT } = serve({ tasks: jobs });
```

Set `RUNMILL_URL` and `RUNMILL_API_KEY` on the app. `runmill/node` does the
same for a container or a plain Node.js server. Read
[Run tasks in your app](https://runmill.dev/docs/guides/apps).

## Execution model

Runmill replays a task after a wait, retry, process restart, or deployment.
`step.do` stores a completed step's result in the run's Durable Object. On the
next pass, that step returns the stored result instead of calling its callback
again. Put email sends, charges, database writes, and other side effects inside
steps. Code outside a step may run more than once.

`wait.for` and external waitpoints park the run. No JavaScript process remains
active while it waits. A Durable Object alarm wakes the run when it can
continue.

## Included APIs

- Tasks accept TypeScript payload types or any Standard Schema compatible
  validator. Triggers can set an idempotency key, delay, tags, or queue.
- Named queues limit concurrency. A waiting parent releases its queue slot, so
  child runs can use the same queue.
- Schedules accept cron expressions or intervals such as `every: "15m"`.
  Applications can also create schedules at runtime.
- The HTTP API can trigger tasks, inspect runs, complete waitpoints, and stream
  updates over WebSockets.
- `runmill/client` provides a typed server-side client. `runmill/react`
  provides browser hooks that use scoped tokens instead of an API key.
- `runmill/test` runs the engine under Vitest and can advance time, inject step
  failures, and complete waitpoints.
- Completed runs remain for 14 days and failed runs for 60 days by default.
  Retention can archive summaries to R2 before deletion.

The full guides and API reference are at
[`runmill.dev/docs`](https://runmill.dev/docs).

## Production setup

Give the Worker a `RUNMILL_API_KEY` secret: with `cf`, pass it on the first
deploy (`cf deploy --secrets-file`); with Wrangler, `wrangler secret put
RUNMILL_API_KEY`. See [Deploying](https://runmill.dev/docs/guides/deploy). The API rejects
production requests when neither an API key nor a signing key is configured.
The embedded dashboard does not add its own login page, so protect its route
with your Worker middleware or Cloudflare Access.

Set `RUNMILL_PUBLIC_URL` when waitpoint URLs must be absolute. Use
`RUNMILL_ENV` to give preview or development deployments a separate Runmill
environment; under `cf`, set it with `runmill/cf`'s `environment` option, since
`cf` passes the Worker only the variables its config declares.

## Repository

| Path | Contents |
| --- | --- |
| `packages/runmill` | SDK, handler, CLI, clients, and embedded dashboard assets |
| `packages/engine` | Replay engine and Durable Object implementation |
| `packages/dashboard` | Dashboard application source |
| `apps/web` | Documentation site |
| `docs` | [Verifying a performance change](docs/verification.md), and designs reviewed before code, such as [auth](docs/design/auth.md) |
| `examples/basic` | Runnable Worker with tasks, a schedule, alerts, streams, and a waitpoint, run with Wrangler |
| `examples/cf` | A Worker configured with `cloudflare.config.ts` and run with `cf dev` on the Vite plugin |
| `examples/cf-wrangler` | The same Worker without the Vite plugin, run with `cf dev --mode development` on Wrangler's bundler |

```bash
bun install
bun run build
bun run test
bun run typecheck
```

## Credits

The dashboard includes code adapted from
[workbench](https://github.com/pontusab/workbench) by Pontus Abrahamsson under
the MIT License.

## License

[MIT](LICENSE)
