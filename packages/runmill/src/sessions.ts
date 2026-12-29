/**
 * Browser and CLI sessions: their secrets, the cookie that carries a browser
 * session, the per-isolate cache in front of the environment's sign-in hub
 * (`${env}:auth:hub`), and the cross-site check for requests a cookie
 * authenticates.
 *
 * A session's secret is a random value the handler generates and the hub
 * never sees: the hub stores its SHA-256. A request that presents one costs a
 * hub call at most once a minute per isolate; within that minute the isolate
 * answers from its cache, so revoking a session reaches every isolate within
 * 60 seconds. When the hub can't be reached, a lookup that needs it fails
 * (the handler answers 503) rather than reuse an answer older than a minute.
 *
 * Keys (`rmk_`) live in the same hub, behind a cache of their own, and
 * so does the Cloudflare-login bootstrap's closure, which the isolate caches
 * for good once it is closed.
 *
 * Nothing here runs for the env key, a public token, an app or a runner: only
 * a request that presents a session or a key reaches the hub.
 */
import {
  authDOName,
  parseDuration,
  retryDOCall,
  type AuthBootstrap,
  type AuthKeyInput,
  type AuthKeyPatch,
  type AuthKeyRecord,
  type AuthRecord,
  type AuthRowInput,
  type DurationInput,
  type Role,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import type { AuditOptions } from "./audit";
import { isLoopbackHost } from "./env";
import { decodeJwt } from "jose";
import { compileJwt, jwtConfigsOf, RoleUnavailable, type CompiledJwt, type JwtSettings } from "./jwt";
import { openToken } from "./sealed-token";

/** A role, lowest first: `viewer` < `operator` < `admin`. */
export type { Role };

/** Who the host app says a request is, from `authorize`. */
export interface AuthorizeResult {
  /** The app's own id for the person. Runmill names the principal `authorize:<id>`. */
  id: string;
  /** What the dashboard shows: an email, a display name. */
  name?: string;
  role: Role;
  /**
   * How the app recognized the request. `"cookie"` (the default) is a
   * credential the browser sends by itself, so cross-site writes and
   * upgrades are refused and public tokens can't be minted. `"header"` says
   * the app read a header the caller set on purpose, such as its own API
   * token in `Authorization`; only such an answer counts for a request whose
   * `Authorization: Bearer` no Runmill method recognizes.
   */
  via?: "cookie" | "header";
}

/**
 * Ask the host app who a request is. It gets a copy of the request with the
 * same method, URL and headers and no body. Return `null` when the request
 * is nobody the app knows; a throw answers 500 and lets nobody in. Called
 * on every request that needs it, with nothing cached, so keep it cheap.
 */
export type Authorize<E = unknown> = (
  request: Request,
  env: E
) => AuthorizeResult | null | Promise<AuthorizeResult | null>;

/** Session settings, on `createRunmill({ auth })` or a handler's own `auth`, which wins. */
export interface AuthOptions {
  /**
   * Sign people in with the host app's own sessions: return who the request
   * is and their role, or `null`. Configuring it ends keyless open mode,
   * locally too. A handler's own `authorize` wins over `createRunmill`'s.
   */
  authorize?: Authorize<any>;
  /** Where the dashboard sends someone to sign in to the host app. */
  loginUrl?: string;
  /** Where the dashboard's **Sign out** sends someone, to end the host app's session. */
  logoutUrl?: string;
  /**
   * The lowest role that sees run data for a task that names no
   * `dataRole`. Default `"operator"`. Read from `createRunmill`'s `auth`
   * only: each run is stamped with it when it is created.
   */
  dataRole?: Role;
  /**
   * `false` stops `RUNMILL_API_KEY` signing anyone in and signing anything,
   * for a deployment that has moved its people and apps to named keys.
   * `RUNMILL_SIGNING_KEY` must then be set, and differ from it: public
   * tokens, completion URLs and the app protocol are signed with it alone.
   * Sessions that began with the env key end at their next recheck. Read
   * from `createRunmill`'s `auth` only, since the engine signs passes too.
   */
  envKey?: boolean;
  /**
   * Origins, besides the mount's own, whose pages may send cookie-authenticated
   * writes and open WebSockets, for a mount reached under further hostnames.
   */
  allowedOrigins?: string[];
  /**
   * Sign people in with a token from an identity provider or an
   * identity-aware proxy (Auth0, Clerk, WorkOS, Google, Okta, oauth2-proxy,
   * Pomerium, and Cloudflare Access through `cloudflareAccess()`): verified
   * with the issuer's published keys, on every request or, with `signIn`,
   * on Runmill's sign-in path, and mapped to a role. Configuring it ends
   * keyless open mode. A function of the Worker's env is called on the
   * first request under the mount, for settings read from bindings, such as
   * `RUNMILL_ACCESS_AUD`; an empty list configures none.
   */
  jwt?: JwtSettings;
  /**
   * The audit log: how long its entries are kept (`retention`, default
   * `"90d"`), how many it holds at most (`maxEntries`, default 1,000,000),
   * and whether they record the caller's IP address (`ip`, default `false`).
   * `false` writes no log at all; what a run records about who started,
   * canceled and completed it stays on the run either way.
   */
  audit?: AuditOptions | false;
  /**
   * Accept calls through the `RunmillInternal` entrypoint, which only a
   * service binding or `ctx.exports` reaches, at most at `role`: a binding's
   * `props.role` is capped at it, and a binding that names none gets it.
   * Unset or `false`, every call through the entrypoint answers 403. Read
   * from `createRunmill`'s `auth` only.
   */
  internal?: { role: Role } | false;
  sessions?: {
    /** How long a browser session lasts. Default `"24h"`; there is no idle timeout. */
    absolute?: DurationInput;
    /** How long an unused CLI session lasts. Default `"7d"`. */
    cliIdle?: DurationInput;
    /** How long a CLI session lasts at most. Default `"30d"`. */
    cliAbsolute?: DurationInput;
  };
}

/** Lifetimes, resolved to milliseconds. */
export interface SessionLifetimes {
  browser: number;
  cliIdle: number;
  cliAbsolute: number;
  link: number;
}

export const DEFAULT_LIFETIMES: SessionLifetimes = {
  browser: 24 * 3_600_000,
  cliIdle: 7 * 86_400_000,
  cliAbsolute: 30 * 86_400_000,
  link: 2 * 60_000,
};

/**
 * Sessions a Cloudflare login begins, which are shorter because a token with
 * KV write is a weaker proof than a key. Not configurable.
 */
export const CLOUDFLARE_LIFETIMES = {
  browser: 8 * 3_600_000,
  cliIdle: 86_400_000,
  cliAbsolute: 7 * 86_400_000,
} as const;

/** The handler's settings over `createRunmill`'s, field by field. `env` is the Worker's, for a `jwt` function. */
export function resolveAuthOptions(own: AuthOptions | undefined, env: unknown): {
  allowedOrigins: string[];
  lifetimes: SessionLifetimes;
  authorize?: Authorize<any>;
  loginUrl?: string;
  logoutUrl?: string;
  jwt: CompiledJwt[];
} {
  const base = sdkConfig().auth ?? {};
  const sessions = { ...base.sessions, ...own?.sessions };
  const ms = (value: DurationInput | undefined, fallback: number) =>
    value === undefined ? fallback : parseDuration(value);
  const authorize = own?.authorize ?? base.authorize;
  const loginUrl = own?.loginUrl ?? base.loginUrl;
  const logoutUrl = own?.logoutUrl ?? base.logoutUrl;
  return {
    jwt: compileJwt(jwtConfigsOf(own?.jwt ?? base.jwt, env)),
    ...(authorize !== undefined ? { authorize } : {}),
    ...(loginUrl !== undefined ? { loginUrl } : {}),
    ...(logoutUrl !== undefined ? { logoutUrl } : {}),
    allowedOrigins: (own?.allowedOrigins ?? base.allowedOrigins ?? []).map(originOf),
    lifetimes: {
      browser: ms(sessions.absolute, DEFAULT_LIFETIMES.browser),
      cliIdle: ms(sessions.cliIdle, DEFAULT_LIFETIMES.cliIdle),
      cliAbsolute: ms(sessions.cliAbsolute, DEFAULT_LIFETIMES.cliAbsolute),
      link: DEFAULT_LIFETIMES.link,
    },
  };
}

/** An `allowedOrigins` entry as an origin, or a clear error for one that is not an http(s) URL. */
function originOf(value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(`auth.allowedOrigins: ${JSON.stringify(value)} is not an http(s) origin, such as "https://ops.example.com"`);
  }
  return url.origin;
}

