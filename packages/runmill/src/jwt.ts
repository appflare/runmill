/**
 * Signing people in with a token an identity provider issued: the `jwt`
 * method (design §4.2) and its Cloudflare Access preset (§4.3).
 *
 * Runmill doesn't run a login flow here. It verifies a token something else
 * obtained (an identity provider, an identity-aware proxy, Cloudflare
 * Access), with `jose` and its remote key set, and maps the token's claims to
 * a role:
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
import { ACCESS_EMAIL_ENTRY, accessTeamName } from "./access-names";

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
  /** Decide the role in code, instead of `roleClaim` and `roles`. `null` is no role. */
  role?: (claims: JWTPayload) => Role | null;
  /** The claim that identifies the person. Default `"sub"`. */
  idClaim?: string;
  /** The claim the dashboard shows. Default `"email"`, then `"name"`. */
  nameClaim?: string;
}

/**
 * Signing people in with Cloudflare Access, on Runmill's login path
 * (`{mount}/auth/access`) only. Each field falls back to the variable the
 * deploy integrations set.
 */
export interface AccessConfig {
  /** The team: `"acme"` or `"acme.cloudflareaccess.com"`. Default `RUNMILL_ACCESS_TEAM_DOMAIN`. */
  teamDomain?: string;
  /** The application audience tag, or tags. Default `RUNMILL_ACCESS_AUD`, comma-separated. */
  aud?: string | string[];
  /**
   * Emails, or `"*@domain"`, per role, compared in lower case. The highest
   * match wins. Default `RUNMILL_ACCESS_ROLES`, the same object as JSON.
   */
  roles?: Partial<Record<Role, string[]>>;
  /** The role of a signed-in identity that matches nothing. Default: none, a 403 that names the email. */
  defaultRole?: Role;
  /**
   * This instance's name in role assignments that name instances: identity
   * provider groups (`runmill:<instance>:<role>`) and the account's role
   * table. Default `RUNMILL_INSTANCE`. Lower case letters, digits, `.`, `_`
   * and `-`, at most 63. Required with `roleClaims` or a role table.
   */
  instance?: string;
  /**
   * Roles from the identity provider's groups or attributes, read from
   * Access's `get-identity` at sign-in and at every recheck: each value of
   * `claim` (default `"groups"`, or a dot path) of the form
   * `<prefix><instance>:<role>` or `<prefix>*:<role>` (default prefix
   * `"runmill:"`). `true` takes the defaults. Default
   * `RUNMILL_ACCESS_ROLE_CLAIMS`: `true`, or the same object as JSON.
   */
  roleClaims?: { claim?: string; prefix?: string } | boolean;
  /**
   * The account's role table: the name of a Workers KV binding every
   * instance on the account shares, which super-admins edit under
   * Settings → Team. Default `"RUNMILL_ACCESS_ROLES_KV"`, when that is
   * bound; `false` ignores it.
   */
  roleTable?: string | false;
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
  roleOf: (claims: JWTPayload) => Role | null;
  idClaim: string;
  nameClaims: string[];
}

/** A `jwt` configuration that breaks a rule. Thrown when it is first loaded. */
export class JwtConfigError extends Error {
  override readonly name = "JwtConfigError";
}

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
 * Check `jwt` configurations and compile them. Throws a {@link JwtConfigError}
 * naming the rule a configuration breaks.
 */
export function compileJwt(configs: JwtConfig | JwtConfig[] | undefined): CompiledJwt[] {
  if (configs === undefined) return [];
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
  if (urls.size > MAX_KEY_SETS - 1) {
    fail("", `at most ${MAX_KEY_SETS - 1} distinct jwksUrl values (each isolate keeps ${MAX_KEY_SETS} key sets, one for Cloudflare Access)`);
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
    } else if (name === "cookie" || name === "cf-access-jwt-assertion") {
      source = fail(where, `from.header can't be ${from.header}: use from.cookie, or Runmill's Cloudflare Access sign-in`);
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
  };
}

const ROLE_ORDER: Role[] = ["admin", "operator", "viewer"];

