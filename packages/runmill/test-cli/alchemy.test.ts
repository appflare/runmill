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
import { AlchemyContext } from "alchemy/AlchemyContext";
import { make } from "alchemy/Stack";
import { makeDurableObjectBridge } from "alchemy/Workers/Workerd/DurableObjectBridge";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as RunmillAlchemy from "../src/alchemy";
import { rpcMethods, shapeOf } from "../src/alchemy-bridge";

/**
 * Plan `program` as a stack would. `dev` is what `alchemy dev` sets
 * (`AlchemyContext.dev`); `ALCHEMY_DEV` is the variable, which a shell or an
 * env file can set on a deploy too.
 */
async function plan<A>(
  program: Effect.Effect<A, any, any>,
  opts: { dev: boolean; ALCHEMY_DEV?: string; logs?: string[] }
) {
  const logs = opts.logs;
  const capture = Logger.make(({ message }) => {
    logs?.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
  });
  const stack = make({ name: "Test", providers: Alchemy.RandomProvider(), state: Alchemy.inMemoryState() } as any)(
    program
  );
  const compiled = await Effect.runPromise(
    (stack as Effect.Effect<any, never, any>).pipe(
      Effect.provideService(Alchemy.Stage, "test"),
      Effect.provideService(AlchemyContext, { dotAlchemy: ".alchemy", dev: opts.dev, adopt: false }),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ ALCHEMY_DEV: opts.ALCHEMY_DEV ?? String(opts.dev) }))
      ),
      Effect.scoped,
      Effect.provide(Logger.layer([capture]))
    ) as Effect.Effect<any>
  );
  return {
    env: compiled.output as Record<string, unknown>,
    resources: Object.keys(compiled.resources ?? {}),
    graph: (compiled.resources ?? {}) as Record<string, { Type: string; Props: Record<string, unknown> }>,
  };
}

