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

// One application for every instance (issue #93)

/** The title of the account's role-table KV namespace, which every instance binds as RUNMILL_ACCESS_ROLES_KV. */
export const ROLE_TABLE_TITLE = "runmill-access-roles";

/** An instance name, as the Worker reads RUNMILL_INSTANCE (src/jwt.ts INSTANCE_NAME). */
export const INSTANCE_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** An Access application id: a UUID. */
export const APPLICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Zero Trust organization's team name, or a thrown error that says to create one. */
async function teamOf(api, acct) {
  const org = await api.get(`${acct}/access/organizations`, { optional: true });
  if (org === undefined || typeof org?.auth_domain !== "string" || org.auth_domain === "") {
    throw new Error(
      "this account has no Cloudflare Zero Trust organization, which Access needs: create one in the Zero Trust dashboard, then run this again"
    );
  }
  return teamName(org.auth_domain);
}

/** The account's role-table namespace, found by title or created. */
export async function roleTableNamespace(api, acct, title = ROLE_TABLE_TITLE) {
  for (let page = 1; page <= 20; page++) {
    const list = await api.get(`${acct}/storage/kv/namespaces?per_page=100&page=${page}`);
    const items = Array.isArray(list) ? list : [];
    const found = items.find((n) => n?.title === title);
    if (found !== undefined) return { id: found.id, title, created: false };
    if (items.length < 100) break;
  }
  const created = await api.post(`${acct}/storage/kv/namespaces`, { title });
  if (typeof created?.id !== "string") throw new Error("the Cloudflare API created the namespace but returned no id");
  return { id: created.id, title, created: true };
}

/**
 * Give each email `*:admin` in the role table, keeping any other role its
 * entry already has, in the shape the Worker reads (src/access-roles.ts).
 */
export async function seedSuperAdmins(api, acct, namespaceId, emails, now = Date.now()) {
  const values = `${acct}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values`;
  for (const email of emails) {
    const key = encodeURIComponent(`role:${email}`);
    let roles = {};
    const existing = await api.text(`${values}/${key}`);
    if (existing !== undefined) {
      try {
        const parsed = JSON.parse(existing);
        if (parsed?.roles !== null && typeof parsed?.roles === "object" && !Array.isArray(parsed.roles)) {
          // Only what the Worker can read is kept: one role it can't would
          // make the whole entry, the new *:admin included, give nothing.
          roles = Object.fromEntries(
            Object.entries(parsed.roles).filter(
              ([name, role]) => (name === "*" || INSTANCE_NAME.test(name)) && ["viewer", "operator", "admin"].includes(role)
            )
          );
        }
      } catch {
        // An entry the Worker can't read gives nothing: it is replaced.
      }
    }
    const entry = { roles: { ...roles, "*": "admin" }, updatedAt: now, updatedBy: "runmill access setup" };
    await api.put(`${values}/${key}`, JSON.stringify(entry), "text/plain");
  }
}

/**
 * Create the one Access application every instance on the account shares,
 * or find the one that already covers `mountUrl`'s login path, which is left
 * as it is. Its policy answers only "on the team" (`allow`); each instance
 * decides roles itself. Also finds or creates the account's role table and
 * gives `superAdmins` `*:admin` in it.
 */
export async function setupSharedAccess({ api, accountId, mountUrl, allow, superAdmins = [], name, sessionDuration = "24h", now }) {
  const acct = `/accounts/${encodeURIComponent(accountId)}`;
  const team = await teamOf(api, acct);
  const domain = loginPathDomain(mountUrl);
  const apps = await api.get(`${acct}/access/apps?domain=${encodeURIComponent(domain)}&per_page=50`);
  const existing = (Array.isArray(apps) ? apps : []).find(
    (a) => a?.domain === domain || (a?.destinations ?? []).some((d) => d?.type === "public" && d?.uri === domain)
  );
  let app;
  if (existing !== undefined) {
    app = { id: existing.id, aud: existing.aud, created: false };
  } else {
    const created = await api.post(`${acct}/access/apps`, {
      name: name ?? "Runmill sign-in (shared)",
      type: "self_hosted",
      domain,
      destinations: [{ type: "public", uri: domain }],
      session_duration: sessionDuration,
      app_launcher_visible: false,
      policies: [{ name: "Runmill team", decision: "allow", include: policyRules({ team: allow }) }],
    });
    if (typeof created?.aud !== "string") throw new Error("the Cloudflare API created the application but returned no audience tag");
    app = { id: created.id, aud: created.aud, created: true };
  }
  const namespace = await roleTableNamespace(api, acct);
  await seedSuperAdmins(api, acct, namespace.id, superAdmins, now);
  return { team, domain, app, namespace, seeded: superAdmins };
}

/** The policies an application has, as ids and names, to compare before and after a change. */
const policyIds = (app) =>
  (Array.isArray(app?.policies) ? app.policies : []).map((p) => (typeof p === "string" ? p : `${p?.id ?? ""}:${p?.name ?? ""}`)).sort();

