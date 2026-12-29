/**
 * Signing people in with a token an identity provider issued: the `jwt`
 * method (design §4.2). `cloudflareAccess()` (§4.3) is one such
 * configuration.
 *
 * Runmill doesn't run a login flow here. It verifies a token something else
 * obtained (an identity provider, an identity-aware proxy, Cloudflare
 * Access), with `jose` and its remote key set, and asks the configuration
 * for the token's role. A configuration reads its token on every request, or,
 * with `signIn`, only on Runmill's sign-in path, where the token becomes a
 * Runmill session that asks for the role again at every recheck
 * (`sign-in.ts`).
 *
 * - **Algorithms**: the asymmetric ones Workers' Web Crypto implements,
 *   never `none` and never `HS*` (with a key set, an HMAC algorithm would
 *   let a public key act as a shared secret). The key's type and curve must
 *   fit the token's `alg`, which `jose` checks when it picks a key.
 * - **Keys** come only from the configured `jwksUrl`, which must be `https:`.
 *   A token's `jku`, `x5u` and `jwk` headers are never read.
 * - **Claims**: `exp` is required; `iss` must equal the issuer; `aud` must
 *   contain the audience; neither `nbf` nor `iat` may be in the future; each
 *   within the clock tolerance (60 seconds by default).
 *
 * A configuration that breaks a rule is refused when it is first loaded,
 * with a message that names the rule.
 *
 * Each isolate keeps one remote key set per `jwksUrl`, at most
 * {@link MAX_KEY_SETS}: keys are kept for 10 minutes, an unknown `kid`
 * refetches at most once per 30 seconds, a fetch gives up after 5 seconds and
 * follows no redirects. The cache is an optimization, never a requirement: an
 * isolate without it fetches once.
 */
import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { isRole, parseDuration, type DurationInput, type Role } from "@runmill/engine";
import { sessionNow } from "./sessions";
import { JwtConfigError, RoleUnavailable } from "./jwt-errors";

/** The signature algorithms a `jwt` method may accept: every asymmetric one Workers implements. */
export const JWS_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
] as const;

export type JwsAlgorithm = (typeof JWS_ALGORITHMS)[number];

/** Where a `jwt` method reads its token. */
export type JwtSource =
  | {
      /** A request header. `Authorization` takes the `Bearer` scheme. */
      header: string;
      /** The scheme before the token: `"Bearer"`, or `null` for a bare token. Default `"Bearer"` for `Authorization`, `null` for any other header. */
      scheme?: "Bearer" | null;
      /**
       * Whether the browser's own cookie is what put the token there, so the
       * cross-site checks apply. Default `false` for `Authorization` and
       * `true` for any other header: a proxy that fills `Authorization` from
       * a cookie (oauth2-proxy's `--pass-authorization-header`) sets it.
       */
      ambient?: boolean;
    }
  | {
      /** A cookie the browser sends. Always ambient. */
      cookie: string;
    };