describe("env()", () => {
  it("under alchemy dev, names the environment development, binds no key, and opens it on loopback only", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env(), { dev: true });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_ENV", "RUNMILL_OPEN"]);
    expect(env.RUNMILL_ENV).toBe("development");
    expect(env.RUNMILL_OPEN).toBe("loopback");
    expect(env.RUNMILL).toEqual(Cloudflare.DurableObject("RUNMILL", { className: "Runmill" }) as unknown);
    expect((env.CF_VERSION_METADATA as { kind: string }).kind).toBe(Cloudflare.Workers.VersionMetadata().kind);
    expect(resources).toEqual([]);
  });

  it("on a deploy, leaves the environment production, binds a key it generates, and a namespace to sign in through", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env(), { dev: false });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY", "RUNMILL_LOGIN_KV"]);
    expect(resources.sort()).toEqual(["RunmillApiKey", "RunmillLoginKv"]);
    expect((env.RUNMILL_LOGIN_KV as { Type?: string }).Type).toBe("Cloudflare.KV.Namespace");
  });

  it("binds no namespace with login: false, nor on a deploy given its key", async () => {
    const off = await plan(RunmillAlchemy.env({ login: false }), { dev: false });
    expect(Object.keys(off.env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY"]);
    expect(off.resources).toEqual(["RunmillApiKey"]);
    const given = await plan(RunmillAlchemy.env({ apiKey: Redacted.make("mine") }), { dev: false });
    expect(Object.keys(given.env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY"]);
    expect(given.resources).toEqual([]);
  });

  it("on a deploy with ALCHEMY_DEV=true in the environment, still binds a key", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env(), { dev: false, ALCHEMY_DEV: "true" });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY", "RUNMILL_LOGIN_KV"]);
    expect(resources.sort()).toEqual(["RunmillApiKey", "RunmillLoginKv"]);
  });

  it("under alchemy dev inside remote(), where the Worker runs live, binds a key", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env().pipe(Alchemy.remote()), { dev: true });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL", "RUNMILL_API_KEY", "RUNMILL_LOGIN_KV"]);
    expect(resources.sort()).toEqual(["RunmillApiKey", "RunmillLoginKv"]);
  });

  it("binds a key it is given under alchemy dev too, and a signing key and bucket when asked", async () => {
    const apiKey = Redacted.make("local-key");
    const { env, resources } = await plan(RunmillAlchemy.env({ apiKey, signingKey: true, environment: "staging" }), {
      dev: true,
    });
    expect(env.RUNMILL_API_KEY).toBe(apiKey);
    expect(env.RUNMILL_OPEN).toBeUndefined();
    expect(env.RUNMILL_ENV).toBe("staging");
    expect(Object.keys(env)).toContain("RUNMILL_SIGNING_KEY");
    expect(resources).toEqual(["RunmillSigningKey"]);
  });

  it("keeps a generated key on a deploy that names its environment", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env({ environment: "staging" }), { dev: false });
    expect(env.RUNMILL_ENV).toBe("staging");
    expect(Object.keys(env)).toContain("RUNMILL_API_KEY");
    // Cloudflare sign-in is production only, so another environment gets no namespace.
    expect(Object.keys(env)).not.toContain("RUNMILL_LOGIN_KV");
    expect(resources).toEqual(["RunmillApiKey"]);
    const named = await plan(RunmillAlchemy.env({ environment: "production" }), { dev: false });
    expect(Object.keys(named.env)).toContain("RUNMILL_LOGIN_KV");
  });

  it("refuses an empty apiKey", async () => {
    await expect(plan(RunmillAlchemy.env({ apiKey: Redacted.make("") }), { dev: false })).rejects.toThrow(
      /apiKey is empty/
    );
  });

  it("leaves the Durable Object binding to the engine in an Effect-native Worker", async () => {
    const runmill = RunmillAlchemy.engine({ tasks: [] });
    const { env } = await plan(runmill.env(), { dev: true });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL_ENV", "RUNMILL_OPEN"]);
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
  readonly socketCalls: unknown[][] = [];
  async webSocketMessage(ws: unknown, message: unknown) {
    this.socketCalls.push(["message", ws, message]);
  }
  async webSocketClose(ws: unknown, code: number, reason: string, wasClean: boolean) {
    this.socketCalls.push(["close", ws, code, reason, wasClean]);
  }
  async webSocketError(ws: unknown, error: unknown) {
    this.socketCalls.push(["error", ws, error]);
  }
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

describe("env({ access })", () => {
  const access = {
    teamDomain: "Acme.cloudflareaccess.com",
    hostnames: ["jobs.example.com", "jobs.acme.workers.dev"],
    admins: ["Owner@Example.com"],
    viewers: ["*@example.com"],
  };

  it("on a deploy, creates an Access application for the login path only, and binds what the Worker reads", async () => {
    const { env, resources, graph } = await plan(RunmillAlchemy.env({ access }), { dev: false });
    expect(resources.sort()).toEqual(["RunmillAccess", "RunmillApiKey", "RunmillLoginKv"]);
    const app = graph.RunmillAccess!;
    expect(app.Type).toBe("Cloudflare.Access.Application");
    expect(app.Props).toEqual({
      type: "self_hosted",
      domain: "jobs.example.com/admin/runmill/auth/access",
      destinations: [
        { type: "public", uri: "jobs.example.com/admin/runmill/auth/access" },
        { type: "public", uri: "jobs.acme.workers.dev/admin/runmill/auth/access" },
      ],
      sessionDuration: "24h",
      appLauncherVisible: false,
      policies: [
        {
          name: "Runmill roles",
          decision: "allow",
          include: [{ email: "owner@example.com" }, { emailDomain: "example.com" }],
        },
      ],
    });
    expect(env.RUNMILL_ACCESS_TEAM_DOMAIN).toBe("acme");
    // The audience is the application's own output, wired at deploy.
    expect(env.RUNMILL_ACCESS_AUD).toBeDefined();
    expect(typeof env.RUNMILL_ACCESS_AUD).not.toBe("string");
    expect(JSON.parse(env.RUNMILL_ACCESS_ROLES as string)).toEqual({ admin: ["owner@example.com"], viewer: ["*@example.com"] });
  });

  it("follows the engine's basePath", async () => {
    const engine = RunmillAlchemy.engine({ tasks: [], basePath: "/ops/jobs" } as never);
    const { graph } = await plan(engine.env({ access: { ...access, hostnames: ["jobs.example.com"] } }), { dev: false });
    expect(graph.RunmillAccess!.Props.domain).toBe("jobs.example.com/ops/jobs/auth/access");
  });

  it("creates nothing under alchemy dev", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env({ access }), { dev: true });
    expect(resources).toEqual([]);
    expect(env.RUNMILL_ACCESS_AUD).toBeUndefined();
  });

  it("refuses a team, hostname or role list it can't use, before anything is created", async () => {
    for (const [bad, message] of [
      [{ teamDomain: "not a team" }, "teamDomain"],
      [{ hostnames: [] }, "hostnames"],
      [{ hostnames: ["https://jobs.example.com"] }, "hostnames"],
      [{ admins: ["owner"], viewers: [] }, "admins"],
      [{ admins: [], viewers: [] }, "nobody"],
      [{ basePath: "admin/runmill" }, "basePath"],
    ] as const) {
      await expect(plan(RunmillAlchemy.env({ access: { ...access, ...bad } }), { dev: false })).rejects.toThrow(message);
    }
  });
});

