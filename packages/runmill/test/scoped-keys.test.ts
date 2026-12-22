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
import { MissingProtocolSecretError, newRunId, protocolSecret, SOCKET_REAUTH_MS, type RunId } from "@runmill/engine";
import { signingSecret, signingSecretOrFallback } from "../src/public-tokens";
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

  it("take any http(s) URL without credentials outside production, and connect: for the manifest's own app", async () => {
    for (const value of [
      "https://u.example/api/runmill",
      "http://u.example/api/runmill",
      "http://localhost:3000/api/runmill",
      "http://127.0.0.1:3000/api/runmill",
      // A Docker service name, a LAN address, a private IPv6 address.
      "http://app:3000/api/runmill",
      "http://192.168.1.5:3000/api/runmill",
      "http://[fd00::1]:3000/api/runmill",
      "connect:u",
    ]) {
      expect((await url(value)).status, value).toBe(200);
    }
  });

  it("refuse credentials and another app's connect: anywhere", async () => {
    for (const [value, why] of [
      ["https://me:pw@u.example/api/runmill", "user name or password"],
      ["connect:someone-else", "connect:u"],
      ["ftp://u.example/", "http(s)"],
    ]) {
      const res = await url(value!);
      expect(res.status, value).toBe(400);
      expect(String((await json(res)).error), value).toContain(why);
    }
  });

  it("refuse in production plain http:, loopback hosts, and private or special-use addresses", async () => {
    const prod = vars({ RUNMILL_ENV: "production" });
    const refusal = async (value: string) => {
      const res = await url(value, prod);
      expect(res.status, value).toBe(400);
      return String((await json(res)).error);
    };
    expect(await refusal("http://u.example/api/runmill")).toContain("https:");
    for (const host of ["localhost", "localhost.", "foo.localhost", "foo.localhost.", "127.0.0.1", "127.0.0.1."]) {
      expect(await refusal(`https://${host}/api/runmill`), host).toMatch(/loopback|private/);
    }
    for (const host of [
      "10.0.0.5",
      "192.168.1.5",
      "172.16.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "[::]",
      "[::1]",
      "[fd00::1]",
      "[fe80::1]",
      "[fec0::1]",
      "[ff02::1]",
      "[::ffff:10.0.0.1]",
      "[::ffff:0:10.0.0.1]",
      "[::10.0.0.1]",
      "[64:ff9b::a00:1]",
      "[2002:a00:1::]",
      // Documentation and benchmarking ranges.
      "192.0.2.1",
      "198.51.100.7",
      "203.0.113.9",
      "198.18.0.1",
      "198.19.255.1",
      "[2001:db8::1]",
    ]) {
      expect(await refusal(`https://${host}/api/runmill`), host).toMatch(/private|special-use|loopback/);
    }
    // A public host, by name or address, is fine.
    expect((await url("https://u.example/api/runmill", prod)).status).toBe(200);
    expect((await url("https://93.184.216.34/api/runmill", prod)).status).toBe(200);
    expect((await url("https://[2606:4700::1111]/api/runmill", prod)).status).toBe(200);
  });

  it("refuse queues that aren't an object", async () => {
    for (const queues of [null, [], "q"]) {
      const res = await register("qo", { over: { queues } });
      expect(res.status, JSON.stringify(queues)).toBe(400);
    }
  });

  it("refuse a task id with ::, and a dataRole that isn't a role", async () => {
    const colons = await register("t", { over: { tasks: [{ id: "a::b", kind: "task", queue: "q", hasSchema: false }] } });
    expect(colons.status).toBe(400);
    expect(String((await json(colons)).error)).toContain("::");
    const role = await register("t", { over: { tasks: [{ id: "t", kind: "task", queue: "q", hasSchema: false, dataRole: "owner" }] } });
    expect(role.status).toBe(400);
    expect(String((await json(role)).error)).toContain("dataRole");
  });

  it("refuse a task queue that isn't a non-empty string, and register nothing", async () => {
    const listed = async () => (await json<{ apps: Array<{ app: string }> }>(await call("/api/apps", { key: KEY }))).apps;
    for (const queue of [null, "", 7, {}]) {
      const task = { id: "tq1", kind: "task", queue, hasSchema: false, queueConfig: { concurrency: 1 } };
      const res = await register("tq", { over: { tasks: [task] } });
      expect(res.status, JSON.stringify(queue)).toBe(400);
      expect(String((await json(res)).error)).toContain("queue must be a non-empty string");
    }
    expect((await listed()).some((a) => a.app === "tq")).toBe(false);
    // Left out, it is the task's id.
    const res = await register("tq", { over: { tasks: [{ id: "tq1", kind: "task", hasSchema: false, queueConfig: { concurrency: 1 } }] } });
    expect(res.status).toBe(200);
    const apps = await json<{ apps: Array<{ app: string; tasks: Array<{ queue: string }> }> }>(await call("/api/apps", { key: KEY }));
    expect(apps.apps.find((a) => a.app === "tq")?.tasks[0]?.queue).toBe("tq1");
  });

  it("give a queue's settings one owner, freed when that app is removed", async () => {
    const shared = { queues: { "p3-shared": { concurrency: 2 } } };
    expect((await register("first", { over: shared })).status).toBe(200);
    const second = await register("second", { over: shared });
    expect(second.status).toBe(409);
    expect(String((await json(second)).error)).toContain('belongs to app "first"');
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

describe("review round 1", () => {
  const startApp = async (taskId: string, marker: string) => {
    const res = await call(`/api/tasks/${taskId}/trigger`, { key: KEY, body: { payload: { marker } } });
    expect(res.status).toBe(200);
    const { runId } = await json<{ runId: RunId }>(res);
    // Served once: the pass writes the session row that names its app.
    await until(async () => {
      const got = await call(`/api/runs/${runId}`, { key: KEY });
      if (got.status !== 200) return undefined;
      const { run } = await json<{ run: { session?: { app?: string } } }>(got);
      return run.session?.app !== undefined ? true : undefined;
    }, "a served pass");
    return runId;
  };

  it("judges an app grant by the app that served the run, not the one serving its task id now", async () => {
    const task = (dataRole: string) => [{ id: "moved-task", kind: "task", queue: "moved-task", hasSchema: false, dataRole }];
    expect((await register("old-owner", { over: { tasks: task("admin") } })).status).toBe(200);
    const mark = `MARKMOVE${crypto.randomUUID().slice(0, 6)}`;
    const oldRun = await startApp("moved-task", mark);
    // The task id moves to another app.
    expect((await call("/api/apps/old-owner", { method: "DELETE", key: KEY })).status).toBe(200);
    expect((await register("new-owner", { over: { tasks: task("admin") } })).status).toBe(200);
    const newOwner = await newKey({ role: "operator", apps: ["new-owner"] });
    const oldOwner = await newKey({ role: "operator", apps: ["old-owner"] });
    // The old run stays the old owner's: redacted, no token, no children for the new one.
    expect(await (await call(`/api/runs/${oldRun}`, { key: newOwner.secret })).text()).not.toContain(mark);
    expect(await (await call(`/api/runs/${oldRun}/trace`, { key: newOwner.secret })).text()).not.toContain(mark);
    expect((await call("/api/tokens", { key: newOwner.secret, body: { scope: `run:${oldRun}` } })).status).toBe(403);
    const child = await call("/api/tasks/rd-open/trigger", {
      key: newOwner.secret,
      body: { payload: { marker: "c" }, parentRunId: oldRun },
    });
    expect(child.status).toBe(403);
    // The app that served it still reads it whole.
    expect(await (await call(`/api/runs/${oldRun}`, { key: oldOwner.secret })).text()).toContain(mark);
    // A run the new owner serves is its own.
    const newRun = await startApp("moved-task", mark);
    expect(await (await call(`/api/runs/${newRun}`, { key: newOwner.secret })).text()).toContain(mark);
  });

  it("gives no grant to a run that ended before any pass, whoever serves its task id later", async () => {
    const task = [{ id: "unserved-task", kind: "task", queue: "unserved-task", hasSchema: false, dataRole: "admin" }];
    expect((await register("unserved-old", { over: { tasks: task } })).status).toBe(200);
    const mark = `MARKUNSERVED${crypto.randomUUID().slice(0, 6)}`;
    const res = await call("/api/tasks/unserved-task/trigger", { key: KEY, body: { payload: { marker: mark }, delay: "1s" } });
    expect(res.status).toBe(200);
    const { runId } = await json<{ runId: RunId }>(res);
    // The app goes away before the run is dispatched: it parks with no pass.
    expect((await call("/api/apps/unserved-old", { method: "DELETE", key: KEY })).status).toBe(200);
    const statusOf = async () => {
      const got = await call(`/api/runs/${runId}`, { key: KEY });
      return got.status === 200 ? (await json<{ run: { status: string; session?: unknown } }>(got)).run : undefined;
    };
    await until(async () => ((await statusOf())?.status === "pending-version" ? true : undefined), "the parked run");
    expect((await call(`/api/runs/${runId}/cancel`, { key: KEY, body: {} })).status).toBe(200);
    const ended = await until(async () => {
      const run = await statusOf();
      return run?.status === "canceled" ? run : undefined;
    }, "the canceled run");
    expect(ended.session).toBeUndefined();
    // The task id moves to another app, whose key must not read the run.
    expect((await register("unserved-new", { over: { tasks: task } })).status).toBe(200);
    const later = await newKey({ role: "operator", apps: ["unserved-new"] });
    expect(await (await call(`/api/runs/${runId}`, { key: later.secret })).text()).not.toContain(mark);
    expect((await call("/api/tokens", { key: later.secret, body: { scope: `run:${runId}` } })).status).toBe(403);
  });

  it("takes a child's root from its parent below admin, whatever the body says", async () => {
    expect((await register("rooted", { over: { tasks: [{ id: "rooted-task", kind: "task", queue: "rooted-task", hasSchema: false }] } })).status).toBe(200);
    const parent = await startApp("rooted-task", "p");
    const key = await newKey({ role: "operator", apps: ["rooted"] });
    const res = await call("/api/tasks/rd-open/trigger", {
      key: key.secret,
      body: { payload: { marker: "child" }, parentRunId: parent, rootRunId: newRunIdLike() },
    });
    expect(res.status).toBe(200);
    const { runId } = await json<{ runId: RunId }>(res);
    const run = await until(async () => {
      const got = await call(`/api/runs/${runId}`, { key: KEY });
      return got.status === 200 ? (await json<{ run: { rootRunId?: string } }>(got)).run : undefined;
    }, "the child");
    expect(run.rootRunId).toBe(parent);
  });

  it("refuses a key update or revoke from a caller revoked a moment ago, though this isolate still holds it", async () => {
    const caller = await newKey({ name: "caller" });
    const target = await newKey({ name: "target", role: "viewer" });
    // Cached in this isolate as a live admin key.
    expect((await call("/api/keys", { key: caller.secret })).status).toBe(200);
    // Revoked in the hub without telling this isolate's cache.
    const hub = env.RUNMILL.get(env.RUNMILL.idFromName(`${envName}:auth:hub`)) as unknown as {
      authKeyRevoke(args: { env: string; now: number; id: string; by: string }): Promise<unknown>;
    };
    await hub.authKeyRevoke({ env: envName, now: Date.now(), id: caller.id, by: "test" });
    expect((await call(`/api/keys/${target.id}`, { method: "PATCH", key: caller.secret, body: { name: "x" } })).status).toBe(401);
    // The refusal evicted the cached key: the next request asks the hub.
    expect((await call("/api/keys", { key: caller.secret })).status).toBe(401);
    expect((await call(`/api/keys/${target.id}`, { method: "DELETE", key: caller.secret })).status).toBe(401);
    // The target is untouched.
    const { keys } = await json<{ keys: Array<{ id: string; name: string }> }>(await call("/api/keys", { key: KEY }));
    expect(keys.find((k) => k.id === target.id)?.name).toBe("target");
  });

  it("caps a key's socket deadline at its expiry", async () => {
    const k = await newKey({ role: "operator", expiresIn: "2s" });
    const res = await call("/api/tasks/expense/trigger", {
      key: KEY,
      body: { payload: { key: `p3dl-${crypto.randomUUID().slice(0, 8)}`, amount: 1 } },
    });
    const { runId } = await json<{ runId: RunId }>(res);
    await until(async () => ((await call(`/api/runs/${runId}`, { key: KEY })).status === 200 ? true : undefined), "the run");
    const up = await call(`/api/runs/${runId}/stream`, { key: k.secret, headers: { Upgrade: "websocket" } });
    expect(up.status).toBe(101);
    const ws = up.webSocket!;
    ws.accept();
    const closed = new Promise<number>((r) => ws.addEventListener("close", (evt) => r(evt.code)));
    await new Promise((r) => setTimeout(r, 2_300));
    ws.send("ping");
    expect(await closed).toBe(REAUTH_CLOSE_CODE);
  });

  it("refuses to destroy production when the caller's environment isn't named", async () => {
    await expect(destroyEnvironment("production", { confirm: "production", env: { RUNMILL: env.RUNMILL } })).rejects.toThrow(
      /environment is not named/
    );
  });
});

describe("review round 1: envKey false", () => {
  let saved: ReturnType<typeof sdkConfig>["auth"];
  beforeEach(() => {
    saved = sdkConfig().auth;
    configureSdk({ auth: { ...saved, envKey: false } });
  });
  afterEach(() => configureSdk({ auth: saved }));

  it("signs nothing with a RUNMILL_SIGNING_KEY equal to RUNMILL_API_KEY", async () => {
    const same = { RUNMILL_API_KEY: KEY, RUNMILL_SIGNING_KEY: KEY };
    expect(signingSecret(same)).toBeUndefined();
    expect(() => signingSecretOrFallback(same)).toThrow(/different from RUNMILL_API_KEY/);
    expect(() => protocolSecret(same, { open: false, envKey: false })).toThrow(MissingProtocolSecretError);
    const own = { RUNMILL_API_KEY: KEY, RUNMILL_SIGNING_KEY: "its-own" };
    expect(signingSecret(own)).toBe("its-own");
    expect(protocolSecret(own, { open: false, envKey: false })).toBe("its-own");
  });

  it("still offers sign-in with a key", async () => {
    const res = await call("/api/auth/methods", { vars: vars({ RUNMILL_SIGNING_KEY: "its-own" }) });
    expect((await json<{ methods: string[] }>(res)).methods).toContain("key");
  });
});

/** A well-formed run id that names no run. */
const newRunIdLike = (): string => newRunId();

describe("review round 3", () => {
  it("keeps a queue its first user's through the API: an earlier-registered app can't declare it, and the user still can", async () => {
    const old = await newKey({ role: "operator", apps: ["pz-old"] });
    const young = await newKey({ role: "operator", apps: ["pz-young"] });
    const youngTask = [{ id: "pz-y1", kind: "task", queue: "pz-y1", hasSchema: false }];
    expect((await register("pz-old", { key: old.secret })).status).toBe(200);
    expect((await register("pz-young", { key: young.secret, over: { tasks: youngTask } })).status).toBe(200);
    // `pz-old` declares `pz-young`'s default queue, with no task on it: refused.
    const taken = await register("pz-old", { key: old.secret, over: { queues: { "pz-y1": { concurrency: 1 } } } });
    expect(taken.status).toBe(409);
    expect(String((await json(taken)).error)).toContain('belongs to app "pz-young"');
    const queues = await json<{ queues: Array<{ name: string; concurrency: number }> }>(await call("/api/queues", { key: KEY }));
    expect(queues.queues.find((q) => q.name === "pz-y1")?.concurrency).not.toBe(1);
    // `pz-old` only adds a task on the queue: allowed, and `pz-young` may still declare it.
    const oldTask = [{ id: "pz-o1", kind: "task", queue: "pz-y1", hasSchema: false }];
    expect((await register("pz-old", { key: old.secret, over: { tasks: oldTask } })).status).toBe(200);
    expect(
      (await register("pz-young", { key: young.secret, over: { tasks: youngTask, queues: { "pz-y1": { concurrency: 3 } } } })).status
    ).toBe(200);
  });
});