// The clock sessions are stamped and checked by. Tests move it.
let clock: () => number = () => Date.now();

/** Replace the session clock, for tests. Returns a function that restores it. */
export function setSessionClock(now: () => number): () => void {
  const previous = clock;
  clock = now;
  return () => {
    clock = previous;
  };
}

export const sessionNow = (): number => clock();

// Secrets

export const BROWSER_PREFIX = "rms_";
export const LINK_PREFIX = "rml_";
export const CLI_PREFIX = "rmc_";
export const KEY_PREFIX = "rmk_";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `n` as `width` base62 digits, most significant first. */
function base62(n: bigint, width: number): string {
  let out = "";
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(width, "0");
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(text: string): number {
  let c = 0xffffffff;
  for (const b of new TextEncoder().encode(text)) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** A new browser session (`rms_`) or sign-in link (`rml_`): 32 random bytes, no checksum. */
export function newSecret(prefix: typeof BROWSER_PREFIX | typeof LINK_PREFIX): string {
  return `${prefix}${base64url(random(32))}`;
}

/**
 * A new CLI session: `rmc_`, 32 random bytes as 43 base62 digits, and a
 * 6-digit base62 CRC32 of those digits, so a mistyped value is refused
 * without a lookup and a secret scanner can recognize one.
 */
export function newCliSecret(): string {
  let n = 0n;
  for (const b of random(32)) n = (n << 8n) | BigInt(b);
  const body = base62(n, 43);
  return `${CLI_PREFIX}${body}${base62(BigInt(crc32(body)), 6)}`;
}

/** Whether a CLI session's checksum matches. A wrong one is refused without I/O. */
export function cliChecksumOk(value: string): boolean {
  if (!/^rmc_[0-9A-Za-z]{49}$/.test(value)) return false;
  const body = value.slice(4, 47);
  return base62(BigInt(crc32(body)), 6) === value.slice(47);
}

/**
 * A new key: `rmk_`, 30 random base62 digits (about 178 bits), and a
 * 6-digit base62 CRC32 of those digits, the layout GitHub uses for its
 * tokens, so a secret scanner can recognize one and a mistyped key is refused
 * without a lookup. Each digit is drawn by rejection sampling, so every one
 * of the 62 is equally likely.
 */
export function newKeySecret(): string {
  let body = "";
  while (body.length < 30) {
    for (const b of random(32)) {
      // 248 is the largest multiple of 62 under 256.
      if (b < 248 && body.length < 30) body += BASE62[b % 62];
    }
  }
  return `${KEY_PREFIX}${body}${base62(BigInt(crc32(body)), 6)}`;
}

/** Whether a key's checksum matches. A wrong one is refused without I/O. */
export function keyChecksumOk(value: string): boolean {
  if (!/^rmk_[0-9A-Za-z]{36}$/.test(value)) return false;
  const body = value.slice(4, 34);
  return base62(BigInt(crc32(body)), 6) === value.slice(34);
}

/** base64url SHA-256: what the hub stores a secret as. */
export async function hashSecret(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

// The cookie

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

/**
 * The cookie's per-mount suffix: the first 8 characters of the base32
 * (RFC 4648 "extended hex", lower case) SHA-256 of the mount's public path,
 * so two mounts on one origin have different cookies and a mount keeps its
 * name across deploys.
 */
export async function mountHash(publicMountUrl: string): Promise<string> {
  const path = new URL(publicMountUrl).pathname.replace(/\/+$/, "") || "/";
  const memo = mountHashes.get(path);
  if (memo !== undefined) return memo;
  const hash = await computeMountHash(path);
  // A Worker serves a mount or two; the bound only stops a stream of odd
  // public URLs from growing the map.
  if (mountHashes.size >= 32) mountHashes.clear();
  mountHashes.set(path, hash);
  return hash;
}

const mountHashes = new Map<string, string>();

async function computeMountHash(path: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path)));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 8) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length === 8) break;
  }
  return out;
}

