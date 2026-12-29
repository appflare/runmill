/**
 * Wire shapes of the environment's sign-in hub, `${env}:auth:hub`: browser
 * sessions, CLI sessions and single-use sign-in links. They live in their own
 * module so `do/runmill.ts` can name them without an import cycle, the way
 * `destroy.ts` does.
 *
 * The hub stores each row by the SHA-256 of its secret, which it never sees.
 * What a row's principal and basis mean is the SDK's business: the hub keeps
 * them as opaque JSON and hands them back, so the rules for re-deriving a
 * principal stay in one place, the handler.
 */
import type { Role } from "./redact";

/** What a row is: a browser session, a CLI session, or a sign-in link. */
export type AuthRowKind = "browser" | "cli" | "link";

/** A row to create. Every time is an epoch in milliseconds. */
export interface AuthRowInput {
  /** base64url SHA-256 of the secret. The secret itself never reaches the hub. */
  hash: string;
  kind: AuthRowKind;
  /** The principal the row signs in as, as JSON. */
  principal: string;
  /**
   * The sessions "sign out everywhere" ends together: every row of the same
   * group. `env-key` for every session that began with the env key.
   */
  group: string;
  /** How the row began, as JSON, for the handler's recheck. */
  basis: string;
  expiresAt: number;
  /** A CLI session's idle limit: it ends this long after it was last used. */
  idleMs?: number;
  /**
   * A sign-in link's ceiling: the browser session it signs in ends by then at
   * the latest. Set when a CLI session minted the link, to that session's
   * expiry, so the link can't outlast what proved it.
   */
  sessionUntil?: number;
  userAgent?: string;
}

/** A stored row, without its hash. */
export interface AuthRecord {
  /** Public id (`s_…`), for listing and revoking. */
  id: string;
  kind: AuthRowKind;
  principal: string;
  group: string;
  basis: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** When an idle CLI session ends, unless it is used before. */
  idleUntil?: number;
  userAgent?: string;
}

/**
 * How stale a row's `lastSeenAt` may be before a lookup moves it (and a CLI
 * session's idle deadline with it). A lookup comes at most once a minute per
 * isolate, so this keeps a session in use from costing a write per lookup.
 */
export const AUTH_TOUCH_MS = 5 * 60_000;

/** How often the hub's alarm deletes expired rows while it holds any. */
export const AUTH_PRUNE_MS = 60 * 60_000;

/** How long a live-tail socket a principal opened may stay open before it authenticates again. */
export const SOCKET_REAUTH_MS = 15 * 60_000;

/** A stored key (`rmk_`), without its hash. */
export interface AuthKeyRecord {
  /** Public id (`k_…`), for listing and revoking. */
  id: string;
  /** A label, not an identity: two keys may share one. */
  name: string;
  role: Role;
  /**
   * The apps this key may register, take passes for and read whole: app
   * names, or `"*"` for every app. Absent: none. An admin holds every grant
   * whatever this says, and a key with grants is at least `operator`.
   */
  apps?: readonly string[] | "*";
  /** When the key stops working, if it does. A key past it is refused, and so are its sessions. */
  expiresAt?: number;
  /** When the key last authenticated a request, to within an hour (`KEY_TOUCH_MS`). */
  lastUsedAt?: number;
  /** Who created it, as the JSON the handler stored. */
  createdBy: string;
  createdAt: number;
}

/** A key to create. */
export interface AuthKeyInput {
  /** base64url SHA-256 of the key. The key itself never reaches the hub. */
  hash: string;
  name: string;
  role: Role;
  apps?: readonly string[] | "*";
  expiresAt?: number;
  createdBy: string;
}

/** What `PATCH /api/keys/:id` may change: the name, and the expiry (`null` for none). */
export interface AuthKeyPatch {
  name?: string;
  expiresAt?: number | null;
}

/**
 * How stale a key's `lastUsedAt` may be before a lookup moves it. A lookup
 * comes at most once a minute per isolate, so a busy key costs at most one
 * write an hour.
 */
export const KEY_TOUCH_MS = 60 * 60_000;

/**
 * Whether the environment's Cloudflare-login bootstrap is closed, and when,
 * by whom and why. A closure is a row the hub writes once and never deletes.
 */
export type AuthBootstrap =
  | { closed: false }
  | { closed: true; closedAt: number; closedBy: string; reason: AuthClosureReason };

/**
 * Why the bootstrap closed: the first admin key, someone closing it by hand,
 * or the first admin the host app's `authorize` or a `jwt` issuer (Cloudflare
 * Access among them) signed in.
 */
export type AuthClosureReason = "admin-key" | "closed" | "authorize" | "jwt";

/**
 * The session group of every session a Cloudflare login began, which closing
 * the bootstrap deletes in the same write.
 */
export const CLOUDFLARE_SESSION_GROUP = "cloudflare";

/** The session group of every session that began with the key `id`, which revoking it (or its expiry) ends. */
export const keySessionGroup = (id: string): string => `${KEY_SESSION_GROUP_PREFIX}${id}`;

/** What every admin key's session group starts with, before the key's id. */
export const KEY_SESSION_GROUP_PREFIX = "key:";
