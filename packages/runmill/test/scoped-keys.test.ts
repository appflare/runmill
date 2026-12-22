/**
 * Auth P3 (design §4.5, §5.4): keys below admin with app grants and expiry,
 * `PATCH /api/keys/:id`, `auth.envKey: false`, and the rules that make an
 * app grant a boundary between apps through the API: registration (the
 * route and the identity headers), app URLs and the manifest fetch, runner
 * tokens and sockets, trigger parentage, and reading an app's own runs.
 * Also the SDK's `destroyEnvironment` guard and `runmill/client`
 * resubscribing on a 4001.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SOCKET_REAUTH_MS, type RunId } from "@runmill/engine";
import { RunSubscription, SubscriptionClosedError, REAUTH_CLOSE_CODE } from "../src/client/subscriptions";
import { configureSdk, sdkConfig } from "../src/config";
import { clearDataRoleCache } from "../src/data-roles";
import { destroyEnvironment } from "../src/environments";
import { createRunmillHandler } from "../src/handler";
import { clearSessionCache, setSessionClock } from "../src/sessions";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const KEY = "rm_test_key";
const ORIGIN = "https://app";
const BASE = `${ORIGIN}/admin/runmill`;
const handler = createRunmillHandler();

let envName = "";
let now = 0;
let restoreClock: () => void = () => {};
beforeEach(() => {
  envName = `p3${crypto.randomUUID().slice(0, 8)}`;
  clearSessionCache();
  clearDataRoleCache();
});
afterEach(() => {
  restoreClock();
  restoreClock = () => {};
});

/** Move the session clock, which keys and sessions are checked by. */
function useClock(start = Date.now()): void {
  now = start;
  restoreClock = setSessionClock(() => now);
}

const vars = (over: Record<string, unknown> = {}) => ({
  RUNMILL: env.RUNMILL,
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: KEY,
  ...over,
});

interface CallOpts {
  method?: string;
  key?: string;
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, unknown>;
}

async function call(path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.key !== undefined) headers.Authorization = `Bearer ${opts.key}`;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  return (await handler(new Request(`${BASE}${path}`, init), opts.vars ?? vars()))!;
}

const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;

/** Create a key with the env key, and return the secret and its id. */
async function newKey(body: Record<string, unknown>, v: Record<string, unknown> = vars()): Promise<{ secret: string; id: string; row: Record<string, unknown> }> {
  const res = await call("/api/keys", { key: KEY, body: { name: "k", ...body }, vars: v });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  const row = await json(res);
  return { secret: String(row.key), id: String(row.id), row };
}

const manifest = (app: string, over: Record<string, unknown> = {}) => ({
  version: 1,
  app,
  url: `https://${app}.test/api/runmill`,
  tasks: [{ id: `${app}-task`, kind: "task", queue: `${app}-task`, hasSchema: false }],
  queues: {},
  ...over,
});

const register = (app: string, opts: CallOpts & { over?: Record<string, unknown> } = {}) =>
  call("/api/apps", { method: "PUT", key: opts.key ?? KEY, body: { manifest: manifest(app, opts.over) }, vars: opts.vars });

