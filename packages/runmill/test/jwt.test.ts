/**
 * Signing in with a token from an identity provider (`jwt`, design §4.2) and
 * with Cloudflare Access (§4.3), through the handler.
 *
 * Every key set comes from a key server in this file, reached through the
 * fetch the remote key sets are given (`setJwksFetch`), with RS256, ES256 and
 * Ed25519 keys. Nothing here reaches a real identity provider or Cloudflare.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { authDOName } from "@runmill/engine";
import { createRunmillHandler } from "../src/handler";
import { safeReturn } from "../src/access";
import { accessLoginHref } from "../../dashboard/src/lib/sign-in";
import { claimAt, clearJwksCache, compileJwt, JwtConfigError, setJwksFetch, type JwtConfig } from "../src/jwt";
import { clearSessionCache, setSessionClock } from "../src/sessions";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const ENV_KEY = "rm_test_key";
const ORIGIN = "https://jobs.example.com";
const BASE = `${ORIGIN}/admin/runmill`;
const ISSUER = "https://idp.example.com/";
const JWKS = "https://idp.example.com/.well-known/jwks.json";
const AUD = "runmill-dashboard";
const TEAM = "acme";
const ACCESS_ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const ACCESS_CERTS = `${ACCESS_ISSUER}/cdn-cgi/access/certs`;
const ACCESS_AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";

// The key server

type Alg = "RS256" | "ES256" | "Ed25519";
interface Signer {
  alg: Alg;
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

async function signer(alg: Alg, kid: string): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, use: "sig" };
  return { alg, kid, privateKey, jwk };
}

/** What each key set URL serves, and every fetch made. */
const server = {
  sets: new Map<string, JWK[]>(),
  fetches: [] as string[],
  down: false,
};

let rsa: Signer;
let ec: Signer;
let ed: Signer;
let accessKey: Signer;

let now = 0;
let restoreClock: () => void;
let restoreFetch: () => void;
let prefix = "";
let envName = "";

beforeEach(async () => {
  rsa ??= await signer("RS256", "rsa-1");
  ec ??= await signer("ES256", "ec-1");
  ed ??= await signer("Ed25519", "ed-1");
  accessKey ??= await signer("RS256", "access-1");
  server.sets = new Map([
    [JWKS, [rsa.jwk, ec.jwk, ed.jwk]],
    [ACCESS_CERTS, [accessKey.jwk]],
  ]);
  server.fetches = [];
  server.down = false;
  restoreFetch = setJwksFetch(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    server.fetches.push(url);
    if (server.down) throw new TypeError("network connection lost");
    const keys = server.sets.get(url);
    if (keys === undefined) return new Response("not found", { status: 404 });
    return Response.json({ keys });
  });
  // A whole second, so an assertion's exp (in seconds) and the session clock agree.
  now = Math.floor(Date.now() / 1000) * 1000;
  restoreClock = setSessionClock(() => now);
  clearSessionCache();
  clearJwksCache();
  prefix = `jwt${crypto.randomUUID().slice(0, 8)}-`;
  envName = `jwt${crypto.randomUUID().slice(0, 8)}`;
});
afterEach(() => {
  restoreClock();
  restoreFetch();
  vi.restoreAllMocks();
});

const sec = () => Math.floor(now / 1000);

/** A token signed by `s`, with sensible claims that `claims` overrides; `undefined` removes one. */
async function token(s: Signer, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
  const base: Record<string, unknown> = {
    iss: ISSUER,
    aud: AUD,
    sub: "user-1",
    email: "ada@example.com",
    roles: ["runmill-operator"],
    iat: sec(),
    exp: sec() + 600,
  };
  const merged = { ...base, ...claims };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  return new SignJWT(merged as JWTPayload).setProtectedHeader({ alg: s.alg, kid: s.kid, ...header }).sign(s.privateKey);
}

/** An Access assertion for `email`, signed with the team's key. */
const assertion = (email: string, claims: Record<string, unknown> = {}) =>
  token(accessKey, {
    iss: ACCESS_ISSUER,
    aud: [ACCESS_AUD],
    sub: `sub-${email.toLowerCase()}`,
    email,
    roles: undefined,
    type: "app",
    ...claims,
  });

