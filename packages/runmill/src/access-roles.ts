/**
 * Where a Cloudflare Access identity's role on this instance comes from,
 * beyond the per-instance email lists (design §4.3, "Roles shared across
 * instances", issue #93):
 *
 * - **Identity-provider groups**, read from Access's `get-identity` with the
 *   identity's application token, at sign-in and at every recheck. A value
 *   `runmill:<instance>:<role>` gives a role on that instance, and
 *   `runmill:*:<role>` on every instance. The token's own `custom` claim is
 *   never read for this: Access trims it past about 1 KB.
 * - **The account's role table**, in a Workers KV namespace every instance
 *   on the account binds (`RUNMILL_ACCESS_ROLES_KV`): one entry per email or
 *   `*@domain`, mapping instance names (or `*`) to roles. Super-admins
 *   (`*:admin`) edit it from any instance's dashboard.
 *
 * The highest role any source gives wins. Each source fails closed: when
 * `get-identity` or the table can't be read, the request is answered 503 and
 * nobody is given a role, lower or otherwise. When `get-identity` says the
 * token is no longer valid (the Access session was revoked), the identity
 * has no role at all, whatever the other sources say.
 *
 * A session keeps its identity's application token to ask `get-identity`
 * again, sealed with AES-GCM under a key derived from the deployment's
 * signing secret, so the sign-in hub's storage alone can't replay it.
 */
import { isRole, roleMeets, type Role } from "@runmill/engine";
import { ACCESS_EMAIL_ENTRY } from "./access-names";
import { claimAt, INSTANCE_NAME, type CompiledAccess } from "./jwt";

/** The roles the shared sources give an identity: on this instance (`here`, `*` included), and on every instance (`star`). */
export interface ExternalRoles {
  here?: Role;
  star?: Role;
}

/** What asking the shared sources came to. */
export type ExternalAnswer = ExternalRoles | { gone: true };

/** A shared source couldn't be read: the request is answered 503, and nobody is let in on a guess. */
export class AccessRolesUnavailable extends Error {
  override readonly name = "AccessRolesUnavailable";
}

const ROLE_ORDER: Role[] = ["viewer", "operator", "admin"];

/** The higher of two roles, either of which may be missing. */
export function higherRole(a: Role | undefined, b: Role | undefined): Role | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return ROLE_ORDER.indexOf(a) >= ROLE_ORDER.indexOf(b) ? a : b;
}

// get-identity

let identityFetch: typeof fetch | undefined;

/** Replace the fetch `get-identity` is asked with, for tests. Returns a function that restores it. */
export function setAccessIdentityFetch(fn: typeof fetch | undefined): () => void {
  const previous = identityFetch;
  identityFetch = fn;
  return () => {
    identityFetch = previous;
  };
}

/** How long `get-identity` may take. */
const IDENTITY_TIMEOUT_MS = 5_000;
/** The largest identity read. */
const MAX_IDENTITY_BYTES = 256 * 1024;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * The identity Access holds for an application token, from
 * `https://<team>.cloudflareaccess.com/cdn-cgi/access/get-identity`. `gone`
 * when Access refuses the token (a revoked or ended Access session); throws
 * {@link AccessRolesUnavailable} when it can't be asked.
 */
