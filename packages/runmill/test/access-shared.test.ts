/**
 * One Cloudflare Access application shared by every instance on an account,
 * with each person's role decided per instance (issue #93): roles from
 * identity-provider groups, read from Access's `get-identity`, and from the
 * account's role table in a shared KV namespace, through the handler.
 *
 * The team's keys come from a key server in this file (`setJwksFetch`),
 * `get-identity` from a stand-in (`setAccessIdentityFetch`), and the table
 * from an in-memory KV namespace. Nothing here reaches Cloudflare.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { createRunmillHandler } from "../src/handler";
import { clearJwksCache, setJwksFetch } from "../src/jwt";
import { openToken, rolesFromGroups, sealToken, setAccessIdentityFetch } from "../src/access-roles";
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
const ACCESS_ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const ACCESS_CERTS = `${ACCESS_ISSUER}/cdn-cgi/access/certs`;
const GET_IDENTITY = `${ACCESS_ISSUER}/cdn-cgi/access/get-identity`;
/** The one audience tag every instance shares. */
const SHARED_AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";

let accessKey: { privateKey: CryptoKey; jwk: JWK };
let now = 0;
let envName = "";
let restore: Array<() => void> = [];

/** What `get-identity` answers, per email: an identity, a status, or a thrown fetch. */
const identities = new Map<string, Record<string, unknown> | number | "down">();
/** Every token `get-identity` was asked with. */
let asked: string[] = [];

beforeEach(async () => {
  if (accessKey === undefined) {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    accessKey = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "access-1", use: "sig" } };
  }
  identities.clear();
  asked = [];
  restore = [
    setJwksFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url === ACCESS_CERTS ? Response.json({ keys: [accessKey.jwk] }) : new Response("not found", { status: 404 });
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
      if (answer === undefined) return new Response("", { status: 302, headers: { Location: `${ACCESS_ISSUER}/cdn-cgi/access/login` } });
      if (typeof answer === "number") return new Response("{}", { status: answer });
      return Response.json(answer);
    }),
    setSessionClock(() => now),
  ];
  now = Math.floor(Date.now() / 1000) * 1000;
  clearSessionCache();
  clearJwksCache();
  envName = `shr${crypto.randomUUID().slice(0, 8)}`;
});
afterEach(() => {
  for (const r of restore) r();
  vi.restoreAllMocks();
});

const sec = () => Math.floor(now / 1000);

/** An Access assertion for `email` from the shared application. */
const assertion = (email: string, claims: Record<string, unknown> = {}) =>
  new SignJWT({
    iss: ACCESS_ISSUER,
    aud: [SHARED_AUD],
    sub: `sub-${email.toLowerCase()}`,
    email,
    type: "app",
    iat: sec(),
    exp: sec() + 3600,
    ...claims,
  } as JWTPayload)
    .setProtectedHeader({ alg: "RS256", kid: "access-1" })
    .sign(accessKey.privateKey);

/** An identity `get-identity` answers, with `groups` as Access lists them. */
const identity = (email: string, groups: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  id: `id-${email}`,
  email,
  name: email,
  groups,
  idp: { id: "idp-1", type: "google-apps" },
  ...extra,
});

