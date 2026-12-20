/**
 * `runmill/alchemy`'s `engine()` inside the Worker: what its `mount` hands
 * the engine it loads, and how it arms code-defined schedules. The engine
 * (`runmill/worker`) and the schedule reconcile need workerd, so this
 * replaces them with stand-ins that record what `engine()` passes them.
 */
import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test";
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

/** Each reconcile call's env and version binding; `reconcileOutcome` decides how it ends. */
const reconciles: Array<{ env: unknown; versionBinding?: string }> = [];
let reconcileOutcome: () => Promise<unknown> = async () => [];
mock.module("../src/schedule", () => ({
  reconcileSchedulesOnOwnVersion: (env: unknown, versionBinding?: string) => {
    reconciles.push({ env, versionBinding });
    return reconcileOutcome();
  },
}));

const RunmillAlchemy = await import("../src/alchemy");
// What Alchemy's bundler folds to `true` in the Worker.
(globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = true;

const workerEnv = { CF_VERSION_METADATA: { id: "v1", tag: "", timestamp: "2026-12-01T00:00:00.000Z" } };

/**
 * One request through `runmill.mount` around an app that answers "app".
 * Waits for what the request handed `waitUntil`, as the runtime would.
 */
async function request(runmill: ReturnType<typeof RunmillAlchemy.engine>, url = "https://example.com/") {
  const background: Promise<unknown>[] = [];
  const response = await Effect.runPromise(
    runmill.mount(Effect.succeed(HttpServerResponse.text("app"))).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(url))),
      Effect.provideService(WorkerEnvironment, workerEnv),
      Effect.provideService(Cloudflare.WorkerExecutionContext, {
        raw: { waitUntil: (p: Promise<unknown>) => background.push(p) },
      } as never)
    ) as Effect.Effect<HttpServerResponse.HttpServerResponse>
  );
  await Promise.all(background);
  return HttpServerResponse.toWeb(response).text();
}

afterEach(() => {
  reconciles.length = 0;
  reconcileOutcome = async () => [];
  setSystemTime();
});

describe("engine({ basePath })", () => {
  it("mounts Runmill at basePath and keeps basePath out of createRunmill's settings", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [], basePath: "/api/runmill" });
    expect(await request(runmill, "https://example.com/api/runmill/api/environment")).toBe("runmill");
    expect(await request(runmill, "https://example.com/admin/runmill")).toBe("app");
    expect(loaded.handlerOptions.at(-1)).toEqual({ basePath: "/api/runmill" });
    expect(loaded.config.at(-1)).toEqual({ tasks: [] });
  });
});

describe("engine().mount arms code-defined schedules", () => {
  it("reconciles on an isolate's first request, with the Worker's env and version binding, and not again", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [], versionBinding: "CF_VERSION_METADATA" });
    expect(await request(runmill)).toBe("app");
    expect(reconciles).toEqual([{ env: workerEnv, versionBinding: "CF_VERSION_METADATA" }]);
    await request(runmill);
    await request(runmill, "https://example.com/admin/runmill/api/environment");
    expect(reconciles).toHaveLength(1);
  });

  it("tries a failed reconcile again on a later request, after a backoff that doubles", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const errors = console.error;
    console.error = () => {};
    try {
      let t = Date.parse("2026-12-20T00:00:00.000Z");
      setSystemTime(new Date(t));
      reconcileOutcome = async () => {
        throw new Error("schedule object reset");
      };
      await request(runmill);
      expect(reconciles).toHaveLength(1);

      // Within a second of the failure: not tried again.
      setSystemTime(new Date((t += 999)));
      await request(runmill);
      expect(reconciles).toHaveLength(1);

      setSystemTime(new Date((t += 1)));
      await request(runmill);
      expect(reconciles).toHaveLength(2);

      // The second failure waits two seconds.
      setSystemTime(new Date((t += 1_999)));
      await request(runmill);
      expect(reconciles).toHaveLength(2);

      reconcileOutcome = async () => [];
      setSystemTime(new Date((t += 1)));
      await request(runmill);
      expect(reconciles).toHaveLength(3);

      setSystemTime(new Date((t += 3_600_000)));
      await request(runmill);
      expect(reconciles).toHaveLength(3);
    } finally {
      console.error = errors;
    }
  });

  it("starts no second reconcile while one is running", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    let finish!: () => void;
    reconcileOutcome = () => new Promise<void>((resolve) => (finish = resolve));
    const first = request(runmill);
    await new Promise((r) => setTimeout(r, 10));
    const second = request(runmill);
    await new Promise((r) => setTimeout(r, 10));
    expect(reconciles).toHaveLength(1);
    finish();
    await Promise.all([first, second]);
    expect(reconciles).toHaveLength(1);
  });
});
