/**
 * The Cloudflare proof, the bootstrap it opens, and the admin keys that close
 * it, through the handler.
 *
 * `runmill login` writes `login:<sha256(verifier)>` to `RUNMILL_LOGIN_KV`
 * with the user's Cloudflare credentials and posts the verifier; the Worker
 * reads the entry once, checks that it names this mount and expires soon,
 * and spends the hash. Here the namespace is a stand-in that counts reads,
 * and each test gets its own `production` hub: the namespace wrapper prefixes
 * every object name, since Cloudflare login exists only in production.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authDOName, SOCKET_REAUTH_CODE, SOCKET_REAUTH_MS, type RunId } from "@runmill/engine";
import { createRunmillHandler } from "../src/handler";
import {
  clearSessionCache,
  hashSecret,
  keyChecksumOk,
  newKeySecret,
  setSessionClock,
} from "../src/sessions";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const ENV_KEY = "rm_test_key";
const ORIGIN = "https://jobs.example.com";
const BASE = `${ORIGIN}/admin/runmill`;
const handler = createRunmillHandler();

let prefix = "";
let hubCalls = 0;
let now = 0;
let restoreClock: () => void;

beforeEach(() => {
  prefix = `cf${crypto.randomUUID().slice(0, 8)}-`;
  hubCalls = 0;
  now = Date.now();
  restoreClock = setSessionClock(() => now);
  clearSessionCache();
});
afterEach(() => restoreClock());

/** The namespace with every object name prefixed, counting calls to the production sign-in hub. */
function isolatedNamespace(): DurableObjectNamespace {
  const ns = env.RUNMILL;
  const hub = authDOName("production");
  const hubs = new Set<string>();
  return new Proxy(ns, {
    get(target, prop) {
      if (prop === "idFromName") {
        return (name: string) => {
          const id = target.idFromName(`${prefix}${name}`);
          if (name === hub) hubs.add(id.toString());
          return id;
        };
      }
      if (prop === "get") {
        return (id: DurableObjectId) => {
          if (hubs.has(id.toString())) hubCalls++;
          return target.get(id);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** `RUNMILL_LOGIN_KV`, in memory, counting reads and deletes. */
function fakeKv() {
  const entries = new Map<string, string>();
  const kv = {
    entries,
    reads: 0,
    deletes: [] as string[],
    get: async (key: string) => {
      kv.reads++;
      return entries.get(key) ?? null;
    },
    delete: async (key: string) => {
      kv.deletes.push(key);
      entries.delete(key);
    },
  };
  return kv;
}

type Kv = ReturnType<typeof fakeKv>;

let ns: DurableObjectNamespace;
beforeEach(() => {
  ns = isolatedNamespace();
});

const vars = (kv: Kv | undefined, over: Record<string, unknown> = {}) => ({
  RUNMILL: ns,
  RUNMILL_API_KEY: ENV_KEY,
  ...(kv === undefined ? {} : { RUNMILL_LOGIN_KV: kv }),
  ...over,
});

interface CallOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  base?: string;
}

async function call(path: string, v: Record<string, unknown>, opts: CallOpts = {}): Promise<Response> {
  const res = await handler(
    new Request(`${opts.base ?? BASE}${path}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: opts.headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    v
  );
  return res!;
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

function verifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Write the entry the CLI writes, and return its verifier. */
async function writeEntry(kv: Kv, over: { aud?: string; exp?: number; v?: number } = {}): Promise<string> {
  const v = verifier();
  kv.entries.set(
    `login:${await hashSecret(v)}`,
    JSON.stringify({ v: over.v ?? 1, aud: over.aud ?? BASE, exp: over.exp ?? now + 120_000 })
  );
  return v;
}

const cloudflareLogin = (v: Record<string, unknown>, verifierValue: string, opts: CallOpts = {}) =>
  call("/api/auth/login", v, { ...opts, body: { cloudflare: { verifier: verifierValue, name: "me@box" } } });

interface LoginBody {
  principal: Record<string, unknown>;
  link: string;
  linkExpiresAt: number;
  cli: { token: string; id: string; expiresAt: number };
}

describe("the Cloudflare proof", () => {
  it("signs in once as an admin named by the CLI, with a link and a shorter CLI session, and spends the entry", async () => {
    const kv = fakeKv();
    const v = await writeEntry(kv);
    const res = await cloudflareLogin(vars(kv), v);
    expect(res.status).toBe(200);
    const body = (await res.json()) as LoginBody;
    expect(body.principal).toEqual({ id: "cloudflare", name: "me@box", role: "admin", source: "cli-session", login: "cloudflare" });
    expect(body.link).toMatch(new RegExp(`^${BASE}/login#rml_[A-Za-z0-9_-]{43}$`));
    expect(body.linkExpiresAt).toBe(now + 120_000);
    expect(body.cli.token).toMatch(/^rmc_/);
    expect(body.cli.expiresAt).toBe(now + 7 * 86_400_000);
    expect(kv.reads).toBe(1);
    expect(kv.deletes).toEqual([`login:${await hashSecret(v)}`]);

    // The CLI session works; the link signs a browser in for 8 hours at most.
    const me = await call("/api/auth/me", vars(kv), { headers: bearer(body.cli.token) });
    expect(await me.json()).toMatchObject({ principal: { id: "cloudflare", login: "cloudflare", source: "cli-session" } });
    const browser = await call("/api/auth/login", vars(kv), {
      headers: { Origin: ORIGIN },
      body: { link: body.link.split("#")[1] },
    });
    expect(browser.status).toBe(200);
    expect(((await browser.json()) as { session: { expiresAt: number } }).session.expiresAt).toBe(now + 8 * 3_600_000);

    // The same verifier again, with the entry written back, is spent.
    kv.entries.set(`login:${await hashSecret(v)}`, JSON.stringify({ v: 1, aud: BASE, exp: now + 120_000 }));
    const replay = await cloudflareLogin(vars(kv), v);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: expect.stringContaining("used already") });
  });

  it("answers a missing entry with a new-verifier retry, and spends nothing", async () => {
    const kv = fakeKv();
    const v = verifier();
    const res = await cloudflareLogin(vars(kv), v);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ retry: "new-verifier" });
    // The entry arrives: the same verifier still signs in, since nothing was spent.
    kv.entries.set(`login:${await hashSecret(v)}`, JSON.stringify({ v: 1, aud: BASE, exp: now + 120_000 }));
    expect((await cloudflareLogin(vars(kv), v)).status).toBe(200);
  });

  it("refuses an entry for another mount, and accepts the public URL and the request's own origin", async () => {
    const kv = fakeKv();
    for (const aud of ["https://jobs.examp1e.com/admin/runmill", `${ORIGIN}/other`, "not a url"]) {
      const res = await cloudflareLogin(vars(kv), await writeEntry(kv, { aud }));
      expect(res.status, aud).toBe(401);
    }
    const publicUrl = { RUNMILL_PUBLIC_URL: "https://ops.example.com" };
    // Behind RUNMILL_PUBLIC_URL, an entry naming the public mount ...
    expect(
      (await cloudflareLogin(vars(kv, publicUrl), await writeEntry(kv, { aud: "HTTPS://ops.example.com/admin/runmill/" }))).status
    ).toBe(200);
    // ... and one naming the workers.dev origin the request came to both sign in.
    const direct = "https://jobs.acme.workers.dev";
    const viaDirect = await cloudflareLogin(vars(kv, publicUrl), await writeEntry(kv, { aud: `${direct}/admin/runmill` }), {
      base: `${direct}/admin/runmill`,
    });
    expect(viaDirect.status).toBe(200);
    // The link opens the mount the entry named, the one the CLI checks it against.
    expect(((await viaDirect.json()) as LoginBody).link).toMatch(new RegExp(`^${direct}/admin/runmill/login#rml_`));
  });

  it("refuses an entry that has expired, expires too far ahead, or isn't one the CLI writes", async () => {
    const kv = fakeKv();
    const cases: Array<[Parameters<typeof writeEntry>[1], string]> = [
      [{ exp: now }, "expired"],
      [{ exp: now + 3 * 60_000 + 1 }, "too far ahead"],
      [{ v: 2 }, "not one runmill login writes"],
    ];
    for (const [over, message] of cases) {
      const res = await cloudflareLogin(vars(kv), await writeEntry(kv, over));
      expect(res.status, message).toBe(401);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining(message) });
    }
    // Three minutes ahead, the CLI's two and a minute of clock skew, passes.
    expect((await cloudflareLogin(vars(kv), await writeEntry(kv, { exp: now + 3 * 60_000 }))).status).toBe(200);
  });

  it("exists only in production, with the namespace bound", async () => {
    const kv = fakeKv();
    const preview = await cloudflareLogin(vars(kv, { RUNMILL_ENV: "preview" }), await writeEntry(kv));
    expect(preview.status).toBe(403);
    expect(await preview.json()).toMatchObject({ error: expect.stringContaining("only in the production environment") });
    const unbound = await cloudflareLogin(vars(undefined), verifier());
    expect(unbound.status).toBe(403);
    expect(kv.reads).toBe(0);
    const methods = await call("/api/auth/methods", vars(kv, { RUNMILL_ENV: "preview" }));
    expect(await methods.json()).toMatchObject({ cloudflareLogin: "none", methods: ["key"] });
  });

  it("refuses a malformed proof, a cookie output, and a proof beside a key", async () => {
    const kv = fakeKv();
    expect((await call("/api/auth/login", vars(kv), { body: { cloudflare: { verifier: "short" } } })).status).toBe(400);
    expect((await call("/api/auth/login", vars(kv), { body: { cloudflare: "x" } })).status).toBe(400);
    const cookie = await call("/api/auth/login", vars(kv), {
      headers: { Origin: ORIGIN },
      body: { cloudflare: { verifier: verifier() }, want: ["cookie"] },
    });
    expect(cookie.status).toBe(400);
    const both = await call("/api/auth/login", vars(kv), {
      headers: bearer(ENV_KEY),
      body: { cloudflare: { verifier: verifier() } },
    });
    expect(both.status).toBe(400);
    expect(kv.reads).toBe(0);
  });

  it("lifts the production lock alone, and keeps a keyless local server out of open mode", async () => {
    const kv = fakeKv();
    const keyless = vars(kv, { RUNMILL_API_KEY: undefined });
    // Locked production answers 403 with how to set a key; with the namespace it is a normal 401.
    expect((await call("/api/tasks", vars(undefined, { RUNMILL_API_KEY: undefined }))).status).toBe(403);
    expect((await call("/api/tasks", keyless)).status).toBe(401);
    expect((await cloudflareLogin(keyless, await writeEntry(kv))).status).toBe(200);
    const local = await call("/api/tasks", { ...keyless, RUNMILL_ENV: "development" }, { base: "http://localhost:8787/admin/runmill" });
    expect(local.status).toBe(401);
  });
});

