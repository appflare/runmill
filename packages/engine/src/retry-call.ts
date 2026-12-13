/**
 * Durable Object calls may return retryable reset errors after a deploy or
 * test-worker reload. Idempotent engine and SDK calls use `retryDOCall` to
 * create a fresh request after those resets.
 */
export function isRetryableDOError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ((err as { retryable?: boolean }).retryable === true) return true;
  const message = err instanceof Error ? err.message : "";
  return (
    message.includes("invalidating this Durable Object") ||
    message.includes("Durable Object reset") ||
    message.includes("Durable Object storage is no longer accessible") ||
    // "Durable Object storage operation exceeded timeout which caused object to
    // be reset." The platform is telling us the object was reset, in words that
    // match none of the phrases above: it says "caused object to be reset"
    // rather than "Durable Object reset". It is the same transient condition
    // and it deserves the same backoff. A deployed environment destroy found
    // this by being told its object had been reset and treating it as a
    // permanent failure.
    message.includes("caused object to be reset") ||
    // SQLite ran out of memory allocating for a statement. workerd reports it
    // as "out of memory: SQLITE_NOMEM", and it is transient: it means this
    // isolate was under allocation pressure at that instant, not that the
    // statement is wrong or the object is gone. A hot drain loop hits it and a
    // moment later the same statement succeeds. Every `retryDOCall` site is
    // idempotent by contract, so absorbing it in the backoff turns a permanent
    // recorded failure into a pause. The match is anchored on the SQLITE_NOMEM
    // token rather than on "out of memory" alone, so a task's own out-of-memory
    // error is still a real failure.
    message.includes("SQLITE_NOMEM")
  );
}

/**
 * An error a Durable Object answers with when it has too many requests queued.
 * workerd marks it with `overloaded`, set by a test of its own rather than by
 * the one that sets `retryable`, and Cloudflare's documentation does not say
 * whether an overload carries both. Its guidance is not to send an overloaded
 * object the request again at once, which a quick retry would.
 *
 * `isRetryableDOError` does not look at it, so `retryDOCall` retries an
 * overloaded error only if it also carries `retryable`, and otherwise throws
 * it at once. A caller with a backoff of its own (a bulk action) classes it as
 * transient with this, and goes straight to that backoff.
 */
export function isOverloadedDOError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { overloaded?: boolean }).overloaded === true;
}

/**
 * Call `fn`, and call it again up to `attempts` times in all after an error
 * `retryable` says is worth another try at once (by default
 * `isRetryableDOError`), 25 ms and then 50 ms apart.
 */
export async function retryDOCall<T>(
  fn: () => Promise<T>,
  attempts = 3,
  retryable: (err: unknown) => boolean = isRetryableDOError
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!retryable(err) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
  throw lastErr;
}