/** Signing people in with a token from an identity provider or an identity-aware proxy. */
export interface JwtConfig {
  /** The token's `iss`, exactly. */
  issuer: string;
  /**
   * What the token's `aud` must contain. Required: `null` only together with
   * non-empty `requiredClaims` (Clerk session tokens carry `azp` instead), so
   * a token minted for some other audience of the same issuer can't pass on
   * the issuer alone.
   */
  audience: string | string[] | null;
  /** The issuer's JSON Web Key Set. `https:` only. */
  jwksUrl: string;
  /** Where the token is. Default: `Authorization: Bearer`. */
  from?: JwtSource;
  /** The algorithms accepted, from {@link JWS_ALGORITHMS}. Default: all of them. */
  algorithms?: JwsAlgorithm[];
  /** How far `exp`, `nbf` and `iat` may be off. Default `"60s"`, at most `"5m"`. */
  clockTolerance?: DurationInput;
  /**
   * Claims the token must carry, exactly: a string is the one value the
   * claim may have, a list the values it may have. Such as
   * `{ azp: "https://app.example.com" }`.
   */
  requiredClaims?: Record<string, string | string[]>;
  /**
   * The claim that holds the token's roles: a claim name, or a dot path into
   * one (`"realm_access.roles"`). A claim whose whole name equals it wins
   * over the path, since namespaced claims (`"https://example.com/roles"`)
   * contain dots. A string, a list, or space-separated values.
   */
  roleClaim?: string;
  /** The claim values that give each role; the highest match wins. Needs `roleClaim`. */
  roles?: Partial<Record<Role, string[]>>;
  /** The role of a valid token that matched nothing. Default: none, a 403 that names who signed in. */
  defaultRole?: Role;
  /**
   * Decide the role in code, instead of `roleClaim` and `roles`, from the
   * verified token's claims; `token` is the token itself, for asking the
   * issuer more. `null` is no role. Called on every request, or, with
   * `signIn`, at sign-in and at every recheck of the session (once a minute
   * per isolate), so a change applies within a minute and `null` ends the
   * session. A throw refuses the request and, at a recheck, keeps the session.
   */
  role?: (claims: JWTPayload, context: { token: string }) => Role | null | Promise<Role | null>;
  /** The claim that identifies the person. Default `"sub"`. */
  idClaim?: string;
  /** The claim the dashboard shows. Default `"email"`, then `"name"`. */
  nameClaim?: string;
  /**
   * Read the token only on Runmill's sign-in path, `{mount}/auth/sign-in`
   * (a browser, on a page load) and `{mount}/auth/sign-in/cli` (a CLI), for
   * a proxy that covers only that path, such as Cloudflare Access: the token
   * becomes a Runmill session, which ends when the token expires. Needs a
   * signing secret (`RUNMILL_SIGNING_KEY`, else `RUNMILL_API_KEY`), which the
   * session keeps the token sealed under to ask `role` again. At most one
   * configuration signs in this way. `label` names it on the sign-in screen
   * (default "your identity provider"); `logoutUrl`, where signing out sends
   * the browser next to end the proxy's own session: a path on the mount's
   * host, or an `https:` URL.
   */
  signIn?: { label?: string; logoutUrl?: string };
}

/** A `jwt` method, checked and ready to verify with. */
export interface CompiledJwt {
  issuer: string;
  audience: string[] | null;
  jwksUrl: string;
  source:
    | { kind: "authorization"; ambient: boolean }
    | { kind: "header"; name: string; scheme: "Bearer" | null; ambient: boolean }
    | { kind: "cookie"; name: string };
  algorithms: JwsAlgorithm[];
  toleranceSec: number;
  requiredClaims: [string, string[]][];
  /** The role of a verified token: rejects when `role()` throws, with {@link RoleUnavailable} when it couldn't ask. */
  roleOf: (claims: JWTPayload, token: string) => Promise<Role | null>;
  idClaim: string;
  nameClaims: string[];
  /** Set for a configuration that signs in on Runmill's sign-in path only. */
  signIn?: { label: string; logoutUrl?: string };
}

export { JwtConfigError, RoleUnavailable } from "./jwt-errors";

/** At most this many key sets per isolate, one per `jwksUrl`. */
export const MAX_KEY_SETS = 8;
/** Longest clock tolerance a configuration may ask for. */
const MAX_TOLERANCE_MS = 5 * 60_000;
/** Longest token read; anything longer is refused before it is decoded. */
const MAX_TOKEN_LENGTH = 16 * 1024;
/** An HTTP header or cookie name. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const fail = (where: string, rule: string): never => {
  throw new JwtConfigError(`auth.jwt${where}: ${rule}`);
};

/**
 * `auth.jwt`: one configuration, several, or a function of the Worker's env
 * that returns them, for settings that come from bindings. The function is
 * called on the first request under the mount, and what it returns is
 * checked then and kept for the isolate; until it returns a valid
 * configuration it is called again on each request. The others are checked
 * when the Worker loads.
 */
