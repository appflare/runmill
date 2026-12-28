/**
 * `runmill login`'s Cloudflare proof, for a Worker whose generated key nobody
 * can read.
 *
 * With the user's Cloudflare credentials, the CLI asks the Cloudflare API
 * which Worker serves the `--url` host, reads the `RUNMILL_LOGIN_KV`
 * namespace from the bindings of that Worker's active deployment, and writes
 * `login:<sha256(verifier)>` naming the mount, with a two-minute TTL. It then
 * posts the verifier to the mount, which reads the entry once and spends its
 * hash. The namespace never comes from the server, and the Cloudflare
 * credential never goes to it: a look-alike URL finds no Worker in the
 * user's account, and an entry names the mount it was written for.
 *
 * The credential is `CLOUDFLARE_API_TOKEN`, a `cf` CLI profile or Wrangler's
 * login (see `cloudflareCredential`), and it goes only to the Cloudflare API.
 *
 * Every Cloudflare call goes through `cloudflareApi`, whose `fetch` and base
 * URL tests replace (`CLOUDFLARE_API_BASE_URL`, which Wrangler reads too).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import process from "node:process";
import { normalizeMount } from "./credentials.mjs";

export const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";

/** How long the CLI waits after a write is acknowledged before it signs in. */
export const SETTLE_MS = 2_000;

/** The waits between attempts, each with a new verifier, when the entry hasn't reached the mount's location. */
export const RETRY_WAITS_MS = [2_000, 5_000, 15_000, 45_000];

/** An entry lasts this long: it is spent at the first sign-in, and the TTL removes it anyway. */
export const ENTRY_TTL_S = 120;

const base64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A new verifier, and the KV key its entry is written under. */
export function newVerifier() {
  const verifier = base64url(randomBytes(32));
  return { verifier, entryKey: `login:${base64url(createHash("sha256").update(verifier).digest())}` };
}

/**
 * The platform's config directory, as `xdg-app-paths` places it for both
 * Wrangler and `cf`: `XDG_CONFIG_HOME` when it is set, else
 * `~/Library/Preferences` on macOS, `%APPDATA%\xdg.config` on Windows and
 * `~/.config` elsewhere.
 */
function configHome(env, platform, home) {
  return (
    env.XDG_CONFIG_HOME ||
    (platform === "darwin"
      ? join(home, "Library", "Preferences")
      : platform === "win32"
        ? join(env.APPDATA || join(home, "AppData", "Roaming"), "xdg.config")
        : join(home, ".config"))
  );
}

/**
 * Where Wrangler keeps its login: `~/.wrangler` when that directory exists
 * (older Wrangler), else `.wrangler` in the platform's config directory, as
 * Wrangler's own `xdg-app-paths` places it.
 */
export function wranglerConfigPath(env = process.env, platform = process.platform, home = env.HOME || homedir()) {
  const legacy = join(home, ".wrangler");
  let base;
  try {
    if (statSync(legacy).isDirectory()) base = legacy;
  } catch {
    base = undefined;
  }
  return join(base ?? join(configHome(env, platform, home), ".wrangler"), "config", "default.toml");
}

/**
 * Where the `cf` CLI keeps its profiles and directory bindings: `cloudflare`
 * in the same config directory Wrangler uses, with no dot and no legacy
 * home-directory location (cf 1.3.0's `getGlobalConfigPath`).
 */
export function cfConfigDir(env = process.env, platform = process.platform, home = env.HOME || homedir()) {
  return join(configHome(env, platform, home), "cloudflare");
}

/** A string value from Wrangler's flat TOML login file. */
function tomlString(text, key) {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"\\s*$`, "m").exec(text);
  return m === null ? undefined : m[1];
}

/** A token this close to its expiry is treated as expired: it would lapse mid-login. */
const EXPIRY_MARGIN_MS = 30_000;