export interface SessionCookie {
  name: string;
  /** `false` on an `http:` loopback origin, where some browsers refuse a `Secure` cookie. */
  secure: boolean;
}

const httpLoopback = (url: URL) => url.protocol === "http:" && isLoopbackHost(url.hostname);

/**
 * `__Host-runmill-session-<mountHash>`: `Secure`, `Path=/` and no `Domain`, so
 * a sibling subdomain can't set it and no copy with a longer path exists.
 *
 * On a local dev server, where both the request and the mount's public URL
 * are `http:` on loopback, it is `runmill-session-<mountHash>`, without
 * `Secure` or the prefix. Both must be: a TLS proxy on the same host forwards
 * an `http://localhost` request for a public `https:` mount, whose cookie
 * must stay `Secure`.
 *
 * On a plain `http:` origin that isn't loopback (a dev server reached by LAN
 * address), browsers drop the `Secure` cookie, so there is no session there;
 * the dashboard keeps using a key on such a page.
 */
export async function sessionCookie(requestUrl: URL, publicMountUrl: string): Promise<SessionCookie> {
  const hash = await mountHash(publicMountUrl);
  const local = httpLoopback(requestUrl) && httpLoopback(new URL(publicMountUrl));
  return local
    ? { name: `runmill-session-${hash}`, secure: false }
    : { name: `__Host-runmill-session-${hash}`, secure: true };
}

/** Every value the request's `Cookie` header holds under `name`. */
export function cookieValues(req: Request, name: string): string[] {
  const header = req.headers.get("Cookie");
  if (header === null) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}

/** The `Set-Cookie` value that stores `value` for `maxAgeMs`, or clears the cookie with `undefined`. */
export function setCookieHeader(cookie: SessionCookie, value: string | undefined, maxAgeMs = 0): string {
  const maxAge = value === undefined ? 0 : Math.max(0, Math.floor(maxAgeMs / 1000));
  const attrs = [`${cookie.name}=${value ?? ""}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAge}`];
  if (cookie.secure) attrs.splice(2, 0, "Secure");
  return attrs.join("; ");
}

// What a session stands for

/**
 * How a session began, which its recheck re-derives the principal from: the
 * env key (by its hash), an admin key, or a Cloudflare login. A key session's
 * key is its principal's id and its group (`key:<id>`), which revoking the
 * key deletes, so the basis names only the kind, and a sign-in link of any
 * key can be accepted by kind.
 */
export type SessionBasis =
  | { kind: "env-key"; keyHash: string }
  | { kind: "key" }
  | { kind: "cloudflare" }
  /** A login on the sign-in path: holds while the `signIn` configuration of this issuer does, and asks its `role()` again at every recheck. */
  | { kind: "jwt"; issuer: string };

export const KEY_BASIS = JSON.stringify({ kind: "key" } satisfies SessionBasis);
export const CLOUDFLARE_BASIS = JSON.stringify({ kind: "cloudflare" } satisfies SessionBasis);
/** Whether a sign-in session's token still has an audience and the required claims its configuration accepts now. */
function claimsStillAccepted(claims: Record<string, unknown>, method: CompiledJwt): boolean {
  if (method.audience !== null) {
    const aud = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
    if (!aud.some((a) => method.audience!.includes(a as string))) return false;
  }
  for (const [name, values] of method.requiredClaims) {
    const value = Object.hasOwn(claims, name) ? claims[name] : undefined;
    if (typeof value !== "string" || !values.includes(value)) return false;
  }
  return true;
}

/** The basis of a login on the sign-in path, as the rows store it. */
export const jwtBasis = (issuer: string): string => JSON.stringify({ kind: "jwt", issuer } satisfies SessionBasis);

/** How a session began, as a principal names it. */
export type LoginKind = "env-key" | "key" | "cloudflare" | "jwt";

/** The principal a session row stores: everything but how this request presented it. */
export interface StoredPrincipal {
  id: string;
  name?: string;
  role: Role;
  login: LoginKind;
  /**
   * For a login on the sign-in path: the token it signed in with, sealed
   * under the signing secret, which each recheck asks the configuration's
   * `role()` with. Never shown.
   */
  token?: string;
  /** The apps the principal holds grants for, as the key it began with did. A key's grants never change. */
  apps?: readonly string[] | "*";
}

/** A session that resolved, as the handler uses it. */
export interface ResolvedSession {
  id: string;
  kind: "browser" | "cli";
  hash: string;
  principal: StoredPrincipal;
  basis: SessionBasis;
  group: string;
  expiresAt: number;
}

