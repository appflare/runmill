# Runmill with the cf CLI

A Worker set up the way `cf init` sets one up, with the Cloudflare Vite
plugin, that hosts Runmill. `cloudflare.config.ts` declares the Runmill
Durable Object class through `runmill/cf`, and `src/index.ts` exports the class
and mounts the dashboard and HTTP API at `/admin/runmill`. No binding names the
class: Runmill reaches it through `ctx.exports`, which needs a compatibility
date of 2025-11-17 or later.

[`examples/cf-wrangler`](../cf-wrangler) is the same Worker without the Vite
plugin, as `cf migrate` leaves a project: `cf dev` runs Wrangler there, and its
dev script passes `--mode development`, since Wrangler's bundler gives the
config no mode otherwise.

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
authentication locally. Tokens are signed with the API key; pass
`signingKey: true` to `runmill()` to declare a separate `RUNMILL_SIGNING_KEY`.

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

With no URL set, the CLI calls port 5173, because `package.json` lists
`@cloudflare/vite-plugin`; pass `--url` or set `RUNMILL_URL` for another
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
echo '{"RUNMILL_API_KEY": "<a long random key>"}' > .secrets.json
cf deploy --secrets-file .secrets.json
```

`cf` refuses to deploy while a declared secret has no value, and a Worker that
does not exist yet cannot have a secret set in advance, so the first deploy
passes them in a file (JSON or `.env` format; `.secrets.json` is
gitignored). Add `RUNMILL_SIGNING_KEY` to it when the config passes
`signingKey: true`. Once the Worker exists,
`cf workers secrets update RUNMILL_API_KEY --worker runmill-example-cf` changes
the key.