export type JwtSettings = JwtConfig | JwtConfig[] | ((env: any) => JwtConfig | JwtConfig[]);

/** `settings` as configurations, calling a function with `env`. */
export function jwtConfigsOf(settings: JwtSettings | undefined, env: unknown): JwtConfig | JwtConfig[] | undefined {
  return typeof settings === "function" ? settings(env) : settings;
}

/** Check `settings` now, unless they are a function, which waits for the Worker's env. */
export function checkJwtSettings(settings: JwtSettings | undefined): void {
  if (typeof settings !== "function") compileJwt(settings);
}

/**
 * Check `jwt` configurations and compile them. Throws a {@link JwtConfigError}
 * naming the rule a configuration breaks.
 */
export function compileJwt(configs: JwtConfig | JwtConfig[] | undefined): CompiledJwt[] {
  if (configs === undefined) return [];
  if (typeof (configs as { then?: unknown } | null)?.then === "function") {
    fail("", "the function must return its configurations, not a promise");
  }
  const list = Array.isArray(configs) ? configs : [configs];
  const compiled = list.map((c, i) => compileOne(c, Array.isArray(configs) ? `[${i}]` : ""));
  const schemes = new Map<string, "Bearer" | null>();
  for (const c of compiled) {
    if (c.source.kind !== "header") continue;
    const scheme = schemes.get(c.source.name);
    if (scheme !== undefined && scheme !== c.source.scheme) {
      fail("", `two configurations read the header ${c.source.name} with different schemes; give them the same scheme`);
    }
    schemes.set(c.source.name, c.source.scheme);
  }
  const seen = new Set<string>();
  for (const c of compiled) {
    const where = c.source.kind === "cookie" ? `cookie ${c.source.name}` : c.source.kind === "header" ? `header ${c.source.name}` : "Authorization";
    const key = `${where}\0${c.issuer}`;
    if (seen.has(key)) fail("", `two configurations read ${where} for the issuer ${JSON.stringify(c.issuer)}; give each issuer one`);
    seen.add(key);
  }
  const urls = new Set(compiled.map((c) => c.jwksUrl));
  if (urls.size > MAX_KEY_SETS) fail("", `at most ${MAX_KEY_SETS} distinct jwksUrl values (each isolate keeps ${MAX_KEY_SETS} key sets)`);
  if (compiled.filter((c) => c.signIn !== undefined).length > 1) {
    fail("", "at most one configuration signs in on Runmill's sign-in path (signIn): it is the one path a proxy covers");
  }
  return compiled;
}

