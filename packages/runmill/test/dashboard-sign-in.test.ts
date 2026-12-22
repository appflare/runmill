/**
 * The dashboard's sign-in on page load (`dashboard/src/lib/sign-in.ts`): the
 * key an earlier dashboard stored is exchanged for a session cookie and
 * deleted on a 2xx or Runmill's own 401, and kept on anything else; a sign-in
 * link is read from the `/login` page's fragment and posted once. Against
 * the real handler where it can be, so a change to the login route can't
 * leave the page behind.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunmillHandler } from "../src/handler";
import {
  COOKIE_NOT_KEPT,
  exchangeLink,
  linkInLocation,
  migrateStoredKey,
  sessionsNeedSecureOrigin,
  STORED_KEY,
  type SignInDeps,
} from "../../dashboard/src/lib/sign-in";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const KEY = "rm_test_key";
const BASE = "https://app/admin/runmill";
const handler = createRunmillHandler();

/** A `Storage` stand-in that records what is left in it. */
function store(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
}

/**
 * The page's fetch, answered by the handler as the browser's same-origin
 * request would be, with a cookie jar of one cookie. `keepCookies: false`
 * is a browser that drops the cookie, as one does a `Secure` cookie on a
 * plain-http page that isn't loopback.
 */
function viaHandler(opts: { keepCookies?: boolean; base?: string } = {}): {
  deps: Omit<SignInDeps, "stores">;
  cookies: string[];
  logins: () => number;
} {
  const cookies: string[] = [];
  let jar: string | undefined;
  let logins = 0;
  const envName = `signin${crypto.randomUUID().slice(0, 8)}`;
  return {
    cookies,
    logins: () => logins,
    deps: {
      base: opts.base ?? BASE,
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        // A same-origin request, as the page's own fetch sends it.
        if ((init.method ?? "GET") !== "GET") headers.set("Origin", new URL(url).origin);
        if (url.endsWith("/api/auth/login")) logins += 1;
        if (jar !== undefined) headers.set("Cookie", jar);
        const res = (await handler(new Request(url, { ...init, headers }), {
          RUNMILL: env.RUNMILL,
          RUNMILL_ENV: envName,
          RUNMILL_API_KEY: KEY,
        }))!;
        const set = res.headers.get("Set-Cookie");
        if (set !== null) {
          cookies.push(set);
          if (opts.keepCookies !== false) jar = set.split(";")[0];
        }
        return res;
      },
    },
  };
}

/** A fetch that answers every call with `res`, or throws. */
const answering = (res: () => Response | Promise<never>): Omit<SignInDeps, "stores"> => ({
  base: BASE,
  fetch: async () => res(),
});