/** Sign in with a Cloudflare proof and return the CLI session. */
async function signInWithCloudflare(kv: Kv, over: Record<string, unknown> = {}): Promise<string> {
  const res = await cloudflareLogin(vars(kv, over), await writeEntry(kv));
  expect(res.status).toBe(200);
  return ((await res.json()) as LoginBody).cli.token;
}

/** A browser session from a Cloudflare login, as a `Cookie` value. */
async function cloudflareCookie(kv: Kv): Promise<string> {
  const res = await cloudflareLogin(vars(kv), await writeEntry(kv));
  const link = ((await res.json()) as LoginBody).link.split("#")[1];
  const browser = await call("/api/auth/login", vars(kv), { headers: { Origin: ORIGIN }, body: { link } });
  expect(browser.status).toBe(200);
  return browser.headers.get("Set-Cookie")!.split("; ")[0]!;
}

describe("the bootstrap", () => {
  it("closes at the first admin key, ending every Cloudflare session, the creator's own included", async () => {
    const kv = fakeKv();
    const cli = await signInWithCloudflare(kv);
    const other = await signInWithCloudflare(kv);
    const cookie = await cloudflareCookie(kv);
    expect(await (await call("/api/auth/methods", vars(kv))).json()).toMatchObject({
      cloudflareLogin: "open",
      methods: ["key", "cloudflare"],
    });

    const created = await call("/api/keys", vars(kv), { headers: bearer(cli), body: { name: "laptop" } });
    expect(created.status).toBe(201);
    const key = (await created.json()) as { key: string; id: string; closedCloudflareLogin: boolean; ended: number };
    expect(key.closedCloudflareLogin).toBe(true);
    // Three logins' CLI sessions and unspent links, but the third link, which
    // became the browser session.
    expect(key.ended).toBe(6);
    expect(keyChecksumOk(key.key)).toBe(true);

    // Every Cloudflare session has ended here at once; the new key works.
    for (const headers of [bearer(cli), bearer(other), { Cookie: cookie }]) {
      expect((await call("/api/tasks", vars(kv), { headers })).status).toBe(401);
    }
    expect((await call("/api/tasks", vars(kv), { headers: bearer(key.key) })).status).toBe(200);
    expect(await (await call("/api/auth/methods", vars(kv))).json()).toMatchObject({ cloudflareLogin: "closed", methods: ["key"] });

    // A new proof is refused before the namespace is read.
    const reads = kv.reads;
    const refused = await cloudflareLogin(vars(kv), await writeEntry(kv));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ cloudflareLogin: "closed" });
    expect(kv.reads).toBe(reads);
  });

  it("closes by hand, and stays closed in a fresh isolate, with another env key, and after the binding goes and comes back", async () => {
    const kv = fakeKv();
    const cli = await signInWithCloudflare(kv);
    const closed = await call("/api/auth/cloudflare/close", vars(kv), { headers: bearer(cli), method: "POST" });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toEqual({ closed: true, cloudflareLogin: "closed", ended: 2 });
    expect((await call("/api/auth/me", vars(kv), { headers: bearer(cli) })).status).toBe(401);

    for (const v of [vars(kv), vars(kv, { RUNMILL_API_KEY: "another-key" }), vars(undefined), vars(kv)]) {
      clearSessionCache();
      const res = await cloudflareLogin(v, await writeEntry(kv));
      expect(res.status).toBe(403);
    }
    // Closing again is not an error.
    const again = await call("/api/auth/cloudflare/close", vars(kv), { headers: bearer(ENV_KEY), method: "POST" });
    expect(await again.json()).toEqual({ closed: false, cloudflareLogin: "closed", ended: 0 });
  });

  it("clears a browser's cookie when closing ends its own Cloudflare session", async () => {
    const kv = fakeKv();
    const cookie = await cloudflareCookie(kv);
    const res = await call("/api/auth/cloudflare/close", vars(kv), {
      headers: { Cookie: cookie, Origin: ORIGIN },
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toMatch(/Max-Age=0/);
  });

  it("is reported by /api/auth/methods with no hub call while cached, and never another once closed", async () => {
    const kv = fakeKv();
    await call("/api/auth/methods", vars(kv));
    expect(hubCalls).toBe(1);
    await call("/api/auth/methods", vars(kv));
    expect(hubCalls).toBe(1);
    now += 60_000;
    await call("/api/auth/methods", vars(kv));
    expect(hubCalls).toBe(2);

    await call("/api/auth/cloudflare/close", vars(kv), { headers: bearer(ENV_KEY), method: "POST" });
    const before = hubCalls;
    for (let i = 0; i < 3; i++) {
      now += 10 * 60_000;
      expect(await (await call("/api/auth/methods", vars(kv))).json()).toMatchObject({ cloudflareLogin: "closed" });
    }
    expect(hubCalls).toBe(before);
  });

  it("ends a Cloudflare session at its recheck once the namespace is unbound", async () => {
    const kv = fakeKv();
    const cli = await signInWithCloudflare(kv);
    expect((await call("/api/tasks", vars(kv), { headers: bearer(cli) })).status).toBe(200);
    now += 60_000;
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(cli) })).status).toBe(401);
  });
});

