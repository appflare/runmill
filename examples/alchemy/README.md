# Runmill on an Effect-native Alchemy Worker

A Worker written the Effect way with [Alchemy](https://alchemy.run) v2
(`Cloudflare.Worker<Api>()(...)`), whose tasks are Effects from
`runmill/effect`. Alchemy generates the Worker's entry, so the module cannot
export the Runmill class itself: `RunmillAlchemy.engine(...)` in
`src/jobs/runmill.ts` hosts the engine as an Effect Durable Object, bound as
`RUNMILL`, and `runmill.mount` answers the dashboard and HTTP API at
`/admin/runmill` in front of the app's own routes.

- `src/jobs/tasks.ts`: `approve-order` reserves stock in a step that fails its
  first attempt and retries, sleeps two seconds, waits on a token, then
  triggers `notify-warehouse` and waits for it. The `Inventory` service comes
  from the layer given to `Runmill.provide`.
- `src/jobs/tasks.ts` also defines `stock-check`, a daily schedule, which
  `runmill.mount` arms on the Worker's first request.
- `src/jobs/runmill.ts`: the engine and its tasks.
- `src/worker.ts`: the Worker. Its props spread `runmill.env()`, its
  construction yields `runmill.durableObject`, and `fetch` is the app's
  router piped through `runmill.mount`. `POST /orders/:orderId` shows an app
  route triggering a task.

[`examples/alchemy-async`](../alchemy-async) is the same with an async
Worker (`main` and `env`), which exports the class as under Wrangler.

## Run it locally

From the repository root:

```sh
bun install
cd examples/alchemy
bun run dev
```

`alchemy dev` needs no Cloudflare account. Open
[http://localhost:1337/admin/runmill](http://localhost:1337/admin/runmill)
(Alchemy takes the next free port when 1337 is busy, and prints it).

Under `alchemy dev` the bindings name the environment `development` and bind
no API key, so the API is open to requests to `localhost`
(`RUNMILL_OPEN=loopback`). The compatibility date is 2026-11-01, the newest
the local runtime of alchemy 2.0.0-beta.87 accepts. Use a stage of your own
for dev (the default, `dev_<your user name>`, is one): `alchemy dev` on a
deployed stage replaces its live Worker, runs and all.

## Trigger the task

```sh
bun runmill trigger approve-order --payload '{"orderId": "o-1"}'
curl -s -X POST localhost:1337/orders/o-2          # the same, from an app route
# Each run waits up to a day for its approval: give both.
for id in o-1 o-2; do
  curl -s -X POST localhost:1337/admin/runmill/api/waitpoints/approve-$id/complete \
    -H 'content-type: application/json' -d '{"approved": true}'
done
bun runmill runs
bun runmill trace <run-id>
```

With no URL set, the CLI reads the URL `alchemy dev` recorded in `.alchemy`
for the Worker that binds the Runmill class.

## Deploy

Not run as part of Runmill's tests. `alchemy deploy --stage prod` leaves the
environment unnamed, which Runmill treats as `production`, and binds
`RUNMILL_API_KEY`, a key Alchemy generates once and keeps in the stage's
state. Read it with
`npx alchemy state read RunmillExample/prod/RunmillApiKey` (the
`__redacted__` value under `attr.text`; with this example's local state it is
in `.alchemy/`, which stays out of git), or pass `runmill.env({ apiKey })` to
use your own. See the
[Alchemy guide](https://runmill.dev/docs/guides/alchemy#deploy).