function compileOne(c: JwtConfig, where: string): CompiledJwt {
  if (c === null || typeof c !== "object") fail(where, "must be an object with issuer, audience and jwksUrl");
  if (typeof c.issuer !== "string" || c.issuer.trim() === "") fail(where, "issuer must be the token's iss, a non-empty string");

  const requiredClaims: [string, string[]][] = [];
  if (c.requiredClaims !== undefined) {
    if (c.requiredClaims === null || typeof c.requiredClaims !== "object" || Array.isArray(c.requiredClaims)) {
      fail(where, "requiredClaims must be an object of claim names to a value or a list of values");
    }
    for (const [name, value] of Object.entries(c.requiredClaims)) {
      const values = typeof value === "string" ? [value] : value;
      if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== "string" || v === "")) {
        fail(where, `requiredClaims.${name} must be a non-empty string or a non-empty list of them`);
      }
      requiredClaims.push([name, values]);
    }
  }

  let audience: string[] | null;
  if (c.audience === null) {
    if (requiredClaims.length === 0) {
      fail(
        where,
        "audience is null, so requiredClaims must name at least one claim (such as { azp: \"https://app.example.com\" }): " +
          "otherwise a token the issuer minted for any other audience would pass"
      );
    }
    audience = null;
  } else if (typeof c.audience === "string" && c.audience !== "") {
    audience = [c.audience];
  } else if (Array.isArray(c.audience) && c.audience.length > 0 && c.audience.every((a) => typeof a === "string" && a !== "")) {
    audience = [...c.audience];
  } else {
    audience = fail(where, "audience is required: the token's aud, a list of them, or null together with requiredClaims");
  }

  let jwks: URL | undefined;
  try {
    jwks = typeof c.jwksUrl === "string" ? new URL(c.jwksUrl) : undefined;
  } catch {
    jwks = undefined;
  }
  if (jwks === undefined || jwks.protocol !== "https:") fail(where, "jwksUrl must be an https: URL, the issuer's JSON Web Key Set");
  if (jwks!.username !== "" || jwks!.password !== "") fail(where, "jwksUrl must not carry a user name or password");

  let source: CompiledJwt["source"];
  const from = c.from;
  if (from === undefined) {
    source = { kind: "authorization", ambient: false };
  } else if ("cookie" in from) {
    if (typeof from.cookie !== "string" || !TOKEN.test(from.cookie)) fail(where, "from.cookie must be a cookie name");
    source = { kind: "cookie", name: from.cookie };
  } else if ("header" in from) {
    if (typeof from.header !== "string" || !TOKEN.test(from.header)) fail(where, "from.header must be a header name");
    const name = from.header.toLowerCase();
    if (from.ambient !== undefined && typeof from.ambient !== "boolean") fail(where, "from.ambient must be true or false");
    if (from.scheme !== undefined && from.scheme !== null && from.scheme !== "Bearer") fail(where, 'from.scheme must be "Bearer" or null');
    if (name === "authorization") {
      if (from.scheme === null) fail(where, "a token in Authorization takes the Bearer scheme: a bare value there is refused (design §3.3)");
      source = { kind: "authorization", ambient: from.ambient === true };
    } else if (name === "cookie") {
      source = fail(where, "from.header can't be Cookie: use from.cookie");
    } else {
      source = { kind: "header", name, scheme: from.scheme ?? null, ambient: from.ambient ?? true };
    }
  } else {
    source = fail(where, "from must be { header } or { cookie }");
  }

  let algorithms: JwsAlgorithm[] = [...JWS_ALGORITHMS];
  if (c.algorithms !== undefined) {
    if (!Array.isArray(c.algorithms) || c.algorithms.length === 0) fail(where, "algorithms must be a non-empty list");
    for (const alg of c.algorithms) {
      if (!(JWS_ALGORITHMS as readonly string[]).includes(alg)) {
        fail(
          where,
          `algorithm ${JSON.stringify(alg)} is not accepted: only asymmetric signatures (${JWS_ALGORITHMS.join(", ")}). ` +
            "Never none, and never HS*, which would let the issuer's public key be used as a shared secret"
        );
      }
    }
    algorithms = [...new Set(c.algorithms)];
  }

  let toleranceMs = 60_000;
  if (c.clockTolerance !== undefined) {
    try {
      toleranceMs = parseDuration(c.clockTolerance);
    } catch {
      toleranceMs = NaN;
    }
    if (!Number.isFinite(toleranceMs) || toleranceMs < 0 || toleranceMs > MAX_TOLERANCE_MS) {
      fail(where, 'clockTolerance must be a duration from "0s" to "5m"');
    }
  }

  const roleOf = compileRoles(c, where);
  for (const field of ["idClaim", "nameClaim"] as const) {
    if (c[field] !== undefined && (typeof c[field] !== "string" || c[field] === "")) fail(where, `${field} must be a claim name`);
  }
  const signIn = compileSignIn(c.signIn, where);

  return {
    issuer: c.issuer,
    audience,
    jwksUrl: jwks!.href,
    source,
    algorithms,
    toleranceSec: Math.floor(toleranceMs / 1000),
    requiredClaims,
    roleOf,
    idClaim: c.idClaim ?? "sub",
    nameClaims: c.nameClaim !== undefined ? [c.nameClaim] : ["email", "name"],
    ...(signIn === undefined ? {} : { signIn }),
  };
}