describe("admin keys", () => {
  it("are created once, listed after RUNMILL_API_KEY without their secret, and stored only as a hash", async () => {
    const created = await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body: { name: "ci" } });
    expect(created.status).toBe(201);
    const key = (await created.json()) as Record<string, unknown> & { key: string; id: string };
    expect(key).toMatchObject({ id: expect.stringMatching(/^k_/), name: "ci", role: "admin", createdBy: { id: "env-key" } });
    expect(key.key).toMatch(/^rmk_[0-9A-Za-z]{36}$/);

    const list = await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY) });
    const keys = ((await list.json()) as { keys: Array<Record<string, unknown>> }).keys;
    expect(keys.map((k) => k.id)).toEqual(["env-key", key.id]);
    expect(keys[0]).toMatchObject({ name: "RUNMILL_API_KEY", revocable: false });
    expect(JSON.stringify(keys)).not.toContain(key.key);

    const stub = ns.get(ns.idFromName(authDOName("production")));
    const rows = await runInHub(stub, "SELECT * FROM auth_key");
    expect(JSON.stringify(rows)).not.toContain(key.key);
    expect(rows[0]!.hash).toBe(await hashSecret(key.key));
  });

  it("authenticate as their own principal, sign in with their name, and refuse a mistyped key without a lookup", async () => {
    const { key, id } = (await (
      await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body: { name: "laptop" } })
    ).json()) as { key: string; id: string };
    clearSessionCache();
    hubCalls = 0;
    const me = await call("/api/auth/me", vars(undefined), { headers: bearer(key) });
    expect(await me.json()).toEqual({ principal: { id: `key:${id}`, name: "laptop", role: "admin", source: "key", apps: "*" } });
    await call("/api/auth/me", vars(undefined), { headers: bearer(key) });
    expect(hubCalls).toBe(1);

    // A checksum that doesn't match costs nothing.
    const typo = `${key.slice(0, 10)}${key[10] === "a" ? "b" : "a"}${key.slice(11)}`;
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(typo) })).status).toBe(401);
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(newKeySecret()) })).status).toBe(401);
    // A made-up key with a valid checksum costs one lookup.
    expect(hubCalls).toBe(2);

    const login = await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["cli", "link"] } });
    const body = (await login.json()) as LoginBody;
    expect(body).toMatchObject({ principal: { id: `key:${id}`, name: "laptop", login: "key" } });
    // Its sign-in link signs a browser in as the key, for the usual 24 hours.
    const browser = await call("/api/auth/login", vars(undefined), {
      headers: { Origin: ORIGIN },
      body: { link: body.link.split("#")[1] },
    });
    expect(await browser.json()).toMatchObject({
      principal: { id: `key:${id}`, login: "key", source: "session" },
      session: { expiresAt: now + 24 * 3_600_000 },
    });
  });

  it("are revoked here at once, in another isolate within a minute, with the sessions they began", async () => {
    const { key, id } = (await (
      await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body: { name: "ci" } })
    ).json()) as { key: string; id: string };
    const cli = ((await (
      await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["cli"] } })
    ).json()) as LoginBody).cli.token;
    // This isolate has the key and the session cached.
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(cli) })).status).toBe(200);

    // Revoked through the hub directly, as another isolate would: this one
    // keeps its cached answers for the rest of the minute, then refuses both.
    const stub = ns.get(ns.idFromName(authDOName("production"))) as unknown as {
      authKeyRevoke(a: unknown): Promise<unknown>;
    };
    await stub.authKeyRevoke({ env: "production", now, id, by: "{}" });
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    now += 60_000;
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(401);
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(cli) })).status).toBe(401);
  });

  it("are revoked through the route at once in this isolate, and RUNMILL_API_KEY is not", async () => {
    const { key, id } = (await (
      await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body: { name: "ci" } })
    ).json()) as { key: string; id: string };
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    const revoked = await call(`/api/keys/${id}`, vars(undefined), { headers: bearer(ENV_KEY), method: "DELETE" });
    expect(await revoked.json()).toEqual({ revoked: true, ended: 0 });
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(401);
    // Revoking again answers as the first time (a retried call that committed).
    const twice = await call(`/api/keys/${id}`, vars(undefined), { headers: bearer(ENV_KEY), method: "DELETE" });
    expect(await twice.json()).toEqual({ revoked: true, ended: 0 });
    expect((await call("/api/keys/k_nope", vars(undefined), { headers: bearer(ENV_KEY), method: "DELETE" })).status).toBe(404);
    expect((await call("/api/keys/env-key", vars(undefined), { headers: bearer(ENV_KEY), method: "DELETE" })).status).toBe(400);
  });

  it("refuse a bad name, a role that isn't one, and a caller who isn't signed in", async () => {
    for (const body of [{}, { name: "" }, { name: "x".repeat(101) }, { name: "a\u0007b" }, { name: "ci", role: "root" }]) {
      const res = await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("/api/keys", vars(undefined), { body: { name: "ci" } })).status).toBe(401);
    expect((await call("/api/keys", vars(undefined))).status).toBe(401);
  });
});