const b64 = (value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const BASE_JWT: JwtConfig = {
  issuer: ISSUER,
  audience: AUD,
  jwksUrl: JWKS,
  roleClaim: "roles",
  roles: { admin: ["runmill-admin"], operator: ["runmill-operator"], viewer: ["runmill-viewer"] },
};

const vars = (over: Record<string, unknown> = {}) => ({
  RUNMILL: env.RUNMILL,
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: ENV_KEY,
  ...over,
});

const accessVars = (roles: Record<string, string[]> = { admin: ["owner@example.com"], viewer: ["*@example.com"] }) => ({
  RUNMILL_ACCESS_TEAM_DOMAIN: TEAM,
  RUNMILL_ACCESS_AUD: ACCESS_AUD,
  RUNMILL_ACCESS_ROLES: JSON.stringify(roles),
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
  principal?: { id: string; name?: string; role: string; source: string; via?: string; login?: string };
  session?: { id: string; kind: string; expiresAt: number };
}
const me = async (h: Handler, opts: CallOpts = {}) => {
  const res = await call(h, "/api/auth/me", opts);
  return { status: res.status, body: (await res.json()) as Me & { error?: string; hint?: string } };
};

describe("loading a jwt configuration", () => {
  const refused = (config: Partial<JwtConfig> & Record<string, unknown>, message: RegExp) => {
    expect(() => compileJwt({ ...BASE_JWT, ...config } as JwtConfig)).toThrow(JwtConfigError);
    expect(() => compileJwt({ ...BASE_JWT, ...config } as JwtConfig)).toThrow(message);
    // The handler refuses it when it is built, not on a request.
    expect(() => createRunmillHandler({ auth: { jwt: { ...BASE_JWT, ...config } as JwtConfig } })).toThrow(message);
  };

  it("refuses audience: null without requiredClaims, and takes it with them", () => {
    refused({ audience: null }, /requiredClaims/);
    refused({ audience: null, requiredClaims: {} }, /requiredClaims/);
    expect(compileJwt({ ...BASE_JWT, audience: null, requiredClaims: { azp: "https://app.example.com" } })[0]!.audience).toBeNull();
    refused({ audience: undefined as never }, /audience is required/);
  });

  it("refuses none and every HMAC algorithm, and a key set that isn't https", () => {
    refused({ algorithms: ["none" as never] }, /only asymmetric/);
    refused({ algorithms: ["HS256" as never] }, /HS\*/);
    refused({ jwksUrl: "http://idp.example.com/jwks.json" }, /https/);
    refused({ jwksUrl: "https://user:pw@idp.example.com/jwks.json" }, /user name/);
  });

  it("refuses a mapping that gives nobody a role, and half of one", () => {
    refused({ roleClaim: undefined, roles: undefined }, /maps nobody/);
    refused({ roleClaim: undefined }, /roles needs roleClaim/);
    refused({ roles: undefined }, /roleClaim needs roles/);
    refused({ role: () => "admin" }, /one or the other/);
    refused({ roles: { root: ["x"] } as never }, /not a role/);
  });

  it("refuses a bare token in Authorization, a tolerance past five minutes, and an issuer read twice from one place", () => {
    refused({ from: { header: "Authorization", scheme: null } }, /Bearer scheme/);
    refused({ clockTolerance: "10m" }, /clockTolerance/);
    expect(() => compileJwt([BASE_JWT, BASE_JWT])).toThrow(/two configurations/);
    expect(compileJwt([BASE_JWT, { ...BASE_JWT, from: { cookie: "idp_session" } }])).toHaveLength(2);
  });

  it("refuses two configurations that read one header with different schemes, and an empty required claim", () => {
    const header = (issuer: string, scheme: "Bearer" | null): JwtConfig => ({ ...BASE_JWT, issuer, from: { header: "X-Token", scheme } });
    expect(() => compileJwt([header("https://a.example/", "Bearer"), header("https://b.example/", null)])).toThrow(/different schemes/);
    expect(compileJwt([header("https://a.example/", null), header("https://b.example/", null)])).toHaveLength(2);
    refused({ requiredClaims: { azp: "" } }, /requiredClaims\.azp/);
    refused({ requiredClaims: { azp: ["https://app.example.com", ""] } }, /requiredClaims\.azp/);
  });
});

describe("a bearer token from an identity provider", () => {
  const h = createRunmillHandler({ auth: { jwt: BASE_JWT } });

  it("signs in with RS256, ES256 and Ed25519 keys from the key set, as an explicit credential", async () => {
    for (const s of [rsa, ec, ed]) {
      const { status, body } = await me(h, { headers: bearer(await token(s)) });
      expect(status, s.alg).toBe(200);
      expect(body.principal).toEqual({
        id: `jwt:${ISSUER}#user-1`,
        name: "ada@example.com",
        role: "operator",
        source: "jwt",
        via: "header",
      });
    }
    // One fetch for the key set, kept for the rest.
    expect(server.fetches).toEqual([JWKS]);
    // An explicit credential: it may mint a public token.
    const minted = await call(h, "/api/tokens", { headers: bearer(await token(rsa)), body: { scope: "tag:t" } });
    expect(minted.status).toBe(200);
  });

  it("refuses alg: none, and HS256 signed with the public key", async () => {
    const claims = { iss: ISSUER, aud: AUD, sub: "user-1", roles: ["runmill-admin"], iat: sec(), exp: sec() + 600 };
    const unsigned = `${b64(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64(JSON.stringify(claims))}.`;
    expect((await me(h, { headers: bearer(unsigned) })).status).toBe(401);
    // The public key, as text, used as an HMAC secret.
    const secret = new TextEncoder().encode(JSON.stringify(rsa.jwk));
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: rsa.kid }).sign(secret);
    expect((await me(h, { headers: bearer(hs) })).status).toBe(401);
  });

  it("ignores jku, x5u and jwk headers: keys come only from jwksUrl", async () => {
    const attacker = await signer("RS256", "rsa-1");
    const forged = await token(
      attacker,
      { roles: ["runmill-admin"] },
      { jku: "https://attacker.example/jwks.json", x5u: "https://attacker.example/cert.pem", jwk: attacker.jwk }
    );
    expect((await me(h, { headers: bearer(forged) })).status).toBe(401);
    // A real token with the same headers verifies with the configured keys alone.
    const real = await token(rsa, {}, { jku: "https://attacker.example/jwks.json", x5u: "https://attacker.example/c.pem" });
    expect((await me(h, { headers: bearer(real) })).status).toBe(200);
    expect(server.fetches.every((u) => u === JWKS)).toBe(true);
  });

  it("refuses a wrong audience and a wrong issuer", async () => {
    expect((await me(h, { headers: bearer(await token(rsa, { aud: "someone-else" })) })).status).toBe(401);
    // An issuer no method names is no jwt of Runmill's: with no authorize, nothing accepts it.
    expect((await me(h, { headers: bearer(await token(rsa, { iss: "https://other.example.com/" })) })).status).toBe(401);
    // The configured issuer's name on a token signed by someone else.
    const other = await signer("ES256", "ec-1");
    expect((await me(h, { headers: bearer(await token(other)) })).status).toBe(401);
  });

  it("refuses a token without exp, and one issued in the future", async () => {
    expect((await me(h, { headers: bearer(await token(rsa, { exp: undefined })) })).status).toBe(401);
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() + 120 })) })).status).toBe(401);
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() + 30 })) })).status).toBe(200);
  });

  it("allows the clock tolerance at both edges, and no more", async () => {
    // exp
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() - 600, exp: sec() - 59 })) })).status).toBe(200);
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() - 600, exp: sec() - 61 })) })).status).toBe(401);
    // nbf
    expect((await me(h, { headers: bearer(await token(rsa, { nbf: sec() + 59 })) })).status).toBe(200);
    expect((await me(h, { headers: bearer(await token(rsa, { nbf: sec() + 61 })) })).status).toBe(401);
    // iat
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() + 59 })) })).status).toBe(200);
    expect((await me(h, { headers: bearer(await token(rsa, { iat: sec() + 61 })) })).status).toBe(401);
    // A configured tolerance replaces the default.
    const strict = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, clockTolerance: "0s" } } });
    expect((await me(strict, { headers: bearer(await token(rsa, { iat: sec() - 600, exp: sec() - 1 })) })).status).toBe(401);
  });

  it("refetches the key set once for an unknown kid, then waits out the cooldown", async () => {
    let wall = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    const rotated = await signer("RS256", "rsa-2");
    expect((await me(h, { headers: bearer(await token(rsa)) })).status).toBe(200);
    expect(server.fetches).toHaveLength(1);
    // The issuer rotates. Past the 30-second cooldown, a token with the new
    // kid refetches once and verifies.
    server.sets.set(JWKS, [rsa.jwk, rotated.jwk]);
    wall += 31_000;
    expect((await me(h, { headers: bearer(await token(rotated)) })).status).toBe(200);
    expect(server.fetches).toHaveLength(2);
    // A made-up kid within the cooldown fetches nothing, and fails.
    const madeUp = await signer("RS256", "rsa-made-up");
    wall += 1_000;
    for (let i = 0; i < 5; i++) expect((await me(h, { headers: bearer(await token(madeUp)) })).status).toBe(401);
    expect(server.fetches).toHaveLength(2);
    // After it, one more fetch, and still no such key.
    wall += 31_000;
    expect((await me(h, { headers: bearer(await token(madeUp)) })).status).toBe(401);
    expect(server.fetches).toHaveLength(3);
  });

  it("answers 503 when the keys can't be fetched, and never falls through to another credential", async () => {
    server.down = true;
    const res = await call(h, "/api/auth/me", { headers: bearer(await token(rsa)) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "could not fetch the keys to verify this token; try again shortly" });
    // A key set that answers something else is no keys either.
    server.down = false;
    server.sets.delete(JWKS);
    clearJwksCache();
    expect((await me(h, { headers: bearer(await token(rsa)) })).status).toBe(503);
    // With a cookie-held token too: it ends resolution there.
    const cookie = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, from: { cookie: "idp_session" } } } });
    expect((await me(cookie, { headers: { Cookie: `idp_session=${await token(rsa)}` } })).status).toBe(503);
  });

  it("answers 403 naming who signed in when the token maps to no role, and uses defaultRole", async () => {
    const res = await me(h, { headers: bearer(await token(rsa, { roles: ["something-else"] })) });
    expect(res.status).toBe(403);
    expect(res.body.hint).toBe("signed in as ada@example.com, who has no Runmill role");
    const withDefault = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, defaultRole: "viewer" } } });
    expect((await me(withDefault, { headers: bearer(await token(rsa, { roles: [] })) })).body.principal?.role).toBe("viewer");
  });

  it("answers 500 for a role() that returns undefined, and takes null as no role", async () => {
    const { roleClaim: _c, roles: _r, ...rest } = BASE_JWT;
    const missing = createRunmillHandler({ auth: { jwt: { ...rest, role: () => undefined as never, defaultRole: "viewer" } } });
    const res = await me(missing, { headers: bearer(await token(rsa)) });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("auth.jwt role() failed; see the Worker's logs");
    const none = createRunmillHandler({ auth: { jwt: { ...rest, role: () => null } } });
    expect((await me(none, { headers: bearer(await token(rsa)) })).status).toBe(403);
    const fallback = createRunmillHandler({ auth: { jwt: { ...rest, role: () => null, defaultRole: "viewer" } } });
    expect((await me(fallback, { headers: bearer(await token(rsa)) })).body.principal?.role).toBe("viewer");
  });
});