/**
 * The fields `access join` leaves out of the PUT that adds a destination:
 * what the API sets itself (`id`, `aud`, the timestamps), `policies`, and
 * `scim_config` (an application that has one is refused before this, since
 * its credentials don't come back with a GET). `self_hosted_domains` is the older
 * name for the destinations, which the PUT sends instead.
 *
 * Cloudflare's update is PUT-style: a field missing from the body may be
 * reset, so every other field the GET returned is sent back as it was. The
 * exception relied on is `policies`: left out, the application keeps the
 * policies it has. Cloudflare's API reference doesn't say so for this
 * endpoint in as many words; Alchemy's Access application resource relies
 * on the same behaviour ("If omitted, the application's live policies are
 * left as they are"). So `access join` checks it: it reads the application
 * again after the PUT and stops loudly if its policies changed, since the
 * policy is the team's to manage in the dashboard.
 */
const NOT_SENT = ["id", "aud", "created_at", "updated_at", "policies", "scim_config", "self_hosted_domains"];

/**
 * Add `mountUrl`'s login path to the shared application's destinations, and
 * change nothing else: never its policy. A no-op when it is there already.
 */
export async function joinSharedAccess({ api, accountId, applicationId, mountUrl }) {
  const acct = `/accounts/${encodeURIComponent(accountId)}`;
  const team = await teamOf(api, acct);
  const path = `${acct}/access/apps/${encodeURIComponent(applicationId)}`;
  const app = await api.get(path, { optional: true });
  if (app === undefined || typeof app?.aud !== "string") throw new Error(`no Access application ${applicationId} on this account`);
  if (app.type !== "self_hosted") throw new Error(`the Access application ${applicationId} is ${app.type ?? "of no type"}, not self_hosted`);
  // SCIM settings come back without their credentials, so writing the
  // application back could drop them: such an application is left alone.
  if (app.scim_config !== undefined && app.scim_config !== null && app.scim_config.enabled !== false) {
    throw new Error(
      `the Access application ${applicationId} has SCIM provisioning, which writing it back could lose: add ${loginPathDomain(mountUrl)} ` +
        "to its destinations in the Zero Trust dashboard instead"
    );
  }
  const uri = loginPathDomain(mountUrl);
  const destinations = Array.isArray(app.destinations) ? app.destinations : [];
  const already = app.domain === uri || destinations.some((d) => d?.type === "public" && d?.uri === uri);
  const out = { team, aud: app.aud, id: app.id ?? applicationId, uri, added: false, policies: policyIds(app) };
  if (already) return out;
  const body = Object.fromEntries(Object.entries(app).filter(([k, v]) => !NOT_SENT.includes(k) && v !== null));
  body.destinations = [...destinations, { type: "public", uri }];
  if (typeof app.domain !== "string" || app.domain === "") body.domain = uri;
  await api.put(path, JSON.stringify(body), "application/json");
  const after = await api.get(path);
  const now = policyIds(after);
  if (JSON.stringify(now) !== JSON.stringify(out.policies)) {
    throw new Error(
      `the Access application's policies changed when its destinations were updated (before: ${out.policies.join(", ") || "none"}; ` +
        `after: ${now.join(", ") || "none"}). Restore them in the Zero Trust dashboard, and report this as a Runmill bug`
    );
  }
  return { ...out, added: true };
}

/** What `access setup --shared` and `access join` print: one instance's variables, for Wrangler, runmill/cf and Alchemy. */
export function sharedBlock({ team, aud, applicationId, instance, namespaceId, claims = false }) {
  const name = instance ?? "<this instance's name>";
  const vars = { RUNMILL_ACCESS_TEAM_DOMAIN: team, RUNMILL_ACCESS_AUD: aud, RUNMILL_INSTANCE: name };
  if (claims) vars.RUNMILL_ACCESS_ROLE_CLAIMS = "true";
  return [
    "Set these on each instance's Worker (none is a secret); only RUNMILL_INSTANCE differs between instances:",
    "",
    ...Object.entries(vars).map(([k, v]) => `  ${k}=${v}`),
    ...(namespaceId === undefined ? [] : [`  RUNMILL_ACCESS_ROLES_KV: a KV binding of the namespace ${namespaceId}`]),
    "",
    "Under Wrangler, in wrangler.jsonc:",
    "",
    `  "vars": ${JSON.stringify(vars)},`,
    ...(namespaceId === undefined ? [] : [`  "kv_namespaces": [{ "binding": "RUNMILL_ACCESS_ROLES_KV", "id": ${JSON.stringify(namespaceId)} }]`]),
    "",
    "With runmill/alchemy:",
    "",
    `  RunmillAlchemy.env({ access: { teamDomain: ${JSON.stringify(team)}, application: ${JSON.stringify(applicationId ?? aud)}, ` +
      `instance: ${JSON.stringify(name)}${namespaceId === undefined ? "" : `, roleTable: ${JSON.stringify(namespaceId)}`}${claims ? ", roleClaims: true" : ""} } })`,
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
