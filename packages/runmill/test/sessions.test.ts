/**
 * Browser and CLI sessions through the handler: logging in with the env key
 * or a sign-in link, the session cookie, the isolate cache in front of the
 * sign-in hub, revocation, the cross-site checks for cookie-authenticated
 * requests, the live tail's deadline, and that nothing which authenticated
 * before sessions (the env key, public tokens, apps and runners) reaches the
 * sign-in hub.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authDOName, newRunId, SOCKET_REAUTH_CODE, type RunId } from "@runmill/engine";
import { REAUTH_CLOSE_CODE, RunSubscription, SubscriptionClosedError } from "../src/client/subscriptions";
import { createRunmillHandler } from "../src/handler";
import { mintPublicToken } from "../src/public-tokens";
import { clearSessionCache, cliChecksumOk, mountHash, newCliSecret, setSessionClock } from "../src/sessions";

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
let hubCalls = 0;
let hubDown = false;
let now = 0;
let restoreClock: () => void;

beforeEach(() => {
  envName = `sess${crypto.randomUUID().slice(0, 8)}`;
  hubCalls = 0;
  hubDown = false;
  now = Date.now();
  restoreClock = setSessionClock(() => now);
  clearSessionCache();
});
afterEach(() => restoreClock());

/**
 * The namespace, counting every call that addresses the sign-in hub, and
 * standing in for a hub that can't be reached while `hubDown` is set.
 */
