/**
 * Cloudflare Access through `cloudflareAccess()` (design §4.3): a `jwt`
 * configuration that signs in on Runmill's sign-in path, decides each
 * person's role in its `role` callback, and asks Access's `get-identity`
 * through `identity()`, through the handler.
 *
 * The team's keys come from a key server in this file (`setJwksFetch`), and
 * `get-identity` from a stand-in (`setAccessIdentityFetch`). Nothing here
 * reaches Cloudflare.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { authDOName, type Role } from "@runmill/engine";
import { createRunmillHandler } from "../src/handler";
import { safeReturn } from "../src/sign-in";
import { signInHref } from "../../dashboard/src/lib/sign-in";
import { cloudflareAccess, setAccessIdentityFetch, type AccessClaims, type AccessIdentity, type CloudflareAccessOptions } from "../src/cloudflare-access";
import { clearJwksCache, compileJwt, JwtConfigError, setJwksFetch } from "../src/jwt";
import { openToken, sealToken } from "../src/sealed-token";
import { clearSessionCache, SessionStore, setSessionClock } from "../src/sessions";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const ENV_KEY = "rm_test_key";
const ORIGIN = "https://jobs.example.com";
const BASE = `${ORIGIN}/admin/runmill`;
const TEAM = "acme";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const CERTS = `${ISSUER}/cdn-cgi/access/certs`;
const GET_IDENTITY = `${ISSUER}/cdn-cgi/access/get-identity`;
const AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";

let teamKey: { privateKey: CryptoKey; jwk: JWK };
let otherKey: { privateKey: CryptoKey; jwk: JWK };
let now = 0;
let envName = "";
let prefix = "";
let restore: Array<() => void> = [];
const keys = { down: false };

/** What `get-identity` answers, per email: an identity, a status, or a thrown fetch. Unlisted: a redirect to the login page. */
const identities = new Map<string, Record<string, unknown> | number | "down">();
/** Every token `get-identity` was asked with. */
let asked: string[] = [];

beforeEach(async () => {
  for (const name of ["team", "other"] as const) {
    if ((name === "team" ? teamKey : otherKey) !== undefined) continue;
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const k = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: `${name}-1`, use: "sig" } };
    if (name === "team") teamKey = k;
    else otherKey = k;
  }
  identities.clear();
  asked = [];
  keys.down = false;
  restore = [
    setJwksFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (keys.down) throw new TypeError("network connection lost");
      return url === CERTS ? Response.json({ keys: [teamKey.jwk] }) : new Response("not found", { status: 404 });
    }),
    setAccessIdentityFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== GET_IDENTITY) return new Response("not found", { status: 404 });
      const cookie = new Headers(init?.headers).get("Cookie") ?? "";
      const token = /^CF_Authorization=(.+)$/.exec(cookie)?.[1] ?? "";
      asked.push(token);
      const email = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).email as string;
      const answer = identities.get(email);
      if (answer === "down") throw new TypeError("network connection lost");
      if (answer === undefined) return new Response("", { status: 302, headers: { Location: `${ISSUER}/cdn-cgi/access/login` } });
      if (typeof answer === "number") return new Response("{}", { status: answer });
      return Response.json(answer);
    }),
    setSessionClock(() => now),
  ];
  // A whole second, so an assertion's exp (in seconds) and the session clock agree.
  now = Math.floor(Date.now() / 1000) * 1000;
  clearSessionCache();
  clearJwksCache();
  envName = `cfa${crypto.randomUUID().slice(0, 8)}`;
  prefix = `cfa${crypto.randomUUID().slice(0, 8)}-`;
});
afterEach(() => {
  for (const r of restore) r();
  vi.restoreAllMocks();
});

const sec = () => Math.floor(now / 1000);

/** An Access assertion for `email`, signed with the team's key (or `key`). */
const assertion = (email: string, claims: Record<string, unknown> = {}, key = teamKey) =>
  new SignJWT({
    iss: ISSUER,
    aud: [AUD],
    sub: `sub-${email.toLowerCase()}`,
    email,
    type: "app",
    iat: sec(),
    exp: sec() + 3600,
    ...claims,
  } as JWTPayload)
    .setProtectedHeader({ alg: "RS256", kid: key === teamKey ? "team-1" : "other-1" })
    .sign(key.privateKey);