/** Read rows from the hub's storage, to check what it keeps at rest. */
async function runInHub(stub: DurableObjectStub, query: string): Promise<Array<Record<string, unknown>>> {
  const { runInDurableObject } = await import("cloudflare:test");
  return runInDurableObject(stub, async (_instance, state) => state.storage.sql.exec(query).toArray());
}

/** The production hub, as another isolate would reach it. */
function hubStub() {
  return ns.get(ns.idFromName(authDOName("production"))) as unknown as {
    authKeyRevoke(a: unknown): Promise<unknown>;
    authCloseBootstrap(a: unknown): Promise<unknown>;
  };
}

async function createKey(name = "ci"): Promise<{ key: string; id: string }> {
  const res = await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY), body: { name } });
  expect(res.status).toBe(201);
  return (await res.json()) as { key: string; id: string };
}

describe("a login on a credential that ended a moment ago, while this isolate still has it cached", () => {
  it("creates no session from a key revoked elsewhere", async () => {
    const { key, id } = await createKey();
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    await hubStub().authKeyRevoke({ env: "production", now, id, by: "{}" });
    now += 30_000;
    // The key still authenticates here for the rest of its minute...
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    // ...but a login with it makes nothing, and the cache entry goes.
    const login = await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["cli", "link"] } });
    expect(login.status).toBe(401);
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(401);
  });

  it("creates no session from a CLI session whose key was revoked elsewhere", async () => {
    const { key, id } = await createKey();
    const cli = ((await (
      await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["cli"] } })
    ).json()) as LoginBody).cli.token;
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(cli) })).status).toBe(200);
    await hubStub().authKeyRevoke({ env: "production", now, id, by: "{}" });
    now += 30_000;
    const login = await call("/api/auth/login", vars(undefined), { headers: bearer(cli), body: { want: ["link"] } });
    expect(login.status).toBe(401);
    // Ten minutes on, in a fresh isolate, nothing it began works.
    now += 10 * 60_000;
    clearSessionCache();
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(cli) })).status).toBe(401);
  });

  it("creates no session from a Cloudflare CLI session after the bootstrap closed elsewhere", async () => {
    const kv = fakeKv();
    const cli = await signInWithCloudflare(kv);
    expect((await call("/api/tasks", vars(kv), { headers: bearer(cli) })).status).toBe(200);
    await hubStub().authCloseBootstrap({ env: "production", now, by: "{}" });
    now += 30_000;
    // Refused as closed, which tells the dashboard Cloudflare sign-in is.
    const login = await call("/api/auth/login", vars(kv), { headers: bearer(cli), body: { want: ["link"] } });
    expect(login.status).toBe(403);
    expect(await login.json()).toMatchObject({ cloudflareLogin: "closed" });
    // The bootstrap is closed, so a direct proof is refused too.
    expect((await cloudflareLogin(vars(kv), await writeEntry(kv))).status).toBe(403);
    now += 10 * 60_000;
    clearSessionCache();
    expect((await call("/api/tasks", vars(kv), { headers: bearer(cli) })).status).toBe(401);
  });

  it("answers 403 when the login itself is a Cloudflare session and the bootstrap closed in between", async () => {
    const kv = fakeKv();
    const cli = await signInWithCloudflare(kv);
    await call("/api/tasks", vars(kv), { headers: bearer(cli) });
    // Closed in the hub directly, and this isolate still believes it open:
    // the parent CLI session is gone with the closure, so the login ends.
    await hubStub().authCloseBootstrap({ env: "production", now, by: "{}" });
    const login = await call("/api/auth/login", vars(kv), { headers: bearer(cli), body: { want: ["link"] } });
    expect(login.status).toBe(403);
  });
});