/** How a configuration maps claims to a role: `role(claims)`, or `roleClaim` and `roles`, then `defaultRole`. */
function compileRoles(c: JwtConfig, where: string): (claims: JWTPayload) => Role | null {
  if (c.defaultRole !== undefined && !isRole(c.defaultRole)) fail(where, 'defaultRole must be "viewer", "operator" or "admin"');
  if (c.role !== undefined) {
    if (typeof c.role !== "function") fail(where, "role must be a function of the claims");
    if (c.roleClaim !== undefined || c.roles !== undefined) fail(where, "role decides in code instead of roleClaim and roles: give one or the other");
    const fn = c.role;
    const fallback = c.defaultRole ?? null;
    return (claims) => {
      const role = fn(claims);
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
  return (claims) => {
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

// The Cloudflare Access preset

/** A team domain as `acme`, from `acme`, `acme.cloudflareaccess.com` or its https URL. */
export function accessTeam(value: string): string {
  const team = accessTeamName(value);
  if (team === undefined) {
    throw new JwtConfigError(
      `the Cloudflare Access team domain ${JSON.stringify(value)} is not a team name such as "acme" or "acme.cloudflareaccess.com"`
    );
  }
  return team;
}

const EMAIL_ENTRY = ACCESS_EMAIL_ENTRY;

/** Cloudflare Access, resolved from its configuration and the deploy's variables. */
export interface CompiledAccess {
  team: string;
  /** `https://<team>.cloudflareaccess.com`, the assertions' issuer. */
  issuer: string;
  jwt: CompiledJwt;
  /** The role an email's lists give it, then `defaultRole`, or undefined for none. Compared in lower case. */
  roleOf(email: string): Role | undefined;
  /** The role an email's lists give it, without `defaultRole`. */
  listRole(email: string): Role | undefined;
  defaultRole?: Role;
  /** This instance's name in role assignments, lower case. */
  instance?: string;
  /** Roles from the identity provider, through `get-identity`. */
  claims?: { claim: string; prefix: string };
  /** The binding name of the account's role table. */
  table?: string;
}

/** The result of resolving Access: nothing configured, an error that names what is wrong, or the preset. */
export type AccessResolution = { off: true } | { error: string } | { access: CompiledAccess };

let accessMemo: { key: string; value: AccessResolution } | undefined;

/**
 * Cloudflare Access as this deployment configures it: `auth.cloudflareAccess`
 * over `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` and
 * `RUNMILL_ACCESS_ROLES`, field by field. Off with `cloudflareAccess: false`,
 * or when neither a team nor an audience is configured anywhere.
 *
 * A configuration that is half there, or wrong, is an `error`: only Access
 * fails with it (its login paths say so, and so does the sign-in screen), so
 * a typo in a variable never locks out the other ways in.
 */
export function resolveAccess(config: AccessConfig | false | undefined, vars: Record<string, unknown>): AccessResolution {
  if (config === false) return { off: true };
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : undefined);
  const teamRaw = config?.teamDomain ?? str(vars.RUNMILL_ACCESS_TEAM_DOMAIN);
  const audRaw = config?.aud ?? str(vars.RUNMILL_ACCESS_AUD);
  const rolesRaw = config?.roles ?? str(vars.RUNMILL_ACCESS_ROLES);
  // Roles alone are a half-done configuration, reported as one, not Access off.
  if (config === undefined && teamRaw === undefined && audRaw === undefined && rolesRaw === undefined) return { off: true };
  const instanceRaw = config?.instance ?? str(vars.RUNMILL_INSTANCE);
  const claimsRaw = config?.roleClaims ?? str(vars.RUNMILL_ACCESS_ROLE_CLAIMS);
  const tableName = config?.roleTable === false ? undefined : config?.roleTable ?? DEFAULT_ROLE_TABLE;
  const tableBound = tableName !== undefined && isKvBinding(vars[tableName]);
  const key = JSON.stringify([teamRaw, audRaw, rolesRaw, config?.defaultRole, instanceRaw, claimsRaw, tableName, tableBound, config?.roleTable]);
  if (accessMemo?.key === key) return accessMemo.value;
  // A table named in code that isn't bound is a mistake, not "no table".
  const value: AccessResolution =
    config?.roleTable !== undefined && config.roleTable !== false && !tableBound
      ? { error: `cloudflareAccess.roleTable names ${JSON.stringify(config.roleTable)}, which is not a Workers KV binding on this Worker` }
      : compileAccess(teamRaw, audRaw, rolesRaw, config?.defaultRole, {
          instanceRaw,
          claimsRaw,
          table: tableBound ? tableName : undefined,
        });
  accessMemo = { key, value };
  return value;
}

/** The binding the account's role table is read from, unless `roleTable` names another. */
export const DEFAULT_ROLE_TABLE = "RUNMILL_ACCESS_ROLES_KV";

const isKvBinding = (v: unknown): boolean =>
  v !== null && typeof v === "object" && typeof (v as { get?: unknown }).get === "function" && typeof (v as { list?: unknown }).list === "function";

/** An instance name: lower case letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most 63. */
export const INSTANCE_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** The default prefix of a role in an identity provider's groups: `runmill:<instance>:<role>`. */
export const ROLE_CLAIM_PREFIX = "runmill:";

function compileClaims(raw: unknown): { claims?: { claim: string; prefix: string } } | { error: string } {
  const bad = {
    error:
      'Cloudflare Access roleClaims must be true or { claim?, prefix? } (RUNMILL_ACCESS_ROLE_CLAIMS: "true", or that object as JSON), ' +
      "with claim a claim name or dot path and prefix a non-empty string",
  };
  let value = raw;
  if (typeof value === "string") {
    const t = value.trim();
    if (t === "true") value = true;
    else if (t === "false") value = false;
    else {
      try {
        value = JSON.parse(t);
      } catch {
        return bad;
      }
    }
  }
  if (value === undefined || value === false) return {};
  if (value === true) value = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return bad;
  const { claim = "groups", prefix = ROLE_CLAIM_PREFIX, ...rest } = value as { claim?: unknown; prefix?: unknown };
  if (Object.keys(rest).length > 0) return bad;
  if (typeof claim !== "string" || claim.trim() === "" || typeof prefix !== "string" || prefix.trim() === "") return bad;
  return { claims: { claim: claim.trim(), prefix: prefix.trim().toLowerCase() } };
}

function compileAccess(
  teamRaw: string | undefined,
  audRaw: string | string[] | undefined,
  rolesRaw: string | Partial<Record<Role, string[]>> | undefined,
  defaultRole: Role | undefined,
  shared: { instanceRaw: string | undefined; claimsRaw: unknown; table: string | undefined } = {
    instanceRaw: undefined,
    claimsRaw: undefined,
    table: undefined,
  }
): AccessResolution {
  if (teamRaw === undefined) return { error: "Cloudflare Access needs its team domain: set RUNMILL_ACCESS_TEAM_DOMAIN, such as \"acme\"" };
  if (audRaw === undefined) return { error: "Cloudflare Access needs the application's audience tag: set RUNMILL_ACCESS_AUD" };
  let team: string;
  try {
    team = accessTeam(teamRaw);
  } catch (err) {
    return { error: (err as Error).message };
  }
  const aud = (Array.isArray(audRaw) ? audRaw : audRaw.split(",")).map((a) => a.trim()).filter((a) => a !== "");
  if (aud.length === 0 || aud.some((a) => !/^[0-9a-f]{64}$/i.test(a))) {
    return { error: "RUNMILL_ACCESS_AUD must be the Access application's audience tag (64 hexadecimal digits), or several, comma-separated" };
  }
  let roles: Partial<Record<Role, string[]>> = {};
  if (rolesRaw !== undefined) {
    try {
      roles = typeof rolesRaw === "string" ? JSON.parse(rolesRaw) : rolesRaw;
    } catch {
      return { error: "RUNMILL_ACCESS_ROLES is not JSON: it is { \"admin\": [...], \"operator\": [...], \"viewer\": [...] }" };
    }
  }
  if (roles === null || typeof roles !== "object" || Array.isArray(roles)) {
    return { error: "RUNMILL_ACCESS_ROLES must be an object: { \"admin\": [...], \"operator\": [...], \"viewer\": [...] }" };
  }
  const table: [Role, string[]][] = [];
  for (const [role, entries] of Object.entries(roles)) {
    if (!isRole(role)) return { error: `RUNMILL_ACCESS_ROLES: ${JSON.stringify(role)} is not a role; use admin, operator or viewer` };
    if (!Array.isArray(entries) || entries.some((e) => typeof e !== "string" || !EMAIL_ENTRY.test(e.trim()))) {
      return { error: `RUNMILL_ACCESS_ROLES.${role} must list emails, or "*@domain"` };
    }
    table.push([role, entries.map((e) => e.trim().toLowerCase())]);
  }
  if (defaultRole !== undefined && !isRole(defaultRole)) return { error: 'cloudflareAccess.defaultRole must be "viewer", "operator" or "admin"' };
  const claimed = compileClaims(shared.claimsRaw);
  if ("error" in claimed) return claimed;
  let instance: string | undefined;
  if (shared.instanceRaw !== undefined) {
    if (typeof shared.instanceRaw !== "string" || !INSTANCE_NAME.test(shared.instanceRaw.trim().toLowerCase())) {
      return {
        error:
          `RUNMILL_INSTANCE ${JSON.stringify(shared.instanceRaw)} is not an instance name: lower case letters, digits, ".", "_" and "-", ` +
          "starting with a letter or digit, at most 63",
      };
    }
    instance = shared.instanceRaw.trim().toLowerCase();
  }
  const external = claimed.claims !== undefined || shared.table !== undefined;
  if (external && instance === undefined) {
    return {
      error:
        `Cloudflare Access reads roles from ${claimed.claims !== undefined ? "identity-provider groups" : "the account's role table"}, ` +
        "which name instances: set RUNMILL_INSTANCE (or cloudflareAccess.instance) to this instance's name, such as \"billing\"",
    };
  }
  if (table.every(([, entries]) => entries.length === 0) && defaultRole === undefined && !external) {
    return {
      error:
        "Cloudflare Access gives nobody a role: list emails in RUNMILL_ACCESS_ROLES, read roles from the identity provider " +
        "(RUNMILL_ACCESS_ROLE_CLAIMS) or the account's role table (RUNMILL_ACCESS_ROLES_KV), or set cloudflareAccess.defaultRole",
    };
  }
  table.sort((a, b) => ROLE_ORDER.indexOf(a[0]) - ROLE_ORDER.indexOf(b[0]));
  const issuer = `https://${team}.cloudflareaccess.com`;
  const listRole = (email: string): Role | undefined => {
    const lower = email.trim().toLowerCase();
    const at = lower.lastIndexOf("@");
    if (at <= 0) return undefined;
    const domain = lower.slice(at + 1);
    for (const [role, entries] of table) {
      if (entries.some((e) => e === lower || (e.startsWith("*@") && e.slice(2) === domain))) return role;
    }
    return undefined;
  };
  const roleOf = (email: string): Role | undefined => {
    if (email.trim().lastIndexOf("@") <= 0) return undefined;
    return listRole(email) ?? defaultRole;
  };
  const jwt: CompiledJwt = {
    issuer,
    audience: aud,
    jwksUrl: `${issuer}/cdn-cgi/access/certs`,
    // Read only by the login paths, from Cf-Access-Jwt-Assertion.
    source: { kind: "header", name: "cf-access-jwt-assertion", scheme: null, ambient: true },
    algorithms: ["RS256"],
    toleranceSec: 60,
    requiredClaims: [],
    roleOf: (claims) => (typeof claims.email === "string" ? roleOf(claims.email) ?? null : null),
    idClaim: "sub",
    nameClaims: ["email"],
  };
  return {
    access: {
      team,
      issuer,
      jwt,
      roleOf,
      listRole,
      ...(defaultRole === undefined ? {} : { defaultRole }),
      ...(instance === undefined ? {} : { instance }),
      ...(claimed.claims === undefined ? {} : { claims: claimed.claims }),
      ...(shared.table === undefined ? {} : { table: shared.table }),
    },
  };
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
  /** The issuer's keys could not be fetched and none are held: a 503, never a fall-through. */
  | { unavailable: true }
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
      return { unavailable: true };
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
    role = config.roleOf(claims);
  } catch (err) {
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
