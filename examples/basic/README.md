# Basic Runmill example

This Worker demonstrates schema validation, queues, durable steps, waitpoints,
streams, retries, a schedule, alerts, and the embedded dashboard. The complete
application is in `src/worker.ts`.

It is configured with `wrangler.jsonc` and run with Wrangler. For a Worker the
`cf` CLI runs, configured with `cloudflare.config.ts`, see
[`examples/cf`](../cf) and [`examples/cf-wrangler`](../cf-wrangler).

## Run it locally

From the repository root:

```sh
bun install
cd examples/basic
bun run dev
```

Open [http://localhost:8787/admin/runmill](http://localhost:8787/admin/runmill).

The local config sets `RUNMILL_ENV` to `dev` and does not set an API key, so
the API is open. To test authentication locally, copy `.dev.vars.example` to
`.dev.vars`, uncomment `RUNMILL_API_KEY`, and restart Wrangler. Production
deployments reject API requests until you set this secret:

```sh
bunx wrangler secret put RUNMILL_API_KEY
```

## Create sample runs

```sh
curl -s localhost:8787/demo | jq
```

The route starts these six tasks:

| Task | Behavior |
| --- | --- |
| `send-receipt` | Zod validates and parses the payload before enqueueing it. The task uses the `emails` queue. |
| `onboarding-drip` | The run parks for two minutes between steps. No Worker process remains active during the wait. |
| `generate-report` | The `report` stream sends words to the run page as they arrive. Its `metadata.phase` value changes from `generating` to `done`. |
| `approve-expense` | The run creates an external waitpoint and stores its approval URL in metadata. |
| `flaky-import` | The first step attempt can fail. The callback reads its attempt number and retries. |
| `always-fails` | The step exhausts two attempts, fails the run, and matches the alert rule. |

## Read the runs in the dashboard

The six runs above are enough to fill most of the dashboard. Open
[the runs list](http://localhost:8787/admin/runmill/runs) and click into a row,
then work through these:

- **Run detail for `onboarding-drip`.** The trace waterfall draws the two
  minute wait as a hatched, parked span: no slot is held and nothing bills for
  it. Select the span to read its duration and `0ms parked`.
- **Run detail for `flaky-import`.** The `upsert` step draws one bar per
  execution: a failed bar, the backoff as empty axis between them, then the bar
  that succeeded. Select the failed bar to read its error card.
- **Metrics.** The stacked area splits the six runs by status, and Duration per
  task ranks them by p50 and p95.
- **Tokens.** The `approve-expense` run parks on a token, so it appears under
  Outstanding until something completes it. Completing it from that page does
  the same thing as the `curl` below.

## Complete the expense waitpoint

The expense run writes `approveUrl` to its metadata before it parks. The URL
contains a token scoped to that waitpoint. Anyone who has the URL can complete
the waitpoint, so treat it as a secret.

```sh
EXPENSE=$(curl -s localhost:8787/demo | jq -r .expenseRun)
sleep 2
URL=$(curl -s localhost:8787/admin/runmill/api/runs/$EXPENSE | jq -r '.run.metadata.approveUrl' | jq -r .json)
curl -s -X POST "localhost:8787$URL" \
  -H 'content-type: application/json' \
  -d '{"approved": true, "by": "mendy"}'
```

The task resumes with the posted JSON and returns
`"$120 approved by mendy"`. A Slack action, email link, or webhook can post to
the same URL.

## Try payload validation

This request returns a 400 response with Zod issues. It does not enqueue a run.

```sh
curl -s -X POST localhost:8787/admin/runmill/api/tasks/send-receipt/trigger \
  -H 'content-type: application/json' \
  -d '{"payload": {"orderId": 1, "to": "nope"}}'
```

## Trigger from application code

The `/checkout` route calls `sendReceipt.trigger` inside the Worker. Add
`?vip=1` to override the task's default queue with the `priority` queue.
The response also contains a scoped token that a browser can use to follow the
run.

```sh
curl -s localhost:8787/checkout | jq
curl -s "localhost:8787/checkout?vip=1" | jq
```

## Use the CLI

These commands call the same HTTP API. This workspace uses a Bun script because
the local package binary is not installed globally.

```sh
bun runmill trigger send-receipt --payload '{"orderId": "cli-1", "to": "you@example.com"}'
bun runmill runs
bun runmill cancel <run-id>
bun runmill replay <run-id>
bun runmill queues
bun runmill queues pause emails
bun runmill queues resume emails
```

An installed project can use `npx runmill` instead.

The `emails` queue carries `rateLimit: { max: 20, per: "10s" }`, so
`runmill queues` shows its limit next to its depth. Pausing it holds new
receipts in the queue: trigger one, watch the pending count rise, then resume
and watch it drain. The dashboard's Queues page shows the same rows and has a
pause and resume button each, as does `GET /admin/runmill/api/queues`.

## Send a test alert

The `always-fails` task matches the `run.failed` rule. The rule groups
repeated notifications for the same task and error for 15 minutes.

Set `RUNMILL_ALERT_WEBHOOK` in `.dev.vars` to a receiver such as
[webhook.site](https://webhook.site), restart Wrangler, then call `/demo`.
You can also send a test notification:

```sh
curl -s -X POST localhost:8787/admin/runmill/api/alerts/test \
  -H 'content-type: application/json' \
  -d '{"channel": "ops"}' | jq
```

The dashboard's Alerts page and
`GET /admin/runmill/api/alerts/activity` show delivery history.

## Inspect the schedule

The `heartbeat` schedule runs every 90 seconds (`every: "1.5m"`) in each
environment. The first request in a new Worker isolate reconciles the schedule.
Its next run appears on the dashboard's Schedules page, which also has a
**Kick** button that re-arms a schedule whose alarm went missing.

## Deploy

```sh
bunx wrangler secret put RUNMILL_API_KEY
bunx wrangler deploy
```

Pass `Authorization: Bearer <key>` to HTTP requests against the deployed
Worker, or pass `--key` to the CLI. Set `RUNMILL_PUBLIC_URL` in Wrangler
`vars` if waitpoint URLs need the deployed origin.