function compileSignIn(raw: JwtConfig["signIn"], where: string): CompiledJwt["signIn"] {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(where, "signIn must be { label?, logoutUrl? }");
  const { label = "your identity provider", logoutUrl } = raw;
  if (typeof label !== "string" || label.trim() === "" || label.length > 60) fail(where, "signIn.label must be a name of at most 60 characters");
  if (logoutUrl !== undefined) {
    let ok = false;
    if (typeof logoutUrl === "string" && logoutUrl.startsWith("/") && !logoutUrl.startsWith("//") && !/[\\\s]/.test(logoutUrl)) ok = true;
    else if (typeof logoutUrl === "string") {
      try {
        const u = new URL(logoutUrl);
        ok = u.protocol === "https:" && u.username === "" && u.password === "";
      } catch {
        ok = false;
      }
    }
    if (!ok) fail(where, "signIn.logoutUrl must be a path on the mount's host (\"/cdn-cgi/access/logout\") or an https: URL");
  }
  return { label: label.trim(), ...(logoutUrl === undefined ? {} : { logoutUrl }) };
}

const ROLE_ORDER: Role[] = ["admin", "operator", "viewer"];

/** How a configuration maps claims to a role: `role(claims)`, or `roleClaim` and `roles`, then `defaultRole`. */
function compileRoles(c: JwtConfig, where: string): CompiledJwt["roleOf"] {
  if (c.defaultRole !== undefined && !isRole(c.defaultRole)) fail(where, 'defaultRole must be "viewer", "operator" or "admin"');
  if (c.role !== undefined) {
    if (typeof c.role !== "function") fail(where, "role must be a function of the claims");
    if (c.roleClaim !== undefined || c.roles !== undefined) fail(where, "role decides in code instead of roleClaim and roles: give one or the other");
    const fn = c.role;
    const fallback = c.defaultRole ?? null;
    return async (claims, token) => {
      const role = await fn(claims, { token });
      // Only null is "no role"; undefined is a missing return, refused like
      // any other answer that isn't a role.
      if (role === null) return fallback;
      if (!isRole(role)) throw new Error(`auth.jwt role() answered ${String(JSON.stringify(role))}, which is not viewer, operator, admin or null`);
      return role;
    };
  }
  if (c.roles !== undefined && c.roleClaim === undefined) fail(where, "roles needs roleClaim, the claim whose values it maps");
  if (c.roleClaim !== undefined && c.roles === undefined) fail(where, "roleClaim needs roles, the claim values that give each role");
  if (c.roleClaim === undefined && c.defaultRole === undefined) {
    fail(where, "maps nobody to a role: give roleClaim and roles, role(claims), or defaultRole");
  }
  if (c.roleClaim !== undefined && (typeof c.roleClaim !== "string" || c.roleClaim === "")) fail(where, "roleClaim must be a claim name or a dot path");
  const table: [Role, Set<string>][] = [];
  if (c.roles !== undefined) {
    if (c.roles === null || typeof c.roles !== "object" || Array.isArray(c.roles)) fail(where, "roles must be { admin?, operator?, viewer? }");
    for (const [role, values] of Object.entries(c.roles)) {
      if (!isRole(role)) fail(where, `roles.${role} is not a role: use admin, operator or viewer`);
      if (!Array.isArray(values) || values.some((v) => typeof v !== "string")) fail(where, `roles.${role} must be a list of claim values`);
      table.push([role as Role, new Set(values)]);
    }
  }
  table.sort((a, b) => ROLE_ORDER.indexOf(a[0]) - ROLE_ORDER.indexOf(b[0]));
  const path = c.roleClaim;
  const fallback = c.defaultRole ?? null;
  return async (claims) => {
    if (path !== undefined) {
      const values = claimValues(claimAt(claims, path));
      for (const [role, wanted] of table) if (values.some((v) => wanted.has(v))) return role;
    }
    return fallback;
  };
}