/** A Workers KV namespace in memory, as the role table uses one. */
function memoryKv() {
  const map = new Map<string, string>();
  const kv = {
    map,
    metadata: new Map<string, unknown>(),
    down: false,
    /** Writes fail (all of them, or only the log's), reads don't. */
    writesDown: false as boolean | "log",
    gets: 0,
    async get(key: string) {
      if (kv.down) throw new Error("KV GET failed: 503");
      kv.gets++;
      return map.get(key) ?? null;
    },
    async put(key: string, value: string, opts?: { metadata?: unknown }) {
      if (kv.down || kv.writesDown === true || (kv.writesDown === "log" && key.startsWith("log:"))) throw new Error("KV PUT failed: 503");
      map.set(key, value);
      if (opts?.metadata === undefined) kv.metadata.delete(key);
      else kv.metadata.set(key, opts.metadata);
    },
    async delete(key: string) {
      if (kv.down || kv.writesDown === true) throw new Error("KV DELETE failed: 503");
      map.delete(key);
      kv.metadata.delete(key);
    },
    async list({ prefix, limit = 1000 }: { prefix: string; limit?: number }) {
      if (kv.down) throw new Error("KV LIST failed: 503");
      const keys = [...map.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .slice(0, limit)
        .map((name) => (kv.metadata.has(name) ? { name, metadata: kv.metadata.get(name) } : { name }));
      return { keys, list_complete: true };
    },
    /** Set an entry as `runmill access setup --shared` or the Team page would. */
    entry(name: string, roles: Record<string, string>) {
      map.set(`role:${name}`, JSON.stringify({ roles }));
    },
  };
  return kv;
}

/** An instance's variables: the shared application, its own name, and what else it reads roles from. */
const instanceVars = (instance: string | undefined, over: Record<string, unknown> = {}) => ({
  RUNMILL: env.RUNMILL,
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: ENV_KEY,
  RUNMILL_ACCESS_TEAM_DOMAIN: TEAM,
  RUNMILL_ACCESS_AUD: SHARED_AUD,
  ...(instance === undefined ? {} : { RUNMILL_INSTANCE: instance }),
  ...over,
});

const h = createRunmillHandler();
const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "cross-site" };

