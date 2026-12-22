/**
 * Cloudflare Access for `runmill access setup` and `runmill login`.
 *
 * `access setup` creates an Access self-hosted application that covers only
 * the mount's login path, `{host}{mount}/auth/access`, with an allow policy
 * for everyone given a role, through the Cloudflare API and the user's own
 * credential, and prints the three variables the Worker reads.
 *
 * `login` signs the CLI in through `cloudflared`: it asks `cloudflared access
 * token` for the application's token (running `cloudflared access login`
 * first when there is none), and posts it to `{mount}/auth/access/cli` as the
 * `cf-access-token` header. That route refuses anything a browser sends, and
 * Node's own `fetch` sends `Sec-Fetch-Mode`, so the post goes through
 * `node:https` instead, with only the headers it needs. It connects
 * directly: `HTTPS_PROXY` and `NO_PROXY` are not read for this one request
 * (`cloudflared` follows its own proxy settings).
 */
import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import process from "node:process";

/** An entry of a role list: an email, or `*@domain`. */
const EMAIL_ENTRY = /^(?:\*|[^@\s*,]+)@[^@\s*,]+$/;

/** A comma-separated list of emails (or `*@domain`), lower-cased. Throws on an entry that is neither. */
export function parseEmails(value, flag) {
  if (value === undefined) return [];
  if (value === true || String(value).trim() === "") throw new Error(`${flag} needs a value: emails, or *@domain, separated by commas`);
  const entries = String(value)
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "");
  for (const e of entries) {
    if (!EMAIL_ENTRY.test(e)) throw new Error(`${flag}: ${JSON.stringify(e)} is not an email or *@domain`);
  }
  return entries;
}

/** The roles as `RUNMILL_ACCESS_ROLES` holds them: only the roles that list someone. */
export function accessRoles({ admins = [], operators = [], viewers = [] }) {
  const roles = {};
  if (admins.length > 0) roles.admin = admins;
  if (operators.length > 0) roles.operator = operators;
  if (viewers.length > 0) roles.viewer = viewers;
  return roles;
}

/** The Access policy rules that let in everyone a role lists. */
export function policyRules(roles) {
  const entries = [...new Set(Object.values(roles).flat())];
  return entries.map((e) => (e.startsWith("*@") ? { email_domain: { domain: e.slice(2) } } : { email: { email: e } }));
}