/**
 * The value at `path` in `claims`: the claim of that whole name when there
 * is one, else each dot-separated step in turn. Every step must be an own
 * property, so `__proto__`, `constructor` and the like never match anything
 * the token didn't carry.
 */
export function claimAt(claims: Record<string, unknown>, path: string): unknown {
  if (Object.hasOwn(claims, path)) return claims[path];
  let at: unknown = claims;
  for (const step of path.split(".")) {
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, step)) return undefined;
    at = (at as Record<string, unknown>)[step];
  }
  return at;
}

/** A role claim's values: a string split on spaces, or a list's strings. */
function claimValues(value: unknown): string[] {
  if (typeof value === "string") return value.split(/\s+/).filter((v) => v !== "");
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

// Verifying

/** What verifying a token came to. */
export type JwtVerdict =
  /** Valid, and mapped to a role. `exp` is in milliseconds. */
  | { ok: true; id: string; name?: string; role: Role; exp: number; claims: JWTPayload }
  /** Valid, but the identity has no Runmill role: a 403 that names it. `claims` and `exp` (milliseconds) are the verified token's. */
  | { noRole: true; name: string; id: string; exp: number; claims: JWTPayload }
  /** Not accepted: bad signature, wrong issuer or audience, expired, or not a JWT. */
  | { refused: true; reason: string }
  /** The issuer's keys could not be fetched and none are held, or `role()` couldn't ask what it asks: a 503 with this message, never a fall-through. */
  | { unavailable: string }
  /** `role(claims)` threw, or answered something that isn't a role: a 500, and nobody is let in. */
  | { failed: true };

// The fetch the key sets use. Tests point it at a local key server.
let jwksFetch: typeof fetch | undefined;

/** Replace the fetch the remote key sets use, for tests. Returns a function that restores it. */
export function setJwksFetch(fn: typeof fetch | undefined): () => void {
  const previous = jwksFetch;
  jwksFetch = fn;
  keySets.clear();
  return () => {
    jwksFetch = previous;
    keySets.clear();
  };
}

/** Forget every key set this isolate holds, for tests that stand in for another isolate. */
export function clearJwksCache(): void {
  keySets.clear();
}

type KeyGetter = JWTVerifyGetKey;

/** One remote key set per `jwksUrl`, the oldest evicted past {@link MAX_KEY_SETS}. */
const keySets = new Map<string, KeyGetter>();

/** Thrown inside a key lookup when the key set could not be fetched. */
class KeysUnavailable extends Error {}

function keySetFor(url: string): KeyGetter {
  const hit = keySets.get(url);
  if (hit !== undefined) return hit;
  const remote = createRemoteJWKSet(new URL(url), {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
    ...(jwksFetch === undefined ? {} : { [customFetch]: jwksFetch }),
  });
  const getter: KeyGetter = async (header, token) => {
    try {
      return await remote(header, token);
    } catch (err) {
      // A key set that was fetched and has no key for this token is a wrong
      // key; anything else is the fetch failing, or the issuer serving
      // something that isn't a key set.
      if (err instanceof errors.JWKSNoMatchingKey || err instanceof errors.JWKSMultipleMatchingKeys || err instanceof errors.JOSENotSupported) {
        throw err;
      }
      throw new KeysUnavailable(err instanceof Error ? err.message : String(err), { cause: err });
    }
  };
  if (keySets.size >= MAX_KEY_SETS) keySets.delete(keySets.keys().next().value!);
  keySets.set(url, getter);
  return getter;
}

/** A token's unverified `iss`, or undefined when it isn't a JWT. Only picks which configuration verifies it. */
export function unverifiedIssuer(token: string): string | undefined {
  if (token.length > MAX_TOKEN_LENGTH) return undefined;
  try {
    decodeProtectedHeader(token);
    const iss = decodeJwt(token).iss;
    return typeof iss === "string" ? iss : undefined;
  } catch {
    return undefined;
  }
}

/** What a 503 says while an issuer's keys can't be fetched. */
export const KEYS_UNAVAILABLE = "could not fetch the keys to verify this token; try again shortly";

/** Verify `token` with `config`'s keys and rules, and map it to a role. */
export async function verifyJwt(token: string, config: CompiledJwt): Promise<JwtVerdict> {
  if (token.length > MAX_TOKEN_LENGTH) return { refused: true, reason: "the token is too long" };
  const now = sessionNow();
  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(token, keySetFor(config.jwksUrl), {
      issuer: config.issuer,
      ...(config.audience === null ? {} : { audience: config.audience }),
      algorithms: config.algorithms,
      clockTolerance: config.toleranceSec,
      requiredClaims: ["exp"],
      currentDate: new Date(now),
    }));
  } catch (err) {
    if (err instanceof KeysUnavailable) {
      console.warn(`[runmill] could not fetch the keys of ${config.jwksUrl} to verify a token`, err.cause ?? err);
      return { unavailable: KEYS_UNAVAILABLE };
    }
    return { refused: true, reason: err instanceof Error ? err.message : String(err) };
  }
  // jose checks iat only against a maximum age; a token issued in the
  // future is refused here.
  const nowSec = Math.floor(now / 1000);
  if (typeof claims.iat === "number" && claims.iat > nowSec + config.toleranceSec) {
    return { refused: true, reason: '"iat" claim timestamp check failed (it is in the future)' };
  }
  for (const [name, values] of config.requiredClaims) {
    const value = Object.hasOwn(claims, name) ? claims[name] : undefined;
    if (typeof value !== "string" || !values.includes(value)) {
      return { refused: true, reason: `the ${name} claim is not one this configuration requires` };
    }
  }
  const id = Object.hasOwn(claims, config.idClaim) ? claims[config.idClaim] : undefined;
  if (typeof id !== "string" || id === "") return { refused: true, reason: `the token has no ${config.idClaim} claim` };
  let name: string | undefined;
  for (const claim of config.nameClaims) {
    const value = Object.hasOwn(claims, claim) ? claims[claim] : undefined;
    if (typeof value === "string" && value !== "") {
      name = value;
      break;
    }
  }
  let role: Role | null;
  try {
    role = await config.roleOf(claims, token);
  } catch (err) {
    if (err instanceof RoleUnavailable) return { unavailable: err.message };
    console.error("[runmill] auth.jwt role() threw; the request is refused", err);
    return { failed: true };
  }
  if (role === null || !isRole(role)) return { noRole: true, name: name ?? id, id, exp: (claims.exp as number) * 1000, claims };
  return { ok: true, id, ...(name === undefined ? {} : { name }), role, exp: (claims.exp as number) * 1000, claims };
}

/**
 * The token a configuration reads from a request, when the request carries
 * one there: a header (after its scheme, when it has one) or a cookie. Not
 * `Authorization`, which `authenticate()` reads in its own place in the order.
 */
export function tokenFrom(req: Request, source: CompiledJwt["source"]): string | undefined {
  if (source.kind === "authorization") return undefined;
  if (source.kind === "cookie") {
    const header = req.headers.get("Cookie");
    if (header === null) return undefined;
    const values: string[] = [];
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq !== -1 && part.slice(0, eq).trim() === source.name) values.push(part.slice(eq + 1).trim());
    }
    if (values.length === 0) return undefined;
    // Two values under one name mean something set one that the issuer's
    // own cookie didn't (a sibling subdomain, say): refused, as the session
    // cookie is, rather than picking one.
    if (values.length > 1) return "";
    return values[0] === "" ? undefined : values[0];
  }
  const raw = req.headers.get(source.name)?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (source.scheme === null) return raw;
  const m = /^bearer[ \t]+(\S+)$/i.exec(raw);
  return m === null ? "" : m[1];
}
