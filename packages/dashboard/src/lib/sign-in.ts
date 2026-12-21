/**
 * What the dashboard does about signing in when a page loads, kept free of
 * React and of the page's globals so it can be tested on its own.
 *
 * The dashboard keeps no credential of its own: the handler's session cookie
 * is `HttpOnly`, and the browser sends it with every same-origin request. Two
 * things can sign a page in as it loads:
 *
 * - A sign-in link from `runmill login`, `{mount}/login#rml_…`. The fragment
 *   never reaches the server; the page reads it, removes it from the address
 *   bar, and posts it once to `POST /api/auth/login` for a cookie.
 * - A key an earlier dashboard stored under `runmill:apiKey`, in
 *   `sessionStorage` or `localStorage`. It is exchanged for a cookie, and
 *   deleted from both stores on a 2xx (exchanged) or Runmill's own 401 (the
 *   key no longer works), and on nothing else: on a 503, a network error, or
 *   a 404 from a deployment that predates sessions, it is kept, used from
 *   memory as a bearer for this page load, as before, and tried again on the
 *   next.
 */

/** The storage key the dashboard kept the API key under before sessions. */
export const STORED_KEY = "runmill:apiKey";

export interface SignInDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The mount URL, without a trailing slash. */
  base: string;
  /** Where an earlier dashboard may have left a key: sessionStorage, then localStorage. */
  stores: Array<Pick<Storage, "getItem" | "removeItem">>;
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

/** Whether a response is Runmill's own 401, not a proxy's in front of the mount. */
async function runmillUnauthorized(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  const body = (await res.clone().json().catch(() => undefined)) as { error?: unknown } | undefined;
  return typeof body?.error === "string";
}

function login(deps: SignInDeps, init: { bearer?: string; body: unknown }): Promise<Response> {
  return deps.fetch(`${deps.base}/api/auth/login`, {
    // Same-origin, so the browser stores the cookie the response sets.
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(init.bearer === undefined ? {} : { Authorization: `Bearer ${init.bearer}` }),
    },
    body: JSON.stringify(init.body),
  });
}

/** Post a sign-in link's `rml_` value for a session cookie. */
export async function exchangeLink(deps: SignInDeps, link: string): Promise<Extract<BootOutcome, { kind: "link" }>> {
  let res: Response;
  try {
    res = await login(deps, { body: { link } });
  } catch {
    return { kind: "link", ok: false, error: "could not reach the server to use the sign-in link" };
  }
  if (res.ok) return { kind: "link", ok: true };
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { kind: "link", ok: false, error: body.error ?? `the sign-in link was refused (${res.status})` };
}

/** Exchange a stored key for a session cookie, and delete it when that settles whether it works. */
export async function migrateStoredKey(deps: SignInDeps): Promise<BootOutcome> {
  let key: string | undefined;
  for (const store of deps.stores) {
    key ??= store.getItem(STORED_KEY) ?? undefined;
  }
  if (key === undefined || key === "") return { kind: "none" };
  let res: Response;
  try {
    res = await login(deps, { bearer: key, body: { want: ["cookie"] } });
  } catch {
    return { kind: "kept", key };
  }
  const forget = () => {
    for (const store of deps.stores) store.removeItem(STORED_KEY);
  };
  if (res.ok) {
    forget();
    return { kind: "migrated" };
  }
  if (await runmillUnauthorized(res)) {
    forget();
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