export async function getIdentity(team: string, token: string): Promise<{ identity: Record<string, unknown> } | { gone: true }> {
  if (!JWT_SHAPE.test(token)) return { gone: true };
  const url = `https://${team}.cloudflareaccess.com/cdn-cgi/access/get-identity`;
  let res: Response;
  try {
    res = await (identityFetch ?? fetch)(url, {
      headers: { Cookie: `CF_Authorization=${token}`, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(`[runmill] could not reach ${url}`, err);
    throw new AccessRolesUnavailable("could not reach Cloudflare Access to read this person's groups; try again shortly");
  }
  // A redirect to the login page, or a refusal: Access no longer accepts the token.
  if ((res.status >= 300 && res.status < 400) || res.status === 400 || res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    return { gone: true };
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    console.warn(`[runmill] ${url} answered ${res.status}`);
    throw new AccessRolesUnavailable(`Cloudflare Access answered ${res.status} for this person's groups; try again shortly`);
  }
  const text = await res.text();
  let identity: unknown;
  try {
    identity = text.length > MAX_IDENTITY_BYTES ? undefined : JSON.parse(text);
  } catch {
    identity = undefined;
  }
  if (identity === null || typeof identity !== "object" || Array.isArray(identity)) {
    throw new AccessRolesUnavailable("Cloudflare Access answered with something that isn't an identity; try again shortly");
  }
  return { identity: identity as Record<string, unknown> };
}

/**
 * A group's values: a string, or the `name` of a group object (Access lists
 * groups as `{ id, name, email }`). Whoever may name a group in the identity
 * provider may grant these roles, so only a provider where that is the
 * admins' alone should be read this way (see the guide).
 */
function groupValues(value: unknown): string[] {
  const one = (v: unknown): string[] => {
    if (typeof v === "string") return [v];
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const name = (v as Record<string, unknown>).name;
      return typeof name === "string" ? [name] : [];
    }
    return [];
  };
  if (Array.isArray(value)) return value.flatMap(one);
  if (typeof value === "string") return value.split(/[\s,]+/).filter((v) => v !== "");
  return one(value);
}

/**
 * The roles group values give: `<prefix><instance>:<role>` on `instance`,
 * `<prefix>*:<role>` everywhere, compared in lower case. Anything else is
 * ignored.
 */
export function rolesFromGroups(values: readonly string[], prefix: string, instance: string): ExternalRoles {
  const out: ExternalRoles = {};
  for (const raw of values) {
    const v = raw.trim().toLowerCase();
    if (!v.startsWith(prefix)) continue;
    const rest = v.slice(prefix.length);
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) continue;
    const name = rest.slice(0, colon);
    const role = rest.slice(colon + 1);
    if (!isRole(role)) continue;
    if (name === "*") {
      out.star = higherRole(out.star, role);
      out.here = higherRole(out.here, role);
    } else if (name === instance) {
      out.here = higherRole(out.here, role);
    }
  }
  return out;
}

// The role table

/** One entry of the account's role table: an email or `*@domain`, and its role per instance (or `*`). */
export interface RoleTableEntry {
  entry: string;
  roles: Record<string, Role>;
  updatedAt?: number;
  updatedBy?: string;
}

/** A change to the table, as its own log keeps it. */
export interface RoleTableLogEntry {
  at: number;
  by: string;
  /** The instance the change was made from. */
  from: string;
  entry: string;
  roles: Record<string, Role> | null;
}

/** The KV key of a table entry. */
const entryKey = (entry: string) => `role:${entry}`;
/** At most this many instances in one entry. */
export const MAX_INSTANCES_PER_ENTRY = 100;
/** At most this many entries listed. */
export const MAX_TABLE_ENTRIES = 1000;
/** How long the table's log keeps a change. */
const LOG_TTL_SEC = 400 * 86_400;

/** The KV namespace the table lives in, as Runmill uses it. */
export interface RoleTableKv {
  get(key: string, type: "text"): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

/** KV's limit on a key, in bytes, less the `role:` prefix. */
const MAX_ENTRY_BYTES = 512 - "role:".length;
/** KV's limit on a key's metadata, in bytes. */
const MAX_METADATA_BYTES = 1024;

/** An entry name as the table keys it, or undefined when it is neither an email nor `*@domain`. */
export function tableEntryName(raw: string): string | undefined {
  const e = String(raw).trim().toLowerCase();
  return new TextEncoder().encode(e).length <= MAX_ENTRY_BYTES && ACCESS_EMAIL_ENTRY.test(e) ? e : undefined;
}

/** `value` as KV metadata, when it fits: listing then reads it without a read per key. */
const asMetadata = (value: unknown): { metadata?: unknown } => {
  const text = JSON.stringify(value);
  return new TextEncoder().encode(text).length <= MAX_METADATA_BYTES ? { metadata: value } : {};
};

/** An entry's roles, checked: instance names or `*`, mapped to roles. Undefined when any of it isn't. */
export function tableRoles(raw: unknown): Record<string, Role> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, Role> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_INSTANCES_PER_ENTRY) return undefined;
  for (const [name, role] of entries) {
    const n = name.trim().toLowerCase();
    if (n !== "*" && !INSTANCE_NAME.test(n)) return undefined;
    if (typeof role !== "string" || !isRole(role)) return undefined;
    out[n] = role;
  }
  return out;
}

function parseEntry(entry: string, text: string | null | { value: unknown }): RoleTableEntry | undefined {
  if (text === null) return undefined;
  try {
    const v = (typeof text === "string" ? JSON.parse(text) : text.value) as { roles?: unknown; updatedAt?: unknown; updatedBy?: unknown };
    const roles = tableRoles(v?.roles);
    if (roles === undefined) return undefined;
    return {
      entry,
      roles,
      ...(typeof v.updatedAt === "number" ? { updatedAt: v.updatedAt } : {}),
      ...(typeof v.updatedBy === "string" ? { updatedBy: v.updatedBy } : {}),
    };
  } catch {
    return undefined;
  }
}

async function kvCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.warn("[runmill] the account's Access role table could not be reached", err);
    throw new AccessRolesUnavailable("could not reach the account's Access role table; try again shortly");
  }
}

