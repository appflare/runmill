# Runmill with the cf CLI on Wrangler's bundler

The Worker from [`examples/cf`](../cf) in the layout `cf migrate` leaves a
project: a `cloudflare.config.ts`, and no `@cloudflare/vite-plugin` in
`package.json`. `cf dev` then builds and serves the Worker with Wrangler
rather than Vite, on port 8787. `wrangler` is a dev dependency here.

The differences from `examples/cf`:

- `cloudflare.config.ts` names the entrypoint by path
  (`entrypoint: "./src/index.ts"`) rather than importing it.
- Wrangler's bundler passes the config no `mode` unless asked, so the dev
  script is `cf dev --mode development`. Without the flag, the config's
  `mode === "development"` test fails, the environment is `"production"`, and
  the API stays locked until `RUNMILL_API_KEY` is set.
- The task is defined in `src/index.ts`, with everything imported from
  `runmill/worker`.

## Run it locally

From the repository root:

```sh
bun install
cd examples/cf-wrangler
bun run dev
```

Open [http://localhost:8787/admin/runmill](http://localhost:8787/admin/runmill).

## Trigger the task

```sh
bun runmill trigger approve-order --payload '{"orderId": "o-1"}'
bun runmill runs
curl -s -X POST localhost:8787/admin/runmill/api/waitpoints/approve-o-1/complete \
  -H 'content-type: application/json' -d '{"approved": true}'
bun runmill trace <run-id>
```

With no URL set, the CLI calls port 8787, because `package.json` lists no
`@cloudflare/vite-plugin`.

## Deploy

As in [`examples/cf`](../cf#deploy): the first `cf deploy` passes the declared
secrets with `--secrets-file`. We have not yet run that deploy.