/** The application's destination: the mount's login path, without a scheme, as Access names one. */
export function loginPathDomain(mountUrl) {
  const url = new URL(mountUrl);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}/auth/access`;
}

/** A team domain (`acme.cloudflareaccess.com`) as the team name Runmill reads (`acme`). */
export const teamName = (authDomain) => String(authDomain).replace(/\.cloudflareaccess\.com$/i, "").toLowerCase();

/**
 * Create the Access application for `mountUrl`, or find the one that already
 * covers its login path, which is left as it is. Needs a Zero Trust
 * organization on the account, and a credential allowed to edit Access
 * applications.
 */
export async function setupAccess({ api, accountId, mountUrl, roles, name, sessionDuration = "24h" }) {
  const acct = `/accounts/${encodeURIComponent(accountId)}`;
  const org = await api.get(`${acct}/access/organizations`, { optional: true });
  if (org === undefined || typeof org?.auth_domain !== "string" || org.auth_domain === "") {
    throw new Error(
      "this account has no Cloudflare Zero Trust organization, which Access needs: create one in the Zero Trust dashboard, then run this again"
    );
  }
  const domain = loginPathDomain(mountUrl);
  const apps = await api.get(`${acct}/access/apps?domain=${encodeURIComponent(domain)}&per_page=50`);
  const existing = (Array.isArray(apps) ? apps : []).find(
    (a) => a?.domain === domain || (a?.destinations ?? []).some((d) => d?.type === "public" && d?.uri === domain)
  );
  if (existing !== undefined) {
    return { team: teamName(org.auth_domain), aud: existing.aud, id: existing.id, created: false, domain };
  }
  const created = await api.post(`${acct}/access/apps`, {
    name: name ?? `Runmill sign-in (${new URL(mountUrl).host})`,
    type: "self_hosted",
    domain,
    destinations: [{ type: "public", uri: domain }],
    session_duration: sessionDuration,
    app_launcher_visible: false,
    policies: [{ name: "Runmill roles", decision: "allow", include: policyRules(roles) }],
  });
  if (typeof created?.aud !== "string") throw new Error("the Cloudflare API created the application but returned no audience tag");
  return { team: teamName(org.auth_domain), aud: created.aud, id: created.id, created: true, domain };
}

/** What `access setup` prints: the variables, for Wrangler and for runmill/cf. */
export function accessBlock({ team, aud, roles }) {
  const rolesJson = JSON.stringify(roles);
  return [
    "Set these variables on the Worker (they are not secrets):",
    "",
    `  RUNMILL_ACCESS_TEAM_DOMAIN=${team}`,
    `  RUNMILL_ACCESS_AUD=${aud}`,
    `  RUNMILL_ACCESS_ROLES=${rolesJson}`,
    "",
    "Under Wrangler, in wrangler.jsonc:",
    "",
    `  "vars": { "RUNMILL_ACCESS_TEAM_DOMAIN": ${JSON.stringify(team)}, "RUNMILL_ACCESS_AUD": ${JSON.stringify(aud)}, "RUNMILL_ACCESS_ROLES": ${JSON.stringify(rolesJson)} }`,
    "",
    "With runmill/cf, in cloudflare.config.ts:",
    "",
    `  runmill({ access: { teamDomain: ${JSON.stringify(team)}, aud: ${JSON.stringify(aud)}, roles: ${rolesJson} } })`,
  ].join("\n");
}

/** Run `bin args`, collecting stdout; `inherit` shows the child's output to the user instead. */
function run(bin, args, { inherit = false, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawnImpl(bin, args, { stdio: inherit ? "inherit" : ["ignore", "pipe", "ignore"] });
    } catch (err) {
      resolve({ error: err });
      return;
    }
    child.stdout?.on("data", (d) => {
      out += d;
    });
    child.on("error", (err) => resolve({ error: err }));
    child.on("close", (code) => resolve({ code, out: out.trim() }));
  });
}

/**
 * The Access token for `appUrl` from `cloudflared` (`CLOUDFLARED` names
 * another binary): `cloudflared access token`, and when it has none,
 * `cloudflared access login`, which opens the browser, then the token again.
 */
export async function cloudflaredToken(appUrl, { bin = process.env.CLOUDFLARED || "cloudflared", spawnImpl } = {}) {
  const token = async () => {
    const r = await run(bin, ["access", "token", `-app=${appUrl}`], { spawnImpl });
    if (r.error !== undefined) return { error: r.error };
    return r.code === 0 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(r.out) ? { token: r.out } : {};
  };
  const first = await token();
  if (first.error !== undefined) {
    return {
      error:
        first.error.code === "ENOENT"
          ? `cloudflared is not installed, and signing in with Cloudflare Access needs it: ` +
            "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
          : `could not run cloudflared: ${first.error.message}`,
    };
  }
  if (first.token !== undefined) return first;
  const login = await run(bin, ["access", "login", appUrl], { inherit: true, spawnImpl });
  if (login.error !== undefined || login.code !== 0) return { error: `cloudflared access login ${appUrl} did not sign in` };
  const second = await token();
  return second.token !== undefined ? second : { error: `cloudflared signed in, but has no token for ${appUrl}` };
}

/** How long the post to the CLI route may take, from connecting to the last byte of the answer. */
export const ACCESS_CLI_TIMEOUT_MS = 30_000;

/**
 * POST `body` to `url` with the Access token as `cf-access-token`, and no
 * header a browser would send: not `Origin`, not `Referer`, no `Sec-Fetch-*`.
 * Settles with `{ error }` on a network error, an error in the answer's
 * stream, or no answer within `timeoutMs`.
 */
export function postAccessCli(url, token, body, { userAgent = "runmill-cli", timeoutMs = ACCESS_CLI_TIMEOUT_MS } = {}) {
  const target = new URL(url);
  const client = target.protocol === "https:" ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      settle({ error: new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`) });
      req.destroy();
    }, timeoutMs);
    const req = client.request(
      target,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "cf-access-token": token,
          "User-Agent": userAgent,
          Accept: "application/json",
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          text += d;
        });
        res.on("error", (err) => settle({ error: err }));
        res.on("end", () => {
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          settle({ status: res.statusCode ?? 0, ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, body: parsed });
        });
      }
    );
    req.on("error", (err) => settle({ error: err }));
    req.end(payload);
  });
}