/** `cf`'s own rule for a profile name, which also keeps a name from leaving its directory. */
const CF_PROFILE_NAME = /^[a-zA-Z0-9_-]+$/;

/**
 * How to renew a `cf` profile's expired token. `cf auth whoami --profile`
 * refreshes it from the refresh token and rewrites the file (cf 1.3.0's
 * `getOAuthTokenFromLocalState`), but only with no `CLOUDFLARE_API_TOKEN`
 * set, which cf would use instead. A new login is the fallback.
 */
function cfRenew(name, canRefresh) {
  const login = name === "default" ? "cf auth login" : `cf auth create ${name}`;
  return canRefresh
    ? `Run \`cf auth whoami --profile ${name}\` with CLOUDFLARE_API_TOKEN unset, which renews it, or \`${login}\` to sign in again`
    : `Run \`${login}\` to sign in again`;
}

/** The `cf` profiles that exist: one per `.json` file, or `.enc` when cf encrypts it, in `config`. */
function cfProfiles(dir) {
  let files;
  try {
    files = readdirSync(join(dir, "config"));
  } catch {
    return [];
  }
  const names = new Set();
  for (const f of files) {
    const m = /^(.+)\.(json|enc)$/.exec(f);
    if (m !== null && CF_PROFILE_NAME.test(m[1])) names.add(m[1]);
  }
  return [...names].sort();
}

/**
 * The profile bound to `cwd` or its nearest parent by `cf auth activate`, as
 * cf resolves it: the longest bound directory that is `cwd` or contains it.
 * `{ profile, dir }`, or undefined. A bindings file that isn't a JSON object
 * binds nothing, as for cf.
 */