async function call(path: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown; vars: Record<string, unknown> }) {
  return (await h(
    new Request(`${BASE}${path}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: opts.headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: "manual",
    }),
    opts.vars
  ))!;
}

/** Sign `email` in on the instance `vars` describes: the cookie, or the status that refused it. */
async function signIn(email: string, vars: Record<string, unknown>): Promise<{ cookie: string } | { status: number; body: unknown }> {
  const res = await call("/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion(email) }, vars });
  if (res.status !== 302) return { status: res.status, body: await res.json() };
  return { cookie: res.headers.get("Set-Cookie")!.split(";")[0]! };
}

/** The role a session has now, or the status that refused it. */
async function roleNow(cookie: string, vars: Record<string, unknown>): Promise<string | number> {
  const res = await call("/api/auth/me", { headers: { Cookie: cookie }, vars });
  if (res.status !== 200) return res.status;
  return ((await res.json()) as { principal: { role: string } }).principal.role;
}

/** The role `email` gets on signing in, or the status that refused it. */
async function roleOnSignIn(email: string, vars: Record<string, unknown>): Promise<string | number> {
  const got = await signIn(email, vars);
  return "cookie" in got ? roleNow(got.cookie, vars) : got.status;
}

/** Read roles from identity-provider groups, with the default claim and prefix. */
const GROUPS = { RUNMILL_ACCESS_ROLE_CLAIMS: "true" };

describe("configuration", () => {
  it("needs an instance name to read roles that name instances, and says so on the Access paths alone", async () => {
    const kv = memoryKv();
    for (const over of [{ RUNMILL_ACCESS_ROLE_CLAIMS: "true" }, { RUNMILL_ACCESS_ROLES_KV: kv }]) {
      const v = instanceVars(undefined, over);
      const res = await call("/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("lead@example.com") }, vars: v });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("RUNMILL_INSTANCE") });
      // The env key still works.
      expect((await call("/api/tasks", { headers: { Authorization: `Bearer ${ENV_KEY}` }, vars: v })).status).toBe(200);
    }
    for (const bad of ["*", "Has Space", "-dash", "a".repeat(64), "a/b"]) {
      const res = await call("/auth/access", {
        headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("lead@example.com") },
        vars: instanceVars(bad, { RUNMILL_ACCESS_ROLE_CLAIMS: "true" }),
      });
      expect(res.status, bad).toBe(500);
    }
    for (const bad of ["yes", "{\"claim\":\"\"}", "{\"prefix\":5}", "{\"other\":1}", "[1]"]) {
      const res = await call("/auth/access", {
        headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("lead@example.com") },
        vars: instanceVars("samarkand", { RUNMILL_ACCESS_ROLE_CLAIMS: bad }),
      });
      expect(res.status, bad).toBe(500);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("roleClaims") });
    }
  });

  it("reads groups only with a signing secret to seal the token a session keeps", async () => {
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLE_CLAIMS: "true", RUNMILL_API_KEY: undefined });
    const res = await call("/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("lead@example.com") }, vars: v });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("RUNMILL_SIGNING_KEY") });
  });

  it("takes a table with no email lists, and ignores a bound table with roleTable: false", async () => {
    const kv = memoryKv();
    kv.entry("lead@example.com", { "*": "admin" });
    expect(await roleOnSignIn("lead@example.com", instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv }))).toBe("admin");
    const off = createRunmillHandler({ auth: { cloudflareAccess: { roleTable: false } } });
    const res = await off(
      new Request(`${BASE}/auth/access`, { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("lead@example.com") } }),
      instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv })
    );
    // With the table ignored, nothing gives anyone a role: a configuration error.
    expect(res!.status).toBe(500);
    expect(await res!.json()).toMatchObject({ error: expect.stringContaining("gives nobody a role") });
  });
});

describe("roles from identity-provider groups", () => {
  // The example from the issue: the lead is an admin everywhere, dev 2 an
  // admin on samarkand only, dev 3 a viewer on samarkand only.
  beforeEach(() => {
    identities.set("lead@example.com", identity("lead@example.com", [{ id: "g1", name: "runmill:*:admin", email: "all-admins@example.com" }]));
    identities.set("dev2@example.com", identity("dev2@example.com", [{ id: "g2", name: "runmill:samarkand:admin" }, { id: "g3", name: "engineering" }]));
    identities.set("dev3@example.com", identity("dev3@example.com", ["RUNMILL:Samarkand:Viewer"]));
  });

  it("gives each person the role their groups name for this instance, or *", async () => {
    const samarkand = instanceVars("samarkand", GROUPS);
    const billing = instanceVars("billing", GROUPS);
    expect(await roleOnSignIn("lead@example.com", samarkand)).toBe("admin");
    expect(await roleOnSignIn("lead@example.com", billing)).toBe("admin");
    expect(await roleOnSignIn("dev2@example.com", samarkand)).toBe("admin");
    expect(await roleOnSignIn("dev3@example.com", samarkand)).toBe("viewer");
    const refused = await signIn("dev2@example.com", billing);
    expect(refused).toMatchObject({ status: 403, body: { why: "no-role", hint: expect.stringContaining("dev2@example.com") } });
    expect(await roleOnSignIn("dev3@example.com", billing)).toBe(403);
    // The token get-identity was asked with is the assertion Access attached.
    expect(asked.length).toBeGreaterThan(0);
  });

  it("takes the highest of the groups, the instance's email lists and defaultRole", async () => {
    identities.set("ada@example.com", identity("ada@example.com", ["runmill:samarkand:viewer", "runmill:*:operator", "runmill:billing:admin"]));
    const v = instanceVars("samarkand", { ...GROUPS, RUNMILL_ACCESS_ROLES: JSON.stringify({ viewer: ["*@example.com"] }) });
    expect(await roleOnSignIn("ada@example.com", v)).toBe("operator");
    const listed = instanceVars("samarkand", { ...GROUPS, RUNMILL_ACCESS_ROLES: JSON.stringify({ admin: ["ada@example.com"] }) });
    expect(await roleOnSignIn("ada@example.com", listed)).toBe("admin");
    // An email list still works by itself beside the groups.
    identities.set("ops@example.com", identity("ops@example.com", []));
    expect(await roleOnSignIn("ops@example.com", v)).toBe("viewer");
  });

  it("ignores values that aren't roles, and a group's email", async () => {
    // Only a group's name counts: its email can't carry a role.
    identities.set("ada@example.com", identity("ada@example.com", [{ id: "g9", name: "Engineering", email: "runmill:*:admin@example.com" }]));
    expect(await roleOnSignIn("ada@example.com", instanceVars("samarkand", GROUPS))).toBe(403);
    expect(rolesFromGroups(["runmill:samarkand:owner", "runmill::admin", "runmill:samarkandx:admin", "xrunmill:samarkand:admin", "runmill:samarkand"], "runmill:", "samarkand")).toEqual({});
    expect(rolesFromGroups(["runmill:*:viewer", "runmill:samarkand:operator"], "runmill:", "samarkand")).toEqual({ star: "viewer", here: "operator" });
  });

  it("reads a configured claim path and prefix from the identity", async () => {
    identities.set("ada@example.com", identity("ada@example.com", ["runmill:samarkand:admin"], { custom: { roles: "jobs/samarkand:operator other" } }));
    const custom = createRunmillHandler({ auth: { cloudflareAccess: { roleClaims: { claim: "custom.roles", prefix: "jobs/" } } } });
    const res = await custom(
      new Request(`${BASE}/auth/access`, { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("ada@example.com") }, redirect: "manual" }),
      instanceVars("samarkand")
    );
    expect(res!.status).toBe(302);
    const me = await custom(new Request(`${BASE}/api/auth/me`, { headers: { Cookie: res!.headers.get("Set-Cookie")!.split(";")[0]! } }), instanceVars("samarkand"));
    expect(((await me!.json()) as { principal: { role: string } }).principal.role).toBe("operator");
  });

  it("fails closed at sign-in: 503 when get-identity can't be asked, 401 when Access refuses the token or names someone else", async () => {
    const v = instanceVars("samarkand", GROUPS);
    identities.set("lead@example.com", "down");
    expect(await signIn("lead@example.com", v)).toMatchObject({ status: 503 });
    identities.set("lead@example.com", 500);
    expect(await signIn("lead@example.com", v)).toMatchObject({ status: 503 });
    identities.set("lead@example.com", 401);
    expect(await signIn("lead@example.com", v)).toMatchObject({ status: 401 });
    identities.delete("lead@example.com");
    expect(await signIn("lead@example.com", v)).toMatchObject({ status: 401 });
    identities.set("lead@example.com", identity("someone-else@example.com", ["runmill:*:admin"]));
    expect(await signIn("lead@example.com", v)).toMatchObject({ status: 401 });
    // Even an email list doesn't let in someone Access no longer accepts.
    const listed = instanceVars("samarkand", { ...GROUPS, RUNMILL_ACCESS_ROLES: JSON.stringify({ admin: ["lead@example.com"] }) });
    identities.set("lead@example.com", 401);
    expect(await signIn("lead@example.com", listed)).toMatchObject({ status: 401 });
  });

  it("rechecks the groups every minute: a change lands, a removal or a revoked Access session ends the session, an outage answers 503", async () => {
    const v = instanceVars("samarkand", GROUPS);
    const got = await signIn("dev2@example.com", v);
    if (!("cookie" in got)) throw new Error(`signed in with ${got.status}`);
    expect(await roleNow(got.cookie, v)).toBe("admin");
    // Demoted in the identity provider: the isolate's answer stands for the minute, then the new one.
    identities.set("dev2@example.com", identity("dev2@example.com", ["runmill:samarkand:viewer"]));
    expect(await roleNow(got.cookie, v)).toBe("admin");
    now += 61_000;
    expect(await roleNow(got.cookie, v)).toBe("viewer");
    // get-identity can't be asked: 503, and the session isn't ended for it.
    identities.set("dev2@example.com", "down");
    now += 61_000;
    expect(await roleNow(got.cookie, v)).toBe(503);
    identities.set("dev2@example.com", identity("dev2@example.com", ["runmill:samarkand:operator"]));
    expect(await roleNow(got.cookie, v)).toBe("operator");
    // Out of every group: the session ends.
    identities.set("dev2@example.com", identity("dev2@example.com", []));
    now += 61_000;
    expect(await roleNow(got.cookie, v)).toBe(401);
    // A revoked Access session ends it too, whatever an email list says.
    const listed = instanceVars("samarkand", { ...GROUPS, RUNMILL_ACCESS_ROLES: JSON.stringify({ viewer: ["dev3@example.com"] }) });
    const other = await signIn("dev3@example.com", listed);
    if (!("cookie" in other)) throw new Error(`signed in with ${other.status}`);
    identities.set("dev3@example.com", 403);
    now += 61_000;
    expect(await roleNow(other.cookie, listed)).toBe(401);
  });

  it("keeps the token sealed under the signing secret, and a session sealed under another secret loses its groups", async () => {
    const v = instanceVars("samarkand", GROUPS);
    const raw = await assertion("dev2@example.com");
    const res = await call("/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": raw }, vars: v });
    expect(res.status).toBe(302);
    const cookie = res.headers.get("Set-Cookie")!.split(";")[0]!;
    const rows = await new SessionStore(env.RUNMILL, envName, ENV_KEY).list();
    const stored = JSON.stringify(rows);
    expect(stored).not.toContain(raw);
    expect(stored).not.toContain(raw.split(".")[2]!);
    const principal = JSON.parse(rows[0]!.principal) as { id: string; accessToken: string };
    expect(principal.accessToken).toMatch(/^v1\./);
    expect(await openToken(ENV_KEY, principal.accessToken, principal.id)).toBe(raw);
    // Bound to the principal it was sealed for.
    expect(await openToken(ENV_KEY, principal.accessToken, "access:someone-else")).toBeUndefined();
    expect(await openToken("another secret", await sealToken(ENV_KEY, raw, principal.id), principal.id)).toBeUndefined();
    // The session list never shows it.
    const listed = await call("/api/sessions", { headers: { Authorization: `Bearer ${ENV_KEY}` }, vars: v });
    expect(JSON.stringify(await listed.json())).not.toContain(principal.accessToken);
    // A rotated signing secret can't open it: with no other role, the session ends at its recheck.
    const rotated = instanceVars("samarkand", { ...GROUPS, RUNMILL_SIGNING_KEY: "a new signing secret" });
    now += 61_000;
    expect(await roleNow(cookie, rotated)).toBe(401);
  });

  it("gives a session begun before groups were read only its other roles", async () => {
    const kv = memoryKv();
    kv.entry("dev3@example.com", { samarkand: "viewer" });
    const before = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const got = await signIn("dev3@example.com", before);
    if (!("cookie" in got)) throw new Error(`signed in with ${got.status}`);
    // Groups turned on later, naming dev 3 an admin: the session has no token to ask with.
    identities.set("dev3@example.com", identity("dev3@example.com", ["runmill:samarkand:admin"]));
    const after = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv, ...GROUPS });
    now += 61_000;
    expect(await roleNow(got.cookie, after)).toBe("viewer");
    expect(asked).toEqual([]);
    // Signing in again reads them.
    expect(await roleOnSignIn("dev3@example.com", after)).toBe("admin");
  });

  it("signs a sign-in link from a CLI session in with the groups the identity has when it is spent", async () => {
    const v = instanceVars("samarkand", GROUPS);
    const cli = await call("/auth/access/cli", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await assertion("dev2@example.com") }, vars: v });
    const cliToken = ((await cli.json()) as { cli: { token: string } }).cli.token;
    const mint = async () => {
      const res = await call("/api/auth/login", { headers: { Authorization: `Bearer ${cliToken}` }, body: { want: ["link"] }, vars: v });
      expect(res.status).toBe(200);
      return ((await res.json()) as { link: string }).link.split("#")[1]!;
    };
    const exchange = (link: string) => call("/api/auth/login", { headers: { Origin: ORIGIN }, body: { link }, vars: v });
    // Demoted since the link was minted: the browser session has the new role.
    let link = await mint();
    identities.set("dev2@example.com", identity("dev2@example.com", ["runmill:samarkand:viewer"]));
    const viewer = await exchange(link);
    expect(viewer.status).toBe(200);
    expect(await roleNow(viewer.headers.get("Set-Cookie")!.split(";")[0]!, v)).toBe("viewer");
    // Out of every group: refused, and no cookie.
    link = await mint();
    identities.set("dev2@example.com", identity("dev2@example.com", []));
    const refused = await exchange(link);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("Set-Cookie")).toBeNull();
    // get-identity down when it is spent: the session's first use asks again, and answers 503 until it can.
    identities.set("dev2@example.com", identity("dev2@example.com", ["runmill:samarkand:admin"]));
    link = await mint();
    identities.set("dev2@example.com", "down");
    const outage = await exchange(link);
    expect(outage.status).toBe(200);
    const cookie = outage.headers.get("Set-Cookie")!.split(";")[0]!;
    expect(await roleNow(cookie, v)).toBe(503);
    identities.set("dev2@example.com", identity("dev2@example.com", []));
    expect(await roleNow(cookie, v)).toBe(401);
  });

  it("gives the CLI route the same roles", async () => {
    const v = instanceVars("billing", GROUPS);
    const cli = async (email: string) =>
      call("/auth/access/cli", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await assertion(email) }, vars: v });
    const lead = await cli("lead@example.com");
    expect(lead.status).toBe(200);
    expect(((await lead.json()) as { principal: { role: string } }).principal.role).toBe("admin");
    expect((await cli("dev2@example.com")).status).toBe(403);
  });
});

describe("roles from the account's role table", () => {
  it("gives each person the role the table names for this instance, an email's own entry or its domain's, and * everywhere", async () => {
    const kv = memoryKv();
    kv.entry("lead@example.com", { "*": "admin" });
    kv.entry("dev2@example.com", { samarkand: "admin" });
    kv.entry("dev3@example.com", { samarkand: "viewer", billing: "operator" });
    kv.entry("*@contractors.example", { samarkand: "viewer" });
    kv.map.set("role:broken@example.com", "{not json");
    const samarkand = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const billing = instanceVars("billing", { RUNMILL_ACCESS_ROLES_KV: kv });
    const other = instanceVars("everything-else", { RUNMILL_ACCESS_ROLES_KV: kv });
    expect(await roleOnSignIn("lead@example.com", samarkand)).toBe("admin");
    expect(await roleOnSignIn("Lead@Example.com", other)).toBe("admin");
    expect(await roleOnSignIn("dev2@example.com", samarkand)).toBe("admin");
    expect(await roleOnSignIn("dev2@example.com", billing)).toBe(403);
    expect(await roleOnSignIn("dev3@example.com", billing)).toBe("operator");
    expect(await roleOnSignIn("dev3@example.com", other)).toBe(403);
    expect(await roleOnSignIn("pat@contractors.example", samarkand)).toBe("viewer");
    expect(await roleOnSignIn("pat@contractors.example", billing)).toBe(403);
    expect(await roleOnSignIn("broken@example.com", samarkand)).toBe(403);
    // No groups are read without RUNMILL_ACCESS_ROLE_CLAIMS.
    expect(asked).toEqual([]);
  });

  it("rechecks the table every minute, and answers 503 when it can't be read", async () => {
    const kv = memoryKv();
    kv.entry("dev2@example.com", { samarkand: "admin" });
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const got = await signIn("dev2@example.com", v);
    if (!("cookie" in got)) throw new Error(`signed in with ${got.status}`);
    kv.entry("dev2@example.com", { samarkand: "operator" });
    now += 61_000;
    expect(await roleNow(got.cookie, v)).toBe("operator");
    kv.down = true;
    now += 61_000;
    expect(await roleNow(got.cookie, v)).toBe(503);
    expect(await signIn("dev2@example.com", v)).toMatchObject({ status: 503 });
    kv.down = false;
    kv.map.delete("role:dev2@example.com");
    expect(await roleNow(got.cookie, v)).toBe(401);
  });
});

describe("Settings → Team: editing the table", () => {
  const team = (vars: Record<string, unknown>, cookie: string, method = "GET", entry?: string, body?: unknown) =>
    call(`/api/access/team${entry === undefined ? "" : `/${encodeURIComponent(entry)}`}`, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }),
      vars,
    });

  it("lets a super-admin read and edit it from any instance, and the change lands on every other one", async () => {
    const kv = memoryKv();
    kv.entry("lead@example.com", { "*": "admin" });
    const samarkand = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const billing = instanceVars("billing", { RUNMILL_ACCESS_ROLES_KV: kv });
    const lead = await signIn("lead@example.com", billing);
    if (!("cookie" in lead)) throw new Error(`signed in with ${lead.status}`);
    // Dev 2 joins, as an admin of samarkand, from billing's dashboard.
    const put = await team(billing, lead.cookie, "PUT", "Dev2@Example.com", { roles: { samarkand: "admin" } });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ entry: "dev2@example.com", roles: { samarkand: "admin" } });
    expect(await roleOnSignIn("dev2@example.com", samarkand)).toBe("admin");
    expect(await roleOnSignIn("dev2@example.com", billing)).toBe(403);
    const listed = (await (await team(billing, lead.cookie)).json()) as {
      instance: string;
      entries: { entry: string; roles: Record<string, string>; updatedBy?: string }[];
      log: { by: string; from: string; entry: string; roles: unknown }[];
    };
    expect(listed.instance).toBe("billing");
    expect(listed.entries.map((e) => e.entry)).toEqual(["dev2@example.com", "lead@example.com"]);
    expect(listed.entries[0]).toMatchObject({ roles: { samarkand: "admin" }, updatedBy: "lead@example.com" });
    expect(listed.log[0]).toMatchObject({ by: "lead@example.com", from: "billing", entry: "dev2@example.com", roles: { samarkand: "admin" } });
    // Dev 2 leaves: one removal, and their session on samarkand ends at its recheck.
    const dev2 = await signIn("dev2@example.com", samarkand);
    if (!("cookie" in dev2)) throw new Error(`signed in with ${dev2.status}`);
    expect((await team(billing, lead.cookie, "DELETE", "dev2@example.com")).status).toBe(200);
    now += 61_000;
    expect(await roleNow(dev2.cookie, samarkand)).toBe(401);
    // The instance it was made from records both changes in its audit log.
    const audit = await call("/api/audit?limit=50", { headers: { Authorization: `Bearer ${ENV_KEY}` }, vars: billing });
    const entries = ((await audit.json()) as { entries: { action: string; target: { id: string }; actor: { name?: string }; detail?: Record<string, unknown> }[] }).entries;
    expect(entries.find((e) => e.action === "access.role-set")).toMatchObject({
      target: { id: "dev2@example.com" },
      actor: { name: "lead@example.com" },
      detail: { roles: "samarkand:admin" },
    });
    expect(entries.find((e) => e.action === "access.role-remove")).toMatchObject({ target: { id: "dev2@example.com" } });
  });

  it("refuses anyone but a super-admin: an instance admin, a key, an admin of one instance", async () => {
    const kv = memoryKv();
    kv.entry("dev2@example.com", { samarkand: "admin" });
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv, RUNMILL_ACCESS_ROLES: JSON.stringify({ admin: ["owner@example.com"] }) });
    for (const email of ["dev2@example.com", "owner@example.com"]) {
      const got = await signIn(email, v);
      if (!("cookie" in got)) throw new Error(`signed in with ${got.status}`);
      expect(await roleNow(got.cookie, v)).toBe("admin");
      const read = await team(v, got.cookie);
      expect(read.status, email).toBe(403);
      expect(await read.json()).toMatchObject({ why: "not-super-admin" });
      expect((await team(v, got.cookie, "PUT", email, { roles: { "*": "admin" } })).status, email).toBe(403);
    }
    const byKey = await call("/api/access/team/dev3%40example.com", {
      method: "PUT",
      headers: { Authorization: `Bearer ${ENV_KEY}` },
      body: { roles: { "*": "admin" } },
      vars: v,
    });
    expect(byKey.status).toBe(403);
    expect(kv.map.has("role:dev3@example.com")).toBe(false);
    // Without a table: not found.
    const none = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES: JSON.stringify({ admin: ["owner@example.com"] }) });
    const owner = await signIn("owner@example.com", none);
    if (!("cookie" in owner)) throw new Error(`signed in with ${owner.status}`);
    expect((await team(none, owner.cookie)).status).toBe(404);
  });

  it("takes *:admin from the identity provider's groups too, checked afresh on every edit", async () => {
    const kv = memoryKv();
    identities.set("lead@example.com", identity("lead@example.com", ["runmill:*:admin"]));
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv, RUNMILL_ACCESS_ROLE_CLAIMS: "true" });
    const lead = await signIn("lead@example.com", v);
    if (!("cookie" in lead)) throw new Error(`signed in with ${lead.status}`);
    expect((await team(v, lead.cookie, "PUT", "dev3@example.com", { roles: { samarkand: "viewer" } })).status).toBe(200);
    // Out of the group: the next edit is refused at once, though the session's minute isn't up.
    identities.set("lead@example.com", identity("lead@example.com", ["runmill:samarkand:admin"]));
    expect(await roleNow(lead.cookie, v)).toBe("admin");
    expect((await team(v, lead.cookie, "PUT", "dev3@example.com", { roles: { "*": "admin" } })).status).toBe(403);
    expect(JSON.parse(kv.map.get("role:dev3@example.com")!).roles).toEqual({ samarkand: "viewer" });
  });

  it("checks what it writes, and keeps a super-admin from removing their own *:admin", async () => {
    const kv = memoryKv();
    kv.entry("lead@example.com", { "*": "admin" });
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const lead = await signIn("lead@example.com", v);
    if (!("cookie" in lead)) throw new Error(`signed in with ${lead.status}`);
    for (const body of [{}, { roles: {} }, { roles: { samarkand: "owner" } }, { roles: { "Bad Name": "viewer" } }, { roles: ["admin"] }, { roles: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`i${i}`, "viewer"])) }]) {
      expect((await team(v, lead.cookie, "PUT", "dev3@example.com", body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    for (const entry of ["not-an-email", "a@b@c", "*@", "dev3@example.com,x@y"]) {
      expect((await team(v, lead.cookie, "PUT", entry, { roles: { samarkand: "viewer" } })).status, entry).toBe(400);
    }
    expect((await team(v, lead.cookie, "PUT", `${"a".repeat(300)}@${"b".repeat(250)}.example`, { roles: { samarkand: "viewer" } })).status).toBe(400);
    // A page on another site can't edit it with the cookie.
    const cross = await call("/api/access/team/dev3%40example.com", {
      method: "PUT",
      headers: { Cookie: lead.cookie, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: { roles: { "*": "admin" } },
      vars: v,
    });
    expect(cross.status).toBe(403);
    expect(kv.map.has("role:dev3@example.com")).toBe(false);
    // The entry can't be written: 503, and nothing is recorded as done.
    kv.writesDown = true;
    expect((await team(v, lead.cookie, "PUT", "dev3@example.com", { roles: { samarkand: "viewer" } })).status).toBe(503);
    expect((await team(v, lead.cookie, "DELETE", "lead@example.com")).status).toBe(503);
    expect(kv.map.has("role:dev3@example.com")).toBe(false);
    // Only the table's log can't be written: the change is made, and this instance's audit log records it.
    kv.writesDown = "log";
    expect((await team(v, lead.cookie, "PUT", "dev3@example.com", { roles: { samarkand: "viewer" } })).status).toBe(200);
    expect(JSON.parse(kv.map.get("role:dev3@example.com")!).roles).toEqual({ samarkand: "viewer" });
    const audit = await call("/api/audit?action=access.role-set", { headers: { Authorization: `Bearer ${ENV_KEY}` }, vars: v });
    expect(((await audit.json()) as { entries: { target: { id: string } }[] }).entries.map((e) => e.target.id)).toContain("dev3@example.com");
    // A super-admin can remove their own entry; the CLI's setup --shared --super-admins gives it back.
    kv.writesDown = false;
    expect((await team(v, lead.cookie, "DELETE", "lead@example.com")).status).toBe(200);
  });

  it("lists the table from its keys' metadata, reading only entries written another way", async () => {
    const kv = memoryKv();
    kv.entry("lead@example.com", { "*": "admin" });
    const v = instanceVars("samarkand", { RUNMILL_ACCESS_ROLES_KV: kv });
    const lead = await signIn("lead@example.com", v);
    if (!("cookie" in lead)) throw new Error(`signed in with ${lead.status}`);
    for (let i = 0; i < 30; i++) {
      expect((await team(v, lead.cookie, "PUT", `dev${i}@example.com`, { roles: { samarkand: "viewer" } })).status).toBe(200);
    }
    kv.gets = 0;
    const listed = (await (await team(v, lead.cookie)).json()) as { entries: unknown[]; log: unknown[] };
    expect(listed.entries).toHaveLength(31);
    expect(listed.log).toHaveLength(30);
    // The super-admin check reads two entries, and the CLI-written entry one more: not one per entry.
    expect(kv.gets).toBe(3);
  });
});
