/**
 * `runmill/alchemy`'s `engine()` gives every pass of an Effect task Alchemy's
 * `WorkerEnvironment` (#59), so Alchemy's runtime accessors, which read it
 * from the fiber that uses them, resolve in a task body as in a request.
 *
 * The engine (`runmill/worker`) needs workerd, so `createRunmill` is a
 * stand-in that keeps the tasks `engine()` hands it; each test runs one pass
 * of those tasks' real Effect bodies, with a task context of its own.
 * `mock.module` reaches the whole process, so `bun run test` runs each file
 * with `--isolate`.
 */
import { describe, expect, it, mock } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { makeWorkerRuntimeContext } from "alchemy/Workers/Workerd/WorkerRuntimeContext";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import type { TaskContext } from "@runmill/engine";

const loaded: Array<{ tasks: Array<{ id: string; def: { run: (payload: unknown, ctx: TaskContext) => Promise<unknown> } }> }> = [];
mock.module("../src/worker", () => ({
  createRunmill: (config: (typeof loaded)[number]) => {
    loaded.push(config);
    return class {};
  },
  createRunmillHandler: () => async () => undefined,
}));

const RunmillAlchemy = await import("../src/alchemy");
const Runmill = await import("../src/effect/index");
// What Alchemy's bundler folds to `true` in the Worker.
(globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = true;

/**
 * The Worker's env as workerd hands it over: Alchemy packs a secret bound
 * through an `Output` (a `Random`'s text, say) as a marker string, and a
 * plain variable as itself.
 */
const workerEnv = {
  WEBHOOK_KEY: JSON.stringify({ _tag: "Redacted", value: "whk_live" }),
  GATEWAY_ID: "gw-prod",
  AI: { gateway: (id: string | undefined) => ({ id }) },
};

// Alchemy's own runtime accessors, as `yield* output` in a Worker's init
// returns them: each reads `WorkerEnvironment` from the fiber that runs it.
const alchemy = makeWorkerRuntimeContext("Api", { type: "Cloudflare.Worker" });
const webhookKey = alchemy.get("WEBHOOK_KEY") as Effect.Effect<Redacted.Redacted<string> | undefined>;
const gatewayId = alchemy.get("GATEWAY_ID") as Effect.Effect<string | undefined>;

/** The tasks an engine hands `createRunmill`, once something loads it. */
async function engineTasks(runmill: ReturnType<typeof RunmillAlchemy.engine>) {
  loaded.length = 0;
  await Effect.runPromise(
    Effect.flatMap(Runmill.Bindings, (b) => Effect.promise(() => b.ready!())).pipe(
      Effect.provide(runmill.bindings),
      Effect.provideService(WorkerEnvironment, workerEnv),
      Effect.provideService(Cloudflare.WorkerExecutionContext, { raw: { waitUntil: () => {} } } as never)
    )
  );
  return loaded[0]!.tasks;
}

/** One pass of `id`, as the engine runs it in the Durable Object, which gives the body its `env`. */
async function pass(tasks: Awaited<ReturnType<typeof engineTasks>>, id: string, payload: unknown = undefined) {
  const handle = tasks.find((t) => t.id === id)!;
  const quiet = () => {};
  const ctx = {
    env: workerEnv,
    signal: undefined,
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    run: { id: `run_${id}`, taskId: id, queue: "default", attempt: 1, createdAt: new Date(), tags: [] },
    environment: { name: "production" },
    schedule: undefined,
  } as unknown as TaskContext;
  return handle.def.run(payload, ctx);
}

const revealed = (key: Redacted.Redacted<string> | undefined) => (key === undefined ? undefined : Redacted.value(key));

const readsSecret = Runmill.task({
  id: "reads-secret",
  run: () => Effect.map(webhookKey, revealed),
});

describe("engine() gives each pass the Worker's WorkerEnvironment", () => {
  it("resolves an Alchemy secret accessor in a task body", async () => {
    const tasks = await engineTasks(RunmillAlchemy.engine({ tasks: Runmill.provide([readsSecret]) }));
    expect(await pass(tasks, "reads-secret")).toBe("whk_live");
  });

  it("gives it to the per-pass layer as it builds, and to the body beside the layer's services", async () => {
    class Signer extends Context.Service<Signer, { readonly key: string | undefined }>()("test/Signer") {}
    const SignerLive = Layer.effect(Signer, Effect.map(webhookKey, (key) => ({ key: revealed(key) })));
    const signs = Runmill.task({
      id: "signs",
      run: () =>
        Effect.gen(function* () {
          const signer = yield* Signer;
          return { built: signer.key, body: revealed(yield* webhookKey) };
        }),
    });
    const tasks = await engineTasks(RunmillAlchemy.engine({ tasks: Runmill.provide([signs], SignerLive) }));
    expect(await pass(tasks, "signs")).toEqual({ built: "whk_live", body: "whk_live" });
  });

  it("gives it to a body whose services come from a ManagedRuntime built once per isolate", async () => {
    class Clock extends Context.Service<Clock, { readonly now: () => number }>()("test/Clock") {}
    const runtime = ManagedRuntime.make(Layer.succeed(Clock, { now: () => 1 }));
    const timed = Runmill.task({
      id: "timed",
      run: () => Effect.gen(function* () {
        return { now: (yield* Clock).now(), key: revealed(yield* webhookKey) };
      }),
    });
    const tasks = await engineTasks(RunmillAlchemy.engine({ tasks: Runmill.provide([timed], runtime) }));
    expect(await pass(tasks, "timed")).toEqual({ now: 1, key: "whk_live" });
    expect(await pass(tasks, "timed")).toEqual({ now: 1, key: "whk_live" });
    await runtime.dispose();
  });

  it("lets a run resolve an isolate-cached accessor first without poisoning it for requests", async () => {
    // The shape of Alchemy's `QueryGatewayBinding`: a client built once, at
    // the Worker's init, whose gateway resolves on first use and is cached
    // for the isolate's life.
    const gateway = Effect.runSync(
      Effect.cached(Effect.map(gatewayId, (id) => workerEnv.AI.gateway(id)))
    );
    const queries = Runmill.task({ id: "queries-gateway", run: () => gateway });
    const tasks = await engineTasks(RunmillAlchemy.engine({ tasks: Runmill.provide([queries]) }));
    expect(await pass(tasks, "queries-gateway")).toEqual({ id: "gw-prod" });
    // A request after the run, with the Worker's own WorkerEnvironment.
    const inRequest = await Effect.runPromise(gateway.pipe(Effect.provideService(WorkerEnvironment, workerEnv)));
    expect(inRequest).toEqual({ id: "gw-prod" });
  });

  it("keeps a WorkerEnvironment the task's layer provides itself (the #59 workaround)", async () => {
    const workaround = Layer.effect(
      WorkerEnvironment,
      Effect.gen(function* () {
        const { env } = yield* Runmill.Bindings;
        return Predicate.isObject(env) ? (env as Record<string, any>) : {};
      })
    );
    const own = Layer.succeed(WorkerEnvironment, { WEBHOOK_KEY: JSON.stringify({ _tag: "Redacted", value: "own" }) });
    const viaWorkaround = Runmill.task({ id: "via-workaround", run: () => Effect.map(webhookKey, revealed) });
    const viaOwn = Runmill.task({ id: "via-own", run: () => Effect.map(webhookKey, revealed) });
    const tasks = await engineTasks(
      RunmillAlchemy.engine({
        tasks: [...Runmill.provide([viaWorkaround], workaround), ...Runmill.provide([viaOwn], own)],
      })
    );
    expect(await pass(tasks, "via-workaround")).toBe("whk_live");
    expect(await pass(tasks, "via-own")).toBe("own");
  });

  it("passes core task handles through as they are", async () => {
    const { task } = await import("../src/task");
    const core = task({ id: "core", run: async () => "core" });
    const tasks = await engineTasks(RunmillAlchemy.engine({ tasks: [core, ...Runmill.provide([readsSecret])] }));
    expect(tasks[0]).toBe(core as never);
  });
});
