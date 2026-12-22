/**
 * What the dashboard does about signing in when a page loads, kept free of
 * React and of the page's globals so it can be tested on its own.
 *
 * The dashboard keeps no credential of its own: the handler's session cookie
 * is `HttpOnly`, and the browser sends it with every same-origin request. Two
 * things can sign a page in as it loads:
 *
 * - A sign-in link from `runmill login`, `{mount}/login#rml_…`. The fragment
 *   never reaches the server; the page reads it before it renders, removes it
 *   from the address bar, and posts it once to `POST /api/auth/login` for a
 *   cookie.
 * - A key an earlier dashboard stored under `runmill:apiKey`, in
 *   `sessionStorage` or `localStorage`. It is exchanged for a cookie, and
 *   deleted from both stores once the exchange is confirmed (a 2xx with a
 *   session, and `GET /api/auth/me` answering with that session over the
 *   cookie alone), or on Runmill's own 401 (the key no longer works). On
 *   anything else it is kept, used from memory as a bearer for this page
 *   load, as before, and tried again on the next: a 503, a network error, a
 *   404 from a deployment that predates sessions, a proxy's 401, or a cookie
 *   the browser didn't keep.
 *
 * A page on plain `http:` at an address that isn't loopback (a dev server
 * reached by LAN address, a container's name) can't hold the session cookie:
 * it is `Secure`, which browsers drop there. Such a page doesn't migrate its
 * key at all, and keeps using it as a bearer.
 *
 * Elsewhere a browser can still drop the cookie (a `Secure` cookie on
 * `http://localhost` in a browser that doesn't count loopback as secure). Each
 * exchange creates a session row on the server, so once one isn't kept the
 * tab notes it in `sessionStorage` and stops exchanging: the key stays a
 * bearer for the tab's later loads, and a new tab tries once more.
 */

/** The storage key the dashboard kept the API key under before sessions. */
export const STORED_KEY = "runmill:apiKey";
/** Set in `sessionStorage` once this tab saw the browser drop a session cookie. */
export const COOKIE_NOT_KEPT = "runmill:sessionCookieNotKept";

export interface SignInDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The mount URL, without a trailing slash. */
  base: string;
  /** Where an earlier dashboard may have left a key: sessionStorage, then localStorage. */
  stores: Array<Pick<Storage, "getItem" | "removeItem">>;
  /** This tab's `sessionStorage`, for the `COOKIE_NOT_KEPT` note; none where storage is blocked. */
  tab?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

/** What a page load found. */
export type BootOutcome =
  | { kind: "none" }
  | { kind: "link"; ok: true }
  | { kind: "link"; ok: false; error: string }
  | { kind: "migrated" }
  | { kind: "key-rejected" }
  /** The key could not be exchanged now: it stays stored, and this page uses it as a bearer. */
  | { kind: "kept"; key: string };

/** Whether a host name is this machine: `localhost`, a `.localhost` name, 127.0.0.0/8 or `[::1]`. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * Whether a page at this address can't hold a session cookie: plain `http:`
 * on a host that isn't loopback, where browsers drop the `Secure` cookie.
 */
export function sessionsNeedSecureOrigin(location: { protocol: string; hostname: string }): boolean {
  return location.protocol === "http:" && !isLoopbackHost(location.hostname);
}

/**
 * Whether a response is Runmill's own 401, which says the credential is no
 * good, not a 401 from a proxy or an app's middleware in front of the mount,
 * which says nothing about it.
 */
export async function runmillUnauthorized(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  const body = (await res.clone().json().catch(() => undefined)) as { error?: unknown } | undefined;
  return body?.error === "unauthorized";
}

/** Whether this tab already saw the browser drop a session cookie. */
export function cookieNotKept(deps: Pick<SignInDeps, "tab">): boolean {
  try {
    return deps.tab?.getItem(COOKIE_NOT_KEPT) === "1";
  } catch {
    return false;
  }
}

/** Note that the browser dropped a session cookie, so this tab stops creating sessions it can't hold. */
export function noteCookieNotKept(deps: Pick<SignInDeps, "tab">): void {
  try {
    deps.tab?.setItem(COOKIE_NOT_KEPT, "1");
  } catch {
    // Without storage, the next load tries again.
  }
}

/** Forget the note: this tab just held a session, so the setup that dropped the cookie is fixed. */
export function clearCookieNotKept(deps: Pick<SignInDeps, "tab">): void {
  try {
    deps.tab?.removeItem(COOKIE_NOT_KEPT);
  } catch {
    // Storage that can't be written holds no note either.
  }
}

/** Delete the key an earlier dashboard stored, from every store. */
export function forgetStoredKey(stores: SignInDeps["stores"]): void {
  for (const store of stores) {
    try {
      store.removeItem(STORED_KEY);
    } catch {
      // Storage that can't be written held nothing this page could use.
    }
  }
}