function countedNamespace(): DurableObjectNamespace {
  const ns = env.RUNMILL;
  const hubs = new Set<string>();
  return new Proxy(ns, {
    get(target, prop) {
      if (prop === "idFromName") {
        return (name: string) => {
          const id = target.idFromName(name);
          if (name === authDOName(envName)) hubs.add(id.toString());
          return id;
        };
      }
      if (prop === "get") {
        return (id: DurableObjectId) => {
          const stub = target.get(id);
          if (!hubs.has(id.toString())) return stub;
          hubCalls++;
          if (!hubDown) return stub;
          return new Proxy(stub, {
            get() {
              return () => Promise.reject(new Error("Network connection lost."));
            },
          });
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const vars = (over: Record<string, unknown> = {}) => ({
  RUNMILL: countedNamespace(),
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: KEY,
  ...over,
});

interface CallOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, unknown>;
  base?: string;
  using?: typeof handler;
}

async function call(path: string, opts: CallOpts = {}): Promise<Response> {
  const res = await (opts.using ?? handler)(
    new Request(`${opts.base ?? BASE}${path}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: opts.headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    opts.vars ?? vars()
  );
  return res!;
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

/** The cookie a response set, as `name=value`, and its attributes. */
function setCookie(res: Response): { pair: string; name: string; value: string; attrs: string[] } {
  const header = res.headers.get("Set-Cookie");
  expect(header, "Set-Cookie").not.toBeNull();
  const [pair, ...attrs] = header!.split("; ");
  const [name, value] = pair!.split("=") as [string, string];
  return { pair: pair!, name, value, attrs };
}

/** Log in with the env key and return the session cookie as a `Cookie` value. */
async function login(opts: CallOpts = {}): Promise<string> {
  const res = await call("/api/auth/login", {
    ...opts,
    headers: { ...bearer(KEY), Origin: new URL(opts.base ?? BASE).origin, ...opts.headers },
    body: { want: ["cookie"] },
  });
  expect(res.status).toBe(200);
  return setCookie(res).pair;
}

/** A same-origin write, as the dashboard sends it. */
const sameOrigin = (cookie: string) => ({ Cookie: cookie, Origin: ORIGIN });

describe("logging in with the env key", () => {
  it("sets the session cookie, which then authenticates as a session of the env key", async () => {
    const res = await call("/api/auth/login", { headers: { ...bearer(KEY), Origin: ORIGIN }, body: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { principal: Record<string, unknown>; session: { id: string; expiresAt: number } };
    expect(body.principal).toEqual({ id: "env-key", role: "admin", source: "session", login: "env-key" });
    expect(body.session.id).toMatch(/^s_/);
    expect(body.session.expiresAt).toBe(now + 24 * 3_600_000);
    const cookie = setCookie(res);
    expect(cookie.name).toBe(`__Host-runmill-session-${await mountHash(BASE)}`);
    expect(cookie.value).toMatch(/^rms_[A-Za-z0-9_-]{43}$/);
    expect(cookie.attrs).toEqual(["Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=86400"]);

    expect((await call("/api/tasks", { headers: { Cookie: cookie.pair } })).status).toBe(200);
    const me = await call("/api/auth/me", { headers: { Cookie: cookie.pair } });
    expect(await me.json()).toMatchObject({
      principal: { id: "env-key", source: "session", login: "env-key" },
      session: { id: body.session.id, kind: "browser" },
    });
  });

  it("refuses a wrong key, two inputs, none, and a grant", async () => {
    const wrong = await call("/api/auth/login", { headers: { ...bearer("nope"), Origin: ORIGIN }, body: {} });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("Set-Cookie")).toBeNull();
    const both = await call("/api/auth/login", {
      headers: { ...bearer(KEY), Origin: ORIGIN },
      body: { link: "rml_x" },
    });
    expect(both.status).toBe(400);
    expect((await call("/api/auth/login", { headers: { Origin: ORIGIN }, body: {} })).status).toBe(400);
    const token = await mintPublicToken({ run: newRunId() }, { secret: KEY, env: envName });
    const grant = await call("/api/auth/login", { headers: { ...bearer(token), Origin: ORIGIN }, body: {} });
    expect(grant.status).toBe(400);
    expect(await grant.json()).toMatchObject({ error: expect.stringContaining("public token") });
  });

  it("refuses a cookie login from another site (login CSRF)", async () => {
    for (const headers of [{ Origin: "https://evil.example" }, { Origin: "null" }, {}] as Array<Record<string, string>>) {
      const res = await call("/api/auth/login", { headers: { ...bearer(KEY), ...headers }, body: {} });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-site request refused", hint: expect.stringContaining(`a page on ${ORIGIN},`) });
    }
    // A CLI asking for no cookie sends no Origin, and is not a browser.
    const cli = await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["link", "cli"] } });
    expect(cli.status).toBe(200);
  });
});

describe("the cookie", () => {
  it("is named per mount: a custom path, a root mount and RUNMILL_PUBLIC_URL each get their own", async () => {
    const names = new Set<string>();
    const cases: Array<[CallOpts, string]> = [
      [{}, "/admin/runmill"],
      [{ using: createRunmillHandler({ basePath: "/ops/jobs" }), base: `${ORIGIN}/ops/jobs` }, "/ops/jobs"],
      [{ using: createRunmillHandler({ basePath: "/" }), base: ORIGIN }, "/"],
      [{ vars: vars({ RUNMILL_PUBLIC_URL: "https://public.example/proxy" }) }, "/proxy/admin/runmill"],
    ];
    for (const [opts, path] of cases) {
      const res = await call("/api/auth/login", {
        ...opts,
        headers: { ...bearer(KEY), Origin: ORIGIN },
        body: {},
      });
      expect(res.status, path).toBe(200);
      const { name, attrs } = setCookie(res);
      expect(name, path).toBe(`__Host-runmill-session-${await mountHash(`https://x${path}`)}`);
      expect(name, path).toMatch(/^__Host-runmill-session-[0-9a-v]{8}$/);
      expect(attrs, path).toContain("Path=/");
      names.add(name);
    }
    expect(names.size).toBe(4);
  });

  it("drops the prefix and Secure on an http loopback origin", async () => {
    const base = "http://localhost:8787/admin/runmill";
    const res = await call("/api/auth/login", {
      base,
      headers: { ...bearer(KEY), Origin: "http://localhost:8787" },
      body: {},
    });
    const { name, attrs, pair } = setCookie(res);
    expect(name).toBe(`runmill-session-${await mountHash(base)}`);
    expect(attrs).toEqual(["Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=86400"]);
    expect((await call("/api/tasks", { base, headers: { Cookie: pair } })).status).toBe(200);
  });

  it("treats two values under its name as no session, without a lookup, and clears it", async () => {
    const cookie = await login();
    hubCalls = 0;
    const [name] = cookie.split("=");
    const res = await call("/api/tasks", { headers: { Cookie: `${cookie}; ${name}=rms_planted` } });
    expect(res.status).toBe(401);
    expect(hubCalls).toBe(0);
    expect(res.headers.get("Set-Cookie")).toBe(`${name}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`);
  });

  it("is ignored, and cleared, when it names no session; an unknown value is cached as unknown", async () => {
    const name = `__Host-runmill-session-${await mountHash(BASE)}`;
    const planted = `${name}=rms_${"A".repeat(43)}`;
    const res = await call("/api/tasks", { headers: { Cookie: planted } });
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(hubCalls).toBe(1);
    expect((await call("/api/tasks", { headers: { Cookie: planted } })).status).toBe(401);
    expect(hubCalls).toBe(1);
  });
});

describe("precedence with a cookie", () => {
  it("lets a Bearer nobody accepts decide, and Basic leave the cookie to answer", async () => {
    const cookie = await login();
    const stale = await call("/api/tasks", { headers: { Cookie: cookie, ...bearer("rotated-key") } });
    expect(stale.status).toBe(401);
    const basic = await call("/api/tasks", { headers: { Cookie: cookie, Authorization: "Basic dTpw" } });
    expect(basic.status).toBe(200);
    // A browser session is accepted only as its cookie.
    const value = cookie.split("=")[1]!;
    expect((await call("/api/tasks", { headers: bearer(value) })).status).toBe(401);
  });
});

describe("a session's lifetime", () => {
  it("ends 24 hours after login, however much it is used, and rechecks at most once a minute", async () => {
    const cookie = await login();
    hubCalls = 0;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    expect(hubCalls).toBe(1);
    now += 59_000;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    expect(hubCalls).toBe(1);
    now += 2_000;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    expect(hubCalls).toBe(2);
    // No idle timeout: a day of silence short of the deadline still works.
    now += 24 * 3_600_000 - 62_000;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    now += 1_000;
    const expired = await call("/api/tasks", { headers: { Cookie: cookie } });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("answers 503 when a recheck can't reach the hub, never the cached principal", async () => {
    const cookie = await login();
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    hubDown = true;
    // Within the minute, the cached answer stands.
    now += 30_000;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    now += 31_000;
    const down = await call("/api/tasks", { headers: { Cookie: cookie } });
    expect(down.status).toBe(503);
    expect(down.headers.get("Set-Cookie")).toBeNull();
    // A login can't be stored either.
    expect((await call("/api/auth/login", { headers: { ...bearer(KEY), Origin: ORIGIN }, body: {} })).status).toBe(503);
    hubDown = false;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("ends when the env key it began with is rotated", async () => {
    const cookie = await login();
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    now += 61_000;
    const rotated = vars({ RUNMILL_API_KEY: "rm_new_key" });
    expect((await call("/api/tasks", { headers: { Cookie: cookie }, vars: rotated })).status).toBe(401);
  });
});

describe("revocation", () => {
  it("signs out: the session ends here at once, and in every other isolate within a minute", async () => {
    const cookie = await login();
    const elsewhere = await login();
    expect((await call("/api/tasks", { headers: { Cookie: elsewhere } })).status).toBe(200);
    const out = await call("/api/auth/logout", { headers: sameOrigin(cookie), body: {} });
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ended: 1 });
    expect(out.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await call("/api/tasks", { headers: { Cookie: elsewhere } })).status).toBe(200);

    // Another isolate that still holds `elsewhere` in its cache: the hub
    // forgets it now, and the cache within a minute.
    const ended = await call("/api/auth/logout", { headers: sameOrigin(elsewhere), body: {} });
    expect(ended.status).toBe(200);
  });

  it("reaches another isolate's cached session within the minute", async () => {
    const cookie = await login();
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    // Revoke it at the hub, as another isolate's sign out would.
    const sessions = (await (await call("/api/sessions", { headers: bearer(KEY) })).json()) as {
      sessions: Array<{ id: string }>;
    };
    const hub = env.RUNMILL.get(env.RUNMILL.idFromName(authDOName(envName))) as unknown as {
      authRevoke(a: unknown): Promise<unknown>;
    };
    await hub.authRevoke({ env: envName, id: sessions.sessions[0]!.id });
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    now += 60_000;
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("signs out everywhere: every session of the env key, CLI sessions included", async () => {
    const cookie = await login();
    const other = await login();
    const cli = (await (
      await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["cli"] } })
    ).json()) as { cli: { token: string } };
    expect((await call("/api/tasks", { headers: bearer(cli.cli.token) })).status).toBe(200);
    const out = await call("/api/auth/logout", { headers: sameOrigin(cookie), body: { all: true } });
    expect(await out.json()).toEqual({ ended: 3 });
    expect((await call("/api/tasks", { headers: { Cookie: other } })).status).toBe(401);
    expect((await call("/api/tasks", { headers: bearer(cli.cli.token) })).status).toBe(401);
  });

  it("lets an admin list sessions and end another's", async () => {
    const theirs = await login({ headers: { "User-Agent": "their browser" } });
    const mine = await login();
    const list = await call("/api/sessions", { headers: { Cookie: mine } });
    const { sessions } = (await list.json()) as {
      sessions: Array<{ id: string; kind: string; current: boolean; userAgent?: string; principal: unknown }>;
    };
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect(JSON.stringify(sessions)).not.toMatch(/rms_|hash/);
    const target = sessions.find((s) => s.userAgent === "their browser")!;
    expect(target.principal).toEqual({ id: "env-key", role: "admin", login: "env-key" });
    const del = await call(`/api/sessions/${target.id}`, { method: "DELETE", headers: sameOrigin(mine) });
    expect(del.status).toBe(200);
    expect(del.headers.get("Set-Cookie")).toBeNull();
    expect((await call("/api/tasks", { headers: { Cookie: theirs } })).status).toBe(401);
    expect((await call(`/api/sessions/${target.id}`, { method: "DELETE", headers: bearer(KEY) })).status).toBe(404);
  });

  it("refuses to sign out a request that carries no session", async () => {
    expect((await call("/api/auth/logout", { headers: bearer(KEY), body: {} })).status).toBe(400);
  });
});

describe("sign-in links and CLI sessions", () => {
  it("mints a link in the fragment and a CLI session for an explicit credential", async () => {
    const res = await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["link", "cli"], name: "me@laptop" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const body = (await res.json()) as {
      link: string;
      linkExpiresAt: number;
      cli: { token: string; id: string; expiresAt: number };
      principal: Record<string, unknown>;
    };
    expect(body.link).toMatch(new RegExp(`^${BASE}/login#rml_[A-Za-z0-9_-]{43}$`));
    expect(body.linkExpiresAt).toBe(now + 120_000);
    expect(cliChecksumOk(body.cli.token)).toBe(true);
    expect(body.cli.expiresAt).toBe(now + 30 * 86_400_000);
    expect(body.principal).toMatchObject({ id: "env-key", name: "me@laptop", source: "cli-session" });
    const me = await call("/api/auth/me", { headers: bearer(body.cli.token) });
    expect(await me.json()).toMatchObject({ principal: { source: "cli-session", name: "me@laptop" } });
  });

  it("exchanges a link once, for a cookie, replacing the cookie the browser had", async () => {
    const old = await login();
    const { link } = (await (await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["link"] } })).json()) as {
      link: string;
    };
    const secret = link.split("#")[1]!;
    const exchanged = await call("/api/auth/login", { headers: sameOrigin(old), body: { link: secret } });
    expect(exchanged.status).toBe(200);
    const fresh = setCookie(exchanged).pair;
    expect(fresh).not.toBe(old);
    expect((await call("/api/tasks", { headers: { Cookie: fresh } })).status).toBe(200);
    // The session the old cookie named has ended.
    expect((await call("/api/tasks", { headers: { Cookie: old } })).status).toBe(401);
    // Single use: the second exchange of a link (a doubled effect) fails.
    const again = await call("/api/auth/login", { headers: { Origin: ORIGIN }, body: { link: secret } });
    expect(again.status).toBe(401);
    // A link is never a bearer, and never mints a CLI session.
    expect((await call("/api/tasks", { headers: bearer(secret) })).status).toBe(401);
    expect(
      (await call("/api/auth/login", { headers: { Origin: ORIGIN }, body: { link: secret, want: ["cli"] } })).status
    ).toBe(400);
  });

  it("expires a link after two minutes", async () => {
    const { link } = (await (await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["link"] } })).json()) as {
      link: string;
    };
    now += 120_000;
    const res = await call("/api/auth/login", { headers: { Origin: ORIGIN }, body: { link: link.split("#")[1] } });
    expect(res.status).toBe(401);
  });

  it("lets a CLI session mint a link, never another CLI session, and refuses a bad checksum without a lookup", async () => {
    const { cli } = (await (await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["cli"] } })).json()) as {
      cli: { token: string };
    };
    const linked = await call("/api/auth/login", { headers: bearer(cli.token), body: { want: ["link"] } });
    expect(linked.status).toBe(200);
    const again = await call("/api/auth/login", { headers: bearer(cli.token), body: { want: ["cli"] } });
    expect(again.status).toBe(400);
    hubCalls = 0;
    const typo = `${cli.token.slice(0, -1)}${cli.token.endsWith("0") ? "1" : "0"}`;
    expect((await call("/api/tasks", { headers: bearer(typo) })).status).toBe(401);
    expect((await call("/api/tasks", { headers: bearer(newCliSecret()) })).status).toBe(401);
    expect(hubCalls).toBe(1);
  });

  it("ends a CLI session unused for seven days", async () => {
    const { cli } = (await (await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["cli"] } })).json()) as {
      cli: { token: string };
    };
    now += 6 * 86_400_000;
    expect((await call("/api/tasks", { headers: bearer(cli.token) })).status).toBe(200);
    now += 6 * 86_400_000;
    expect((await call("/api/tasks", { headers: bearer(cli.token) })).status).toBe(200);
    now += 7 * 86_400_000 + 1;
    expect((await call("/api/tasks", { headers: bearer(cli.token) })).status).toBe(401);
  });
});

