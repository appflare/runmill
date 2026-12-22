/**
 * The dashboard's Settings → Sign-in and Settings → API keys
 * (`dashboard/src/lib/admin-keys.ts`), against the real handler as a
 * same-origin page with one cookie: the banner while Cloudflare sign-in is
 * open, what an admin is told before closing it, creating the first admin
 * key from a Cloudflare session (which ends it, so the page signs in again
 * with the new key), revoking a key, and closing Cloudflare sign-in by hand.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  closeCloudflareSignIn,
  closingWarning,
  createAdminKey,
  createKey,
  describeApps,
  expireKey,
  lastKeyWarning,
  parseAppsInput,
  revokeAdminKey,
  showCloudflareBanner,
  type KeyDeps,
  type MethodsState,
} from "../../dashboard/src/lib/admin-keys";
import { createRunmillHandler } from "../src/handler";
import { clearSessionCache, hashSecret } from "../src/sessions";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const ORIGIN = "https://app";
const BASE = `${ORIGIN}/admin/runmill`;
const ENV_KEY = "rm_test_key";
const handler = createRunmillHandler();

let vars: Record<string, unknown>;
let kv: Map<string, string>;

beforeEach(() => {
  clearSessionCache();
  // Each test gets its own production hub: Cloudflare login exists only there.
  const prefix = `dk${crypto.randomUUID().slice(0, 8)}-`;
  const ns = env.RUNMILL;
  kv = new Map();
  vars = {
    RUNMILL: new Proxy(ns, {
      get(target, prop) {
        if (prop === "idFromName") return (name: string) => target.idFromName(`${prefix}${name}`);
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    RUNMILL_API_KEY: ENV_KEY,
    RUNMILL_LOGIN_KV: { get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => void kv.delete(k) },
  };
});

/** A page on the mount's origin: its fetch, through the handler, with a jar of one cookie. */
function page() {
  let jar: string | undefined;
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Content-Type", "application/json");
    if ((init.method ?? "GET") !== "GET") headers.set("Origin", ORIGIN);
    if (jar !== undefined) headers.set("Cookie", jar);
    const res = (await handler(new Request(`${BASE}${path}`, { ...init, headers }), vars))!;
    const set = res.headers.get("Set-Cookie");
    if (set !== null) {
      const pair = set.split("; ")[0]!;
      jar = /Max-Age=0/.test(set) ? undefined : pair;
    }
    return res;
  };
  const signIn: KeyDeps["signIn"] = async (key) => {
    const res = await send("/api/auth/login", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ want: ["cookie"] }),
    });
    return res.ok ? { ok: true } : { ok: false, error: `sign-in failed (${res.status})` };
  };
  const me = async () => (await send("/api/auth/me")).json() as Promise<{ principal?: { role: string; login?: string; id: string } }>;
  return { deps: { request: send, signIn } satisfies KeyDeps, send, me };
}

/** Sign a page in through a Cloudflare proof and its sign-in link, as runmill login and the browser do. */
async function cloudflarePage() {
  const p = page();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  kv.set(`login:${await hashSecret(verifier)}`, JSON.stringify({ v: 1, aud: BASE, exp: Date.now() + 120_000 }));
  const login = (await handler(
    new Request(`${BASE}/api/auth/login`, { method: "POST", body: JSON.stringify({ cloudflare: { verifier, name: "owner" } }) }),
    vars
  ))!;
  expect(login.status).toBe(200);
  const link = ((await login.json()) as { link: string }).link.split("#")[1];
  const exchanged = await p.send("/api/auth/login", { method: "POST", body: JSON.stringify({ link }) });
  expect(exchanged.status).toBe(200);
  return p;
}