describe("env({ access: { application } }): joining a shared Access application", () => {
  const AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
  const APP_ID = "0f8e3c1a-5b2d-4e6f-9a7b-1c2d3e4f5a6b";
  const NS_ID = "0f2ac74b498b48028cb68387c421e279";
  const shared = { teamDomain: "acme", application: AUD, instance: "Samarkand", roleClaims: true as const, roleTable: NS_ID };
  /** What an Alchemy lookup finds a resource by: read during plan and deploy, never created, changed or deleted. */
  const lookupOf = (value: unknown) => {
    const v = value as { lookupType?: string; expr?: unknown };
    return { type: v.lookupType, props: v.expr };
  };

  it("creates nothing in Access, and binds the shared audience, the instance's name, the groups and the role table", async () => {
    const logs: string[] = [];
    const { env, resources } = await plan(RunmillAlchemy.env({ access: shared }), { dev: false, logs });
    expect(resources.sort()).toEqual(["RunmillApiKey", "RunmillLoginKv"]);
    expect(env.RUNMILL_ACCESS_TEAM_DOMAIN).toBe("acme");
    expect(env.RUNMILL_ACCESS_AUD).toBe(AUD);
    expect(env.RUNMILL_INSTANCE).toBe("samarkand");
    expect(env.RUNMILL_ACCESS_ROLE_CLAIMS).toBe("true");
    expect(env.RUNMILL_ACCESS_ROLES).toBeUndefined();
    // The table is a lookup: this stack never creates, changes or deletes it.
    expect(lookupOf(env.RUNMILL_ACCESS_ROLES_KV)).toEqual({ type: "Cloudflare.KV.Namespace", props: { namespaceId: NS_ID } });
    expect(logs.join("\n")).toContain("npx runmill access join --application <the application's id> --url https://<the Worker's host>/admin/runmill --instance samarkand");
  });

  it("looks up an application given by id for its audience, and a table by title", async () => {
    const { env, resources } = await plan(
      RunmillAlchemy.env({
        access: { teamDomain: "acme", application: APP_ID, instance: "billing", roleTable: { title: "runmill-access-roles" }, admins: ["Lead@Example.com"], roleClaims: { claim: "custom.roles" } },
      }),
      { dev: false }
    );
    expect(resources.some((r) => r.startsWith("RunmillAccess"))).toBe(false);
    const aud = env.RUNMILL_ACCESS_AUD as { kind: string; identifier: string; expr: unknown };
    expect([aud.kind, aud.identifier]).toEqual(["PropExpr", "aud"]);
    expect(lookupOf(aud.expr)).toEqual({ type: "Cloudflare.Access.Application", props: { applicationId: APP_ID } });
    expect(lookupOf(env.RUNMILL_ACCESS_ROLES_KV)).toEqual({ type: "Cloudflare.KV.Namespace", props: { title: "runmill-access-roles" } });
    expect(JSON.parse(env.RUNMILL_ACCESS_ROLES as string)).toEqual({ admin: ["lead@example.com"] });
    expect(JSON.parse(env.RUNMILL_ACCESS_ROLE_CLAIMS as string)).toEqual({ claim: "custom.roles" });
  });

  it("binds nothing for Access under alchemy dev", async () => {
    const { env, resources } = await plan(RunmillAlchemy.env({ access: shared }), { dev: true });
    expect(resources).toEqual([]);
    expect(env.RUNMILL_INSTANCE).toBeUndefined();
    expect(env.RUNMILL_ACCESS_ROLES_KV).toBeUndefined();
  });

  it("refuses what it can't use, and what belongs to the shared application, before anything is planned", async () => {
    for (const [bad, message] of [
      [{ application: "not-an-id" }, "audience tag"],
      [{ instance: "*" }, "instance"],
      [{ instance: "Bad Name" }, "instance"],
      [{ instance: "" }, "instance"],
      [{ hostnames: ["jobs.example.com"] }, "hostnames"],
      [{ sessionDuration: "8h" }, "sessionDuration"],
      [{ roleTable: "nope" }, "roleTable"],
      [{ roleClaims: { claim: "" } }, "roleClaims"],
      [{ roleClaims: false }, "roleClaims"],
      [{ admins: ["owner"] }, "admins"],
      [{ roleClaims: undefined, roleTable: undefined }, "nobody"],
      [{ teamDomain: "not a team" }, "teamDomain"],
    ] as const) {
      await expect(plan(RunmillAlchemy.env({ access: { ...shared, ...bad } as never }), { dev: false }), JSON.stringify(bad)).rejects.toThrow(message);
    }
  });

  it("names instances by the rule the Worker reads them with", async () => {
    const { INSTANCE_NAME: worker } = await import("../src/jwt");
    const { INSTANCE_NAME: deploy } = await import("../src/access-names");
    expect(deploy.source).toBe(worker.source);
  });
});

