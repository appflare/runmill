/**
 * `runmill/alchemy` against the real Alchemy packages, in Bun as Alchemy
 * plans a stack: the bindings `env()` gives under `alchemy dev` and on a
 * deploy, and how the Effect Durable Object that hosts the engine reaches it
 * through Alchemy's own Durable Object bridge (`makeDurableObjectBridge`, the
 * class Alchemy exports as `Runmill` in an Effect-native Worker). The engine
 * there is a stand-in with the engine's method names: the real one needs
 * workerd, and runs under `alchemy dev` in test-e2e.
 */
import { describe, expect, it } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { make } from "alchemy/Stack";
import { makeDurableObjectBridge } from "alchemy/Workers/Workerd/DurableObjectBridge";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as RunmillAlchemy from "../src/alchemy";

/** Plan `program` as a stack would, under `alchemy dev` when `dev`. */
async function plan<A>(program: Effect.Effect<A, never, any>, dev: boolean) {
  const stack = make({ name: "Test", providers: Alchemy.RandomProvider(), state: Alchemy.inMemoryState() } as any)(
    program
  );
  const compiled = await Effect.runPromise(
    (stack as Effect.Effect<any, never, any>).pipe(
      Effect.provideService(Alchemy.Stage, "test"),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ALCHEMY_DEV: String(dev) }))),
      Effect.scoped
    ) as Effect.Effect<any>
  );
  return { env: compiled.output as Record<string, unknown>, resources: Object.keys(compiled.resources ?? {}) };
}

describe("env()", () => {
  it("under alchemy dev, names the environment development and binds no key", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env(), true);
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_ENV"]);
    expect(env.RUNMILL_ENV).toBe("development");
    expect(env.RUNMILL).toEqual(Cloudflare.DurableObject("RUNMILL", { className: "Runmill" }) as unknown);
    expect((env.CF_VERSION_METADATA as { kind: string }).kind).toBe(Cloudflare.Workers.VersionMetadata().kind);
    expect(resources).toEqual([]);
  });

  it("on a deploy, leaves the environment production and binds a key it generates", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env(), false);
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY"]);
    expect(resources).toEqual(["RunmillApiKey"]);
  });

  it("binds a key it is given under alchemy dev too, and a signing key and bucket when asked", async () => {
    const apiKey = Redacted.make("local-key");
    const { env, resources } = await plan(
      RunmillAlchemy.env({ apiKey, signingKey: true, environment: "staging" }),
      true
    );
    expect(env.RUNMILL_API_KEY).toBe(apiKey);
    expect(env.RUNMILL_ENV).toBe("staging");
    expect(Object.keys(env)).toContain("RUNMILL_SIGNING_KEY");
    expect(resources).toEqual(["RunmillSigningKey"]);
  });

  it("leaves the Durable Object binding to the engine in an Effect-native Worker", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const { env } = await plan(runmill.env(), true);
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL_ENV"]);
  });
});

/** An engine with the real one's lifecycle handlers and a few RPC methods. */
class Engine {
  static instances = 0;
  constructor(
    readonly state: unknown,
    readonly env: unknown
  ) {
    Engine.instances++;
  }
  async fetch(request: Request) {
    return new Response(`engine saw ${new URL(request.url).pathname}`);
  }
  async alarm() {
    throw new Error("alarm pass failed");
  }
  async webSocketMessage() {}
  async webSocketClose() {}
  async webSocketError() {}
  async trigger(task: string, payload: unknown) {
    return { runId: "run_1", task, payload };
  }
  async refuse() {
    throw new TypeError("no such run");
  }
}

/** Alchemy's own Durable Object class for a shape, on a stand-in workerd base and state. */
function bridged(shape: Record<string, unknown>) {
  class Base {
    constructor(_state: unknown, _env: unknown) {}
  }
  const exported = { kind: "durableObject", constructor: Effect.succeed(Effect.succeed(shape)), services: Context.empty() };
  const build = async () => ({
    context: Context.make(SecureRandom.SecureRandom, SecureRandom.make((size) => new Uint8Array(size))),
    runtimeContext: undefined,
    export: exported,
    shape: () => shape,
    telemetry: () => undefined,
  });
  const Bridge = makeDurableObjectBridge(Base, {
    makeCallback: () => ({}) as never,
    getExport: () => ({ build: build as never }),
    services: () => Context.empty(),
  })("Runmill");
  const state = {
    blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
    waitUntil: () => {},
    storage: { sql: { exec: () => ({ toArray: () => [] }) } },
  };
  return new Bridge(state, {}) as Record<string, (...args: unknown[]) => Promise<unknown>>;
}

describe("the engine's Durable Object, through Alchemy's bridge", () => {
  const engine = new Engine({}, {});
  const object = bridged(RunmillAlchemy.shapeOf(engine as never, RunmillAlchemy.rpcMethods(Engine)));

  it("lists the engine's RPC methods and none of its handlers", () => {
    expect(RunmillAlchemy.rpcMethods(Engine).sort()).toEqual(["refuse", "trigger"]);
  });

  it("returns an RPC method's value as the engine returned it", async () => {
    expect(await object.trigger!("send-receipt", { id: 1 })).toEqual({
      runId: "run_1",
      task: "send-receipt",
      payload: { id: 1 },
    });
  });

  it("throws an RPC method's error as itself, not an envelope", async () => {
    const error = await object.refuse!().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("no such run");
  });

  it("fails the alarm when the engine's alarm throws, so the platform retries it", async () => {
    const error = await object.alarm!().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("alarm pass failed");
  });

  it("answers fetch with the engine's response", async () => {
    const res = (await object.fetch!(new Request("http://do/admin/runmill/api/environment"))) as Response;
    expect(await res.text()).toBe("engine saw /admin/runmill/api/environment");
  });
});
