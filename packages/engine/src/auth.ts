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