async function until<T>(fn: () => Promise<T | undefined>, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`never ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("keys below admin", () => {
  it("are created with a role, listed with their grants and expiry, and keep their role", async () => {
    const support = await newKey({ name: "support", role: "viewer" });
    const ci = await newKey({ name: "ci", role: "operator", expiresIn: "90d" });
    const app = await newKey({ name: "ci", role: "operator", apps: ["billing"] });
    expect(support.row).toMatchObject({ role: "viewer", revocable: true });
    expect(support.row.apps).toBeUndefined();
    expect(ci.row).toMatchObject({ role: "operator", expired: false });
    expect(Number(ci.row.expiresAt)).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    expect(app.row.apps).toEqual(["billing"]);
    // Two keys may share a name, which a rotation relies on.
    const { keys } = await json<{ keys: Array<Record<string, unknown>> }>(await call("/api/keys", { key: KEY }));
    expect(keys.filter((k) => k.name === "ci")).toHaveLength(2);
    expect(keys[0]).toMatchObject({ id: "env-key", role: "admin", apps: "*" });

    // A viewer key looks and acts on nothing; an operator acts, and neither manages keys.
    expect((await call("/api/runs", { key: support.secret })).status).toBe(200);
    const triggered = await call("/api/tasks/rd-open/trigger", { key: support.secret, body: { payload: { marker: "v" } } });
    expect(await json(triggered)).toEqual({ error: "forbidden", role: "viewer", need: "operator" });
    expect((await call("/api/tasks/rd-open/trigger", { key: ci.secret, body: { payload: { marker: "o" } } })).status).toBe(200);
    expect(await json(await call("/api/keys", { key: ci.secret }))).toEqual({ error: "forbidden", role: "operator", need: "admin" });
    const me = await json<{ principal: Record<string, unknown> }>(await call("/api/auth/me", { key: app.secret }));
    expect(me.principal).toMatchObject({ id: `key:${app.id}`, role: "operator", source: "key", apps: ["billing"] });
  });

  it("refuses app grants on a viewer or an admin key, and anything that isn't a role, a grant or a duration", async () => {
    const refused = async (body: Record<string, unknown>) => {
      const res = await call("/api/keys", { key: KEY, body: { name: "x", ...body } });
      expect(res.status, JSON.stringify(body)).toBe(400);
      return String((await json(res)).error);
    };
    expect(await refused({ role: "viewer", apps: ["billing"] })).toContain("at least the operator role");
    expect(await refused({ apps: ["billing"] })).toContain("every app grant");
    expect(await refused({ role: "root" })).toContain("role must be");
    expect(await refused({ role: "operator", apps: [] })).toContain("apps must be");
    expect(await refused({ role: "operator", apps: ["a", "a"] })).toContain("apps must be");
    expect(await refused({ role: "operator", expiresIn: "soon" })).toContain("expiresIn");
    expect(await refused({ role: "operator", expiresIn: "-1h" })).toContain("expiresIn");
    expect((await json<{ keys: unknown[] }>(await call("/api/keys", { key: KEY }))).keys).toHaveLength(1);
  });

  it("don't close the Cloudflare-login bootstrap; only an admin key does", async () => {
    const kv = { get: async () => null, delete: async () => {} };
    const prod = vars({ RUNMILL_ENV: "production", RUNMILL_LOGIN_KV: kv });
    const methods = async () => (await json(await call("/api/auth/methods", { vars: prod }))).cloudflareLogin;
    // Production is shared across tests: only the first admin key closes it,
    // so this checks what a lower key reports, not the state before.
    const before = await methods();
    const res = await call("/api/keys", { key: KEY, body: { name: "p3-viewer", role: "viewer" }, vars: prod });
    expect(await json(res)).toMatchObject({ role: "viewer", closedCloudflareLogin: false });
    expect(await methods()).toBe(before);
  });

  it("stop working when they expire, with their sessions, and PATCH sets the expiry and the name", async () => {
    useClock();
    const k = await newKey({ name: "old", role: "operator", expiresIn: "1h" });
    const login = await call("/api/auth/login", { key: k.secret, headers: { Origin: ORIGIN }, body: { want: ["cookie"] } });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await call("/api/runs", { headers: { Cookie: cookie } })).status).toBe(200);

    // A rotation shortens the old key's life.
    const patched = await call(`/api/keys/${k.id}`, { method: "PATCH", key: KEY, body: { name: "old-ci", expiresIn: "1m" } });
    expect(await json(patched)).toMatchObject({ id: k.id, name: "old-ci", role: "operator", expired: false });
    expect((await call("/api/runs", { key: k.secret })).status).toBe(200);
    now += 61_000;
    expect((await call("/api/runs", { key: k.secret })).status).toBe(401);
    expect((await call("/api/runs", { headers: { Cookie: cookie } })).status).toBe(401);
    const listed = (await json<{ keys: Array<Record<string, unknown>> }>(await call("/api/keys", { key: KEY }))).keys;
    expect(listed.find((r) => r.id === k.id)).toMatchObject({ name: "old-ci", expired: true });

    // Taking the expiry off brings the key back (its sessions ended for good).
    expect((await call(`/api/keys/${k.id}`, { method: "PATCH", key: KEY, body: { expiresIn: null } })).status).toBe(200);
    expect((await call("/api/runs", { key: k.secret })).status).toBe(200);

    // A role or grants never change, and the env key isn't patched here.
    expect((await call(`/api/keys/${k.id}`, { method: "PATCH", key: KEY, body: { role: "admin" } })).status).toBe(400);
    expect((await call(`/api/keys/${k.id}`, { method: "PATCH", key: KEY, body: {} })).status).toBe(400);
    expect((await call("/api/keys/env-key", { method: "PATCH", key: KEY, body: { name: "x" } })).status).toBe(400);
    expect((await call("/api/keys/k_nope", { method: "PATCH", key: KEY, body: { name: "x" } })).status).toBe(404);
  });

  it("end with their sessions when revoked", async () => {
    const k = await newKey({ role: "viewer" });
    const login = await call("/api/auth/login", { key: k.secret, headers: { Origin: ORIGIN }, body: { want: ["cookie"] } });
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await call("/api/runs", { headers: { Cookie: cookie } })).status).toBe(200);
    expect(await json(await call(`/api/keys/${k.id}`, { method: "DELETE", key: KEY }))).toEqual({ revoked: true, ended: 1 });
    expect((await call("/api/runs", { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await call("/api/runs", { key: k.secret })).status).toBe(401);
  });

  it("show when they were last used", async () => {
    const k = await newKey({ role: "viewer" });
    expect(k.row.lastUsedAt).toBeUndefined();
    expect((await call("/api/runs", { key: k.secret })).status).toBe(200);
    const listed = (await json<{ keys: Array<Record<string, unknown>> }>(await call("/api/keys", { key: KEY }))).keys;
    expect(typeof listed.find((r) => r.id === k.id)?.lastUsedAt).toBe("number");
  });
});

describe("auth.envKey: false", () => {
  let saved: ReturnType<typeof sdkConfig>["auth"];
  beforeEach(() => {
    saved = sdkConfig().auth;
  });
  afterEach(() => configureSdk({ auth: saved }));
  const off = () => configureSdk({ auth: { ...saved, envKey: false } });

  it("needs a RUNMILL_SIGNING_KEY of its own", async () => {
    off();
    for (const signing of [undefined, KEY]) {
      const res = await call("/api/tasks", { key: KEY, vars: vars(signing === undefined ? {} : { RUNMILL_SIGNING_KEY: signing }) });
      expect(res.status).toBe(500);
      expect(String((await json(res)).error)).toContain("RUNMILL_SIGNING_KEY");
    }
  });

  it("stops the env key signing in, ends its sessions, and leaves named keys working", async () => {
    const named = await newKey({ role: "operator" });
    const login = await call("/api/auth/login", { key: KEY, headers: { Origin: ORIGIN }, body: { want: ["cookie"] } });
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    const signed = vars({ RUNMILL_SIGNING_KEY: "a-signing-key-of-its-own" });
    expect((await call("/api/runs", { headers: { Cookie: cookie }, vars: signed })).status).toBe(200);
    off();
    expect((await call("/api/runs", { key: KEY, vars: signed })).status).toBe(401);
    expect((await call("/api/runs", { headers: { Cookie: cookie }, vars: signed })).status).toBe(401);
    expect((await call("/api/runs", { key: named.secret, vars: signed })).status).toBe(200);
    // The env key is no longer listed as a key, and never opens keyless mode.
    const admin = await newKeyWhileOn(saved, signed);
    const { keys } = await json<{ keys: Array<{ id: string }> }>(await call("/api/keys", { key: admin, vars: signed }));
    expect(keys.some((k) => k.id === "env-key")).toBe(false);
    expect((await call("/api/runs", { vars: signed })).status).toBe(401);
  });

  it("is refused on a handler's own auth", () => {
    expect(() => createRunmillHandler({ auth: { envKey: false } as never })).toThrow(/createRunmill\(\{ auth: \{ envKey \} \}\)/);
  });
});

/** Create an admin key with the env key turned on for the call, and turn it off again. */
async function newKeyWhileOn(saved: ReturnType<typeof sdkConfig>["auth"], v: Record<string, unknown>): Promise<string> {
  const current = sdkConfig().auth;
  configureSdk({ auth: saved });
  try {
    return (await newKey({ name: "admin-for-off" }, v)).secret;
  } finally {
    configureSdk({ auth: current });
  }
}

describe("app grants", () => {
  it("let a key register its own app, and only that one", async () => {
    const billing = await newKey({ role: "operator", apps: ["billing"] });
    const every = await newKey({ role: "operator", apps: "*" });
    const bare = await newKey({ role: "operator" });
    expect((await register("billing", { key: billing.secret })).status).toBe(200);
    const other = await register("reports", { key: billing.secret });
    expect(other.status).toBe(403);
    expect(await json(other)).toMatchObject({ error: "forbidden", role: "operator", app: "reports", why: "app" });
    expect((await register("reports", { key: bare.secret })).status).toBe(403);
    expect((await register("reports", { key: every.secret })).status).toBe(200);
    // Anyone may list apps, through the allowlist.
    const viewer = await newKey({ role: "viewer" });
    const { apps } = await json<{ apps: Array<Record<string, unknown>> }>(await call("/api/apps", { key: viewer.secret }));
    expect(apps.map((a) => a.app).sort()).toEqual(["billing", "reports"]);
    expect(Object.keys(apps[0]!).sort()).toEqual(
      ["app", "hasBypass", "registeredAt", "tasks", "updatedAt", "url"].sort()
    );
  });

  it("decide who an app's identity headers register, whose manifest must name the same app", async () => {
    const bots = await newKey({ role: "operator", apps: ["bots"] });
    const billing = await newKey({ role: "operator", apps: ["billing"] });
    const appUrl = "https://bots.local/api/runmill";
    const listed = async () =>
      (await json<{ apps: Array<{ app: string }> }>(await call("/api/apps", { key: KEY }))).apps.map((a) => a.app);
    // Granted another app: the URL answers with bots's manifest, which is not registered.
    await call("/api/runs", { key: billing.secret, headers: { "x-runmill-app": "billing", "x-runmill-app-url": appUrl } });
    expect(await listed()).toEqual([]);
    // Not granted the app it names: nothing is fetched.
    await call("/api/runs", { key: billing.secret, headers: { "x-runmill-app": "bots", "x-runmill-app-url": appUrl } });
    expect(await listed()).toEqual([]);
    // A URL with no app beside it is refused.
    const bare = await call("/api/runs", { key: bots.secret, headers: { "x-runmill-app-url": appUrl } });
    expect(bare.status).toBe(400);
    await call("/api/runs", { key: bots.secret, headers: { "x-runmill-app": "bots", "x-runmill-app-url": appUrl } });
    expect(await listed()).toEqual(["bots"]);
  });

  it("let a key mint runner tokens and open runner sockets for its own app only", async () => {
    const gpu = await newKey({ role: "operator", apps: ["gpu"] });
    const bare = await newKey({ role: "operator" });
    const mint = (key: string, scope: string) => call("/api/tokens", { key, body: { scope, expiresIn: "1h" } });
    expect((await mint(gpu.secret, "runner:gpu")).status).toBe(200);
    expect(await json(await mint(gpu.secret, "runner:other"))).toMatchObject({ error: "forbidden", app: "other", why: "app" });
    expect((await mint(bare.secret, "runner:gpu")).status).toBe(403);

    const upgrade = (path: string, key: string) => call(path, { key, headers: { Upgrade: "websocket" } });
    const ok = await upgrade("/api/connect?app=gpu", gpu.secret);
    expect(ok.status).toBe(101);
    ok.webSocket!.accept();
    ok.webSocket!.close();
    expect((await upgrade("/api/connect?app=other", gpu.secret)).status).toBe(403);
    expect((await upgrade("/api/connect?app=gpu", bare.secret)).status).toBe(403);
    expect((await upgrade("/api/connect", gpu.secret)).status).toBe(400);
  });

  it("let a key attach runs only to its own app's runs, and read those whole", async () => {
    expect((await register("pa", { over: { tasks: [{ id: "pa-task", kind: "task", queue: "pa-task", hasSchema: false, dataRole: "admin" }] } })).status).toBe(200);
    expect((await register("pb", { over: { tasks: [{ id: "pb-task", kind: "task", queue: "pb-task", hasSchema: false, dataRole: "admin" }] } })).status).toBe(200);
    const mark = `MARKP3${crypto.randomUUID().slice(0, 6)}`;
    const start = async (taskId: string) => {
      const res = await call(`/api/tasks/${taskId}/trigger`, { key: KEY, body: { payload: { marker: mark } } });
      expect(res.status).toBe(200);
      const { runId } = await json<{ runId: RunId }>(res);
      await until(async () => ((await call(`/api/runs/${runId}`, { key: KEY })).status === 200 ? true : undefined), "the run's object");
      return runId;
    };
    const ownRun = await start("pa-task");
    const otherRun = await start("pb-task");
    const pa = await newKey({ role: "operator", apps: ["pa"] });

    // Its own app's run reads whole; another app's stays redacted at admin.
    expect(await (await call(`/api/runs/${ownRun}`, { key: pa.secret })).text()).toContain(mark);
    expect(await (await call(`/api/runs/${otherRun}`, { key: pa.secret })).text()).not.toContain(mark);
    expect((await call("/api/tokens", { key: pa.secret, body: { scope: `run:${ownRun}` } })).status).toBe(200);
    expect((await call("/api/tokens", { key: pa.secret, body: { scope: `run:${otherRun}` } })).status).toBe(403);

    // Parentage: onto its own app's run only, and never onto a Worker task's run.
    const child = (parentRunId: string) =>
      call("/api/tasks/rd-open/trigger", { key: pa.secret, body: { payload: { marker: "c" }, parentRunId } });
    expect((await child(ownRun)).status).toBe(200);
    const refused = await child(otherRun);
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ error: "forbidden", why: "app" });
    const workerRun = await start("rd-open");
    expect((await child(workerRun)).status).toBe(403);
    // An admin attaches to anything, as before.
    expect((await call("/api/tasks/rd-open/trigger", { key: KEY, body: { payload: { marker: "a" }, parentRunId: otherRun } })).status).toBe(200);
  });
});

describe("registration rules", () => {
  const url = (value: string, v: Record<string, unknown> = vars()) => register("u", { over: { url: value }, vars: v });

  it("take https:, loopback http: outside production, and connect: for the manifest's own app", async () => {
    expect((await url("https://u.example/api/runmill")).status).toBe(200);
    expect((await url("http://localhost:3000/api/runmill")).status).toBe(200);
    expect((await url("http://127.0.0.1:3000/api/runmill")).status).toBe(200);
    expect((await url("connect:u")).status).toBe(200);
  });

  it("refuse plain http:, credentials, private addresses, another app's connect:, and loopback in production", async () => {
    const refusal = async (value: string, v?: Record<string, unknown>) => {
      const res = await url(value, v);
      expect(res.status, value).toBe(400);
      return String((await json(res)).error);
    };
    expect(await refusal("http://u.example/api/runmill")).toContain("https:");
    expect(await refusal("https://me:pw@u.example/api/runmill")).toContain("user name or password");
    for (const host of ["10.0.0.5", "192.168.1.5", "172.16.0.1", "169.254.169.254", "[fd00::1]", "[fe80::1]", "[::ffff:10.0.0.1]"]) {
      expect(await refusal(`https://${host}/api/runmill`)).toContain("private");
    }
    expect(await refusal("connect:someone-else")).toContain("connect:u");
    const prod = vars({ RUNMILL_ENV: "production" });
    expect(await refusal("http://localhost:3000/api/runmill", prod)).toContain("production");
    expect(await refusal("https://localhost/api/runmill", prod)).toContain("production");
  });

  it("refuse a task id with ::, and a dataRole that isn't a role", async () => {
    const colons = await register("t", { over: { tasks: [{ id: "a::b", kind: "task", queue: "q", hasSchema: false }] } });
    expect(colons.status).toBe(400);
    expect(String((await json(colons)).error)).toContain("::");
    const role = await register("t", { over: { tasks: [{ id: "t", kind: "task", queue: "q", hasSchema: false, dataRole: "owner" }] } });
    expect(role.status).toBe(400);
    expect(String((await json(role)).error)).toContain("dataRole");
  });

  it("give a queue's settings one owner, freed when that app is removed", async () => {
    const shared = { queues: { "p3-shared": { concurrency: 2 } } };
    expect((await register("first", { over: shared })).status).toBe(200);
    const second = await register("second", { over: shared });
    expect(second.status).toBe(409);
    expect(String((await json(second)).error)).toContain('declared by app "first"');
    expect((await call("/api/apps/first", { method: "DELETE", key: KEY })).status).toBe(200);
    expect((await register("second", { over: shared })).status).toBe(200);
  });

  it("fetch a manifest without following redirects, within a time and a size", async () => {
    const saved = sdkConfig().appsFetch;
    const seen: RequestInit[] = [];
    let answer: () => Promise<Response> = async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } });
    configureSdk({
      appsFetch: async (_url, init) => {
        seen.push(init);
        return answer();
      },
    });
    const key = await newKey({ role: "operator", apps: ["fx"] });
    const listed = async () => (await json<{ apps: unknown[] }>(await call("/api/apps", { key: KEY }))).apps.length;
    const notice = (n: number) =>
      call("/api/runs", {
        key: key.secret,
        headers: { "x-runmill-app": "fx", "x-runmill-app-url": `https://fx.test/api/runmill`, "x-runmill-app-deployment": `d${n}` },
      });
    try {
      await notice(1);
      expect(seen[0]).toMatchObject({ redirect: "manual" });
      expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
      // A slow app: the fetch is aborted at its time limit.
      answer = async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      };
      await notice(2);
      // An oversized answer is not read past the limit.
      answer = async () => new Response(JSON.stringify({ ...manifest("fx"), pad: "x".repeat(1_100_000) }));
      await notice(3);
      expect(await listed()).toBe(0);
      // The same app, answered well, registers: the cases above were the reason.
      answer = async () => new Response(JSON.stringify(manifest("fx")));
      await notice(4);
      expect(await listed()).toBe(1);
      // The URL header never takes connect:.
      answer = async () => new Response(JSON.stringify(manifest("fx", { url: "connect:fx" })));
      const before = seen.length;
      await call("/api/runs", { key: key.secret, headers: { "x-runmill-app": "fx", "x-runmill-app-url": "connect:fx", "x-runmill-app-deployment": "d5" } });
      expect(seen.length).toBe(before);
    } finally {
      configureSdk({ appsFetch: saved });
    }
  });
});

