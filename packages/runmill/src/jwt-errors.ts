/**
 * The errors a `jwt` configuration and its `role()` throw, apart from the
 * verifier so `cloudflareAccess()` reaches `runmill` without it: an Alchemy
 * host builds the engine's settings at plan time too, under Bun or Node.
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
