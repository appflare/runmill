/**
 * Signing in with a token from an identity provider (`jwt`, design §4.2),
 * through the handler: on every request, and on the sign-in path (`signIn`).
 * Cloudflare Access, one such configuration, has `cloudflare-access.test.ts`.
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
import { claimAt, clearJwksCache, compileJwt, JwtConfigError, setJwksFetch, type JwtConfig } from "../src/jwt";
import { clearSessionCache, setSessionClock } from "../src/sessions";
import { configureSdk, sdkConfig } from "../src/config";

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

let now = 0;
let restoreClock: () => void;
let restoreFetch: () => void;
let prefix = "";
let envName = "";

beforeEach(async () => {
  rsa ??= await signer("RS256", "rsa-1");
  ec ??= await signer("ES256", "ec-1");
  ed ??= await signer("Ed25519", "ed-1");
  server.sets = new Map([[JWKS, [rsa.jwk, ec.jwk, ed.jwk]]]);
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

describe("signing in on the sign-in path (signIn)", () => {
  const { roleClaim: _c, roles: _r, ...plain } = BASE_JWT;
  const PROXY: JwtConfig = { ...plain, from: { header: "X-Proxy-Token" }, role: (claims) => (claims.sub === "user-1" ? "operator" : null), signIn: {} };
  const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };

  it("checks label and logoutUrl, and takes at most one configuration that signs in", () => {
    expect(compileJwt({ ...PROXY, signIn: {} })[0]!.signIn).toEqual({ label: "your identity provider" });
    expect(compileJwt({ ...PROXY, signIn: { label: "Okta", logoutUrl: "/oauth2/sign_out" } })[0]!.signIn).toEqual({ label: "Okta", logoutUrl: "/oauth2/sign_out" });
    expect(compileJwt({ ...PROXY, signIn: { logoutUrl: "https://idp.example.com/logout" } })[0]!.signIn?.logoutUrl).toBe("https://idp.example.com/logout");
    for (const signIn of [true, { label: "" }, { label: "x".repeat(61) }, { logoutUrl: "//evil.example" }, { logoutUrl: "http://idp.example.com/logout" }, { logoutUrl: "javascript:alert(1)" }, { logoutUrl: "logout" }]) {
      expect(() => compileJwt({ ...PROXY, signIn: signIn as JwtConfig["signIn"] }), JSON.stringify(signIn)).toThrow(JwtConfigError);
    }
    expect(() => compileJwt([PROXY, { ...PROXY, issuer: "https://other.example.com/" }])).toThrow(/at most one configuration signs in/);
  });

  it("reads the token there only, turns it into a session, and signs out to the proxy's logout", async () => {
    const h = createRunmillHandler({ auth: { jwt: { ...PROXY, signIn: { label: "the proxy", logoutUrl: "/oauth2/sign_out" } } } });
    const t = await token(rsa);
    // Elsewhere under the mount, the header is no credential.
    expect((await me(h, { headers: { "X-Proxy-Token": t } })).status).toBe(401);
    const res = await call(h, "/auth/sign-in", { headers: { ...navigate, "X-Proxy-Token": t } });
    expect(res.status).toBe(302);
    const cookie = res.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await me(h, { headers: { Cookie: cookie } })).body.principal).toMatchObject({ id: `jwt:${ISSUER}#user-1`, role: "operator", login: "jwt" });
    const methods = (await (await call(h, "/api/auth/methods")).json()) as { methods: string[]; signIn: { label: string; logout: string } };
    expect(methods.methods).toEqual(expect.arrayContaining(["sign-in"]));
    expect(methods.signIn).toMatchObject({ label: "the proxy", logout: `${ORIGIN}/oauth2/sign_out` });
    const out = await call(h, "/api/auth/logout", { headers: { Cookie: cookie, Origin: ORIGIN }, body: {} });
    expect(await out.json()).toEqual({ ended: 1, signOut: `${ORIGIN}/oauth2/sign_out` });
  });

  it("reads Authorization there when the configuration does, and a CLI posts it", async () => {
    const h = createRunmillHandler({ auth: { jwt: { ...plain, role: () => "viewer", signIn: {} } } });
    const res = await call(h, "/auth/sign-in/cli", { method: "POST", headers: bearer(await token(rsa)), body: {} });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { principal: { login: string } }).principal.login).toBe("jwt");
    // A bearer token elsewhere is not read by a configuration that signs in.
    expect((await me(h, { headers: bearer(await token(rsa)) })).status).toBe(401);
  });
});

describe("role(claims, { token })", () => {
  it("is given the verified token, and may answer asynchronously", async () => {
    const { roleClaim: _c, roles: _r, ...plain } = BASE_JWT;
    const tokens: string[] = [];
    const h = createRunmillHandler({
      auth: {
        jwt: {
          ...plain,
          role: async (claims, { token: raw }) => {
            tokens.push(raw);
            await new Promise((r) => setTimeout(r, 1));
            return claims.email === "ada@example.com" ? "admin" : null;
          },
        },
      },
    });
    const t = await token(rsa);
    expect((await me(h, { headers: bearer(t) })).body.principal?.role).toBe("admin");
    expect(tokens).toEqual([t]);
  });
});

describe("jwt as a function of the Worker's env", () => {
  it("is called once, with the env, on the first request, for settings read from bindings", async () => {
    const seen: unknown[] = [];
    const h = createRunmillHandler({
      auth: {
        jwt: (workerEnv: { IDP_AUDIENCE?: string }) => {
          seen.push(workerEnv);
          return workerEnv.IDP_AUDIENCE ? { ...BASE_JWT, audience: workerEnv.IDP_AUDIENCE } : [];
        },
      },
    });
    expect(seen).toEqual([]);
    const withAudience = vars({ IDP_AUDIENCE: "from-binding" });
    const t = await token(rsa, { aud: "from-binding" });
    expect((await me(h, { headers: bearer(t), vars: withAudience })).body.principal?.role).toBe("operator");
    expect((await me(h, { headers: bearer(await token(rsa)), vars: withAudience })).status).toBe(401);
    expect(seen).toEqual([withAudience]);
  });

  it("is read from createRunmill's auth by a handler that sets none, with the handler's env", async () => {
    const saved = sdkConfig().auth;
    configureSdk({ auth: { ...saved, jwt: (workerEnv: { IDP_AUDIENCE?: string }) => ({ ...BASE_JWT, audience: workerEnv.IDP_AUDIENCE ?? "unset" }) } });
    try {
      const h = createRunmillHandler({});
      const t = await token(rsa, { aud: "base-binding" });
      expect((await me(h, { headers: bearer(t), vars: vars({ IDP_AUDIENCE: "base-binding" }) })).body.principal?.role).toBe("operator");
    } finally {
      configureSdk({ auth: saved });
    }
  });

  it("answers 500 for what breaks a rule, a promise or a throw, logs the rule, and is asked again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = async (jwt: unknown, rule: RegExp) => {
      const res = await call(createRunmillHandler({ auth: { jwt: jwt as never } }), "/api/auth/me");
      expect(res.status).toBe(500);
      const { error } = (await res.json()) as { error: string };
      expect(error).toMatch(/auth settings failed to load/);
      expect(error).not.toMatch(rule);
      expect(String(logged.mock.calls.at(-1)?.[1])).toMatch(rule);
    };
    await failing(() => ({ ...BASE_JWT, jwksUrl: "http://idp.example.com/keys" }), /https/);
    await failing(async () => BASE_JWT, /not a promise/);
    await failing(() => null, /must be an object/);
    await failing(() => {
      throw new Error("IDP_AUDIENCE is missing");
    }, /IDP_AUDIENCE/);

    let calls = 0;
    const flaky = createRunmillHandler({
      auth: { jwt: () => (++calls === 1 ? (null as never) : BASE_JWT) },
    });
    expect((await call(flaky, "/api/auth/me")).status).toBe(500);
    expect((await me(flaky, { headers: bearer(await token(rsa)) })).body.principal?.role).toBe("operator");
    await me(flaky);
    expect(calls).toBe(2);
    logged.mockRestore();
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