function login(deps: SignInDeps, init: { bearer?: string; body: unknown }): Promise<Response> {
  return deps.fetch(`${deps.base}/api/auth/login`, {
    // Same-origin (fetch's default credentials), so the browser stores the
    // cookie the response sets.
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(init.bearer === undefined ? {} : { Authorization: `Bearer ${init.bearer}` }),
    },
    body: JSON.stringify(init.body),
  });
}

/**
 * Whether this browser now holds the session a login answered with: a 2xx
 * that names a session, and `GET /api/auth/me` over the cookie alone saying
 * so. A browser that dropped the cookie answers Runmill's 401 to the second,
 * which is noted for the tab (`noteCookieNotKept`).
 */
export async function sessionConfirmed(
  deps: Pick<SignInDeps, "fetch" | "base" | "tab">,
  res: Response
): Promise<boolean> {
  if (!res.ok) return false;
  const body = (await res.clone().json().catch(() => undefined)) as { session?: { id?: unknown } } | undefined;
  if (typeof body?.session?.id !== "string") return false;
  try {
    const me = await deps.fetch(`${deps.base}/api/auth/me`, { method: "GET" });
    if (await runmillUnauthorized(me)) {
      noteCookieNotKept(deps);
      return false;
    }
    if (!me.ok) return false;
    const who = (await me.json().catch(() => undefined)) as { session?: { id?: unknown } } | undefined;
    const held = who?.session?.id === body.session.id;
    if (held) clearCookieNotKept(deps);
    return held;
  } catch {
    return false;
  }
}

/**
 * Post a sign-in link's `rml_` value for a session cookie. A key an earlier
 * dashboard stored is deleted only once `sessionConfirmed` says this browser
 * holds the session; otherwise it stays for `migrateStoredKey` to settle.
 */
export async function exchangeLink(deps: SignInDeps, link: string): Promise<Extract<BootOutcome, { kind: "link" }>> {
  let res: Response;
  try {
    res = await login(deps, { body: { link } });
  } catch {
    return { kind: "link", ok: false, error: "could not reach the server to use the sign-in link" };
  }
  if (res.ok) {
    if (await sessionConfirmed(deps, res)) {
      forgetStoredKey(deps.stores);
      return { kind: "link", ok: true };
    }
    return {
      kind: "link",
      ok: false,
      error: "the sign-in link was accepted, but this browser did not keep the session cookie",
    };
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { kind: "link", ok: false, error: body.error ?? `the sign-in link was refused (${res.status})` };
}

/** The key an earlier dashboard stored, from the first store that holds a non-empty one. */
export function storedKey(stores: SignInDeps["stores"]): string | undefined {
  for (const store of stores) {
    let value: string | null;
    try {
      value = store.getItem(STORED_KEY);
    } catch {
      continue;
    }
    if (value !== null && value !== "") return value;
  }
  return undefined;
}

/**
 * Exchange a stored key for a session cookie, and delete it when that
 * settles whether it works. `insecureOrigin` (see `sessionsNeedSecureOrigin`),
 * or a tab that already saw the cookie dropped (`cookieNotKept`), keeps the
 * key without trying: the cookie couldn't be held, and the session the
 * exchange created would never be used.
 */
export async function migrateStoredKey(deps: SignInDeps & { insecureOrigin?: boolean }): Promise<BootOutcome> {
  const key = storedKey(deps.stores);
  if (key === undefined) return { kind: "none" };
  if (deps.insecureOrigin === true || cookieNotKept(deps)) return { kind: "kept", key };
  let res: Response;
  try {
    res = await login(deps, { bearer: key, body: { want: ["cookie"] } });
  } catch {
    return { kind: "kept", key };
  }
  if (await sessionConfirmed(deps, res)) {
    forgetStoredKey(deps.stores);
    return { kind: "migrated" };
  }
  if (await runmillUnauthorized(res)) {
    forgetStoredKey(deps.stores);
    return { kind: "key-rejected" };
  }
  return { kind: "kept", key };
}

/**
 * The sign-in link in a page's address, if it is the mount's `/login` page
 * with an `rml_` fragment.
 */
export function linkInLocation(location: { pathname: string; hash: string }, mountPath: string): string | undefined {
  const path = location.pathname.replace(/\/+$/, "");
  if (path !== `${mountPath}/login`) return undefined;
  return location.hash.startsWith("#rml_") ? location.hash.slice(1) : undefined;
}

/**
 * The Cloudflare Access login path (`{mount}/auth/access`), asked to come
 * back to `here` once it has signed the browser in. The server accepts only a
 * path under the mount, so this sends the page's path and query, never its
 * origin.
 */
export function accessLoginHref(login: string, here: { pathname: string; search: string }): string {
  return `${login}?return=${encodeURIComponent(`${here.pathname}${here.search}`)}`;
}