/** The roles the table gives an email, from its own entry and its domain's. */
export async function rolesFromTable(kv: RoleTableKv, email: string, instance: string): Promise<ExternalRoles> {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at <= 0) return {};
  const names = [lower, `*@${lower.slice(at + 1)}`];
  const texts = await kvCall(() => Promise.all(names.map((n) => kv.get(entryKey(n), "text"))));
  const out: ExternalRoles = {};
  names.forEach((name, i) => {
    // An entry that can't be read gives nothing, as a group that isn't one does.
    const entry = parseEntry(name, texts[i] ?? null);
    if (entry === undefined) return;
    out.star = higherRole(out.star, entry.roles["*"]);
    out.here = higherRole(out.here, higherRole(entry.roles["*"], entry.roles[instance]));
  });
  return out;
}

/**
 * The value of each listed key: its metadata, which the Team page writes
 * beside the value, else a read of its own (an entry written another way,
 * such as by `runmill access setup --shared`, or too large for metadata).
 */
async function listedValues(kv: RoleTableKv, keys: { name: string; metadata?: unknown }[]): Promise<(string | null | { value: unknown })[]> {
  return kvCall(() =>
    Promise.all(keys.map((k) => (k.metadata !== undefined && k.metadata !== null ? { value: k.metadata } : kv.get(k.name, "text"))))
  );
}

/** Every entry in the table, at most {@link MAX_TABLE_ENTRIES}, by name. */
export async function listTable(kv: RoleTableKv): Promise<{ entries: RoleTableEntry[]; truncated: boolean }> {
  const keys: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (;;) {
    const page = await kvCall(() => kv.list({ prefix: "role:", ...(cursor === undefined ? {} : { cursor }), limit: 1000 }));
    keys.push(...page.keys);
    if (keys.length >= MAX_TABLE_ENTRIES) {
      truncated = !page.list_complete || keys.length > MAX_TABLE_ENTRIES;
      keys.length = Math.min(keys.length, MAX_TABLE_ENTRIES);
      break;
    }
    if (page.list_complete || page.cursor === undefined) break;
    cursor = page.cursor;
  }
  const values = await listedValues(kv, keys);
  const entries: RoleTableEntry[] = [];
  keys.forEach((k, i) => {
    const e = parseEntry(k.name.slice("role:".length), values[i] ?? null);
    if (e !== undefined) entries.push(e);
  });
  entries.sort((a, b) => (a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0));
  return { entries, truncated };
}

/** The table's most recent changes, newest first. */
export async function tableLog(kv: RoleTableKv, limit = 50): Promise<RoleTableLogEntry[]> {
  // Keys sort by an inverted time, so the newest come first.
  const page = await kvCall(() => kv.list({ prefix: "log:", limit }));
  const values = await listedValues(kv, page.keys);
  const out: RoleTableLogEntry[] = [];
  for (const v of values) {
    if (v === null) continue;
    try {
      out.push((typeof v === "string" ? JSON.parse(v) : v.value) as RoleTableLogEntry);
    } catch {
      // A log line that can't be read is skipped.
    }
  }
  return out;
}

/**
 * Set an entry's roles, or remove it with `null`, then log the change with
 * the table. KV keeps the last write to an entry: two super-admins editing
 * the same entry at once keep whichever wrote last, and both are logged.
 * Throws {@link AccessRolesUnavailable} when the entry can't be written;
 * a log line that can't be written after it goes to the Worker's log
 * instead, since the change is made either way.
 */
export async function writeTableEntry(
  kv: RoleTableKv,
  change: { entry: string; roles: Record<string, Role> | null; by: string; from: string; now: number }
): Promise<void> {
  const { entry, by, from, now } = change;
  const roles = change.roles === null || Object.keys(change.roles).length === 0 ? null : change.roles;
  await kvCall(async () => {
    if (roles === null) await kv.delete(entryKey(entry));
    else {
      const value = { roles, updatedAt: now, updatedBy: by };
      await kv.put(entryKey(entry), JSON.stringify(value), asMetadata(value));
    }
  });
  const log: RoleTableLogEntry = { at: now, by, from, entry, roles };
  const inverted = String(9_999_999_999_999 - now).padStart(13, "0");
  try {
    await kv.put(`log:${inverted}:${crypto.randomUUID().slice(0, 8)}`, JSON.stringify(log), {
      expirationTtl: LOG_TTL_SEC,
      ...asMetadata(log),
    });
  } catch (err) {
    console.warn("[runmill] the role table's log could not take this change", JSON.stringify(log), err);
  }
}

// Sealing the token a session keeps

const sealKeys = new Map<string, Promise<CryptoKey>>();