/**
 * The env key as a session basis stores it: hashed, with a label so the hash
 * is of nothing else. Memoized: a Worker has one env key, or two while it
 * rotates.
 */
export function envKeyHash(apiKey: string): Promise<string> {
  let hash = envKeyHashes.get(apiKey);
  if (hash === undefined) {
    if (envKeyHashes.size >= 4) envKeyHashes.clear();
    hash = hashSecret(`runmill-env-key\0${apiKey}`);
    envKeyHashes.set(apiKey, hash);
  }
  return hash;
}

const envKeyHashes = new Map<string, Promise<string>>();

/** The env-key basis, as the JSON a row stores, that a session begun with `apiKey` has. */
export async function envKeyBasis(apiKey: string): Promise<string> {
  const basis: SessionBasis = { kind: "env-key", keyHash: await envKeyHash(apiKey) };
  return JSON.stringify(basis);
}

// The isolate's cache

const CACHE_MS = 60_000;
const CACHE_MAX = 1_000;

interface Cached<T> {
  at: number;
  value: T;
}

/** A small LRU: a `Map` keeps insertion order, and a hit is moved to the end. */
class Lru<T> {
  readonly #max: number;
  readonly #map = new Map<string, Cached<T>>();
  constructor(max: number) {
    this.#max = max;
  }
  get(key: string, now: number): T | undefined {
    const hit = this.#map.get(key);
    if (hit === undefined) return undefined;
    this.#map.delete(key);
    if (now - hit.at >= CACHE_MS || now < hit.at) return undefined;
    this.#map.set(key, hit);
    return hit.value;
  }
  set(key: string, value: T, now: number): void {
    this.#map.delete(key);
    this.#map.set(key, { at: now, value });
    while (this.#map.size > this.#max) this.#map.delete(this.#map.keys().next().value!);
  }
  delete(key: string): void {
    this.#map.delete(key);
  }
  clear(): void {
    this.#map.clear();
  }
}

const known = new Lru<ResolvedSession>(CACHE_MAX);
const unknown = new Lru<true>(CACHE_MAX);

/** Forget every cached session, for tests that stand in for another isolate. */
export function clearSessionCache(): void {
  known.clear();
  unknown.clear();
  knownKeys.clear();
  unknownKeys.clear();
  bootstraps.clear();
}

/** The hub the environment's sessions live in, as the handler calls it. */
interface AuthHubStub {
  authCreate(args: {
    env: string;
    now: number;
    rows: AuthRowInput[];
    end?: string;
    parent?: string;
    close?: { by: string; reason: "jwt" };
  }): Promise<{ ids: string[]; hashes?: string[]; closed?: true } | { refused: "revoked" | "closed" | "ended" }>;
  authExchange(args: {
    env: string;
    now: number;
    link: string;
    bases: string[];
    session: Omit<AuthRowInput, "kind" | "principal" | "group" | "basis" | "sessionUntil">;
    end?: string;
  }): Promise<AuthRecord | undefined>;
  authLookup(args: { env: string; now: number; hash: string }): Promise<AuthRecord | undefined>;
  authRevoke(args: { env: string; hash?: string; id?: string; group?: string; principal?: string }): Promise<{
    hashes: string[];
  }>;
  authList(args: { env: string; now: number; principal?: string }): Promise<AuthRecord[]>;
  authBootstrap(args: { env: string }): Promise<AuthBootstrap>;
  authCloseBootstrap(args: {
    env: string;
    now: number;
    by: string;
    reason?: "closed" | "authorize" | "jwt";
  }): Promise<{ closed: boolean; hashes: string[] }>;
  authCloudflareLogin(args: {
    env: string;
    now: number;
    verifier: string;
    spentUntil: number;
    rows: AuthRowInput[];
  }): Promise<{ ids: string[] } | { refused: "closed" | "spent" }>;
  authKeyCreate(args: {
    env: string;
    now: number;
    key: AuthKeyInput;
    caller?: { group?: string; session?: string };
  }): Promise<{ key: AuthKeyRecord; closed: boolean; hashes: string[] } | { refused: "revoked" | "closed" | "ended" }>;
  authKeyLookup(args: { env: string; hash: string; now: number }): Promise<AuthKeyRecord | undefined>;
  authKeyList(args: { env: string }): Promise<AuthKeyRecord[]>;
  authKeyUpdate(args: {
    env: string;
    now: number;
    id: string;
    patch: AuthKeyPatch;
    caller?: { group?: string; session?: string };
  }): Promise<{ key: AuthKeyRecord; hash: string } | { refused: "revoked" | "closed" | "ended" } | undefined>;
  authKeyRevoke(args: {
    env: string;
    now: number;
    id: string;
    by: string;
    caller?: { group?: string; session?: string };
  }): Promise<{ revoked: boolean; hash?: string; hashes: string[] } | { refused: "revoked" | "closed" | "ended" }>;
}

/**
 * What the caller of a key write stands on, which the hub checks in the same
 * write: its key's or session's group, and its session's hash. `keyHash` is
 * the hash of the key it presented, evicted from this isolate on a refusal.
 */
export interface KeyWriteCaller {
  group?: string;
  session?: string;
  keyHash?: string;
}

const knownKeys = new Lru<AuthKeyRecord>(CACHE_MAX);
const unknownKeys = new Lru<true>(CACHE_MAX);

/**
 * Each environment's bootstrap as this isolate last saw it: closed for the
 * isolate's life, since nothing reopens it, and open for a minute.
 */
const bootstraps = new Map<string, { closed: true } | { closed: false; at: number }>();

/** The Cloudflare-login bootstrap as the sign-in routes report it. */
export type BootstrapState = "open" | "closed";

/** Thrown when the sign-in hub can't be reached. The handler answers 503. */
export class SessionStoreUnavailable extends Error {
  override readonly name = "SessionStoreUnavailable";
}

/** A sign-in session's `role()` couldn't be asked at its recheck: a 503 with this message, and the session is kept. */
export class SignInRoleUnavailable extends SessionStoreUnavailable {}

/**
 * One environment's sessions and keys, for one request. `apiKey` is the env
 * key the deployment has now, which an env-key session is rechecked against;
 * `cloudflareLogin` is whether this deployment offers Cloudflare login at all
 * (production, with `RUNMILL_LOGIN_KV` bound), which a Cloudflare session
 * needs; `signIn` is the `jwt` configuration that signs in on the sign-in
 * path and the signing secret its sessions keep their token sealed under,
 * undefined while there is none, which ends every such session.
 */
export class SessionStore {
  readonly #ns: DurableObjectNamespace;
  readonly #env: string;
  readonly #apiKey: string | undefined;
  readonly #cloudflareLogin: boolean;
  readonly #signIn: { method: CompiledJwt; secret: string } | undefined;