describe("migrating a stored key", () => {
  it("exchanges a key from sessionStorage or localStorage for a cookie, and deletes it from both", async () => {
    for (const where of ["session", "local"] as const) {
      const session = store(where === "session" ? { [STORED_KEY]: KEY } : {});
      const local = store(where === "local" ? { [STORED_KEY]: KEY, other: "kept" } : { other: "kept" });
      const { deps, cookies } = viaHandler();
      expect(await migrateStoredKey({ ...deps, stores: [session, local] })).toEqual({ kind: "migrated" });
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatch(/^__Host-runmill-session-[0-9a-v]{8}=rms_/);
      expect(session.items.has(STORED_KEY)).toBe(false);
      expect(local.items.has(STORED_KEY)).toBe(false);
      expect(local.items.get("other")).toBe("kept");
    }
  });

  it("deletes a key Runmill refuses with 401", async () => {
    const local = store({ [STORED_KEY]: "rotated-away" });
    const { deps, cookies } = viaHandler();
    expect(await migrateStoredKey({ ...deps, stores: [store(), local] })).toEqual({ kind: "key-rejected" });
    expect(cookies).toHaveLength(0);
    expect(local.items.has(STORED_KEY)).toBe(false);
  });

  it("keeps the key, for this page's bearer, on a 503, a network error, a 404, and a proxy's 401", async () => {
    const cases: Array<[string, () => Response | Promise<never>]> = [
      ["503", () => Response.json({ error: "sessions are unavailable" }, { status: 503 })],
      ["network", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["404", () => Response.json({ error: "not found" }, { status: 404 })],
      ["proxy 401", () => new Response("<html>sign in to the app</html>", { status: 401 })],
    ];
    for (const [label, res] of cases) {
      const local = store({ [STORED_KEY]: KEY });
      const outcome = await migrateStoredKey({ ...answering(res), stores: [store(), local] });
      expect(outcome, label).toEqual({ kind: "kept", key: KEY });
      expect(local.items.get(STORED_KEY), label).toBe(KEY);
    }
  });

  it("keeps the key when the browser didn't keep the cookie, which GET /api/auth/me shows", async () => {
    const local = store({ [STORED_KEY]: KEY });
    const { deps, cookies } = viaHandler({ keepCookies: false });
    expect(await migrateStoredKey({ ...deps, stores: [store(), local] })).toEqual({ kind: "kept", key: KEY });
    expect(cookies).toHaveLength(1);
    expect(local.items.get(STORED_KEY)).toBe(KEY);
  });

  it("keeps the key on a 2xx that names no session, and on a 401 that isn't Runmill's unauthorized", async () => {
    for (const res of [
      () => Response.json({ ok: true }),
      () => Response.json({ error: "app session expired" }, { status: 401 }),
    ]) {
      const local = store({ [STORED_KEY]: KEY });
      expect(await migrateStoredKey({ ...answering(res), stores: [local] })).toEqual({ kind: "kept", key: KEY });
      expect(local.items.get(STORED_KEY)).toBe(KEY);
    }
  });

  it("doesn't try on a plain-http page that isn't loopback, where the cookie can't be held", async () => {
    expect(sessionsNeedSecureOrigin({ protocol: "http:", hostname: "192.168.1.5" })).toBe(true);
    expect(sessionsNeedSecureOrigin({ protocol: "http:", hostname: "devbox.tailnet.ts.net" })).toBe(true);
    expect(sessionsNeedSecureOrigin({ protocol: "http:", hostname: "localhost" })).toBe(false);
    expect(sessionsNeedSecureOrigin({ protocol: "http:", hostname: "127.0.0.1" })).toBe(false);
    expect(sessionsNeedSecureOrigin({ protocol: "http:", hostname: "[::1]" })).toBe(false);
    expect(sessionsNeedSecureOrigin({ protocol: "https:", hostname: "192.168.1.5" })).toBe(false);
    let called = false;
    const local = store({ [STORED_KEY]: KEY });
    const outcome = await migrateStoredKey({
      base: BASE,
      fetch: async () => {
        called = true;
        return new Response();
      },
      stores: [local],
      insecureOrigin: true,
    });
    expect(outcome).toEqual({ kind: "kept", key: KEY });
    expect(called).toBe(false);
  });

  it("stops exchanging in a tab that saw the cookie dropped, so no unused sessions pile up", async () => {
    const tab = store();
    const local = store({ [STORED_KEY]: KEY });
    const { deps, cookies, logins } = viaHandler({ keepCookies: false });
    expect(await migrateStoredKey({ ...deps, tab, stores: [store(), local] })).toEqual({ kind: "kept", key: KEY });
    expect(tab.items.get(COOKIE_NOT_KEPT)).toBe("1");
    // The next loads of this tab use the key as before, and create no session.
    for (let load = 0; load < 3; load++) {
      expect(await migrateStoredKey({ ...deps, tab, stores: [store(), local] })).toEqual({ kind: "kept", key: KEY });
    }
    expect(logins()).toBe(1);
    expect(cookies).toHaveLength(1);
    expect(local.items.get(STORED_KEY)).toBe(KEY);
  });

  it("clears the dropped-cookie note once the tab holds a session", async () => {
    const tab = store({ [COOKIE_NOT_KEPT]: "1" });
    const { deps } = viaHandler();
    const minted = await deps.fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ want: ["link"] }),
    });
    const { link } = (await minted.json()) as { link: string };
    const secret = linkInLocation(new URL(link), "/admin/runmill")!;
    expect(await exchangeLink({ ...deps, tab, stores: [] }, secret)).toEqual({ kind: "link", ok: true });
    expect(tab.items.has(COOKIE_NOT_KEPT)).toBe(false);
  });

  it("doesn't note a dropped cookie for a /me that failed another way", async () => {
    const tab = store();
    const { deps: real } = viaHandler();
    const deps: typeof real = {
      ...real,
      fetch: async (url, init) =>
        url.endsWith("/api/auth/me") ? Response.json({ error: "sessions are unavailable" }, { status: 503 }) : real.fetch(url, init),
    };
    const local = store({ [STORED_KEY]: KEY });
    expect(await migrateStoredKey({ ...deps, tab, stores: [local] })).toEqual({ kind: "kept", key: KEY });
    expect(tab.items.has(COOKIE_NOT_KEPT)).toBe(false);
  });

  it("is refused by the server, with no session made, for a page on plain http that isn't loopback", async () => {
    const local = store({ [STORED_KEY]: KEY });
    const { deps, cookies } = viaHandler({ base: "http://192.168.1.5:8787/admin/runmill" });
    const res = await deps.fetch(`${deps.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ want: ["cookie"] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("http://192.168.1.5:8787 drops the Secure session cookie");
    expect(cookies).toHaveLength(0);
    // An old dashboard that tries anyway keeps its key.
    expect(await migrateStoredKey({ ...deps, stores: [local] })).toEqual({ kind: "kept", key: KEY });
    expect(cookies).toHaveLength(0);
  });

  it("skips an empty stored value for one in the next store", async () => {
    const local = store({ [STORED_KEY]: KEY });
    const { deps } = viaHandler();
    expect(await migrateStoredKey({ ...deps, stores: [store({ [STORED_KEY]: "" }), local] })).toEqual({ kind: "migrated" });
  });

  it("does nothing without a stored key", async () => {
    let called = false;
    const outcome = await migrateStoredKey({
      base: BASE,
      fetch: async () => {
        called = true;
        return new Response();
      },
      stores: [store(), store()],
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(called).toBe(false);
  });
});

describe("a sign-in link", () => {
  it("is read from the mount's /login page fragment only", () => {
    expect(linkInLocation({ pathname: "/admin/runmill/login", hash: "#rml_abc" }, "/admin/runmill")).toBe("rml_abc");
    expect(linkInLocation({ pathname: "/login/", hash: "#rml_abc" }, "")).toBe("rml_abc");
    expect(linkInLocation({ pathname: "/admin/runmill/runs", hash: "#rml_abc" }, "/admin/runmill")).toBeUndefined();
    expect(linkInLocation({ pathname: "/admin/runmill/login", hash: "#other" }, "/admin/runmill")).toBeUndefined();
  });

  it("signs the page in once; a second exchange of the same link fails", async () => {
    const { deps, cookies } = viaHandler();
    const minted = await deps.fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ want: ["link"] }),
    });
    const { link } = (await minted.json()) as { link: string };
    const secret = linkInLocation(new URL(link), "/admin/runmill")!;
    const local = store({ [STORED_KEY]: "an-old-key" });
    expect(await exchangeLink({ ...deps, stores: [local] }, secret)).toEqual({ kind: "link", ok: true });
    expect(cookies).toHaveLength(1);
    // A key an earlier dashboard stored is deleted once the link has signed the page in.
    expect(local.items.has(STORED_KEY)).toBe(false);
    const again = await exchangeLink({ ...deps, stores: [] }, secret);
    expect(again.ok).toBe(false);
    expect(again).toMatchObject({ error: expect.stringContaining("runmill login") });
  });

  it("keeps a stored key when the browser did not keep the session cookie", async () => {
    const { deps } = viaHandler({ keepCookies: false });
    const minted = await deps.fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ want: ["link"] }),
    });
    const { link } = (await minted.json()) as { link: string };
    const secret = linkInLocation(new URL(link), "/admin/runmill")!;
    const local = store({ [STORED_KEY]: "an-old-key" });
    const outcome = await exchangeLink({ ...deps, stores: [local] }, secret);
    expect(outcome).toMatchObject({ kind: "link", ok: false, error: expect.stringContaining("did not keep") });
    expect(local.items.get(STORED_KEY)).toBe("an-old-key");
  });

  it("is refused before it is spent, with no cookie, when the page is on plain http away from loopback", async () => {
    const { deps: lan, cookies } = viaHandler({ base: "http://devbox.lan/admin/runmill" });
    const minted = await lan.fetch(`${lan.base}/api/auth/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ want: ["link"] }),
    });
    const { link } = (await minted.json()) as { link: string };
    const secret = linkInLocation(new URL(link), "/admin/runmill")!;
    const refused = await exchangeLink({ ...lan, stores: [] }, secret);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("sessions need https or localhost") });
    expect(cookies).toHaveLength(0);
  });
});