describe("role claims", () => {
  it("reads a claim whose name has dots before a dot path, and a path step by step", async () => {
    const namespaced = createRunmillHandler({
      auth: { jwt: { ...BASE_JWT, roleClaim: "https://example.com/roles", roles: { admin: ["boss"] } } },
    });
    const t = await token(rsa, { "https://example.com/roles": ["boss"] });
    expect((await me(namespaced, { headers: bearer(t) })).body.principal?.role).toBe("admin");

    const path = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, roleClaim: "realm_access.roles", roles: { admin: ["boss"] } } } });
    expect((await me(path, { headers: bearer(await token(rsa, { realm_access: { roles: "staff boss" } })) })).body.principal?.role).toBe(
      "admin"
    );
  });

  it("never matches __proto__, constructor or anything else the token didn't carry", async () => {
    expect(claimAt({ roles: ["x"] }, "roles.constructor")).toBeUndefined();
    expect(claimAt({ roles: ["x"] }, "constructor.name")).toBeUndefined();
    expect(claimAt({}, "__proto__")).toBeUndefined();
    expect(claimAt({ a: {} }, "a.__proto__.toString")).toBeUndefined();
    for (const roleClaim of ["constructor.name", "roles.constructor.name", "__proto__.constructor.name"]) {
      const h = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, roleClaim, roles: { admin: ["Object", "Array", "Function"] } } } });
      const res = await me(h, { headers: bearer(await token(rsa)) });
      expect(res.status, roleClaim).toBe(403);
    }
  });

  it("takes the highest role a token's values match", async () => {
    const h = createRunmillHandler({ auth: { jwt: BASE_JWT } });
    const t = await token(rsa, { roles: ["runmill-viewer", "runmill-admin", "runmill-operator"] });
    expect((await me(h, { headers: bearer(t) })).body.principal?.role).toBe("admin");
  });
});