describe("the engine's Durable Object, through Alchemy's bridge", () => {
  const engine = new Engine({}, {});
  const object = bridged(shapeOf(engine as never, rpcMethods(Engine)));

  it("lists the engine's RPC methods and none of its handlers", () => {
    expect(rpcMethods(Engine).sort()).toEqual(["refuse", "trigger"]);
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

  it("hands the engine the native socket for each WebSocket event, not Alchemy's wrapper", async () => {
    const ws = { send() {}, close() {}, accept() {}, serializeAttachment() {}, deserializeAttachment() {} };
    const failure = new Error("socket broke");
    await object.webSocketMessage!(ws, "hello");
    await object.webSocketClose!(ws, 1000, "bye", true);
    await object.webSocketError!(ws, failure);
    expect(engine.socketCalls).toEqual([
      ["message", ws, "hello"],
      ["close", ws, 1000, "bye", true],
      ["error", ws, failure],
    ]);
    for (const call of engine.socketCalls) expect(call[1]).toBe(ws);
  });

  it("answers fetch with the engine's response", async () => {
    const res = (await object.fetch!(new Request("http://do/admin/runmill/api/environment"))) as Response;
    expect(await res.text()).toBe("engine saw /admin/runmill/api/environment");
  });
});

describe("variables()", () => {
  it("gives the variables env() gives, without the RUNMILL binding and without an engine", async () => {
    const { env } = await plan(RunmillAlchemy.variables(), { dev: false });
    expect(Object.keys(env).sort()).toEqual(["CF_VERSION_METADATA", "RUNMILL_API_KEY", "RUNMILL_LOGIN_KV"]);
  });
});

describe("the sign-in hint", () => {
  const hints = (logs: string[]) => logs.filter((line) => line.includes("runmill login"));

  it("is logged when a deploy generates the key, conditionally, with the default mount", async () => {
    const logs: string[] = [];
    await plan(RunmillAlchemy.env(), { dev: false, logs });
    const [hint, ...rest] = hints(logs);
    expect(rest).toEqual([]);
    const lines = hint!.split("\n");
    expect(lines).toContain("  npx runmill login --url https://<the Worker's host>/admin/runmill");
    expect(lines).toContain("  GET https://<the Worker's host>/admin/runmill/api/auth/methods");
    expect(lines).toContain("  npx runmill keys create <name>");
    expect(hint).toContain("isn't known until it deploys");
    expect(hint).toContain("open, to any token in the account that can write Workers KV, until the first");
  });

  it("names the engine's own basePath", async () => {
    const logs: string[] = [];
    await plan(RunmillAlchemy.engine({ tasks: [], basePath: "/api/runmill/" }).env(), { dev: false, logs });
    const [hint] = hints(logs);
    const lines = hint!.split("\n");
    expect(lines).toContain("  npx runmill login --url https://<the Worker's host>/api/runmill");
    expect(lines).toContain("  GET https://<the Worker's host>/api/runmill/api/auth/methods");
    expect(hint).not.toContain("/admin/runmill");
    expect(hint).not.toContain("basePath your handler");
  });

  it("is not logged with a key given, with login: false, or under alchemy dev", async () => {
    for (const [options, dev] of [
      [{ apiKey: Redacted.make("mine") }, false],
      [{ login: false }, false],
      [{}, true],
    ] as const) {
      const logs: string[] = [];
      await plan(RunmillAlchemy.env(options), { dev, logs });
      expect(hints(logs)).toEqual([]);
    }
  });

  it("is not logged when the deployed Worker builds its props", async () => {
    const flag = globalThis as { __ALCHEMY_RUNTIME__?: boolean };
    flag.__ALCHEMY_RUNTIME__ = true;
    try {
      const logs: string[] = [];
      const { env } = await plan(RunmillAlchemy.engine({ tasks: [] }).env(), { dev: false, logs });
      expect(Object.keys(env)).toContain("RUNMILL_LOGIN_KV");
      expect(hints(logs)).toEqual([]);
    } finally {
      delete flag.__ALCHEMY_RUNTIME__;
    }
  });
});
