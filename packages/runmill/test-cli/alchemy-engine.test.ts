/**
 * `runmill/alchemy`'s `engine()` inside the Worker: what its `mount` hands
 * the engine it loads, and how it arms code-defined schedules. The engine
 * (`runmill/worker`) and the schedule reconcile need workerd, so this
 * replaces them with stand-ins that record what `engine()` passes them.
 * `mock.module` and `__ALCHEMY_RUNTIME__` reach the whole process, so
 * `bun run test` runs each file with `--isolate`.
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

/** Each reconcile call's env; `reconcileOutcome` decides how it ends. */
const reconciles: unknown[] = [];
type Outcome = { applied: unknown[]; refused: unknown[]; failed: unknown[] };
const applied = async (): Promise<Outcome> => ({ applied: [], refused: [], failed: [] });
let reconcileOutcome: () => Promise<Outcome> = applied;
mock.module("../src/schedule", () => ({
  reconcileSchedules: (env: unknown) => {
    reconciles.push(env);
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
async function request(
  runmill: ReturnType<typeof RunmillAlchemy.engine>,
  url = "https://example.com/",
  { waitUntil = true, settle = true } = {}
) {
  const background: Promise<unknown>[] = [];
  const raw = waitUntil
    ? { waitUntil: (p: Promise<unknown>) => background.push(p) }
    : {
        get waitUntil(): never {
          throw new Error("no execution context");
        },
      };
  const response = await Effect.runPromise(
    runmill.mount(Effect.succeed(HttpServerResponse.text("app"))).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(url))),
      Effect.provideService(WorkerEnvironment, workerEnv),
      Effect.provideService(Cloudflare.WorkerExecutionContext, { raw } as never)
    ) as Effect.Effect<HttpServerResponse.HttpServerResponse>
  );
  if (settle) await Promise.all(background);
  return HttpServerResponse.toWeb(response).text();
}

/** Replaces `console[level]` for one test, collecting what it was given. */
function capture(level: "error" | "info" | "warn") {
  const original = console[level];
  const calls: unknown[][] = [];
  console[level] = (...args: unknown[]) => void calls.push(args);
  restores.push(() => (console[level] = original));
  return calls;
}
const restores: Array<() => void> = [];

afterEach(() => {
  reconciles.length = 0;
  reconcileOutcome = applied;
  setSystemTime();
  for (const restore of restores.splice(0)) restore();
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
  it("reconciles on an isolate's first request, with the Worker's env, and not again", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    expect(await request(runmill)).toBe("app");
    expect(reconciles).toEqual([workerEnv]);
    await request(runmill);
    await request(runmill, "https://example.com/admin/runmill/api/environment");
    expect(reconciles).toHaveLength(1);
  });

  it("tries a failed reconcile again on a later request, after a backoff that doubles", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const errors = capture("error");
    {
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

      reconcileOutcome = applied;
      setSystemTime(new Date((t += 1)));
      await request(runmill);
      expect(reconciles).toHaveLength(3);

      setSystemTime(new Date((t += 3_600_000)));
      await request(runmill);
      expect(reconciles).toHaveLength(3);
    }
    expect(errors).toHaveLength(2);
  });

  it("tries again while any schedule is refused, after the same backoff, and logs it as info", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const errors = capture("error");
    const infos = capture("info");
    let t = Date.parse("2026-12-20T00:00:00.000Z");
    setSystemTime(new Date(t));
    // During a gradual deployment one object still runs the other version.
    reconcileOutcome = async () => ({ applied: [{}], refused: [{ refused: true, key: "b", runs: "v0" }], failed: [] });
    await request(runmill);
    expect(reconciles).toHaveLength(1);

    setSystemTime(new Date((t += 999)));
    await request(runmill);
    expect(reconciles).toHaveLength(1);

    setSystemTime(new Date((t += 1)));
    await request(runmill);
    expect(reconciles).toHaveLength(2);

    // It moved to this version: the next try arms it, and that is the last.
    reconcileOutcome = applied;
    setSystemTime(new Date((t += 2_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(3);
    setSystemTime(new Date((t += 3_600_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(3);

    expect(errors).toEqual([]);
    expect(infos).toHaveLength(2);
  });

  it("tries again while a schedule removed from the code could not be deactivated", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const warns = capture("warn");
    let t = Date.parse("2026-12-20T00:00:00.000Z");
    setSystemTime(new Date(t));
    reconcileOutcome = async () => ({ applied: [{}], refused: [], failed: [{ key: "gone", error: new Error("down") }] });
    await request(runmill);
    expect(reconciles).toHaveLength(1);
    setSystemTime(new Date((t += 1_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(2);
    reconcileOutcome = applied;
    setSystemTime(new Date((t += 2_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(3);
    setSystemTime(new Date((t += 3_600_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(3);
    // Not the warning about objects refusing this version.
    expect(warns).toEqual([]);
  });

  it("starts no second reconcile while one is running", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    let finish!: () => void;
    reconcileOutcome = () => new Promise<Outcome>((resolve) => (finish = () => resolve({ applied: [], refused: [], failed: [] })));
    const first = request(runmill);
    await new Promise((r) => setTimeout(r, 10));
    const second = request(runmill);
    await new Promise((r) => setTimeout(r, 10));
    expect(reconciles).toHaveLength(1);
    finish();
    await Promise.all([first, second]);
    expect(reconciles).toHaveLength(1);
  });

  it("takes a reconcile still running after a minute as abandoned and starts another", async () => {
    // workerd drops what outlives the request's waitUntil window without
    // settling it, so the first reconcile here never ends.
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    let t = Date.parse("2026-12-20T00:00:00.000Z");
    setSystemTime(new Date(t));
    reconcileOutcome = () => new Promise<Outcome>(() => {});
    await request(runmill, undefined, { settle: false });
    expect(reconciles).toHaveLength(1);

    setSystemTime(new Date((t += 59_999)));
    await request(runmill, undefined, { settle: false });
    expect(reconciles).toHaveLength(1);

    reconcileOutcome = applied;
    setSystemTime(new Date((t += 1)));
    await request(runmill);
    expect(reconciles).toHaveLength(2);
    setSystemTime(new Date((t += 120_000)));
    await request(runmill);
    expect(reconciles).toHaveLength(2);
  });

  it("warns once, and arms nothing, when a request has no waitUntil", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const warnings = capture("warn");
    expect(await request(runmill, undefined, { waitUntil: false })).toBe("app");
    await request(runmill, undefined, { waitUntil: false });
    expect(reconciles).toEqual([]);
    expect(warnings).toHaveLength(1);
    // A later request that has one arms the schedules.
    await request(runmill);
    expect(reconciles).toHaveLength(1);
  });
});
