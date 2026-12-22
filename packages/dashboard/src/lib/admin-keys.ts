/**
 * Admin keys and the Cloudflare-login bootstrap, as Settings and the banner
 * use them: creating a key (shown once), revoking one, closing Cloudflare
 * sign-in, and what to tell an admin first.
 *
 * Creating the first admin key closes Cloudflare sign-in for good and ends
 * every session a Cloudflare login began. When this page's own session is
 * one of them, the page signs in again with the new key, so it keeps
 * working; the key is still shown once, for the admin to keep.
 *
 * The functions take the page's `request` (the same-origin fetch `api.ts`
 * makes) and a `signIn` for the new key, so they can be tested against the
 * handler without a browser.
 */

/** What the routes need of the page: a same-origin request, with the page's credentials. */
export interface KeyDeps {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** Exchange a key for this page's session, as the sign-in screen does. */
  signIn: (key: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}

/** One row of `GET /api/keys`. */
export interface KeyRow {
  id: string;
  name: string;
  role: string;
  createdAt?: number;
  createdBy?: { id?: string; name?: string };
  /** `false` for `RUNMILL_API_KEY`, which is rotated in the Worker's secrets instead. */
  revocable: boolean;
}

/** What `POST /api/keys` returns: the key, this once. */
export interface CreatedKey extends KeyRow {
  key: string;
  closedCloudflareLogin: boolean;
  ended: number;
}

/** Who the page is signed in as, as much of `GET /api/auth/me` as this needs. */
export interface Signed {
  principal?: { role: string; login?: string; source?: string };
}

/** The sign-in state `GET /api/auth/methods` reports. */
export interface MethodsState {
  cloudflareLogin?: "open" | "closed" | "none" | "unavailable";
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error ?? `request failed (${res.status})`;
}

/** Whether to show admins the banner that says Cloudflare sign-in is open, and what it allows. */
export function showCloudflareBanner(methods: MethodsState | undefined, me: Signed | undefined): boolean {
  return methods?.cloudflareLogin === "open" && me?.principal?.role === "admin";
}

/** Whether this page's own session began with a Cloudflare login, and so ends when it closes. */
export const signedInWithCloudflare = (me: Signed | undefined): boolean => me?.principal?.login === "cloudflare";

/** What an admin is told before an action that closes Cloudflare sign-in. */
export function closingWarning(me: Signed | undefined, action: "create" | "close"): string {
  const what =
    action === "create"
      ? "Creating the first admin key closes Cloudflare sign-in for good"
      : "Closing Cloudflare sign-in is for good";
  return signedInWithCloudflare(me)
    ? `${what}, and ends every session a Cloudflare login began, this page's included.` +
        (action === "create" ? " This page then signs in again with the new key." : " You will need a key to sign in again.")
    : `${what}, and ends every session a Cloudflare login began.`;
}

/**
 * A warning before revoking `id`, when it is the last admin key and
 * Cloudflare sign-in is closed: then only the Worker's `RUNMILL_API_KEY` is
 * left, which an owner of a generated key can't read. Undefined otherwise.
 * It is a warning, not a refusal.
 */
export function lastKeyWarning(keys: readonly KeyRow[] | undefined, id: string, methods: MethodsState | undefined): string | undefined {
  const live = (keys ?? []).filter((k) => k.revocable);
  if (methods?.cloudflareLogin !== "closed" || live.length !== 1 || live[0]!.id !== id) return undefined;
  return (
    "This is the last admin key, and Cloudflare sign-in is closed for good. Revoking it leaves only the " +
    "Worker's RUNMILL_API_KEY, which you may not be able to read; recovering then means setting a key of your " +
    "own and deploying. Create another key first."
  );
}

/**
 * Create an admin key named `name`. When this page signed in with
 * Cloudflare, creating it ended this page's session (the first key closes
 * Cloudflare sign-in, and a session from it can't outlive that), so sign the
 * page in again with it. `signedIn` is whether that happened; the key is
 * returned either way, to be shown once.
 */
export async function createAdminKey(
  deps: KeyDeps,
  name: string,
  me: Signed | undefined
): Promise<{ ok: true; key: CreatedKey; signedIn: boolean; signInError?: string } | { ok: false; error: string }> {
  const trimmed = name.trim();
  if (trimmed === "") return { ok: false, error: "Give the key a name, such as the device or person it is for." };
  let res: Response;
  try {
    res = await deps.request("/api/keys", { method: "POST", body: JSON.stringify({ name: trimmed }) });
  } catch {
    return { ok: false, error: "Could not reach the server; no key was created." };
  }
  if (!res.ok) return { ok: false, error: await errorOf(res) };
  const key = (await res.json()) as CreatedKey;
  // Decided by how this page signed in alone: a retried create reports
  // `closedCloudflareLogin: false` though it was the call that closed it.
  if (!signedInWithCloudflare(me)) return { ok: true, key, signedIn: false };
  const again = await deps.signIn(key.key);
  return again.ok ? { ok: true, key, signedIn: true } : { ok: true, key, signedIn: false, signInError: again.error };
}

/** Revoke a key. Its sessions end with it, everywhere within a minute. */
export async function revokeAdminKey(deps: KeyDeps, id: string): Promise<{ ok: true; ended: number } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await deps.request(`/api/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return { ok: false, error: "Could not reach the server; the key was not revoked." };
  }
  if (!res.ok) return { ok: false, error: await errorOf(res) };
  return { ok: true, ended: Number(((await res.json()) as { ended?: number }).ended ?? 0) };
}

/** Close Cloudflare sign-in for good. */
export async function closeCloudflareSignIn(deps: KeyDeps): Promise<{ ok: true; ended: number } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await deps.request("/api/auth/cloudflare/close", { method: "POST", body: "{}" });
  } catch {
    return { ok: false, error: "Could not reach the server; Cloudflare sign-in is still open." };
  }
  if (!res.ok) return { ok: false, error: await errorOf(res) };
  return { ok: true, ended: Number(((await res.json()) as { ended?: number }).ended ?? 0) };
}
