# Engine Worker plus a Node.js app

The Worker in `src/` holds the engine, API, and dashboard and registers no
tasks. The app in `app/` defines the tasks and serves them with `runmill/node`;
the Worker dispatches every pass to it over HTTP. The Worker here runs under
Wrangler; under `cf`, configure it as in [`examples/cf`](../cf) and point the
app at the `cf dev` URL instead.

```bash
bun install
bun run dev          # wrangler dev on http://localhost:8788
bun run app          # the Node.js app on http://localhost:4100, registers itself
```

Then trigger a task through the engine and watch it in the dashboard at
http://localhost:8788/admin/runmill:

```bash
curl -X POST http://localhost:8788/admin/runmill/api/tasks/echo/trigger \
  -H 'content-type: application/json' -d '{"payload":{"text":"hello"}}'
```

The run's App row names `node-app`, and its trace has a `dispatch` span for
every pass the engine sent to the app.

The `approve` task waits for a token while staying resident, because the app
serves with `residentWaits: "2m"`. Trigger it with `{"payload":{"key":"k1"}}`,
watch the run sit at `waiting` with its session `attached`, then complete it:

```bash
curl -X POST http://localhost:8788/admin/runmill/api/waitpoints/k1/complete \
  -H 'content-type: application/json' -d '{"approved":true}'
```

The run finishes in the same invocation, with one `dispatch` span.

`app/runner.ts` serves the same tasks by connecting to the engine instead of
listening on a port, which is the shape for machines the engine cannot reach:

```bash
RUNNER_NAME=box-1 bun app/runner.ts    # in place of `bun run app`
RUNNER_NAME=box-2 bun app/runner.ts    # a second instance; passes spread by capacity
```

`GET /api/runners` lists what is connected. Run the HTTP server or the runners,
not both: they register the same app.