  constructor(
    ns: DurableObjectNamespace,
    env: string,
    apiKey: string | undefined,
    opts: { cloudflareLogin?: boolean; signIn?: { method: CompiledJwt; secret: string } } = {}
  ) {
    this.#ns = ns;
    this.#env = env;
    this.#apiKey = apiKey;
    this.#cloudflareLogin = opts.cloudflareLogin === true;
    this.#signIn = opts.signIn;
  }

  #hub(): AuthHubStub {
    return this.#ns.get(this.#ns.idFromName(authDOName(this.#env))) as unknown as AuthHubStub;
  }

  async #call<T>(fn: (hub: AuthHubStub) => Promise<T>): Promise<T> {
    try {
      return await retryDOCall(() => fn(this.#hub()));
    } catch (err) {
      console.warn("[runmill] the sign-in hub could not be reached", err);
      throw new SessionStoreUnavailable("could not reach this environment's sessions; try again shortly");
    }
  }

  /**
   * The session a secret names, from the cache when it was checked within a
   * minute, else from the hub, which also rechecks its basis. Undefined for
   * an unknown, expired or revoked value, or one whose basis no longer holds.
   * A cached session is checked against the env key again, so a rotation
   * reaches an isolate at once, not within the minute.
   */
  async resolve(secret: string, kind: "browser" | "cli"): Promise<ResolvedSession | undefined> {
    const hash = await hashSecret(secret);
    const now = clock();
    const key = `${this.#env}\0${hash}`;
    const hit = known.get(key, now);
    if (hit !== undefined) {
      const current = await this.#current(hit, false);
      if (current === undefined) {
        known.delete(key);
        return undefined;
      }
      return current.kind === kind && current.expiresAt > now ? current : undefined;
    }
    if (unknown.get(key, now) !== undefined) return undefined;
    const record = await this.#call((hub) => hub.authLookup({ env: this.#env, now, hash }));
    const resolved = record === undefined ? undefined : await this.#recheck(record, hash);
    if (resolved === undefined) unknown.set(key, true, now);
    else known.set(key, resolved, now);
    return resolved?.kind === kind ? resolved : undefined;
  }

  /** Re-derive a row's principal from current state: an env-key session needs the same env key. */
  async #recheck(record: AuthRecord, hash: string): Promise<ResolvedSession | undefined> {
    if (record.kind === "link") return undefined;
    let principal: StoredPrincipal;
    let basis: SessionBasis;
    try {
      principal = JSON.parse(record.principal) as StoredPrincipal;
      basis = JSON.parse(record.basis) as SessionBasis;
    } catch {
      return undefined;
    }
    return this.#current({ id: record.id, kind: record.kind, hash, principal, basis, group: record.group, expiresAt: record.expiresAt }, true);
  }

  /**
   * A session as it stands now: undefined when its basis no longer holds,
   * and a sign-in session with the role its configuration's `role()` gives
   * now, asked at a `fresh` recheck (a hub lookup, once a minute per
   * isolate), so a role change applies at the next recheck and `null` ends
   * the session. A `role()` that throws, or can't ask, answers 503 and keeps
   * the session for the next recheck.
   */
  async #current(session: ResolvedSession, fresh: boolean): Promise<ResolvedSession | undefined> {
    if (!(await this.#basisHolds(session.basis))) return undefined;
    if (session.basis.kind !== "jwt" || !fresh) return session;
    const role = await this.#signInRole(session.principal);
    if (role === undefined) {
      // Ended for good: a role given back later signs in again, rather than
      // bringing this session back.
      try {
        await this.revoke({ hash: session.hash });
      } catch (err) {
        if (!(err instanceof SessionStoreUnavailable)) throw err;
      }
      return undefined;
    }
    return role === session.principal.role ? session : { ...session, principal: { ...session.principal, role } };
  }

  /**
   * The role a sign-in principal has now, from its sealed token: undefined
   * for none, or a token that doesn't open (sealed under another secret).
   * Throws {@link SessionStoreUnavailable} when `role()` throws or can't ask.
   */
  async #signInRole(principal: StoredPrincipal): Promise<Role | undefined> {
    const { method, secret } = this.#signIn!;
    const token = principal.token === undefined ? undefined : await openToken(secret, principal.token, principal.id);
    if (token === undefined) return undefined;
    let claims;
    try {
      claims = decodeJwt(token);
    } catch {
      return undefined;
    }
    // The configuration's audience and required claims may have changed
    // since sign-in (a cutover to another Access application): a token they
    // no longer accept ends the session.
    if (!claimsStillAccepted(claims, method)) return undefined;
    try {
      return (await method.roleOf(claims, token)) ?? undefined;
    } catch (err) {
      if (err instanceof RoleUnavailable) throw new SignInRoleUnavailable(err.message);
      console.error("[runmill] auth.jwt role() threw at a session's recheck; the request is refused and the session kept", err);
      throw new SignInRoleUnavailable("could not decide this session's role; try again shortly");
    }
  }