/** An identity `get-identity` answers, with `groups` as the identity provider sent them. */
const identity = (email: string, groups: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  id: `id-${email}`,
  email,
  name: email,
  groups,
  idp: { id: "idp-1", type: "google-apps" },
  ...extra,
});

/** Roles by email, which a test changes to stand in for whatever `role` reads. */
let roles: Record<string, Role>;
beforeEach(() => {
  roles = { "owner@example.com": "admin", "ada@example.com": "viewer" };
});

/** `cloudflareAccess()` over the test's team, with `role` reading `roles` unless given. */
const access = (role: CloudflareAccessOptions["role"] = (claims) => roles[claims.email ?? ""] ?? null) =>
  cloudflareAccess({ teamDomain: TEAM, aud: AUD, role });

const vars = (over: Record<string, unknown> = {}) => ({
  RUNMILL: env.RUNMILL,
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: ENV_KEY,
  ...over,
});

type Handler = ReturnType<typeof createRunmillHandler>;

interface CallOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, unknown>;
}

async function call(h: Handler, path: string, opts: CallOpts = {}): Promise<Response> {
  const res = await h(
    new Request(`${BASE}${path}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: opts.headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: "manual",
    }),
    opts.vars ?? vars()
  );
  return res!;
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

interface Me {
  principal?: { id: string; name?: string; role: string; source: string; login?: string };
  session?: { id: string; kind: string; expiresAt: number };
  error?: string;
  hint?: string;
}
const me = async (h: Handler, opts: CallOpts = {}) => {
  const res = await call(h, "/api/auth/me", opts);
  return { status: res.status, body: (await res.json()) as Me };
};

const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "cross-site" };

/** The session cookie a response sets, as `name=value`, and its Max-Age. */
function setCookie(res: Response): { pair: string; maxAge: number } | undefined {
  const raw = res.headers.get("Set-Cookie");
  if (raw === null) return undefined;
  return { pair: raw.split(";")[0]!, maxAge: Number(/Max-Age=(\d+)/.exec(raw)?.[1]) };
}

const signIn = (h: Handler, assertionValue: string | undefined, opts: { query?: string; headers?: Record<string, string>; vars?: Record<string, unknown> } = {}) =>
  call(h, `/auth/sign-in${opts.query ?? ""}`, {
    headers: { ...navigate, ...(assertionValue === undefined ? {} : { "Cf-Access-Jwt-Assertion": assertionValue }), ...opts.headers },
    ...(opts.vars === undefined ? {} : { vars: opts.vars }),
  });

/** Sign `email` in, and the session cookie that signed it in. */
async function cookieFor(h: Handler, email: string, v?: Record<string, unknown>): Promise<string> {
  const res = await signIn(h, await assertion(email), v === undefined ? {} : { vars: v });
  expect(res.status, await res.clone().text()).toBe(302);
  return setCookie(res)!.pair;
}

const roleNow = async (h: Handler, cookie: string, v?: Record<string, unknown>) => {
  const res = await me(h, { headers: { Cookie: cookie }, ...(v === undefined ? {} : { vars: v }) });
  return res.status === 200 ? res.body.principal?.role : res.status;
};

/** A minute and a second on: every isolate's answer is past its minute. */
const nextMinute = () => {
  now += 61_000;
};

describe("cloudflareAccess()", () => {
  it("is a jwt configuration for the team, read on the sign-in path only", () => {
    const config = access();
    expect(config).toMatchObject({
      issuer: ISSUER,
      audience: [AUD],
      jwksUrl: CERTS,
      from: { header: "Cf-Access-Jwt-Assertion" },
      algorithms: ["RS256"],
      nameClaim: "email",
      signIn: { label: "Cloudflare Access", logoutUrl: "/cdn-cgi/access/logout" },
    });
    expect(compileJwt(config)).toHaveLength(1);
    // The team in any of its spellings, and several audience tags.
    expect(cloudflareAccess({ teamDomain: "https://ACME.cloudflareaccess.com/", aud: `${AUD},${AUD.toUpperCase()}`, role: () => null }).issuer).toBe(ISSUER);
  });

  it("refuses a team, an audience tag or a role that isn't one, when it is called", () => {
    const refused = (options: Partial<CloudflareAccessOptions>, message: RegExp) => {
      expect(() => cloudflareAccess({ teamDomain: TEAM, aud: AUD, role: () => null, ...options } as CloudflareAccessOptions)).toThrow(JwtConfigError);
      expect(() => cloudflareAccess({ teamDomain: TEAM, aud: AUD, role: () => null, ...options } as CloudflareAccessOptions)).toThrow(message);
    };
    refused({ teamDomain: "acme.example.com" }, /teamDomain/);
    refused({ teamDomain: "" }, /teamDomain/);
    refused({ aud: "not-a-tag" }, /audience tag/);
    refused({ aud: [] }, /audience tag/);
    refused({ aud: undefined }, /audience tag/);
    refused({ role: undefined }, /role must be a function/);
    // Two configurations that sign in on the one sign-in path.
    expect(() => createRunmillHandler({ auth: { jwt: [access(), { ...access(), issuer: "https://beta.cloudflareaccess.com", jwksUrl: "https://beta.cloudflareaccess.com/cdn-cgi/access/certs" }] } })).toThrow(
      /at most one configuration signs in/
    );
  });
});

describe("the sign-in path", () => {
  const h = createRunmillHandler({ auth: { jwt: access() } });

  it("signs a browser in on a page load and redirects it to return, with a session that ends at the assertion's exp", async () => {
    const res = await signIn(h, await assertion("owner@example.com", { exp: sec() + 3600 }), { query: "?return=%2Fadmin%2Frunmill%2Fruns%3Fstatus%3Dfailed" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/admin/runmill/runs?status=failed");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const cookie = setCookie(res)!;
    expect(cookie.pair).toMatch(/^__Host-runmill-session-[0-9a-v]{8}=rms_/);
    expect(cookie.maxAge).toBe(3600);
    const signedIn = await me(h, { headers: { Cookie: cookie.pair } });
    expect(signedIn.body.principal).toEqual({
      id: `jwt:${ISSUER}#sub-owner@example.com`,
      name: "owner@example.com",
      role: "admin",
      source: "session",
      login: "jwt",
      apps: "*",
    });
    expect(signedIn.body.session?.expiresAt).toBe((sec() + 3600) * 1000);
    // An assertion that outlasts the browser lifetime is capped by it instead.
    const long = setCookie(await signIn(h, await assertion("owner@example.com", { exp: sec() + 7 * 86_400 })))!;
    expect(long.maxAge).toBe(24 * 3600);
  });

  it("refuses a fetch() or a frame, and takes a navigation or a client that sends no Fetch Metadata", async () => {
    const a = await assertion("owner@example.com");
    const fetches: Record<string, string>[] = [{ "Sec-Fetch-Mode": "cors" }, { "Sec-Fetch-Mode": "no-cors" }, { "Sec-Fetch-Dest": "iframe" }, { "Sec-Fetch-Dest": "empty" }];
    for (const headers of fetches) {
      const res = await call(h, "/auth/sign-in", { headers: { "Cf-Access-Jwt-Assertion": a, ...headers } });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    expect((await call(h, "/auth/sign-in", { headers: { "Cf-Access-Jwt-Assertion": a } })).status).toBe(302);
  });

  it("sends a return value that leaves the mount to the mount itself", async () => {
    const a = await assertion("owner@example.com");
    for (const value of ["//evil.example/x", "/\\evil.example", "/admin/runmill/../evil", "/admin/runmill/%2e%2e/evil", "https://evil.example/admin/runmill", "/admin/runmillevil", "evil", "/\t/evil.example"]) {
      const res = await signIn(h, a, { query: `?return=${encodeURIComponent(value)}` });
      expect(res.headers.get("Location"), value).toBe("/admin/runmill/");
    }
    expect(safeReturn("/admin/runmill", BASE)).toBe("/admin/runmill");
    expect(safeReturn("/admin/runmill/runs/run_1#frag", BASE)).toBe("/admin/runmill/runs/run_1");
    expect(safeReturn(null, BASE)).toBe("/admin/runmill/");
    // A root mount takes any path on its origin.
    expect(safeReturn("/runs", ORIGIN)).toBe("/runs");
    expect(safeReturn("//evil.example", ORIGIN)).toBe("/");
    // Nor a path that normalizes to //host there, through dot segments.
    for (const value of ["/.//evil.example", "/x/..//evil.example", "/%2e//evil.example", "/x/%2e%2e//evil.example", "/x/%2E%2E//evil.example/p?q=1"]) {
      expect(safeReturn(value, ORIGIN), value).toBe("/");
      expect(safeReturn(value, BASE), value).toBe("/admin/runmill/");
    }
  });

  it("comes back to the page the dashboard's sign-in button was on", async () => {
    const href = signInHref(`${BASE}/auth/sign-in`, { pathname: "/admin/runmill/runs/run_1", search: "?tab=trace" });
    const res = await h(new Request(href, { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") }, redirect: "manual" }), vars());
    expect(res!.headers.get("Location")).toBe("/admin/runmill/runs/run_1?tab=trace");
  });

  it("redirects a root mount's return only to a path on its own origin", async () => {
    const root = createRunmillHandler({ basePath: "/", auth: { jwt: access() } });
    const a = await assertion("owner@example.com");
    for (const [value, location] of [
      ["/runs?status=failed", "/runs?status=failed"],
      ["/.//evil.example", "/"],
      ["/x/..//evil.example", "/"],
      ["/%2e//evil.example", "/"],
      ["/x/%2e%2e//evil.example", "/"],
      ["//evil.example", "/"],
    ]) {
      const res = await root(new Request(`${ORIGIN}/auth/sign-in?return=${encodeURIComponent(value!)}`, { headers: { ...navigate, "Cf-Access-Jwt-Assertion": a }, redirect: "manual" }), vars());
      expect(res!.status, value).toBe(302);
      expect(res!.headers.get("Location"), value).toBe(location);
    }
  });

  it("refuses a missing or invalid assertion, one for another application, and answers 503 without keys", async () => {
    expect((await signIn(h, undefined)).status).toBe(401);
    expect((await signIn(h, await assertion("owner@example.com", { aud: ["0".repeat(64)] }))).status).toBe(401);
    expect((await signIn(h, await assertion("owner@example.com", { iss: "https://other.cloudflareaccess.com" }))).status).toBe(401);
    // Signed by a key that isn't the team's.
    expect((await signIn(h, await assertion("owner@example.com", {}, otherKey))).status).toBe(401);
    // An assertion anywhere else under the mount is ignored.
    const elsewhere = await call(h, "/api/tasks", { headers: { "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") } });
    expect(elsewhere.status).toBe(401);
    // Keys held from an earlier fetch keep working through an outage; an
    // isolate that holds none answers 503.
    keys.down = true;
    expect((await signIn(h, await assertion("owner@example.com"))).status).toBe(302);
    clearJwksCache();
    expect((await signIn(h, await assertion("owner@example.com"))).status).toBe(503);
  });

  it("gives each person the role role() decides, from the verified claims, and answers 403 naming someone with none", async () => {
    const seen: AccessClaims[] = [];
    const custom = createRunmillHandler({
      auth: {
        jwt: access((claims) => {
          seen.push(claims);
          return claims.email?.toLowerCase().endsWith("@ops.example.com") ? "operator" : null;
        }),
      },
    });
    expect(await roleNow(custom, await cookieFor(custom, "Someone@OPS.example.COM"))).toBe("operator");
    expect(seen[0]).toMatchObject({ email: "Someone@OPS.example.COM", iss: ISSUER, sub: "sub-someone@ops.example.com", type: "app" });
    const res = await signIn(custom, await assertion("stranger@else.example"));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ why: "no-role", hint: "signed in as stranger@else.example, who has no Runmill role" });
    expect(res.headers.get("Set-Cookie")).toBeNull();
    // Without identity(), Access is never asked.
    expect(asked).toEqual([]);
  });

  it("answers 500 for a role() that throws or answers something that isn't a role, and lets nobody in", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const role of [
      () => {
        throw new Error("bug");
      },
      () => "superuser" as Role,
      () => undefined as unknown as Role,
    ]) {
      const broken = createRunmillHandler({ auth: { jwt: access(role) } });
      const res = await signIn(broken, await assertion("owner@example.com"));
      expect(res.status).toBe(500);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("asks role() again at every recheck: a change lands within a minute, null ends the session, a throw answers 503 and keeps it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    let broken = false;
    const counted = createRunmillHandler({
      auth: {
        jwt: access(async (claims) => {
          calls++;
          if (broken) throw new Error("the host's database is down");
          return roles[claims.email ?? ""] ?? null;
        }),
      },
    });
    const cookie = await cookieFor(counted, "ada@example.com");
    expect(await roleNow(counted, cookie)).toBe("viewer");
    const after = calls;
    // Within the minute, the isolate's answer stands, and role() isn't asked.
    roles["ada@example.com"] = "operator";
    expect(await roleNow(counted, cookie)).toBe("viewer");
    expect(calls).toBe(after);
    nextMinute();
    expect(await roleNow(counted, cookie)).toBe("operator");
    // role() failing: 503, and the session outlives it.
    broken = true;
    nextMinute();
    const outage = await me(counted, { headers: { Cookie: cookie } });
    expect(outage.status).toBe(503);
    broken = false;
    expect(await roleNow(counted, cookie)).toBe("operator");
    // No role any more: the session ends.
    delete roles["ada@example.com"];
    nextMinute();
    expect(await roleNow(counted, cookie)).toBe(401);
    roles["ada@example.com"] = "admin";
    nextMinute();
    expect(await roleNow(counted, cookie)).toBe(401);
  });

  it("ends a sign-in session when its configuration is gone", async () => {
    const cookie = await cookieFor(h, "owner@example.com");
    expect(await roleNow(h, cookie)).toBe("admin");
    const without = createRunmillHandler();
    clearSessionCache();
    expect(await roleNow(without, cookie)).toBe(401);
    // Or reads another team's tokens.
    const elsewhere = createRunmillHandler({ auth: { jwt: cloudflareAccess({ teamDomain: "beta", aud: AUD, role: () => "admin" }) } });
    const cookie2 = await cookieFor(h, "owner@example.com");
    clearSessionCache();
    expect(await roleNow(elsewhere, cookie2)).toBe(401);
    // Or accepts another application's audience tag now: a cutover ends the old sessions.
    const cutover = createRunmillHandler({ auth: { jwt: cloudflareAccess({ teamDomain: TEAM, aud: "b".repeat(64), role: () => "admin" }) } });
    const cookie3 = await cookieFor(h, "owner@example.com");
    clearSessionCache();
    expect(await roleNow(cutover, cookie3)).toBe(401);
    // The same tag among others keeps them.
    const both = createRunmillHandler({ auth: { jwt: cloudflareAccess({ teamDomain: TEAM, aud: ["b".repeat(64), AUD], role: () => "admin" }) } });
    const cookie4 = await cookieFor(h, "owner@example.com");
    clearSessionCache();
    expect(await roleNow(both, cookie4)).toBe("admin");
  });

  it("signs out of both: the session ends, and the answer names Access's logout on the mount's host", async () => {
    const cookie = await cookieFor(h, "owner@example.com");
    const out = await call(h, "/api/auth/logout", { headers: { Cookie: cookie, Origin: ORIGIN }, body: {} });
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ended: 1, signOut: `${ORIGIN}/cdn-cgi/access/logout` });
    expect((await me(h, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("lists the sign-in on the sign-in screen, and needs a signing secret to sign anyone in", async () => {
    const methods = (await (await call(h, "/api/auth/methods")).json()) as { methods: string[]; signIn: Record<string, string> };
    expect(methods.methods).toContain("sign-in");
    expect(methods.methods).not.toContain("jwt");
    expect(methods.signIn).toEqual({
      label: "Cloudflare Access",
      issuer: ISSUER,
      login: `${BASE}/auth/sign-in`,
      cli: `${BASE}/auth/sign-in/cli`,
      logout: `${ORIGIN}/cdn-cgi/access/logout`,
    });
    // No signing secret: the sign-in path says what is missing, and so does the screen.
    const keyless = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production" };
    const res = await signIn(h, await assertion("owner@example.com"), { vars: keyless });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("RUNMILL_SIGNING_KEY") });
    const listed = (await (await call(h, "/api/auth/methods", { vars: keyless })).json()) as { signIn: { error: string } };
    expect(listed.signIn.error).toContain("RUNMILL_SIGNING_KEY");
    // A signing key of its own works, with no API key.
    const signing = { ...keyless, RUNMILL_SIGNING_KEY: "a-signing-key-of-its-own" };
    const cookie = await cookieFor(h, "owner@example.com", signing);
    expect(await roleNow(h, cookie, signing)).toBe("admin");
    // Nothing signs in on the path without such a configuration.
    expect((await signIn(createRunmillHandler(), await assertion("owner@example.com"))).status).toBe(404);
  });

  it("keeps the token sealed under the signing secret, so a session under another secret ends", async () => {
    const raw = await assertion("owner@example.com");
    const res = await signIn(h, raw);
    const cookie = setCookie(res)!.pair;
    const sessions = new SessionStore(env.RUNMILL, envName, ENV_KEY);
    const [row] = await sessions.list(`jwt:${ISSUER}#sub-owner@example.com`);
    expect(row).toBeDefined();
    const principal = JSON.parse(row!.principal) as { token: string };
    // Neither the token nor its signature is in the row.
    expect(row!.principal).not.toContain(raw.split(".")[2]!);
    expect(principal.token).toMatch(/^v1\./);
    expect(await openToken(ENV_KEY, principal.token, `jwt:${ISSUER}#sub-owner@example.com`)).toBe(raw);
    // Bound to its principal: it opens for nobody else.
    expect(await openToken(ENV_KEY, principal.token, `jwt:${ISSUER}#sub-ada@example.com`)).toBeUndefined();
    expect(await openToken("another-secret", await sealToken("another-secret", raw, "p"), "p")).toBe(raw);
    // The secret rotated: the session can't ask role() any more, and ends.
    clearSessionCache();
    expect(await roleNow(h, cookie, vars({ RUNMILL_API_KEY: "rm_rotated_key" }))).toBe(401);
  });
});

