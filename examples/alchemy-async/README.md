# Runmill on an async Alchemy Worker

A Worker declared with [Alchemy](https://alchemy.run) v2 the async way
(`Cloudflare.Worker("Jobs", { main, env })`). Its `main` module,
`src/worker.ts`, exports the Runmill class from `createRunmill` and mounts the
dashboard and HTTP API at `/admin/runmill`, as under Wrangler.
`alchemy.run.ts` spreads `RunmillAlchemy.env()` from `runmill/alchemy` into
the Worker's `env`: the `RUNMILL` Durable Object binding, version metadata and
Runmill's variables.

The `approve-order` task in `src/tasks.ts` fails its first step attempt on
purpose, retries it, sleeps two seconds, waits on a token, then triggers
`notify-warehouse` and waits for it.

[`examples/alchemy`](../alchemy) is the same with an Effect-native Worker and
Effect tasks.

## Run it locally

From the repository root:

```sh
bun install
cd examples/alchemy-async
bun run dev
```

`alchemy dev` needs no Cloudflare account. Open
[http://localhost:1337/admin/runmill](http://localhost:1337/admin/runmill).
The environment is `development` and the API open without a key.

```sh
bun runmill trigger approve-order --payload '{"orderId": "o-1"}'
curl -s -X POST localhost:1337/admin/runmill/api/waitpoints/approve-o-1/complete \
  -H 'content-type: application/json' -d '{"approved": true}'
bun runmill trace <run-id>
```

## Deploy

Not run as part of Runmill's tests. `alchemy deploy --stage prod` makes the
Worker `production` and binds an API key Alchemy generates and keeps in the
stage's state: `npx alchemy state read RunmillAsyncExample/prod/RunmillApiKey`
shows it (the `__redacted__` value under `attr.text`).
`RunmillAlchemy.env({ apiKey })` takes your own. Use another stage for
`alchemy dev`: on a deployed stage it replaces the live Worker, runs and all.
See the [Alchemy guide](https://runmill.dev/docs/guides/alchemy#deploy).