describe("the Cloudflare sign-in banner and warnings", () => {
  it("shows to admins while Cloudflare sign-in is open, and not once it is closed", async () => {
    const p = await cloudflarePage();
    const methods = (await (await p.send("/api/auth/methods")).json()) as MethodsState;
    const me = await p.me();
    expect(me.principal).toMatchObject({ role: "admin", login: "cloudflare" });
    expect(showCloudflareBanner(methods, me)).toBe(true);
    expect(showCloudflareBanner({ cloudflareLogin: "closed" }, me)).toBe(false);
    expect(showCloudflareBanner({ cloudflareLogin: "none" }, me)).toBe(false);
    expect(showCloudflareBanner(methods, { principal: { role: "viewer" } })).toBe(false);
    expect(showCloudflareBanner(methods, undefined)).toBe(false);
  });

  it("says before closing that it ends every Cloudflare session, this page's own when it is one", () => {
    const cf = { principal: { role: "admin", login: "cloudflare" } };
    const key = { principal: { role: "admin", login: "env-key" } };
    expect(closingWarning(cf, "close")).toContain("this page's included");
    expect(closingWarning(cf, "create")).toContain("signs in again with the new key");
    expect(closingWarning(key, "close")).toContain("ends every session a Cloudflare login began");
    expect(closingWarning(key, "close")).not.toContain("this page");
  });
});

describe("Settings → API keys", () => {
  it("creates the first admin key from a Cloudflare session, which ends it, and signs the page in with the key", async () => {
    const p = await cloudflarePage();
    const me = await p.me();
    let signIns = 0;
    const result = await createAdminKey(
      {
        ...p.deps,
        signIn: (key) => {
          signIns++;
          return p.deps.signIn(key);
        },
      },
      "  laptop  ",
      me
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.key).toMatchObject({ name: "laptop", closedCloudflareLogin: true });
    expect(result.key.key).toMatch(/^rmk_/);
    expect(result.signedIn).toBe(true);
    expect(signIns).toBe(1);
    expect((await p.me()).principal).toMatchObject({ id: `key:${result.key.id}`, login: "key" });
    expect(await (await p.send("/api/auth/methods")).json()).toMatchObject({ cloudflareLogin: "closed" });
  });

  it("leaves a page that didn't sign in with Cloudflare alone", async () => {
    const p = page();
    expect((await p.deps.signIn(ENV_KEY)).ok).toBe(true);
    const result = await createAdminKey({ ...p.deps, signIn: async () => ({ ok: false, error: "not called" }) }, "ci", await p.me());
    expect(result).toMatchObject({ ok: true, signedIn: false, key: { closedCloudflareLogin: true } });
    expect((await p.me()).principal).toMatchObject({ id: "env-key" });
  });

  it("refuses an empty name without a request, and reports the server's refusal", async () => {
    const p = page();
    let requests = 0;
    const counted: KeyDeps = { ...p.deps, request: (path, init) => (requests++, p.deps.request(path, init)) };
    expect(await createAdminKey(counted, "   ", undefined)).toMatchObject({ ok: false });
    expect(requests).toBe(0);
    // Not signed in: the server's answer is the error.
    expect(await createAdminKey(counted, "ci", undefined)).toEqual({ ok: false, error: "unauthorized" });
  });

  it("revokes a key, and refuses RUNMILL_API_KEY with how to rotate it", async () => {
    const p = page();
    await p.deps.signIn(ENV_KEY);
    const created = await createAdminKey(p.deps, "ci", await p.me());
    if (!created.ok) throw new Error(created.error);
    expect(await revokeAdminKey(p.deps, created.key.id)).toEqual({ ok: true, ended: 0 });
    const envKey = await revokeAdminKey(p.deps, "env-key");
    expect(envKey.ok).toBe(false);
    expect(!envKey.ok && envKey.error).toContain("rotate it");
  });
});

describe("Settings → Sign-in", () => {
  it("closes Cloudflare sign-in by hand, which ends this page's Cloudflare session", async () => {
    const p = await cloudflarePage();
    expect(await closeCloudflareSignIn(p.deps)).toEqual({ ok: true, ended: 2 });
    expect((await p.send("/api/auth/me")).status).toBe(401);
    const other = page();
    await other.deps.signIn(ENV_KEY);
    expect(await (await other.send("/api/auth/methods")).json()).toMatchObject({ cloudflareLogin: "closed" });
  });
});