/**
 * The dashboard's `api.ts`, imported by a path tsc doesn't follow: it is
 * written against the DOM's types, which this package's Worker types don't
 * have.
 */
const DASHBOARD_API = "../../dashboard/src/lib/api";
interface DashboardApi {
  authBoot(): Promise<unknown>;
  signOut(opts?: { everywhere?: boolean }): Promise<{ ok: true } | { ok: false; error: string }>;
  usingFallbackKey(): boolean;
}

describe("signing out", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /**
   * Load the dashboard's `api.ts` as a page at `${BASE}/runs` would, its
   * fetch answered by the handler with a one-cookie jar. `failMe` answers the
   * first `GET /api/auth/me` with a 503, so the boot can't confirm the cookie
   * it was given and keeps the stored key as its bearer.
   */
  async function page(opts: { failMe?: boolean } = {}) {
    const { deps } = viaHandler();
    const sent: Array<{ path: string; authorization: string | null }> = [];
    let meFailed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      sent.push({ path: new URL(url).pathname, authorization: new Headers(init.headers).get("Authorization") });
      if (opts.failMe === true && !meFailed && url.endsWith("/api/auth/me")) {
        meFailed = true;
        return Response.json({ error: "sessions are unavailable" }, { status: 503 });
      }
      return deps.fetch(url, init);
    }) as typeof fetch;
    const session = store();
    vi.stubGlobal("window", {
      location: new URL(`${BASE}/runs`),
      history: { replaceState() {} },
      sessionStorage: session,
      localStorage: store({ [STORED_KEY]: KEY }),
    });
    vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "/admin/runmill" }) });
    const api = (await import(/* @vite-ignore */ DASHBOARD_API)) as DashboardApi;
    await api.authBoot();
    return { api, sent, deps };
  }

  it("ends the session cookie on the server even on a page using a key from memory", async () => {
    const { api, sent, deps } = await page({ failMe: true });
    expect(api.usingFallbackKey()).toBe(true);
    // The browser holds the cookie the boot could not confirm.
    expect((await deps.fetch(`${BASE}/api/auth/me`, { method: "GET" })).status).toBe(200);
    sent.length = 0;
    expect(await api.signOut()).toEqual({ ok: true });
    expect(sent).toEqual([{ path: "/admin/runmill/api/auth/logout", authorization: null }]);
    expect((await deps.fetch(`${BASE}/api/auth/me`, { method: "GET" })).status).toBe(401);
    expect(api.usingFallbackKey()).toBe(false);
  });

  it("stays signed in on a page using a key from memory when the server can't be asked", async () => {
    const { api } = await page({ failMe: true });
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    const result = await api.signOut();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("still signed in") });
    expect(api.usingFallbackKey()).toBe(true);
  });
});