describe("ambient tokens", () => {
  it("treats a proxy-filled Authorization marked ambient like a cookie: the cross-site check applies, and it mints nothing", async () => {
    const h = createRunmillHandler({ auth: { jwt: { ...BASE_JWT, from: { header: "Authorization", ambient: true } } } });
    const t = await token(rsa, { roles: ["runmill-admin"] });
    expect((await me(h, { headers: bearer(t) })).body.principal?.via).toBe("cookie");
    const cancel = (headers: Record<string, string>) =>
      call(h, "/api/runs/run_nonexistent/cancel", { headers: { ...bearer(t), ...headers }, body: {} });
    const foreign = await cancel({ Origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: "cross-site request refused" });
    expect((await cancel({})).status).toBe(403);
    expect((await cancel({ "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await cancel({ Origin: ORIGIN })).status).not.toBe(403);
    // Public tokens are closed to an ambient principal.
    const minted = await call(h, "/api/tokens", { headers: { ...bearer(t), Origin: ORIGIN }, body: { scope: "tag:t" } });
    expect(minted.status).toBe(403);
    // Marked explicit (the default), the same request from anywhere is the caller's own.
    const explicit = createRunmillHandler({ auth: { jwt: BASE_JWT } });
    const ok = await call(explicit, "/api/runs/run_nonexistent/cancel", { headers: { ...bearer(t), Origin: "https://evil.example" }, body: {} });
    expect(ok.status).not.toBe(403);
  });

  it("reads a cookie or a proxy header after the session cookie, as ambient, and refuses a token for no issuer there", async () => {
    const h = createRunmillHandler({
      auth: {
        jwt: [
          { ...BASE_JWT, from: { cookie: "idp_session" } },
          { ...BASE_JWT, from: { header: "X-Forwarded-Access-Token" } },
        ],
      },
    });
    const t = await token(rsa);
    expect((await me(h, { headers: { Cookie: `other=1; idp_session=${t}` } })).body.principal).toMatchObject({ source: "jwt", via: "cookie" });
    expect((await me(h, { headers: { "X-Forwarded-Access-Token": t } })).body.principal).toMatchObject({ source: "jwt", via: "cookie" });
    const stranger = await token(rsa, { iss: "https://other.example.com/" });
    expect((await me(h, { headers: { Cookie: `idp_session=${stranger}` } })).status).toBe(401);
    expect((await me(h, { headers: { Cookie: "idp_session=not-a-token" } })).status).toBe(401);
    // A Bearer decides alone: a bad one beside a good cookie is refused.
    expect((await me(h, { headers: { Cookie: `idp_session=${t}`, Authorization: "Bearer rmk_nonsense" } })).status).toBe(401);
    // Two values under the cookie's name are refused, rather than one picked.
    const other = await token(rsa, { sub: "user-2", roles: ["runmill-admin"] });
    expect((await me(h, { headers: { Cookie: `idp_session=${t}; idp_session=${other}` } })).status).toBe(401);
    expect((await me(h, { headers: { Cookie: `idp_session=${other}; x=1; idp_session=${other}` } })).status).toBe(401);
  });

  it("ends keyless open mode, and lifts the production lock", async () => {
    const h = createRunmillHandler({ auth: { jwt: BASE_JWT } });
    const local = { RUNMILL: env.RUNMILL, RUNMILL_ENV: envName };
    const open = await h(new Request("http://localhost:8787/admin/runmill/api/tasks"), local);
    expect(open!.status).toBe(401);
    const prod = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production" };
    expect((await call(h, "/api/tasks", { vars: prod })).status).toBe(401);
    expect((await call(h, "/api/tasks", { vars: prod, headers: bearer(await token(rsa)) })).status).toBe(200);
    const methods = (await (await call(h, "/api/auth/methods", { vars: prod })).json()) as { methods: string[] };
    expect(methods.methods).toContain("jwt");
  });
});

// Cloudflare Access

/** The namespace with every object name prefixed, so each test has a production hub of its own. */
function isolatedNamespace(): DurableObjectNamespace {
  return new Proxy(env.RUNMILL, {
    get(target, prop) {
      if (prop === "idFromName") return (name: string) => target.idFromName(`${prefix}${name}`);
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "cross-site" };

/** The session cookie a response sets, as `name=value`, and its Max-Age. */
function setCookie(res: Response): { pair: string; maxAge: number } | undefined {
  const raw = res.headers.get("Set-Cookie");
  if (raw === null) return undefined;
  const pair = raw.split(";")[0]!;
  return { pair, maxAge: Number(/Max-Age=(\d+)/.exec(raw)?.[1]) };
}

describe("the Access login path", () => {
  const h = createRunmillHandler();

  const login = (assertionValue: string | undefined, opts: { query?: string; headers?: Record<string, string>; vars?: Record<string, unknown> } = {}) =>
    call(h, `/auth/access${opts.query ?? ""}`, {
      headers: { ...navigate, ...(assertionValue === undefined ? {} : { "Cf-Access-Jwt-Assertion": assertionValue }), ...opts.headers },
      vars: opts.vars ?? vars(accessVars()),
    });

  it("signs a browser in on a page load and redirects it to return, with a session that ends at the assertion's exp", async () => {
    const res = await login(await assertion("owner@example.com", { exp: sec() + 3600 }), { query: "?return=%2Fadmin%2Frunmill%2Fruns%3Fstatus%3Dfailed" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/admin/runmill/runs?status=failed");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const cookie = setCookie(res)!;
    expect(cookie.pair).toMatch(/^__Host-runmill-session-[0-9a-v]{8}=rms_/);
    expect(cookie.maxAge).toBe(3600);
    const signedIn = await me(h, { headers: { Cookie: cookie.pair }, vars: vars(accessVars()) });
    expect(signedIn.body.principal).toEqual({
      id: "access:sub-owner@example.com",
      name: "owner@example.com",
      role: "admin",
      source: "session",
      login: "access",
      apps: "*",
    });
    expect(signedIn.body.session?.expiresAt).toBe((sec() + 3600) * 1000);
    // An assertion that outlasts the browser lifetime is capped by it instead.
    const long = setCookie(await login(await assertion("owner@example.com", { exp: sec() + 7 * 86_400 })))!;
    expect(long.maxAge).toBe(24 * 3600);
  });

  it("refuses a fetch() or a frame, and takes a navigation or a client that sends no Fetch Metadata", async () => {
    const a = await assertion("owner@example.com");
    const fetches: Record<string, string>[] = [{ "Sec-Fetch-Mode": "cors" }, { "Sec-Fetch-Mode": "no-cors" }, { "Sec-Fetch-Dest": "iframe" }, { "Sec-Fetch-Dest": "empty" }];
    for (const headers of fetches) {
      const res = await call(h, "/auth/access", { headers: { "Cf-Access-Jwt-Assertion": a, ...headers }, vars: vars(accessVars()) });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    expect((await call(h, "/auth/access", { headers: { "Cf-Access-Jwt-Assertion": a }, vars: vars(accessVars()) })).status).toBe(302);
  });

  it("sends a return value that leaves the mount to the mount itself", async () => {
    const a = await assertion("owner@example.com");
    for (const value of ["//evil.example/x", "/\\evil.example", "/admin/runmill/../evil", "/admin/runmill/%2e%2e/evil", "https://evil.example/admin/runmill", "/admin/runmillevil", "evil", "/\t/evil.example"]) {
      const res = await login(a, { query: `?return=${encodeURIComponent(value)}` });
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
    const href = accessLoginHref(`${BASE}/auth/access`, { pathname: "/admin/runmill/runs/run_1", search: "?tab=trace" });
    const res = await h(
      new Request(href, { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") }, redirect: "manual" }),
      vars(accessVars())
    );
    expect(res!.headers.get("Location")).toBe("/admin/runmill/runs/run_1?tab=trace");
  });

  it("redirects a root mount's return only to a path on its own origin", async () => {
    const root = createRunmillHandler({ basePath: "/" });
    const a = await assertion("owner@example.com");
    for (const [value, location] of [
      ["/runs?status=failed", "/runs?status=failed"],
      ["/.//evil.example", "/"],
      ["/x/..//evil.example", "/"],
      ["/%2e//evil.example", "/"],
      ["/x/%2e%2e//evil.example", "/"],
      ["//evil.example", "/"],
    ]) {
      const res = await root(
        new Request(`${ORIGIN}/auth/access?return=${encodeURIComponent(value!)}`, {
          headers: { ...navigate, "Cf-Access-Jwt-Assertion": a },
          redirect: "manual",
        }),
        vars(accessVars())
      );
      expect(res!.status, value).toBe(302);
      expect(res!.headers.get("Location"), value).toBe(location);
    }
  });

  it("refuses a missing or invalid assertion, one for another application, and answers 503 without keys", async () => {
    expect((await login(undefined)).status).toBe(401);
    expect((await login(await assertion("owner@example.com", { aud: ["0".repeat(64)] }))).status).toBe(401);
    expect((await login(await assertion("owner@example.com", { iss: "https://other.cloudflareaccess.com" }))).status).toBe(401);
    // Signed by a key that isn't the team's.
    expect((await login(await token(rsa, { iss: ACCESS_ISSUER, aud: [ACCESS_AUD], email: "owner@example.com" }))).status).toBe(401);
    // An assertion anywhere else under the mount is ignored.
    const elsewhere = await call(h, "/api/tasks", { headers: { "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") }, vars: vars(accessVars()) });
    expect(elsewhere.status).toBe(401);
    // Keys held from an earlier fetch keep working through an outage; an
    // isolate that holds none answers 503.
    server.down = true;
    expect((await login(await assertion("owner@example.com"))).status).toBe(302);
    clearJwksCache();
    expect((await login(await assertion("owner@example.com"))).status).toBe(503);
  });

  it("maps emails in any case to roles, and answers 403 naming an email with none", async () => {
    const roles = { admin: ["Owner@Example.COM"], operator: ["*@Ops.Example.com"] };
    const v = vars(accessVars(roles));
    const roleOf = async (email: string) => {
      const res = await login(await assertion(email), { vars: v });
      if (res.status !== 302) return res.status;
      return (await me(h, { headers: { Cookie: setCookie(res)!.pair }, vars: v })).body.principal?.role;
    };
    expect(await roleOf("OWNER@example.com")).toBe("admin");
    expect(await roleOf("Someone@OPS.example.COM")).toBe("operator");
    expect(await roleOf("someone@sub.ops.example.com")).toBe(403);
    const res = await login(await assertion("stranger@else.example"), { vars: v });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ hint: "signed in as stranger@else.example, who has no Runmill role" });
  });

  it("rechecks a session's email against the current roles every minute", async () => {
    const res = await login(await assertion("ada@example.com"));
    const cookie = setCookie(res)!.pair;
    expect((await me(h, { headers: { Cookie: cookie }, vars: vars(accessVars()) })).body.principal?.role).toBe("viewer");
    const promoted = vars(accessVars({ operator: ["ada@example.com"] }));
    // Within the minute, the isolate's answer stands.
    expect((await me(h, { headers: { Cookie: cookie }, vars: promoted })).body.principal?.role).toBe("operator");
    // Removed from every role: the session ends.
    const removed = vars(accessVars({ admin: ["owner@example.com"] }));
    now += 61_000;
    expect((await me(h, { headers: { Cookie: cookie }, vars: removed })).status).toBe(401);
    // Access turned off ends Access sessions too.
    const res2 = await login(await assertion("ada@example.com"));
    expect((await me(h, { headers: { Cookie: setCookie(res2)!.pair }, vars: vars() })).status).toBe(401);
  });

  it("signs out of both: the session ends, and the answer names the team's logout", async () => {
    const cookie = setCookie(await login(await assertion("owner@example.com")))!.pair;
    const out = await call(h, "/api/auth/logout", { headers: { Cookie: cookie, Origin: ORIGIN }, body: {}, vars: vars(accessVars()) });
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ended: 1, accessLogout: `${ORIGIN}/cdn-cgi/access/logout` });
    expect((await me(h, { headers: { Cookie: cookie }, vars: vars(accessVars()) })).status).toBe(401);
  });

  it("lists Access on the sign-in screen, and keeps a misconfiguration to Access alone", async () => {
    const methods = (await (await call(h, "/api/auth/methods", { vars: vars(accessVars()) })).json()) as {
      methods: string[];
      access: Record<string, string>;
    };
    expect(methods.methods).toContain("access");
    expect(methods.access).toEqual({
      login: `${BASE}/auth/access`,
      cli: `${BASE}/auth/access/cli`,
      logout: `${ORIGIN}/cdn-cgi/access/logout`,
      team: TEAM,
    });
    const half = vars({ RUNMILL_ACCESS_TEAM_DOMAIN: TEAM });
    const res = await login(await assertion("owner@example.com"), { vars: half });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("RUNMILL_ACCESS_AUD") });
    // The env key still works.
    expect((await call(h, "/api/tasks", { headers: bearer(ENV_KEY), vars: half })).status).toBe(200);
    const listed = (await (await call(h, "/api/auth/methods", { vars: half })).json()) as { access: { error: string } };
    expect(listed.access.error).toContain("RUNMILL_ACCESS_AUD");
    // Roles alone are half a configuration too, not Access off.
    const rolesOnly = vars({ RUNMILL_ACCESS_ROLES: JSON.stringify({ admin: ["owner@example.com"] }) });
    expect((await login(await assertion("owner@example.com"), { vars: rolesOnly })).status).toBe(500);
    // Not configured at all: not found.
    expect((await login(await assertion("owner@example.com"), { vars: vars() })).status).toBe(404);
  });
});

describe("the Access CLI route", () => {
  const h = createRunmillHandler();
  const cli = async (headers: Record<string, string>, opts: { vars?: Record<string, unknown> } = {}) =>
    call(h, "/auth/access/cli", { method: "POST", headers, body: {}, vars: opts.vars ?? vars(accessVars()) });

  it("returns a CLI session that expires with the assertion", async () => {
    const a = await assertion("owner@example.com", { exp: sec() + 1800 });
    const res = await cli({ "Cf-Access-Jwt-Assertion": a, "cf-access-token": a });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cli: { token: string; expiresAt: number }; principal: Record<string, unknown> };
    expect(body.principal).toEqual({ id: "access:sub-owner@example.com", name: "owner@example.com", role: "admin", source: "cli-session", login: "access" });
    expect(body.cli.token).toMatch(/^rmc_/);
    expect(body.cli.expiresAt).toBe((sec() + 1800) * 1000);
    expect((await me(h, { headers: bearer(body.cli.token), vars: vars(accessVars()) })).body.principal).toMatchObject({
      source: "cli-session",
      login: "access",
      role: "admin",
    });
    // It mints a sign-in link, whose browser session ends with it too.
    const link = await call(h, "/api/auth/login", { headers: bearer(body.cli.token), body: { want: ["link"] }, vars: vars(accessVars()) });
    expect(link.status).toBe(200);
    const linkValue = ((await link.json()) as { link: string }).link.split("#")[1];
    const browser = await call(h, "/api/auth/login", { headers: { Origin: ORIGIN }, body: { link: linkValue }, vars: vars(accessVars()) });
    expect(browser.status).toBe(200);
    expect(((await browser.json()) as { session: { expiresAt: number } }).session.expiresAt).toBe((sec() + 1800) * 1000);
    // Past exp, the CLI session is gone.
    now = (sec() + 1801) * 1000;
    clearSessionCache();
    expect((await me(h, { headers: bearer(body.cli.token), vars: vars(accessVars()) })).status).toBe(401);
  });

  it("refuses Origin, Referer, every Sec-Fetch-* header and the CF_Authorization cookie", async () => {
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

  it("refuses a sign-in link from an Access session whose email has no role any more, and spends it", async () => {
    const a = await assertion("ada@example.com");
    const v = vars(accessVars({ operator: ["ada@example.com"] }));
    const cliSession = ((await (await cli({ "Cf-Access-Jwt-Assertion": a }, { vars: v })).json()) as { cli: { token: string } }).cli.token;
    const mint = async () => {
      const res = await call(h, "/api/auth/login", { headers: bearer(cliSession), body: { want: ["link"] }, vars: v });
      return ((await res.json()) as { link: string }).link.split("#")[1]!;
    };
    const exchange = (link: string, over: Record<string, unknown>) =>
      call(h, "/api/auth/login", { headers: { Origin: ORIGIN }, body: { link }, vars: over });
    // Promoted since the link was minted: the cookie signs in as the new role.
    const promoted = await exchange(await mint(), vars(accessVars({ admin: ["ada@example.com"] })));
    expect(promoted.status).toBe(200);
    expect(((await promoted.json()) as { principal: { role: string } }).principal.role).toBe("admin");
    // Removed from every role: refused, no cookie, and the link is spent.
    const link = await mint();
    const removed = vars(accessVars({ admin: ["owner@example.com"] }));
    const refused = await exchange(link, removed);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("Set-Cookie")).toBeNull();
    expect((await exchange(link, v)).status).toBe(401);
  });
});

describe("the first admin through an identity provider", () => {
  const kv = { get: async () => null, delete: async () => {} };
  const prodVars = (over: Record<string, unknown> = {}) => ({
    RUNMILL: isolatedNamespace(),
    RUNMILL_ENV: "production",
    RUNMILL_API_KEY: ENV_KEY,
    RUNMILL_LOGIN_KV: kv,
    ...over,
  });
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

  it("closes the Cloudflare-login bootstrap through Access, in the write that creates the session, and not for a lower role", async () => {
    const h = createRunmillHandler();
    const v = prodVars(accessVars({ admin: ["owner@example.com"], viewer: ["ada@example.com"] }));
    expect(await state(h, v)).toBe("open");
    const viewer = await call(h, "/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("ada@example.com") }, vars: v });
    expect(viewer.status).toBe(302);
    expect(await state(h, v)).toBe("open");
    const admin = await call(h, "/auth/access", { headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") }, vars: v });
    expect(admin.status).toBe(302);
    expect(await state(h, v)).toBe("closed");
    const closed = await closure();
    expect(closed.reason).toBe("access");
    expect(JSON.parse(closed.closedBy!)).toEqual({ id: "access:sub-owner@example.com", name: "owner@example.com" });
    // The admin's session survives the closure it made.
    expect((await me(h, { headers: { Cookie: setCookie(admin)!.pair }, vars: v })).body.principal?.role).toBe("admin");
  });

  it("closes it through the Access CLI route too", async () => {
    const h = createRunmillHandler();
    const v = prodVars(accessVars({ admin: ["owner@example.com"] }));
    const a = await assertion("owner@example.com");
    expect((await call(h, "/auth/access/cli", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": a, "cf-access-token": a }, body: {}, vars: v })).status).toBe(200);
    expect((await closure()).reason).toBe("access");
  });

  it("closes it at the first admin a jwt issuer signs in, and not for a lower role", async () => {
    const h = createRunmillHandler({ auth: { jwt: BASE_JWT } });
    const v = prodVars();
    expect((await call(h, "/api/tasks", { headers: bearer(await token(rsa, { roles: ["runmill-operator"] })), vars: v })).status).toBe(200);
    expect(await state(h, v)).toBe("open");
    expect((await call(h, "/api/tasks", { headers: bearer(await token(rsa, { roles: ["runmill-admin"] })), vars: v })).status).toBe(200);
    expect(await state(h, v)).toBe("closed");
    const closed = await closure();
    expect(closed.reason).toBe("jwt");
    expect(JSON.parse(closed.closedBy!)).toEqual({ id: `jwt:${ISSUER}#user-1`, name: "ada@example.com" });
  });
});