describe("review round 1: Settings", () => {
  it("warns before revoking the last admin key once Cloudflare sign-in is closed, and only then", () => {
    const envKey = { id: "env-key", name: "RUNMILL_API_KEY", role: "admin", revocable: false };
    const a = { id: "k_a", name: "a", role: "admin", revocable: true };
    const b = { id: "k_b", name: "b", role: "admin", revocable: true };
    const closed = { cloudflareLogin: "closed" as const };
    expect(lastKeyWarning([envKey, a], "k_a", closed)).toContain("last admin key");
    expect(lastKeyWarning([envKey, a, b], "k_a", closed)).toBeUndefined();
    expect(lastKeyWarning([envKey, a], "k_a", { cloudflareLogin: "open" })).toBeUndefined();
    expect(lastKeyWarning([envKey, a], "k_other", closed)).toBeUndefined();
  });

  it("signs a Cloudflare page in again even when the create answers as a retry would", async () => {
    const p = await cloudflarePage();
    const me = await p.me();
    let signIns = 0;
    const retried: KeyDeps = {
      request: async (path, init) => {
        const res = await p.deps.request(path, init);
        if (path !== "/api/keys" || init?.method !== "POST") return res;
        // A retried call that committed reports it closed nothing.
        return Response.json({ ...((await res.json()) as object), closedCloudflareLogin: false }, { status: res.status });
      },
      signIn: (key) => {
        signIns++;
        return p.deps.signIn(key);
      },
    };
    const result = await createAdminKey(retried, "laptop", me);
    expect(result).toMatchObject({ ok: true, signedIn: true });
    expect(signIns).toBe(1);
    expect((await p.me()).principal).toMatchObject({ login: "key" });
  });
});

describe("Settings → API keys, with roles, apps and expiry", () => {
  it("creates a key below admin, which closes nothing and signs no Cloudflare page in again", async () => {
    const p = await cloudflarePage();
    const me = await p.me();
    const result = await createKey(
      { ...p.deps, signIn: async () => ({ ok: false, error: "not called" }) },
      { name: "billing-app", role: "operator", apps: parseAppsInput(" billing, reports ,billing"), expiresIn: "30d" },
      me
    );
    expect(result).toMatchObject({
      ok: true,
      signedIn: false,
      key: { role: "operator", apps: ["billing", "reports"], expired: false, closedCloudflareLogin: false },
    });
    // The page's Cloudflare session goes on, and sign-in stays open.
    expect((await p.me()).principal).toMatchObject({ login: "cloudflare" });
    expect(await (await p.send("/api/auth/methods")).json()).toMatchObject({ cloudflareLogin: "open" });
  });

  it("refuses apps on an admin or a viewer key without a request", async () => {
    const p = page();
    let requests = 0;
    const counted: KeyDeps = { ...p.deps, request: (path, init) => (requests++, p.deps.request(path, init)) };
    expect(await createKey(counted, { name: "x", role: "admin", apps: ["a"] }, undefined)).toMatchObject({ ok: false });
    expect(await createKey(counted, { name: "x", role: "viewer", apps: "*" }, undefined)).toMatchObject({ ok: false });
    expect(requests).toBe(0);
  });

  it("expires a key in a day, for a rotation, and says what each key may act as", async () => {
    const p = page();
    expect((await p.deps.signIn(ENV_KEY)).ok).toBe(true);
    const made = await createKey(p.deps, { name: "old", role: "operator", apps: "*" }, await p.me());
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const expired = await expireKey(p.deps, made.key.id, "24h");
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    expect(expired.key.expiresAt).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(await expireKey(p.deps, "k_none", "24h")).toMatchObject({ ok: false });
    expect(describeApps({ role: "admin" })).toBe("every app");
    expect(describeApps({ role: "operator", apps: "*" })).toBe("every app");
    expect(describeApps({ role: "operator", apps: ["a", "b"] })).toBe("a, b");
    expect(describeApps({ role: "viewer" })).toBe("none");
    expect(parseAppsInput("  ")).toBeUndefined();
    expect(parseAppsInput("*")).toBe("*");
  });

  it("warns about the last admin key only, not a key below admin or an expired one", () => {
    const closed: MethodsState = { cloudflareLogin: "closed" };
    const keys = [
      { id: "env-key", name: "RUNMILL_API_KEY", role: "admin", revocable: false },
      { id: "k_admin", name: "a", role: "admin", revocable: true },
      { id: "k_old", name: "b", role: "admin", expired: true, revocable: true },
      { id: "k_op", name: "c", role: "operator", revocable: true },
    ];
    expect(lastKeyWarning(keys, "k_admin", closed)).toBeDefined();
    expect(lastKeyWarning(keys, "k_op", closed)).toBeUndefined();
    expect(lastKeyWarning(keys, "k_old", closed)).toBeUndefined();
  });
});
