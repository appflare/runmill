/**
 * The errors a `jwt` configuration and its `role()` throw, apart from the
 * verifier for weight: `runmill` exports `cloudflareAccess()`, which throws
 * them, without pulling in jose or the session store.
 */

/**
 * Thrown by a `role()` that couldn't reach what it asks (such as Cloudflare
 * Access's `get-identity`): the request is answered 503 with its message,
 * rather than 500, and nobody is let in.
 */
export class RoleUnavailable extends Error {
  override readonly name = "RoleUnavailable";
}

/** A `jwt` configuration that breaks a rule. Thrown when it is first loaded. */
export class JwtConfigError extends Error {
  override readonly name = "JwtConfigError";
}
