/**
 * The dashboard's sign-in on page load (`dashboard/src/lib/sign-in.ts`): the
 * key an earlier dashboard stored is exchanged for a session cookie and
 * deleted on a 2xx or Runmill's own 401, and kept on anything else; a sign-in
 * link is read from the `/login` page's fragment and posted once. Against
 * the real handler where it can be, so a change to the login route can't
 * leave the page behind.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createRunmillHandler } from "../src/handler";
import {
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
    removeItem: (k: string) => void items.delete(k),
  };
}

/**
 * The page's fetch, answered by the handler as the browser's same-origin
 * request would be, with a cookie jar of one cookie. `keepCookies: false`
 * is a browser that drops the cookie, as one does a `Secure` cookie on a
 * plain-http page that isn't loopback.
 */
function viaHandler(opts: { keepCookies?: boolean } = {}): { deps: Omit<SignInDeps, "stores">; cookies: string[] } {
  const cookies: string[] = [];
  let jar: string | undefined;
  const envName = `signin${crypto.randomUUID().slice(0, 8)}`;
  return {
    cookies,
    deps: {
      base: BASE,
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        if ((init.method ?? "GET") !== "GET") headers.set("Origin", "https://app");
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
});