export function cfBoundProfile(dir, cwd) {
  let bindings;
  try {
    bindings = JSON.parse(readFileSync(join(dir, "profiles", "directory-bindings.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) return undefined;
  const here = resolve(cwd);
  const bound = Object.entries(bindings)
    .filter(([, profile]) => typeof profile === "string")
    .sort(([a], [b]) => b.length - a.length);
  for (const [d, profile] of bound) {
    if (here === d || (here.startsWith(d) && here[d.length] === sep)) return { profile, dir: d };
  }
  return undefined;
}

/**
 * The OAuth token of one `cf` profile, once it is known to be fresh.
 * `{ token, source }`, or `{ error }`. No message carries the token, or
 * anything else read from the file. Scopes aren't checked here: a login
 * that lacks one gets the Cloudflare API's 403 and the CLI's hint for it.
 */
function cfProfileToken(dir, name, now, how) {
  if (!CF_PROFILE_NAME.test(name)) {
    return { error: `"${name}" is not a cf profile name: those are letters, digits, hyphens and underscores` };
  }
  const path = join(dir, "config", `${name}.json`);
  // cf reads the encrypted file when there is one, so a plaintext file
  // beside it may be stale.
  if (existsSync(join(dir, "config", `${name}.enc`))) {
    return {
      error:
        `cf keeps the profile ${name} (${how}) encrypted with your system keyring, which runmill can't read. ` +
        "Set CLOUDFLARE_API_TOKEN instead, or sign in with `npx wrangler login`.",
    };
  }
  if (!existsSync(path)) {
    const names = cfProfiles(dir);
    return {
      error:
        `no cf profile named ${name} (${how}) in ${join(dir, "config")}. ` +
        (names.length === 0 ? `${cfRenew(name, false)}.` : `cf has: ${names.join(", ")}.`),
    };
  }
  let profile;
  try {
    profile = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    // A parse error can quote the file, so only its kind is said.
    const why = err instanceof SyntaxError ? "not JSON" : err.code === "EISDIR" ? "a directory, not a file" : err.message;
    return { error: `could not read the cf profile ${name} (${path}): ${why}` };
  }
  const token = typeof profile?.oauth_token === "string" ? profile.oauth_token : "";
  const canRefresh = typeof profile?.refresh_token === "string" && profile.refresh_token !== "";
  if (token === "") return { error: `the cf profile ${name} holds no login. ${cfRenew(name, false)}, then run runmill login again.` };
  // A missing time is expired, as cf takes one; so is one that doesn't parse.
  const expires = Date.parse(typeof profile.expiration_time === "string" ? profile.expiration_time : "");
  if (!Number.isFinite(expires) || expires <= now + EXPIRY_MARGIN_MS) {
    return { error: `the cf profile ${name}'s Cloudflare login has expired. ${cfRenew(name, canRefresh)}, then run runmill login again.` };
  }
  return { token, source: `cf profile ${name}` };
}

const WRANGLER_EXPIRED =
  "Wrangler's Cloudflare login has expired. Run `npx wrangler whoami`, which renews it, or `npx wrangler login`, " +
  "then run runmill login again.";

/**
 * The Cloudflare credential to use, `{ token, accountId?, source }`, or
 * `{ error }` saying how to get one. The first of:
 *
 * 1. the `cf` profile `cfProfile` names (`--cf-profile`);
 * 2. `CLOUDFLARE_API_TOKEN`;
 * 3. the `cf` profile `CLOUDFLARE_AUTH_PROFILE` names, as cf reads it;
 * 4. the OAuth token of `wrangler login`, while it is fresh;
 * 5. the `cf` profile bound to `cwd` or a parent;
 * 6. the only `cf` profile, a convenience of runmill's (plain cf falls back
 *    to `default` alone), or else the one named `default`, as plain cf does.
 *
 * Several `cf` profiles with none bound and no `default` is an error naming
 * them, never a guess. An expired Wrangler login is reported only when no
 * `cf` profile could be used instead. `CLOUDFLARE_ACCOUNT_ID` narrows the
 * environment's token or Wrangler's login, whose account it names, and never
 * a `cf` profile, which may be another account's: then the credential says
 * `ignoredAccountId`. A token found is never refreshed here.
 */
export function cloudflareCredential({
  env = process.env,
  platform = process.platform,
  now = Date.now(),
  cwd = process.cwd(),
  cfProfile,
} = {}) {
  const cf = cfConfigDir(env, platform);
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || undefined;
  // A cf profile's account is its own, not the one the environment names.
  const fromCf = (found) => (found.error === undefined && accountId !== undefined ? { ...found, ignoredAccountId: true } : found);
  if (cfProfile !== undefined) return fromCf(cfProfileToken(cf, cfProfile, now, "--cf-profile"));
  if (env.CLOUDFLARE_API_TOKEN) {
    return { token: env.CLOUDFLARE_API_TOKEN, accountId, source: "CLOUDFLARE_API_TOKEN" };
  }
  if (env.CLOUDFLARE_AUTH_PROFILE) {
    return fromCf(cfProfileToken(cf, env.CLOUDFLARE_AUTH_PROFILE, now, "CLOUDFLARE_AUTH_PROFILE"));
  }
  let wranglerExpired = false;
  const path = wranglerConfigPath(env, platform);
  if (existsSync(path)) {
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      return { error: `could not read Wrangler's login (${path}): ${err.message}` };
    }
    const token = tomlString(text, "oauth_token");
    const expires = Date.parse(tomlString(text, "expiration_time") ?? "");
    if (token) {
      if (!(Number.isFinite(expires) && expires <= now + EXPIRY_MARGIN_MS)) {
        return { token, accountId, source: "wrangler login" };
      }
      // Usual for someone who moved to cf: a cf profile may serve instead.
      wranglerExpired = true;
    } else {
      const apiToken = tomlString(text, "api_token");
      if (apiToken) return { token: apiToken, accountId, source: "wrangler's stored API token" };
    }
  }
  const found = cfFallback(cf, cwd, now);
  if (found.error === undefined) return fromCf(found);
  if (!wranglerExpired) return { error: found.error };
  if (found.bound) {
    // Renewing Wrangler's login first would make it outrank the bound
    // profile from then on, perhaps on another account.
    return {
      error:
        `${found.error}\nWrangler's Cloudflare login has expired too; renewing it (\`npx wrangler whoami\`) ` +
        "would make runmill use it here instead of the bound profile.",
    };
  }
  return {
    error: found.none
      ? `${WRANGLER_EXPIRED} Or sign in with the cf CLI: \`cf auth login\`.`
      : `${WRANGLER_EXPIRED}\nNor can a cf login be used instead: ${found.error}`,
  };
}

/**
 * The bound, lone or `default` `cf` profile. A failure says `bound` when a
 * profile is bound here, and `none` when cf has no profile at all.
 */
function cfFallback(cf, cwd, now) {
  const bound = cfBoundProfile(cf, cwd);
  if (bound !== undefined) {
    const found = cfProfileToken(cf, bound.profile, now, `bound to ${bound.dir} by cf auth activate`);
    return found.error === undefined ? found : { ...found, bound: true };
  }
  const names = cfProfiles(cf);
  if (names.length === 1) return cfProfileToken(cf, names[0], now, "the only cf profile");
  if (names.includes("default")) return cfProfileToken(cf, "default", now, "cf's default profile");
  if (names.length > 1) {
    return {
      error:
        `there are several cf profiles (${names.join(", ")}), none bound to this directory and none named default, ` +
        "so runmill won't pick one. Pass --cf-profile <name>, or bind one here with `cf auth activate <name>`.",
    };
  }
  return {
    none: true,
    error:
      "no Cloudflare credentials: set CLOUDFLARE_API_TOKEN (with Workers Scripts read and Workers KV Storage write, " +
      "and CLOUDFLARE_ACCOUNT_ID when the token reaches several accounts), run `npx wrangler login`, " +
      "or sign in with the cf CLI (`cf auth login`). " +
      "Or sign in with a key: runmill login --key <key>.",
  };
}

/** A Cloudflare API error, with the API's own messages. */
export class CloudflareApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
  }
}

/**
 * The Cloudflare API with one credential. `get` and `put` return the
 * envelope's `result`; a 404 from `get` is `undefined` when `optional`.
 */
export function cloudflareApi({ token, base = DEFAULT_API_BASE, fetch: doFetch = fetch }) {
  const root = String(base).replace(/\/+$/, "");
  async function request(method, path, { body, contentType, optional } = {}) {
    let res;
    try {
      res = await doFetch(`${root}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(contentType === undefined ? {} : { "Content-Type": contentType }),
        },
        body,
      });
    } catch (err) {
      throw new CloudflareApiError(`could not reach the Cloudflare API: ${err.message}`);
    }
    const envelope = await res.json().catch(() => undefined);
    if (optional && res.status === 404) return undefined;
    if (!res.ok || envelope?.success === false) {
      const messages = (envelope?.errors ?? []).map((e) => e?.message).filter(Boolean);
      const what = `${method} ${path.split("?")[0]}`;
      throw new CloudflareApiError(
        `the Cloudflare API answered ${res.status} to ${what}${messages.length ? `: ${messages.join("; ")}` : ""}`,
        res.status
      );
    }
    return envelope?.result;
  }
  /** A raw body, such as a KV value: undefined on a 404. */
  async function text(path) {
    let res;
    try {
      res = await doFetch(`${root}${path}`, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      throw new CloudflareApiError(`could not reach the Cloudflare API: ${err.message}`);
    }
    if (res.status === 404) return undefined;
    if (!res.ok) throw new CloudflareApiError(`the Cloudflare API answered ${res.status} to GET ${path.split("?")[0]}`, res.status);
    return res.text();
  }
  return {
    get: (path, opts) => request("GET", path, opts),
    text,
    put: (path, body, contentType) => request("PUT", path, { body, contentType }),
    post: (path, json) => request("POST", path, { body: JSON.stringify(json), contentType: "application/json" }),
  };
}

/** The accounts a credential reaches: the one it names, or every one the API lists. */
export async function accountsOf(api, { accountId } = {}) {
  if (accountId !== undefined) return [accountId];
  const result = await api.get("/accounts?per_page=50");
  return (Array.isArray(result) ? result : []).map((a) => a?.id).filter((id) => typeof id === "string");
}

/**
 * Whether a Workers route pattern (`example.com/admin/*`, `*.example.com/*`)
 * matches `hostPath`, a host followed by a path. A leading `*` in the host
 * and a trailing `*` in the path are the only wildcards Cloudflare allows.
 */
export function routeMatches(pattern, hostPath) {
  const bare = String(pattern).replace(/^https?:\/\//i, "");
  const re = new RegExp(`^${bare.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(hostPath);
}

const specificity = (pattern) => pattern.replace(/^https?:\/\//i, "").replace(/\*/g, "").length;

/** A Cloudflare account or namespace id: 32 hexadecimal digits. */
export const CLOUDFLARE_ID = /^[0-9a-f]{32}$/i;

/** The Worker that serves `host` in one account, or undefined. `path` is the mount's path. */
async function workerInAccount(api, accountId, host, path) {
  const acct = `/accounts/${encodeURIComponent(accountId)}`;
  if (host.endsWith(".workers.dev")) {
    const subdomain = (await api.get(`${acct}/workers/subdomain`, { optional: true }))?.subdomain;
    if (typeof subdomain !== "string") return undefined;
    const suffix = `.${subdomain}.workers.dev`.toLowerCase();
    if (!host.endsWith(suffix)) return undefined;
    const script = host.slice(0, -suffix.length);
    return /^[a-z0-9-_]+$/.test(script) ? script : undefined;
  }
  const domains = await api.get(`${acct}/workers/domains?hostname=${encodeURIComponent(host)}`, { optional: true });
  const domain = (Array.isArray(domains) ? domains : []).find((d) => String(d?.hostname).toLowerCase() === host);
  if (typeof domain?.service === "string") return domain.service;
  // A route: the zone is the longest suffix of the host that this account has.
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    const zones = await api.get(`/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`);
    // Only an active zone's routes serve traffic.
    const zone = (Array.isArray(zones) ? zones : []).find((z) => z?.name === name && z?.status === "active");
    if (zone === undefined) continue;
    const routes = await api.get(`/zones/${encodeURIComponent(zone.id)}/workers/routes`);
    const target = `${host}${path}/api/auth/login`;
    const matching = (Array.isArray(routes) ? routes : [])
      .filter((r) => typeof r?.pattern === "string" && routeMatches(r.pattern, target))
      // The most specific pattern wins: the most characters that aren't
      // wildcards, not counting a scheme some patterns carry.
      .sort((a, b) => specificity(b.pattern) - specificity(a.pattern));
    const script = matching[0]?.script;
    return typeof script === "string" && script !== "" ? script : undefined;
  }
  return undefined;
}

/**
 * The account and Worker that serve `url`: `{ accountId, script }`, or
 * `{ error }`. `worker` names the Worker directly, for a mount reached
 * through a proxy. With several accounts, each is searched, and a host found
 * in more than one needs `--account`.
 */
export async function findWorker(api, { url, accounts, worker }) {
  const { hostname, pathname } = new URL(url);
  const host = hostname.toLowerCase();
  const path = pathname.replace(/\/+$/, "");
  const found = [];
  for (const accountId of accounts) {
    if (worker !== undefined) {
      const deployments = await api.get(
        `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(worker)}/deployments`,
        { optional: true }
      );
      if (deployments !== undefined) found.push({ accountId, script: worker });
      continue;
    }
    const script = await workerInAccount(api, accountId, host, path);
    if (script !== undefined) found.push({ accountId, script });
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    return {
      error: `${worker ?? host} is in more than one of your Cloudflare accounts; pass --account <id> to pick one`,
    };
  }
  return {
    error:
      worker !== undefined
        ? `no Worker named ${worker} in your Cloudflare account${accounts.length === 1 ? "" : "s"}`
        : `no Worker in your Cloudflare account${accounts.length === 1 ? "" : "s"} serves ${host}. ` +
          "Check the URL. For a mount reached through a proxy, pass --worker <name>.",
  };
}

/**
 * The id of the namespace the Worker binds as `RUNMILL_LOGIN_KV`, read from
 * every version of its active deployment, which must all bind the same one.
 * `{ namespaceId }` or `{ error }`.
 */
export async function loginNamespace(api, { accountId, script }) {
  const base = `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(script)}`;
  const result = await api.get(`${base}/deployments`, { optional: true });
  if (result === undefined) return { error: `no Worker named ${script} in that account` };
  // The active deployment is the newest; the API's order is not promised.
  const deployments = Array.isArray(result.deployments) ? [...result.deployments] : [];
  deployments.sort((a, b) => (Date.parse(b?.created_on ?? "") || 0) - (Date.parse(a?.created_on ?? "") || 0));
  const active = deployments[0];
  const versions = Array.isArray(active?.versions) ? active.versions : [];
  if (versions.length === 0) return { error: `the Worker ${script} has no active deployment` };
  const ids = new Set();
  for (const v of versions) {
    const version = await api.get(`${base}/versions/${encodeURIComponent(v.version_id)}`);
    const bindings = version?.resources?.bindings ?? [];
    const binding = bindings.find((b) => b?.name === "RUNMILL_LOGIN_KV");
    ids.add(binding?.type === "kv_namespace" && typeof binding.namespace_id === "string" ? binding.namespace_id : undefined);
  }
  if (ids.has(undefined)) {
    return {
      error:
        ids.size === 1
          ? `the Worker ${script} binds no RUNMILL_LOGIN_KV namespace, so it has no Cloudflare sign-in. Sign in with a key: runmill login --key <key>.`
          : `not every version of ${script}'s active deployment binds RUNMILL_LOGIN_KV; finish the deployment, then try again`,
    };
  }
  if (ids.size > 1) {
    return { error: `the versions of ${script}'s active deployment bind different RUNMILL_LOGIN_KV namespaces; finish the deployment, then try again` };
  }
  return { namespaceId: [...ids][0] };
}

/**
 * Write an entry and sign in with its verifier, starting over with a new
 * verifier while the mount answers that the entry hasn't reached it. Returns
 * the login's response body, or throws with what went wrong.
 *
 * `signIn(verifier)` posts the proof and returns `{ status, body }`.
 */
export async function proveWithCloudflare({
  api,
  accountId,
  namespaceId,
  url,
  signIn,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  log = () => {},
}) {
  const aud = normalizeMount(url);
  const values = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values`;
  for (let attempt = 0; ; attempt++) {
    const { verifier, entryKey } = newVerifier();
    const entry = JSON.stringify({ v: 1, aud, exp: now() + ENTRY_TTL_S * 1000 });
    await api.put(`${values}/${encodeURIComponent(entryKey)}?expiration_ttl=${ENTRY_TTL_S}`, entry, "text/plain");
    await sleep(SETTLE_MS);
    const res = await signIn(verifier);
    if (res.status !== 409 || res.body?.retry !== "new-verifier") return res;
    const wait = RETRY_WAITS_MS[attempt];
    if (wait === undefined) {
      throw new Error(
        "the sign-in entry did not reach the Worker's location in about 90 seconds; Workers KV can take that long " +
          "to propagate. Try again in a minute."
      );
    }
    log(`The sign-in entry hasn't reached the Worker yet; trying again with a new one in ${wait / 1000}s.`);
    await sleep(wait);
  }
}
