/**
 * `runmill/alchemy`'s `engine()` inside the Worker: what its `mount` hands
 * the engine it loads. The engine (`runmill/worker`) needs workerd, so this
 * replaces it with a stand-in that records what `engine()` passes it.
 */
import { describe, expect, it, mock } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const loaded = { config: [] as unknown[], handlerOptions: [] as unknown[] };

mock.module("../src/worker", () => ({
  createRunmill: (config: unknown) => {
    loaded.config.push(config);
    return class {};
  },
  createRunmillHandler: (opts: { basePath?: string } = {}) => {
    loaded.handlerOptions.push(opts);
    const base = opts.basePath ?? "/admin/runmill";
    return async (request: Request) =>
      new URL(request.url).pathname.startsWith(base) ? new Response("runmill") : undefined;
  },
}));

const RunmillAlchemy = await import("../src/alchemy");
// What Alchemy's bundler folds to `true` in the Worker.
(globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = true;

/** One request through `runmill.mount` around an app that answers "app". */
async function request(runmill: ReturnType<typeof RunmillAlchemy.engine>, url: string) {
  const response = await Effect.runPromise(
    runmill.mount(Effect.succeed(HttpServerResponse.text("app"))).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(url))),
      Effect.provideService(WorkerEnvironment, {}),
      Effect.provideService(Cloudflare.WorkerExecutionContext, { raw: { waitUntil: () => {} } } as never)
    ) as Effect.Effect<HttpServerResponse.HttpServerResponse>
  );
  return HttpServerResponse.toWeb(response).text();
}

describe("engine({ basePath })", () => {
  it("mounts Runmill at basePath and keeps basePath out of createRunmill's settings", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [], basePath: "/api/runmill" });
    expect(await request(runmill, "https://example.com/api/runmill/api/environment")).toBe("runmill");
    expect(await request(runmill, "https://example.com/admin/runmill")).toBe("app");
    expect(loaded.handlerOptions.at(-1)).toEqual({ basePath: "/api/runmill" });
    expect(loaded.config.at(-1)).toEqual({ tasks: [] });
  });
});