function sealKey(secret: string): Promise<CryptoKey> {
  const hit = sealKeys.get(secret);
  if (hit !== undefined) return hit;
  const key = (async () => {
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("runmill"), info: new TextEncoder().encode("access-identity-token/v1") },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  })();
  if (sealKeys.size >= 4) sealKeys.delete(sealKeys.keys().next().value!);
  sealKeys.set(secret, key);
  return key;
}

const b64u = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s: string): Uint8Array => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

/** `token`, sealed under `secret` for the session `bind` names (its principal id), as `v1.<iv>.<ciphertext>`. */
export async function sealToken(secret: string, token: string, bind: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(bind) },
    await sealKey(secret),
    new TextEncoder().encode(token)
  );
  return `v1.${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}

/** The token {@link sealToken} sealed, or undefined when it can't be opened (another secret, or another principal). */
export async function openToken(secret: string, sealed: string, bind: string): Promise<string | undefined> {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || iv === undefined || ct === undefined) return undefined;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64u(iv), additionalData: new TextEncoder().encode(bind) },
      await sealKey(secret),
      unb64u(ct)
    );
    return new TextDecoder().decode(plain);
  } catch {
    return undefined;
  }
}

// Resolving

/** What a session keeps of an Access identity: its email, principal id, and its sealed token when groups are read. */
export interface AccessIdentity {
  id: string;
  email: string;
  /** The application token, sealed: {@link sealToken}. */
  accessToken?: string;
}

/**
 * An identity's role on this instance, from every source a deployment
 * configures. One per request: it holds the request's KV binding and
 * signing secret.
 */
export class AccessRoles {
  readonly access: CompiledAccess;
  readonly #kv: RoleTableKv | undefined;
  readonly #secret: string | undefined;

  constructor(access: CompiledAccess, opts: { kv?: RoleTableKv; secret?: string } = {}) {
    this.access = access;
    this.#kv = opts.kv;
    this.#secret = opts.secret;
  }

  /** Whether a source beyond the email lists is configured. */
  get shared(): boolean {
    return this.access.claims !== undefined || this.access.table !== undefined;
  }

  /** The table, when this deployment reads one. */
  get table(): RoleTableKv | undefined {
    return this.access.table === undefined ? undefined : this.#kv;
  }

  /** The token a session keeps, sealed; undefined when groups aren't read. */
  async seal(identity: { id: string }, token: string): Promise<string | undefined> {
    if (this.access.claims === undefined || this.#secret === undefined) return undefined;
    return sealToken(this.#secret, token, identity.id);
  }

  /**
   * The roles the shared sources give an identity now. `token` is its
   * application token, when the caller holds it (at sign-in); otherwise the
   * sealed one the session kept is opened. Throws
   * {@link AccessRolesUnavailable} when a source can't be read.
   */
  async external(identity: AccessIdentity, token?: string): Promise<ExternalAnswer> {
    if (!this.shared) return {};
    const instance = this.access.instance!;
    const claims = this.access.claims;
    const groups = async (): Promise<ExternalAnswer> => {
      if (claims === undefined) return {};
      const raw =
        token ??
        (identity.accessToken === undefined || this.#secret === undefined
          ? undefined
          : await openToken(this.#secret, identity.accessToken, identity.id));
      // A session begun before groups were read, or sealed under another
      // secret, has no token to ask with: its groups give nothing.
      if (raw === undefined) return {};
      const answer = await getIdentity(this.access.team, raw);
      if ("gone" in answer) return answer;
      const who = answer.identity;
      // The identity Access answers for must be the one the session is.
      const email = typeof who.email === "string" ? who.email.trim().toLowerCase() : undefined;
      if (email !== identity.email.trim().toLowerCase()) return { gone: true };
      return rolesFromGroups(groupValues(claimAt(who, claims.claim)), claims.prefix, instance);
    };
    const table = async (): Promise<ExternalRoles> => {
      if (this.access.table === undefined) return {};
      if (this.#kv === undefined) throw new AccessRolesUnavailable("the account's Access role table is not bound");
      return rolesFromTable(this.#kv, identity.email, instance);
    };
    const [g, t] = await Promise.all([groups(), table()]);
    if ("gone" in g) return g;
    return { here: higherRole(g.here, t.here), star: higherRole(g.star, t.star) };
  }

  /** The role an email has here: the highest of its lists and the shared sources, else `defaultRole`. */
  combine(email: string, external: ExternalRoles): Role | undefined {
    if (email.trim().lastIndexOf("@") <= 0) return undefined;
    return higherRole(this.access.listRole(email), external.here) ?? this.access.defaultRole;
  }

  /** Whether the shared sources make an identity a super-admin: `*:admin`. */
  static superAdmin(external: ExternalAnswer): boolean {
    return !("gone" in external) && external.star !== undefined && roleMeets(external.star, "admin");
  }
}
