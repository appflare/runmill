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
 * Nothing here runs for the env key, a public token, an app or a runner: only
 * a request that presents a session reaches the hub.
 */
import {
  authDOName,
  parseDuration,
  retryDOCall,
  type AuthRecord,
  type AuthRowInput,
  type DurationInput,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import { isLoopbackHost } from "./env";

/** Session settings, on `createRunmill({ auth })` or a handler's own `auth`, which wins. */
export interface AuthOptions {
  /**
   * Origins, besides the mount's own, whose pages may send cookie-authenticated
   * writes and open WebSockets, for a mount reached under further hostnames.
   */
  allowedOrigins?: string[];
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

/** The handler's settings over `createRunmill`'s, field by field. */
export function resolveAuthOptions(own: AuthOptions | undefined): {
  allowedOrigins: string[];
  lifetimes: SessionLifetimes;
} {
  const base = sdkConfig().auth ?? {};
  const sessions = { ...base.sessions, ...own?.sessions };
  const ms = (value: DurationInput | undefined, fallback: number) =>
    value === undefined ? fallback : parseDuration(value);
  return {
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

/** How a session began, which its recheck re-derives the principal from. */
export type SessionBasis = { kind: "env-key"; keyHash: string };

/** The principal a session row stores: everything but how this request presented it. */
export interface StoredPrincipal {
  id: string;
  name?: string;
  role: "viewer" | "operator" | "admin";
  login: "env-key";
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
}

/** The hub the environment's sessions live in, as the handler calls it. */
interface AuthHubStub {
  authCreate(args: { env: string; now: number; rows: AuthRowInput[]; end?: string }): Promise<{ ids: string[] }>;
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
}

/** Thrown when the sign-in hub can't be reached. The handler answers 503. */
export class SessionStoreUnavailable extends Error {
  override readonly name = "SessionStoreUnavailable";
}

/**
 * One environment's sessions, for one request. `apiKey` is the env key the
 * deployment has now, which an env-key session is rechecked against.
 */
export class SessionStore {
  readonly #ns: DurableObjectNamespace;
  readonly #env: string;
  readonly #apiKey: string | undefined;

  constructor(ns: DurableObjectNamespace, env: string, apiKey: string | undefined) {
    this.#ns = ns;
    this.#env = env;
    this.#apiKey = apiKey;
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
      if (!(await this.#basisHolds(hit.basis))) {
        known.delete(key);
        return undefined;
      }
      return hit.kind === kind && hit.expiresAt > now ? hit : undefined;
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
    if (!(await this.#basisHolds(basis))) return undefined;
    return { id: record.id, kind: record.kind, hash, principal, basis, group: record.group, expiresAt: record.expiresAt };
  }

  /** Whether a session's basis holds now: an env-key session needs the env key the Worker has. */
  async #basisHolds(basis: SessionBasis): Promise<boolean> {
    if (basis?.kind !== "env-key") return false;
    return this.#apiKey !== undefined && basis.keyHash === (await envKeyHash(this.#apiKey));
  }

  /** The bases a session may begin from now, as the JSON rows store: the current env key's, if any. */
  async #bases(): Promise<string[]> {
    return this.#apiKey === undefined ? [] : [await envKeyBasis(this.#apiKey)];
  }

  /** Create the outputs of one login in one call, ending the session `end` names. */
  async create(rows: AuthRowInput[], end?: string): Promise<string[]> {
    if (end !== undefined) this.forget([end]);
    const { ids } = await this.#call((hub) => hub.authCreate({ env: this.#env, now: clock(), rows, end }));
    return ids;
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
  ): Promise<AuthRecord | undefined> {
    const linkHash = await hashSecret(link);
    const bases = await this.#bases();
    const now = clock();
    const record = await this.#call((hub) => hub.authExchange({ env: this.#env, now, link: linkHash, bases, session, end }));
    if (record !== undefined && end !== undefined) this.forget([end]);
    return record;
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