describe("destroyEnvironment", () => {
  it("refuses another environment outside production, as the HTTP route does", async () => {
    await expect(destroyEnvironment("production", { confirm: "production", env: vars() })).rejects.toThrow(
      /may destroy only that environment/
    );
    await expect(destroyEnvironment("elsewhere", { confirm: "elsewhere", env: vars() })).rejects.toThrow(
      /may destroy only that environment/
    );
  });
});

describe("runmill/client on a 4001", () => {
  async function waitingRun(): Promise<RunId> {
    const res = await call("/api/tasks/expense/trigger", {
      key: KEY,
      body: { payload: { key: `p3-${crypto.randomUUID().slice(0, 8)}`, amount: 1 } },
    });
    return (await json<{ runId: RunId }>(res)).runId;
  }

  /** A connect that authenticates with a key in a header, as a backend tailer does. */
  const keyConnect = (key: string, opened: number[]) => async (url: string) => {
    const res = await call(url.replace("/admin/runmill", ""), { key, headers: { Upgrade: "websocket" } });
    opened.push(res.status);
    if (res.webSocket === null) throw new Error(`upgrade answered ${res.status}`);
    res.webSocket.accept();
    return res.webSocket;
  };

  it("resubscribes with the same connect, which authenticates again", async () => {
    const k = await newKey({ role: "operator" });
    const runId = await waitingRun();
    // The first socket's deadline lands half a second from now.
    useClock(Date.now() - SOCKET_REAUTH_MS + 500);
    const opened: number[] = [];
    const sub = new RunSubscription(runId, { baseUrl: "/admin/runmill", connect: keyConnect(k.secret, opened) });
    await until(async () => sub.getSnapshot().run, "the first snapshot");
    restoreClock();
    restoreClock = () => {};
    await new Promise((r) => setTimeout(r, 700));
    // A frame or message past the deadline closes it; the subscription opens another.
    await call(`/api/runs/${runId}/cancel`, { key: KEY, body: {} });
    await until(async () => (opened.length >= 2 ? true : undefined), "a second socket");
    await until(async () => (sub.getSnapshot().run?.status === "canceled" ? true : undefined), "the canceled run");
    expect(sub.getSnapshot().error).toBeUndefined();
    sub.close();
  });

  it("reports the close when told not to reconnect, or when reconnecting is refused", async () => {
    const k = await newKey({ role: "operator" });
    for (const mode of ["no-reconnect", "revoked"] as const) {
      const runId = await waitingRun();
      useClock(Date.now() - SOCKET_REAUTH_MS + 300);
      const opened: number[] = [];
      const sub = new RunSubscription(runId, {
        baseUrl: "/admin/runmill",
        connect: keyConnect(k.secret, opened),
        ...(mode === "no-reconnect" ? { reconnect: false } : {}),
      });
      await until(async () => sub.getSnapshot().run, "the first snapshot");
      restoreClock();
      restoreClock = () => {};
      if (mode === "revoked") {
        expect((await call(`/api/keys/${k.id}`, { method: "DELETE", key: KEY })).status).toBe(200);
      }
      await new Promise((r) => setTimeout(r, 500));
      await call(`/api/runs/${runId}/cancel`, { key: KEY, body: {} });
      const error = await until(async () => sub.getSnapshot().error, `the error (${mode})`);
      if (mode === "no-reconnect") {
        expect(error).toBeInstanceOf(SubscriptionClosedError);
        expect((error as SubscriptionClosedError).code).toBe(REAUTH_CLOSE_CODE);
        expect(opened).toEqual([101]);
      } else {
        expect(error.message).toContain("401");
      }
      sub.close();
    }
  });
});