describe("identity()", () => {
  it("asks get-identity with the person's token, once per role() call, and reads what the identity provider sent", async () => {
    const seen: AccessIdentity[] = [];
    const h = createRunmillHandler({
      auth: {
        jwt: access(async (_claims, { identity }) => {
          const a = await identity();
          const b = await identity();
          expect(b).toBe(a);
          seen.push(a);
          const names = (a.groups ?? []).map((g) => (typeof g === "string" ? g : g.name));
          return names.includes("eng-leads") ? "admin" : names.includes("samarkand-devs") ? "operator" : null;
        }),
      },
    });
    identities.set("lead@example.com", identity("lead@example.com", [{ id: "g1", name: "eng-leads", email: "leads@example.com" }]));
    identities.set("dev@example.com", identity("dev@example.com", ["samarkand-devs"]));
    identities.set("guest@example.com", identity("guest@example.com", []));
    const lead = await assertion("lead@example.com");
    const res = await signIn(h, lead);
    expect(res.status).toBe(302);
    expect(asked).toEqual([lead]);
    expect(seen[0]).toMatchObject({ email: "lead@example.com", idp: { type: "google-apps" } });
    expect(await roleNow(h, setCookie(res)!.pair)).toBe("admin");
    expect(await roleNow(h, await cookieFor(h, "dev@example.com"))).toBe("operator");
    expect((await signIn(h, await assertion("guest@example.com"))).status).toBe(403);
  });

  it("fails closed at sign-in: 503 when get-identity can't be asked, 403 when Access refuses the token or names someone else", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = createRunmillHandler({ auth: { jwt: access(async (_c, { identity }) => ((await identity()).email ? "admin" : null)) } });
    for (const [answer, status] of [
      ["down", 503],
      [500, 503],
      [429, 503],
      [401, 403],
      [403, 403],
      [400, 403],
    ] as const) {
      identities.set("ada@example.com", answer);
      const res = await signIn(h, await assertion("ada@example.com"));
      expect(res.status, String(answer)).toBe(status);
      expect(res.headers.get("Set-Cookie"), String(answer)).toBeNull();
    }
    // Not on file: get-identity redirects to the login page.
    identities.delete("ada@example.com");
    expect((await signIn(h, await assertion("ada@example.com"))).status).toBe(403);
    // An identity for someone else than the token is no answer.
    identities.set("ada@example.com", identity("mallory@example.com"));
    expect((await signIn(h, await assertion("ada@example.com"))).status).toBe(403);
    // Something that isn't an identity: an outage, not a refusal.
    identities.set("ada@example.com", [] as unknown as Record<string, unknown>);
    expect((await signIn(h, await assertion("ada@example.com"))).status).toBe(503);
  });

  it("ends a session at the recheck after Access stops accepting the token, even when role() catches the error and answers anyway", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stubborn = createRunmillHandler({
      auth: {
        jwt: access(async (_claims, { identity }) => {
          try {
            const { groups = [] } = await identity();
            return groups.includes("runners") ? "operator" : "viewer";
          } catch {
            return "viewer";
          }
        }),
      },
    });
    identities.set("ada@example.com", identity("ada@example.com", ["runners"]));
    const cookie = await cookieFor(stubborn, "ada@example.com");
    expect(await roleNow(stubborn, cookie)).toBe("operator");
    // A group change lands at the next recheck.
    identities.set("ada@example.com", identity("ada@example.com", []));
    nextMinute();
    expect(await roleNow(stubborn, cookie)).toBe("viewer");
    // Unreachable: role() catches it, and answers viewer.
    identities.set("ada@example.com", "down");
    nextMinute();
    expect(await roleNow(stubborn, cookie)).toBe("viewer");
    // Revoked: whatever role() answers, the session ends.
    identities.delete("ada@example.com");
    nextMinute();
    expect(await roleNow(stubborn, cookie)).toBe(401);
  });

  it("answers 503 at a recheck while Access can't be reached, and keeps the session", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = createRunmillHandler({ auth: { jwt: access(async (_c, { identity }) => ((await identity()).groups?.length ? "operator" : null)) } });
    identities.set("ada@example.com", identity("ada@example.com", ["any"]));
    const cookie = await cookieFor(h, "ada@example.com");
    identities.set("ada@example.com", "down");
    nextMinute();
    const res = await me(h, { headers: { Cookie: cookie } });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("could not reach Cloudflare Access");
    identities.set("ada@example.com", identity("ada@example.com", ["any"]));
    expect(await roleNow(h, cookie)).toBe("operator");
  });
});