describe("a live tail opened with an admin key", () => {
  it("closes with 4001 at its deadline, and opening it again after the key is revoked fails", async () => {
    // A run needs the engine's own namespace, which object names aren't
    // prefixed in, so this uses an environment of its own instead.
    const tail = { RUNMILL: env.RUNMILL, RUNMILL_API_KEY: ENV_KEY, RUNMILL_ENV: `kt${crypto.randomUUID().slice(0, 8)}` };
    const made = await call("/api/keys", tail, { headers: bearer(ENV_KEY), body: { name: "tail" } });
    const { key, id } = (await made.json()) as { key: string; id: string };
    const trigger = await call("/api/tasks/expense/trigger", tail, {
      headers: bearer(ENV_KEY),
      body: { payload: { key: `kt-${crypto.randomUUID().slice(0, 8)}`, amount: 1 } },
    });
    const runId = ((await trigger.json()) as { runId: RunId }).runId;
    // The deadline is stamped by the session clock and checked by real time:
    // a clock 15 minutes behind makes it already past.
    now = Date.now() - SOCKET_REAUTH_MS - 1_000;
    const res = await call(`/api/runs/${runId}/stream`, tail, { headers: { Upgrade: "websocket", ...bearer(key) } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    let closed: number | undefined;
    ws.addEventListener("close", (evt) => {
      closed = evt.code;
    });
    ws.send("ping");
    const until = Date.now() + 5_000;
    while (closed === undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    expect(closed).toBe(SOCKET_REAUTH_CODE);

    // Reconnecting authenticates again, which a revoked key fails.
    now = Date.now();
    await call(`/api/keys/${id}`, tail, { headers: bearer(ENV_KEY), method: "DELETE" });
    const again = await call(`/api/runs/${runId}/stream`, tail, { headers: { Upgrade: "websocket", ...bearer(key) } });
    expect(again.status).toBe(401);
  });
});

describe("review round 2", () => {
  it("creates no key for a caller whose key was revoked elsewhere, and nothing it made works later", async () => {
    const { key, id } = await createKey("old");
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(200);
    await hubStub().authKeyRevoke({ env: "production", now, id, by: "{}" });
    now += 30_000;
    const made = await call("/api/keys", vars(undefined), { headers: bearer(key), body: { name: "late" } });
    expect(made.status).toBe(401);
    // The stale entry is gone at once, and a fresh isolate lists no new key.
    expect((await call("/api/tasks", vars(undefined), { headers: bearer(key) })).status).toBe(401);
    now += 10 * 60_000;
    clearSessionCache();
    const keys = ((await (await call("/api/keys", vars(undefined), { headers: bearer(ENV_KEY) })).json()) as {
      keys: Array<{ name: string }>;
    }).keys;
    expect(keys.map((k) => k.name)).toEqual(["RUNMILL_API_KEY"]);
  });

  it("creates no key for a Cloudflare session after the bootstrap closed elsewhere, answering 403 as a login does", async () => {
    const kv = fakeKv();
    const stale = await signInWithCloudflare(kv);
    expect((await call("/api/tasks", vars(kv), { headers: bearer(stale) })).status).toBe(200);
    await hubStub().authCloseBootstrap({ env: "production", now, by: "{}" });
    now += 30_000;
    const late = await call("/api/keys", vars(kv), { headers: bearer(stale), body: { name: "late" } });
    expect(late.status).toBe(403);
    expect(await late.json()).toMatchObject({ cloudflareLogin: "closed" });
    now += 10 * 60_000;
    clearSessionCache();
    const keys = ((await (await call("/api/keys", vars(kv), { headers: bearer(ENV_KEY) })).json()) as { keys: unknown[] }).keys;
    expect(keys).toHaveLength(1);
  });

  it("lets a live Cloudflare session create the first key, which closes the bootstrap", async () => {
    const kv = fakeKv();
    const live = await signInWithCloudflare(kv);
    const made = await call("/api/keys", vars(kv), { headers: bearer(live), body: { name: "first" } });
    expect(made.status).toBe(201);
    expect(((await made.json()) as { closedCloudflareLogin: boolean }).closedCloudflareLogin).toBe(true);
  });

  it("voids a sign-in link when the CLI session the same login created beside it ends", async () => {
    const { key } = await createKey("pair");
    const both = (await (
      await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["link", "cli"] } })
    ).json()) as LoginBody;
    const link = both.link.split("#")[1];
    // `runmill logout`: the CLI session ends itself.
    const out = await call("/api/auth/logout", vars(undefined), { headers: bearer(both.cli.token), body: {} });
    expect(out.status).toBe(200);
    const exchanged = await call("/api/auth/login", vars(undefined), { headers: { Origin: ORIGIN }, body: { link } });
    expect(exchanged.status).toBe(401);
  });

  it("voids a sign-in link when the CLI session that minted it is ended on its own", async () => {
    const { key } = await createKey("cli");
    const cli = ((await (
      await call("/api/auth/login", vars(undefined), { headers: bearer(key), body: { want: ["cli"] } })
    ).json()) as LoginBody).cli;
    const link = ((await (
      await call("/api/auth/login", vars(undefined), { headers: bearer(cli.token), body: { want: ["link"] } })
    ).json()) as LoginBody).link.split("#")[1];
    const ended = await call(`/api/sessions/${cli.id}`, vars(undefined), { headers: bearer(ENV_KEY), method: "DELETE" });
    expect(ended.status).toBe(200);
    const exchanged = await call("/api/auth/login", vars(undefined), { headers: { Origin: ORIGIN }, body: { link } });
    expect(exchanged.status).toBe(401);
  });
});