  /**
   * Whether a session's basis holds now:
   *
   * - an env-key session needs the env key the Worker has;
   * - a key session needs its row, which revoking the key deletes;
   * - a Cloudflare session needs its row, which closing the bootstrap
   *   deletes, and a deployment that still offers Cloudflare login. An
   *   isolate that knows the bootstrap closed refuses one at once.
   *
   * The rows are the source of truth, not this isolate's caches: the hub
   * refuses at lookup, exchange and create a row whose key is revoked or
   * whose bootstrap is closed, so a cache that hasn't heard yet bounds how
   * long an existing session is accepted (a minute), never what is made.
   */
  async #basisHolds(basis: SessionBasis): Promise<boolean> {
    switch (basis?.kind) {
      case "env-key":
        return this.#apiKey !== undefined && basis.keyHash === (await envKeyHash(this.#apiKey));
      case "key":
        return true;
      case "cloudflare":
        return this.#cloudflareLogin && bootstraps.get(this.#env)?.closed !== true;
      case "jwt":
        return this.#signIn !== undefined && this.#signIn.method.issuer === basis.issuer;
      default:
        return false;
    }
  }

  /**
   * The bases a sign-in link may still sign in from, as the JSON rows store
   * them: the current env key's, a key's (revoking a key deletes its links
   * with its sessions), and a Cloudflare login's while it is offered.
   */
  async #bases(): Promise<string[]> {
    const bases = this.#apiKey === undefined ? [] : [await envKeyBasis(this.#apiKey)];
    bases.push(KEY_BASIS);
    if (await this.#basisHolds({ kind: "cloudflare" })) bases.push(CLOUDFLARE_BASIS);
    if (this.#signIn !== undefined) bases.push(jwtBasis(this.#signIn.method.issuer));
    return bases;
  }

  /**
   * Create the outputs of one login in one call, ending the session `end`
   * names. The hub checks in the same write that what the login stood on
   * still holds: the key (`keyHash`, the hash of the key presented), the
   * bootstrap, and `parent`, the hash of the CLI session that authorized it.
   * A refusal also evicts this isolate's stale answer, so the next request
   * asks the hub.
   */
  async create(
    rows: AuthRowInput[],
    opts: { end?: string; parent?: string; keyHash?: string; close?: { by: string; reason: "jwt" } } = {}
  ): Promise<{ ids: string[]; closed?: boolean } | { refused: "revoked" | "closed" | "ended" }> {
    const { end, parent, close } = opts;
    const result = await this.#call((hub) =>
      hub.authCreate({ env: this.#env, now: clock(), rows, end, parent, ...(close === undefined ? {} : { close }) })
    );
    if ("refused" in result) {
      if (result.refused === "closed") this.#markClosed();
      if (opts.keyHash !== undefined) knownKeys.delete(`${this.#env}\0${opts.keyHash}`);
      if (parent !== undefined) this.forget([parent]);
      return result;
    }
    if (end !== undefined) this.forget([end]);
    // Closing the bootstrap in the same write ended every Cloudflare session.
    if (close !== undefined) {
      this.#markClosed();
      this.forget(result.hashes ?? []);
    }
    return result.closed === true ? { ids: result.ids, closed: true } : { ids: result.ids };
  }

  /**
   * Spend a sign-in link into a browser session. Undefined when the link is
   * unknown, spent or expired, or began with an env key the Worker no longer
   * has; then the session `end` names is left as it was.
   */
  async exchange(
    link: string,
    session: Omit<AuthRowInput, "kind" | "principal" | "group" | "basis" | "sessionUntil">,
    end?: string
  ): Promise<AuthRecord | undefined | { orphan: AuthRecord }> {
    const linkHash = await hashSecret(link);
    const bases = await this.#bases();
    const now = clock();
    const record = await this.#call((hub) => hub.authExchange({ env: this.#env, now, link: linkHash, bases, session, end }));
    if (record !== undefined && end !== undefined) this.forget([end]);
    if (record === undefined || this.#signIn === undefined || record.basis !== jwtBasis(this.#signIn.method.issuer)) return record;
    // A link a sign-in session minted signs in as the role `role()` gives
    // now. One with no role any more is refused: the link is spent already,
    // and the session the exchange just made ends at once, before any cookie
    // names it.
    let principal: StoredPrincipal | undefined;
    try {
      principal = JSON.parse(record.principal) as StoredPrincipal;
    } catch {
      principal = undefined;
    }
    let role: Role | undefined;
    if (principal !== undefined) {
      try {
        role = await this.#signInRole(principal);
      } catch (err) {
        if (!(err instanceof SessionStoreUnavailable)) throw err;
        // `role()` can't be asked now: the session keeps the role the link
        // was minted with, and its first use rechecks (it isn't cached
        // here), answering 503 until it can be asked.
        return record;
      }
    }
    if (role === undefined) {
      try {
        await this.revoke({ hash: session.hash });
      } catch (err) {
        if (!(err instanceof SessionStoreUnavailable)) throw err;
        // The session row stays until it expires. No cookie names it, and
        // its recheck finds no role, so it signs nobody in; the
        // caller records it, so it can be found and revoked by hand.
        return { orphan: record };
      }
      return undefined;
    }
    return role === principal!.role ? record : { ...record, principal: JSON.stringify({ ...principal!, role }) };
  }

  /** Delete sessions, and forget them in this isolate at once. Returns how many ended. */
  async revoke(args: { hash?: string; id?: string; group?: string; principal?: string }): Promise<number> {
    const { hashes } = await this.#call((hub) => hub.authRevoke({ env: this.#env, ...args }));
    this.forget(hashes);
    return hashes.length;
  }

  async list(principal?: string): Promise<AuthRecord[]> {
    return this.#call((hub) => hub.authList({ env: this.#env, now: clock(), principal }));
  }

  // Keys

  /**
   * The key a secret is, from the cache when it was checked within a minute,
   * else from the hub. Undefined for an unknown, revoked or expired key; a
   * value whose checksum is wrong never reaches the hub. A cached key past
   * its expiry is refused at once, not within the minute.
   */
  async resolveKey(secret: string): Promise<AuthKeyRecord | undefined> {
    if (!keyChecksumOk(secret)) return undefined;
    const hash = await hashSecret(secret);
    const now = clock();
    const cacheKey = `${this.#env}\0${hash}`;
    const hit = knownKeys.get(cacheKey, now);
    if (hit !== undefined) {
      if (hit.expiresAt === undefined || hit.expiresAt > now) return hit;
      knownKeys.delete(cacheKey);
      return undefined;
    }
    if (unknownKeys.get(cacheKey, now) !== undefined) return undefined;
    const record = await this.#call((hub) => hub.authKeyLookup({ env: this.#env, hash, now }));
    if (record === undefined) unknownKeys.set(cacheKey, true, now);
    else knownKeys.set(cacheKey, record, now);
    return record;
  }

  /**
   * Create a key. An admin key closes the Cloudflare-login bootstrap in the
   * same write. Returns the key, once, with the record and how many
   * Cloudflare sessions closing the bootstrap ended.
   */
  async createKey(args: {
    name: string;
    role: Role;
    apps?: readonly string[] | "*";
    expiresAt?: number;
    createdBy: string;
    /**
     * What the caller stands on, which the hub checks in the same write:
     * its key's or session's group, and its session's hash. `keyHash` is the
     * hash of the key it presented, evicted from this isolate on a refusal.
     */
    caller?: { group?: string; session?: string; keyHash?: string };
  }): Promise<{ secret: string; key: AuthKeyRecord; closed: boolean; ended: number } | { refused: "revoked" | "closed" | "ended" }> {
    const secret = newKeySecret();
    const hash = await hashSecret(secret);
    const { keyHash, ...caller } = args.caller ?? {};
    const result = await this.#call((hub) =>
      hub.authKeyCreate({
        env: this.#env,
        now: clock(),
        key: {
          hash,
          name: args.name,
          role: args.role,
          ...(args.apps === undefined ? {} : { apps: args.apps }),
          ...(args.expiresAt === undefined ? {} : { expiresAt: args.expiresAt }),
          createdBy: args.createdBy,
        },
        caller,
      })
    );
    if ("refused" in result) {
      if (result.refused === "closed") this.#markClosed();
      if (keyHash !== undefined) knownKeys.delete(`${this.#env}\0${keyHash}`);
      if (caller.session !== undefined) this.forget([caller.session]);
      return result;
    }
    if (args.role === "admin") this.#markClosed();
    this.forget(result.hashes);
    unknownKeys.delete(`${this.#env}\0${hash}`);
    return { secret, key: result.key, closed: result.closed, ended: result.hashes.length };
  }

  async listKeys(): Promise<AuthKeyRecord[]> {
    return this.#call((hub) => hub.authKeyList({ env: this.#env }));
  }

  /**
   * Rename a key or change its expiry. This isolate forgets the key at once,
   * so a shortened expiry applies here now; other isolates within a minute.
   */
  async updateKey(
    id: string,
    patch: AuthKeyPatch,
    who: KeyWriteCaller = {}
  ): Promise<AuthKeyRecord | { refused: "revoked" | "closed" | "ended" } | undefined> {
    const { keyHash: _keyHash, ...caller } = who;
    const result = await this.#call((hub) => hub.authKeyUpdate({ env: this.#env, now: clock(), id, patch, caller }));
    if (result === undefined) return undefined;
    if ("refused" in result) return this.#refusedCaller(result, who);
    // Both ways: an expiry taken off must not stay refused here from the
    // negative cache, nor a shortened one stay accepted.
    knownKeys.delete(`${this.#env}\0${result.hash}`);
    unknownKeys.delete(`${this.#env}\0${result.hash}`);
    return result.key;
  }

  /**
   * Revoke a key and end its sessions. This isolate forgets both at once;
   * others stop accepting them within a minute.
   */
  async revokeKey(
    id: string,
    by: string,
    who: KeyWriteCaller = {}
  ): Promise<{ revoked: boolean; ended: number } | { refused: "revoked" | "closed" | "ended" }> {
    const { keyHash: _keyHash, ...caller } = who;
    const result = await this.#call((hub) => hub.authKeyRevoke({ env: this.#env, now: clock(), id, by, caller }));
    if ("refused" in result) return this.#refusedCaller(result, who);
    if (result.hash !== undefined) knownKeys.delete(`${this.#env}\0${result.hash}`);
    this.forget(result.hashes);
    return { revoked: result.revoked, ended: result.hashes.length };
  }

  /** A key write refused for its caller: this isolate forgets what it held of the caller, so the next request asks the hub. */
  #refusedCaller<R extends { refused: "revoked" | "closed" | "ended" }>(result: R, who: KeyWriteCaller): R {
    if (result.refused === "closed") this.#markClosed();
    if (who.keyHash !== undefined) knownKeys.delete(`${this.#env}\0${who.keyHash}`);
    if (who.session !== undefined) this.forget([who.session]);
    return result;
  }

  // The Cloudflare-login bootstrap

  /**
   * Whether the bootstrap is open: from the isolate's cache when it is known
   * closed (for good) or was seen open within a minute, else from the hub.
   * `fresh` asks the hub unless it is known closed.
   * The call that signs someone in checks the hub's row itself.
   */
  async bootstrap(opts: { fresh?: boolean } = {}): Promise<BootstrapState> {
    const cached = bootstraps.get(this.#env);
    const now = clock();
    if (cached?.closed === true) return "closed";
    if (opts.fresh !== true && cached !== undefined && now - cached.at < CACHE_MS && now >= cached.at) return "open";
    const state = await this.#call((hub) => hub.authBootstrap({ env: this.#env }));
    if (state.closed) this.#markClosed();
    else this.#remember({ closed: false, at: now });
    return state.closed ? "closed" : "open";
  }

  /**
   * Close the bootstrap, ending every Cloudflare session: by hand, or because
   * the host app's `authorize` signed an admin in.
   */
  async closeBootstrap(by: string, reason: "closed" | "authorize" | "jwt" = "closed"): Promise<{ closed: boolean; ended: number }> {
    const result = await this.#call((hub) => hub.authCloseBootstrap({ env: this.#env, now: clock(), by, reason }));
    this.#markClosed();
    this.forget(result.hashes);
    return { closed: result.closed, ended: result.hashes.length };
  }

  /**
   * Spend a Cloudflare-login verifier's hash and create the login's rows, in
   * one call. `closed` and `spent` say why nothing was created.
   */
  async cloudflareLogin(args: { verifier: string; spentUntil: number; rows: AuthRowInput[] }): Promise<
    { ids: string[] } | { refused: "closed" | "spent" }
  > {
    const result = await this.#call((hub) => hub.authCloudflareLogin({ env: this.#env, now: clock(), ...args }));
    if ("refused" in result && result.refused === "closed") this.#markClosed();
    return result;
  }

  #markClosed(): void {
    this.#remember({ closed: true });
  }

  #remember(state: { closed: true } | { closed: false; at: number }): void {
    // A Worker serves an environment or two; the bound only stops a stream
    // of environment names from growing the map.
    if (!bootstraps.has(this.#env) && bootstraps.size >= 32) bootstraps.clear();
    bootstraps.set(this.#env, state);
  }

  /** Drop hashes from this isolate's cache. Other isolates notice within a minute. */
  forget(hashes: string[]): void {
    for (const hash of hashes) {
      known.delete(`${this.#env}\0${hash}`);
      unknown.delete(`${this.#env}\0${hash}`);
    }
  }
}

// Cross-site requests

/**
 * Whether a request a cookie authenticates came from a page on another site,
 * for every method that changes state and every WebSocket upgrade:
 *
 * 1. `Origin`, when present, must be the mount's public origin, the
 *    request's own origin, or one of `allowedOrigins`. `null` never passes.
 * 2. Otherwise `Sec-Fetch-Site`, when present, must be `same-origin` or `none`.
 * 3. Otherwise the request is refused: every browser sends `Origin` on these
 *    requests, and a client outside one can send it, or use a key.
 */
/**
 * The 403 for a request `crossSiteCookieRequest` refuses, naming the origin
 * it expected: the mount's public origin, and the request's own when that
 * differs (a direct `workers.dev` request beside a `RUNMILL_PUBLIC_URL`).
 * `publicOnly` names the public origin alone, for a caller that hasn't
 * authenticated: behind a proxy, the request's own origin is the Worker's
 * internal one.
 */
export function crossSiteRefused(url: URL, publicMountUrl: string, opts: { publicOnly?: boolean } = {}): Response {
  const expected = new URL(publicMountUrl).origin;
  const origins = url.origin === expected || opts.publicOnly === true ? expected : `${expected} or ${url.origin}`;
  return Response.json(
    {
      error: "cross-site request refused",
      hint:
        `a request signed in with the session cookie must come from a page on ${origins}, with its Origin header; ` +
        `set RUNMILL_PUBLIC_URL to the origin the page is served from, add another origin to auth.allowedOrigins, or send an API key as the Bearer instead`,
    },
    { status: 403 }
  );
}

/**
 * Whether a browser at `origin` (the `Origin` header) would drop `cookie`: a
 * `Secure` cookie set for a page on plain `http:` that isn't loopback.
 * Browsers store `Secure` cookies only from secure origins, and treat
 * loopback as one.
 */
export function cookieWouldBeDropped(origin: string | null, cookie: SessionCookie): boolean {
  if (!cookie.secure || origin === null) return false;
  let from: URL;
  try {
    from = new URL(origin);
  } catch {
    return false;
  }
  return from.protocol === "http:" && !isLoopbackHost(from.hostname);
}

export function crossSiteCookieRequest(
  req: Request,
  url: URL,
  publicMountUrl: string,
  allowedOrigins: readonly string[]
): boolean {
  const upgrade = req.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (!upgrade && (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS")) return false;
  const origin = req.headers.get("Origin");
  if (origin !== null) {
    let from: string;
    try {
      from = new URL(origin).origin;
    } catch {
      return true;
    }
    if (from === "null") return true;
    return from !== new URL(publicMountUrl).origin && from !== url.origin && !allowedOrigins.includes(from);
  }
  const site = req.headers.get("Sec-Fetch-Site");
  if (site !== null) return site !== "same-origin" && site !== "none";
  return true;
}
