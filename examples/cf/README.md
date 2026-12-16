# Runmill with the cf CLI

A Worker set up the way `cf init` sets one up, with the Cloudflare Vite
plugin, that hosts Runmill. `cloudflare.config.ts` declares the Runmill
Durable Object through `runmill/cf`, and `src/index.ts` exports the class and
mounts the dashboard and HTTP API at `/admin/runmill`.

`cf init` also adds Vite+ (`vite-plus`) for formatting and linting; this
example uses plain Vite and Vitest instead, so it shares the workspace's
TypeScript.

## Run it locally

From the repository root:

```sh
bun install
cd examples/cf
bun run dev
```

`cf dev` starts Vite. Open
[http://localhost:5173/admin/runmill](http://localhost:5173/admin/runmill).
Vite listens on `localhost` over IPv6 only, so `127.0.0.1:5173` is refused.

The config names the local environment `development` (`cf dev` runs in
development mode), so the API is open without a key. `cf` exposes only the
variables a config declares, also during `cf dev`: a `RUNMILL_ENV` line in
`.dev.vars` would not reach the Worker. `cf dev` warns that the declared
`RUNMILL_API_KEY` secret is missing; put it in `.dev.vars` to test
authentication locally.

## Trigger the task

The `approve-order` task fails its first step attempt on purpose, retries it a
second later, sleeps two seconds, then waits on a token whose id comes from
the order:

```sh
bun runmill trigger approve-order --payload '{"orderId": "o-1"}'
bun runmill runs
curl -s -X POST localhost:5173/admin/runmill/api/waitpoints/approve-o-1/complete \
  -H 'content-type: application/json' -d '{"approved": true}'
bun runmill trace <run-id>
```

The CLI finds the dev server on port 5173 by itself; pass `--url` for another
address.

## Test it

```sh
bun run test
```

`vitest.config.ts` uses `@cloudflare/vitest-plugin` with
`cloudflareTest({ config: true })`, which reads `cloudflare.config.ts`, and the
test drives the task with `runmill/test`.

## Deploy

```sh
cf deploy --secrets-file .secrets.json   # {"RUNMILL_API_KEY": "<a long random key>"}
```

Or set the key on a deployed Worker with
`cf workers secrets update RUNMILL_API_KEY --worker runmill-example-cf`. The
deployed API refuses requests until the key is set.