describe("cross-site requests with the cookie", () => {
  const runId = () => newRunId();

  it("passes the same origin and Sec-Fetch-Site same-origin, and refuses everything else", async () => {
    const cookie = await login();
    const cancel = (headers: Record<string, string>) =>
      call(`/api/runs/${runId()}/cancel`, { method: "POST", headers: { Cookie: cookie, ...headers } });
    expect((await cancel({ Origin: ORIGIN })).status).toBe(200);
    expect((await cancel({ "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    for (const headers of [
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: "https://app.evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      {},
    ] as Array<Record<string, string>>) {
      const res = await cancel(headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-site request refused", hint: expect.stringContaining(`a page on ${ORIGIN},`) });
    }
    // Reads are not writes.
    expect((await call("/api/tasks", { headers: { Cookie: cookie, Origin: "https://evil.example" } })).status).toBe(200);
  });

  it("passes an origin auth.allowedOrigins names, and the public URL's", async () => {
    const using = createRunmillHandler({ auth: { allowedOrigins: ["https://ops.example/"] } });
    const cookie = await login({ using });
    const cancel = (origin: string, over: CallOpts = {}) =>
      call(`/api/runs/${runId()}/cancel`, { using, method: "POST", headers: { Cookie: cookie, Origin: origin }, ...over });
    expect((await cancel("https://ops.example")).status).toBe(200);
    expect((await cancel("https://other.example")).status).toBe(403);
    const pub = vars({ RUNMILL_PUBLIC_URL: "https://jobs.example" });
    const viaProxy = await login({ using, vars: pub });
    expect(
      (await call(`/api/runs/${runId()}/cancel`, { using, vars: pub, method: "POST", headers: { Cookie: viaProxy, Origin: "https://jobs.example" } }))
        .status
    ).toBe(200);
  });

  it("leaves a bearer from a foreign origin alone: only the cookie is ambient", async () => {
    const res = await call(`/api/runs/${runId()}/cancel`, {
      method: "POST",
      headers: { ...bearer(KEY), Origin: "https://evil.example" },
    });
    expect(res.status).toBe(200);
  });

  it("refuses a WebSocket upgrade with the cookie from another origin", async () => {
    const cookie = await login();
    const res = await call("/api/tags/xs/stream", {
      headers: { Cookie: cookie, Upgrade: "websocket", Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    const ok = await call("/api/tags/xs/stream", { headers: { Cookie: cookie, Upgrade: "websocket", Origin: ORIGIN } });
    expect(ok.status).toBe(101);
    ok.webSocket!.accept();
    ok.webSocket!.close();
  });
});

describe("public tokens and a session", () => {
  it("refuses POST /api/tokens to a cookie, and returns a cookie's trigger no token", async () => {
    const cookie = await login();
    const mint = await call("/api/tokens", { headers: sameOrigin(cookie), body: { scope: `run:${newRunId()}` } });
    expect(mint.status).toBe(403);
    const trigger = await call("/api/tasks/send-receipt/trigger", {
      headers: sameOrigin(cookie),
      body: { payload: { orderId: "o-1", email: "a@b.c" } },
    });
    expect(trigger.status).toBe(200);
    const body = (await trigger.json()) as { runId: string; token?: string };
    expect(body.runId).toMatch(/^run_/);
    expect(body.token).toBeUndefined();
    // The env key mints, and gets its token, as before.
    expect((await call("/api/tokens", { headers: bearer(KEY), body: { scope: `run:${newRunId()}` } })).status).toBe(200);
    const keyed = await call("/api/tasks/send-receipt/trigger", {
      headers: bearer(KEY),
      body: { payload: { orderId: "o-2", email: "a@b.c" } },
    });
    expect(((await keyed.json()) as { token?: string }).token).toBeDefined();
  });
});

describe("what authenticated before sessions", () => {
  it("makes no sign-in hub call: the env key, public tokens, pass routes, runners and methods", async () => {
    const cookie = `__Host-runmill-session-${await mountHash(BASE)}=rms_${"B".repeat(43)}`;
    const runId = newRunId();
    const token = await mintPublicToken({ run: runId }, { secret: KEY, env: envName });
    const started = await call("/api/tasks/expense/trigger", {
      headers: bearer(KEY),
      body: { payload: { key: `pass-${crypto.randomUUID().slice(0, 8)}`, amount: 1 } },
    });
    const { runId: waiting } = (await started.json()) as { runId: string };
    hubCalls = 0;
    expect((await call("/api/tasks", { headers: bearer(KEY) })).status).toBe(200);
    // A Bearer decides alone, so a cookie beside it is not even looked up.
    expect((await call("/api/tasks", { headers: { ...bearer(KEY), Cookie: cookie } })).status).toBe(200);
    expect((await call(`/api/runs/${runId}`, { headers: bearer(token) })).status).toBe(404);
    expect((await call(`/api/runs/${runId}?token=${token}`, { headers: { Cookie: cookie } })).status).toBe(404);
    // A pass route answers for its ticket, which the run object checks.
    const pass = await call(`/api/runs/${waiting}/passes/1/wait/k`, { headers: { "x-runmill-ticket": "t", Cookie: cookie } });
    expect(pass.status).toBe(409);
    const runner = await mintPublicToken({ runner: "bots" }, { secret: KEY, env: envName });
    const connect = await call(`/api/connect?app=bots&token=${runner}`, { headers: { Upgrade: "websocket" } });
    expect(connect.status).toBe(101);
    connect.webSocket!.accept();
    connect.webSocket!.close();
    expect((await call("/api/auth/methods")).status).toBe(200);
    expect((await call("/api/auth/methods", { headers: { Cookie: cookie } })).status).toBe(200);
    expect(hubCalls).toBe(0);
  });

  it("says how to sign in, to anyone", async () => {
    const res = await call("/api/auth/methods");
    expect(await res.json()).toEqual({
      environment: envName,
      isProduction: false,
      open: false,
      methods: ["key"],
      cloudflareLogin: "none",
      signing: true,
      mount: BASE,
      login: `npx runmill login --url ${BASE}`,
    });
  });
});

describe("a live tail opened with a session", () => {
  async function waitingRun(): Promise<RunId> {
    const res = await call("/api/tasks/expense/trigger", {
      headers: bearer(KEY),
      body: { payload: { key: `dl-${crypto.randomUUID().slice(0, 8)}`, amount: 1 } },
    });
    return ((await res.json()) as { runId: RunId }).runId;
  }

  async function open(path: string, headers: Record<string, string>, using = handler) {
    const res = await call(path, { using, headers: { Upgrade: "websocket", Origin: ORIGIN, ...headers } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    let closed: number | undefined;
    const frames: unknown[] = [];
    ws.addEventListener("message", (evt) => {
      frames.push(evt.data);
    });
    ws.addEventListener("close", (evt) => {
      closed = evt.code;
    });
    return { ws, frames, closed: () => closed };
  }

  it("closes with 4001 at the session's expiry, and an env-key or token socket stays open", async () => {
    restoreClock();
    const using = createRunmillHandler({ auth: { sessions: { absolute: "1s" } } });
    const cookie = await login({ using });
    const runId = await waitingRun();
    const viaSession = await open(`/api/runs/${runId}/stream`, { Cookie: cookie }, using);
    const viaKey = await open(`/api/runs/${runId}/stream`, bearer(KEY), using);
    const token = await mintPublicToken({ run: runId }, { secret: KEY, env: envName });
    const viaToken = await open(`/api/runs/${runId}/stream?token=${token}`, {}, using);
    await new Promise((r) => setTimeout(r, 1_200));
    for (const s of [viaSession, viaKey, viaToken]) s.ws.send("ping");
    const deadline = Date.now() + 5_000;
    while (viaSession.closed() === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(viaSession.closed()).toBe(SOCKET_REAUTH_CODE);
    expect(viaSession.frames).toHaveLength(1);
    expect(viaKey.closed()).toBeUndefined();
    expect(viaToken.closed()).toBeUndefined();
    viaKey.ws.close();
    viaToken.ws.close();
  });

  it("is reported to a subscription as a 4001 close, which the dashboard reconnects on", async () => {
    restoreClock();
    expect(REAUTH_CLOSE_CODE).toBe(SOCKET_REAUTH_CODE);
    const using = createRunmillHandler({ auth: { sessions: { absolute: "1s" } } });
    const cookie = await login({ using });
    const runId = await waitingRun();
    let socket: WebSocket | undefined;
    // The dashboard reconnects on its own; a subscription told not to reports it.
    const sub = new RunSubscription(runId, {
      baseUrl: "/admin/runmill",
      reconnect: false,
      connect: async (url) => {
        const res = await call(url.replace("/admin/runmill", ""), {
          using,
          headers: { Upgrade: "websocket", Origin: ORIGIN, Cookie: cookie },
        });
        socket = res.webSocket!;
        socket.accept();
        return socket;
      },
    });
    const deadline = Date.now() + 5_000;
    while (sub.getSnapshot().run === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(sub.getSnapshot().run?.id).toBe(runId);
    await new Promise((r) => setTimeout(r, 1_100));
    socket!.send("ping");
    while (sub.getSnapshot().error === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const error = sub.getSnapshot().error;
    expect(error).toBeInstanceOf(SubscriptionClosedError);
    expect((error as SubscriptionClosedError).code).toBe(REAUTH_CLOSE_CODE);
    sub.close();
  });
});

describe("review round 1", () => {
  it("keeps the cookie Secure unless both the request and the public URL are http on loopback", async () => {
    // A TLS proxy on the same host forwards http://localhost for a public https mount.
    const proxied = await call("/api/auth/login", {
      base: "http://localhost:8787/admin/runmill",
      vars: vars({ RUNMILL_PUBLIC_URL: "https://jobs.example" }),
      headers: { ...bearer(KEY), Origin: "https://jobs.example" },
      body: {},
    });
    expect(proxied.status).toBe(200);
    expect(setCookie(proxied).name).toMatch(/^__Host-/);
    expect(setCookie(proxied).attrs).toContain("Secure");
    // A dev server reached by LAN address gets no cookie at all: see "makes
    // no session for a browser on plain http away from loopback".
  });

  it("refuses a session at once, from the cache, when the env key has rotated", async () => {
    const cookie = await login();
    expect((await call("/api/tasks", { headers: { Cookie: cookie } })).status).toBe(200);
    hubCalls = 0;
    const rotated = vars({ RUNMILL_API_KEY: "rm_new_key" });
    expect((await call("/api/tasks", { headers: { Cookie: cookie }, vars: rotated })).status).toBe(401);
    expect(hubCalls).toBe(0);
  });

  it("ends a browser session from a CLI session's link when the CLI session ends", async () => {
    const using = createRunmillHandler({ auth: { sessions: { cliAbsolute: "1h" } } });
    const { cli } = (await (await call("/api/auth/login", { using, headers: bearer(KEY), body: { want: ["cli"] } })).json()) as {
      cli: { token: string; expiresAt: number };
    };
    now += 30 * 60_000;
    const { link } = (await (await call("/api/auth/login", { using, headers: bearer(cli.token), body: { want: ["link"] } })).json()) as {
      link: string;
    };
    const exchanged = await call("/api/auth/login", { using, headers: { Origin: ORIGIN }, body: { link: link.split("#")[1] } });
    expect(exchanged.status).toBe(200);
    expect(((await exchanged.json()) as { session: { expiresAt: number } }).session.expiresAt).toBe(cli.expiresAt);
    expect(setCookie(exchanged).attrs).toContain("Max-Age=1800");
  });

  it("refuses a link minted before the env key rotated, and leaves the browser's session alone", async () => {
    const { link } = (await (await call("/api/auth/login", { headers: bearer(KEY), body: { want: ["link"] } })).json()) as {
      link: string;
    };
    const rotated = vars({ RUNMILL_API_KEY: "rm_new_key" });
    const current = await login({ vars: rotated, headers: bearer("rm_new_key") });
    const res = await call("/api/auth/login", { vars: rotated, headers: sameOrigin(current), body: { link: link.split("#")[1] } });
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    clearSessionCache();
    expect((await call("/api/tasks", { vars: rotated, headers: { Cookie: current } })).status).toBe(200);
  });

  it("refuses a runner connection over the session cookie", async () => {
    const cookie = await login();
    const res = await call("/api/connect?app=bots", { headers: { Cookie: cookie, Upgrade: "websocket", Origin: ORIGIN } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("not a browser session") });
  });

  it("answers a logout whose body is JSON null with 400", async () => {
    const cookie = await login();
    const res = await (await handler(
      new Request(`${BASE}/api/auth/logout`, { method: "POST", headers: sameOrigin(cookie), body: "null" }),
      vars()
    ))!;
    expect(res.status).toBe(400);
  });

  it("names the origin it expected when it refuses a cross-site request", async () => {
    const pub = vars({ RUNMILL_PUBLIC_URL: "https://jobs.example" });
    const cookie = await login({ vars: pub });
    const res = await call(`/api/runs/${newRunId()}/cancel`, {
      vars: pub,
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; hint: string };
    expect(body.error).toBe("cross-site request refused");
    // The public origin, and the request's own, which a direct request beside RUNMILL_PUBLIC_URL uses.
    expect(body.hint).toContain(`a page on https://jobs.example or ${ORIGIN},`);
    expect(body.hint).toContain("auth.allowedOrigins");
  });

  it("names only the public origin when it refuses a cross-site login, which hasn't authenticated", async () => {
    const pub = vars({ RUNMILL_PUBLIC_URL: "https://jobs.example" });
    const res = (await handler(
      new Request(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, Origin: "https://evil.example" },
        body: JSON.stringify({ want: ["cookie"] }),
      }),
      pub
    ))!;
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; hint: string };
    expect(body.hint).toContain("a page on https://jobs.example,");
    expect(body.hint).not.toContain(ORIGIN);
  });

  it("makes no session for a browser on plain http away from loopback, which would drop the Secure cookie", async () => {
    const lan = "http://192.168.1.5:8787";
    const before = hubCalls;
    const res = await call("/api/auth/login", { base: `${lan}/admin/runmill`, headers: { ...bearer(KEY), Origin: lan }, body: {} });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(`a browser at ${lan} drops the Secure session cookie`);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(hubCalls).toBe(before);
    // A CLI asking for no cookie is unaffected, and so is a page on a loopback
    // dev server, whose cookie isn't Secure.
    const cli = await call("/api/auth/login", { base: `${lan}/admin/runmill`, headers: bearer(KEY), body: { want: ["link", "cli"] } });
    expect(cli.status).toBe(200);
    const local = await call("/api/auth/login", {
      base: "http://localhost:8787/admin/runmill",
      headers: { ...bearer(KEY), Origin: "http://localhost:8787" },
      body: {},
    });
    expect(local.status).toBe(200);
    expect(local.headers.get("Set-Cookie")).not.toContain("Secure");
  });

  it("names a RUNMILL_PUBLIC_URL or an allowedOrigins entry that is not a URL", async () => {
    const res = await call("/api/auth/login", {
      vars: vars({ RUNMILL_PUBLIC_URL: "jobs.example.com" }),
      headers: { ...bearer(KEY), Origin: ORIGIN },
      body: {},
    });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain('RUNMILL_PUBLIC_URL is "jobs.example.com"');
    const using = createRunmillHandler({ auth: { allowedOrigins: ["ops.example"] } });
    const bad = await call("/api/tasks", { using, headers: bearer(KEY) });
    expect(bad.status).toBe(500);
    expect(((await bad.json()) as { error: string }).error).toContain('auth.allowedOrigins: "ops.example"');
  });
});