describe("the CLI route", () => {
  const h = createRunmillHandler({ auth: { jwt: access() } });
  const cli = (headers: Record<string, string>, opts: { vars?: Record<string, unknown> } = {}) =>
    call(h, "/auth/sign-in/cli", { method: "POST", headers, body: {}, ...(opts.vars === undefined ? {} : { vars: opts.vars }) });

  it("returns a CLI session that expires with the assertion", async () => {
    const a = await assertion("owner@example.com", { exp: sec() + 1800 });
    const res = await cli({ "Cf-Access-Jwt-Assertion": a, "cf-access-token": a });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cli: { token: string; expiresAt: number }; principal: Record<string, unknown> };
    expect(body.principal).toEqual({ id: `jwt:${ISSUER}#sub-owner@example.com`, name: "owner@example.com", role: "admin", source: "cli-session", login: "jwt" });
    expect(body.cli.token).toMatch(/^rmc_/);
    expect(body.cli.expiresAt).toBe((sec() + 1800) * 1000);
    expect((await me(h, { headers: bearer(body.cli.token) })).body.principal).toMatchObject({ source: "cli-session", login: "jwt", role: "admin" });
    // It mints a sign-in link, whose browser session ends with it too.
    const link = await call(h, "/api/auth/login", { headers: bearer(body.cli.token), body: { want: ["link"] } });
    expect(link.status).toBe(200);
    const linkValue = ((await link.json()) as { link: string }).link.split("#")[1];
    const browser = await call(h, "/api/auth/login", { headers: { Origin: ORIGIN }, body: { link: linkValue } });
    expect(browser.status).toBe(200);
    expect(((await browser.json()) as { session: { expiresAt: number } }).session.expiresAt).toBe((sec() + 1800) * 1000);
    // Past exp, the CLI session is gone.
    now = (sec() + 1801) * 1000;
    clearSessionCache();
    expect((await me(h, { headers: bearer(body.cli.token) })).status).toBe(401);
  });

  it("refuses Origin, Referer, every Sec-Fetch-* header and any cookie", async () => {
    const a = await assertion("owner@example.com");
    const base = { "Cf-Access-Jwt-Assertion": a, "cf-access-token": a };
    const browserHeaders: Record<string, string>[] = [
      { Origin: ORIGIN },
      { Origin: "null" },
      { Referer: `${BASE}/` },
      { "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Mode": "cors" },
      { "Sec-Fetch-Dest": "empty" },
      { "Sec-Fetch-User": "?1" },
      { Cookie: `CF_Authorization=${a}` },
      { Cookie: `other=1; cf_authorization=${a}` },
    ];
    for (const extra of browserHeaders) {
      const res = await cli({ ...base, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(403);
    }
    // cf-access-token proves nothing (any client can set it), so it isn't
    // required; the assertion Access attached is.
    expect((await cli({ "Cf-Access-Jwt-Assertion": a })).status).toBe(200);
    expect((await cli({ "cf-access-token": a })).status).toBe(401);
  });

  it("refuses a sign-in link from a session whose identity has no role any more, and spends it", async () => {
    const cliSession = ((await (await cli({ "Cf-Access-Jwt-Assertion": await assertion("ada@example.com") })).json()) as { cli: { token: string } }).cli.token;
    const mint = async () => {
      const res = await call(h, "/api/auth/login", { headers: bearer(cliSession), body: { want: ["link"] } });
      return ((await res.json()) as { link: string }).link.split("#")[1]!;
    };
    const exchange = (link: string) => call(h, "/api/auth/login", { headers: { Origin: ORIGIN }, body: { link } });
    // Promoted since the link was minted: the cookie signs in as the new role.
    const first = await mint();
    roles["ada@example.com"] = "admin";
    const promoted = await exchange(first);
    expect(promoted.status).toBe(200);
    expect(((await promoted.json()) as { principal: { role: string } }).principal.role).toBe("admin");
    // No role any more: refused, no cookie, and the link is spent.
    const link = await mint();
    delete roles["ada@example.com"];
    const refused = await exchange(link);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("Set-Cookie")).toBeNull();
    roles["ada@example.com"] = "viewer";
    expect((await exchange(link)).status).toBe(401);
  });
});

describe("the first admin who signs in", () => {
  const kv = { get: async () => null, delete: async () => {} };
  /** The namespace with every object name prefixed, so each test has a production hub of its own. */
  const isolatedNamespace = (): DurableObjectNamespace =>
    new Proxy(env.RUNMILL, {
      get(target, prop) {
        if (prop === "idFromName") return (name: string) => target.idFromName(`${prefix}${name}`);
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const prodVars = () => ({ RUNMILL: isolatedNamespace(), RUNMILL_ENV: "production", RUNMILL_API_KEY: ENV_KEY, RUNMILL_LOGIN_KV: kv });
  const state = async (h: Handler, v: Record<string, unknown>) => {
    clearSessionCache();
    return ((await (await call(h, "/api/auth/methods", { vars: v })).json()) as { cloudflareLogin: string }).cloudflareLogin;
  };
  const closure = async () => {
    const ns = isolatedNamespace();
    return (ns.get(ns.idFromName(authDOName("production"))) as unknown as {
      authBootstrap(a: { env: string }): Promise<{ closed: boolean; closedBy?: string; reason?: string }>;
    }).authBootstrap({ env: "production" });
  };

  it("closes the Cloudflare-login bootstrap in the write that creates the session, and not for a lower role", async () => {
    const h = createRunmillHandler({ auth: { jwt: access() } });
    const v = prodVars();
    expect(await state(h, v)).toBe("open");
    expect((await signIn(h, await assertion("ada@example.com"), { vars: v })).status).toBe(302);
    expect(await state(h, v)).toBe("open");
    const admin = await signIn(h, await assertion("owner@example.com"), { vars: v });
    expect(admin.status).toBe(302);
    expect(await state(h, v)).toBe("closed");
    const closed = await closure();
    expect(closed.reason).toBe("jwt");
    expect(JSON.parse(closed.closedBy!)).toEqual({ id: `jwt:${ISSUER}#sub-owner@example.com`, name: "owner@example.com" });
    // The admin's session survives the closure it made.
    expect(await roleNow(h, setCookie(admin)!.pair, v)).toBe("admin");
  });

  it("closes it through the CLI route too", async () => {
    const h = createRunmillHandler({ auth: { jwt: access() } });
    const v = prodVars();
    const a = await assertion("owner@example.com");
    expect((await call(h, "/auth/sign-in/cli", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": a }, body: {}, vars: v })).status).toBe(200);
    expect((await closure()).reason).toBe("jwt");
  });
});
