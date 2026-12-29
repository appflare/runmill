/**
 * The sign-in routes: how to sign in (`GET /api/auth/methods`), who a request
 * is (`GET /api/auth/me`), logging in with one explicit credential or a
 * sign-in link (`POST /api/auth/login`), logging out (`POST /api/auth/logout`)
 * and the session list (`GET /api/sessions`, `DELETE /api/sessions/:id`).
 *
 * A login takes exactly one input: an explicit credential as the `Bearer`
 * (the env key, an admin key, or a CLI session), a sign-in link in the body,
 * or a Cloudflare proof in the body. A session cookie on the request plays no
 * part, except that a login that sets a cookie ends the session the old one
 * named. Links and CLI sessions are minted only for an explicit credential or
 * a proof, never for a cookie, so a script on the host's origin can't turn an
 * open tab into a credential it keeps.
 *
 * Also here: closing the Cloudflare-login bootstrap
 * (`POST /api/auth/cloudflare/close`) and keys (`/api/keys`).
 */
import { sessionActor, type AuditTrail } from "./audit";
import {
  CLOUDFLARE_SESSION_GROUP,
  isRole,
  keySessionGroup,
  parseDuration,
  type AuthKeyPatch,
  type AuthKeyRecord,
  type AuthRecord,
  type AuthRowInput,
  type Role,
} from "@runmill/engine";
import {
  keyApps,
  normalizeMountUrl,
  readAuthorization,
  roleMeets,
  sessionsUnavailable,
  type Authentication,
  type Principal,
} from "./auth";
import { isPublicTokenShaped } from "./public-tokens";
import type { CompiledJwt } from "./jwt";
import { signInMisconfigured } from "./sign-in";
import { secretsEqual } from "./secret-compare";
import {
  CLI_PREFIX,
  CLOUDFLARE_BASIS,
  CLOUDFLARE_LIFETIMES,
  cliChecksumOk,
  cookieWouldBeDropped,
  crossSiteCookieRequest,
  crossSiteRefused,
  envKeyHash,
  hashSecret,
  KEY_PREFIX,
  LINK_PREFIX,
  newCliSecret,
  newSecret,
  BROWSER_PREFIX,
  sessionNow,
  SessionStoreUnavailable,
  setCookieHeader,
  type BootstrapState,
  type KeyWriteCaller,
  type ResolvedSession,
  type SessionBasis,
  type SessionCookie,
  type SessionLifetimes,
  type SessionStore,
  type StoredPrincipal,
} from "./sessions";

/**
 * `RUNMILL_LOGIN_KV`, the namespace dedicated to `runmill login`'s
 * Cloudflare proof. Runmill reads entries from it and deletes them, and never
 * writes it: only the CLI does.
 */
export interface LoginKv {
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
}

/** `RUNMILL_LOGIN_KV` when the Worker binds a KV namespace under that name. */
export function loginKvOf(vars: Record<string, unknown>): LoginKv | undefined {
  const kv = vars.RUNMILL_LOGIN_KV as Partial<LoginKv> | undefined;
  return kv !== null && typeof kv === "object" && typeof kv.get === "function" && typeof kv.delete === "function"
    ? (kv as LoginKv)
    : undefined;
}

export interface AuthRouteContext {
  req: Request;
  url: URL;
  envName: string;
  isProduction: boolean;
  openMode: boolean;
  /** The env key, when it authenticates: undefined with `auth.envKey: false`. */
  apiKey: string | undefined;
  /**
   * Whether `RUNMILL_API_KEY` is set at all, even turned off: then named keys
   * are how people sign in, and the sign-in screen offers them.
   */
  envKeyConfigured: boolean;
  /** Whether a signing secret exists, so public tokens can be minted. */
  signing: boolean;
  publicMountUrl: string;
  /** The request's own origin and the mount's path, which a Cloudflare login's audience may name too. */
  ownMountUrl: string;
  /** `RUNMILL_LOGIN_KV`, when the Worker binds it. */
  loginKv: LoginKv | undefined;
  allowedOrigins: readonly string[];
  lifetimes: SessionLifetimes;
  sessions: SessionStore;
  /** The mount's session cookie: known on a login, and on any request that carries cookies. */
  cookie: SessionCookie | undefined;
  /** Values the request holds under the session cookie. */
  cookieValues: readonly string[];
  auth: Authentication | undefined;
  /** `Set-Cookie` values for the response. */
  setCookies: string[];
  /** Whether the host app's `authorize` signs people in. */
  authorize: boolean;
  /** Whether a `jwt` method reads its token on every request. */
  jwt: boolean;
  /** The `jwt` configuration that signs in on the sign-in path, when there is one. */
  signIn: CompiledJwt | undefined;
  /** The deployment's signing secret, which sign-in sessions need. */
  signingSecret: string | undefined;
  /** Where the dashboard sends someone to sign in to, and out of, the host app. */
  loginUrl?: string;
  logoutUrl?: string;
  /** The request's audit trail: logins, logouts, and session and key changes go to the log. */
  audit: AuditTrail;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/** What `me` and a login say about a principal. */
function principalView(p: Principal): Record<string, unknown> {
  return {
    id: p.id,
    ...(p.name === undefined ? {} : { name: p.name }),
    role: p.role,
    source: p.source,
    ...(p.login === undefined ? {} : { login: p.login }),
    ...(p.via === undefined ? {} : { via: p.via }),
    ...(p.apps === undefined ? {} : { apps: p.apps }),
  };
}

/**
 * Whether this deployment offers Cloudflare login at all: the production
 * environment of a Worker that binds `RUNMILL_LOGIN_KV`. A branch or preview
 * environment never does, since the namespace belongs to the Worker and each
 * environment would otherwise open a bootstrap of its own.
 */
export const offersCloudflareLogin = (ctx: Pick<AuthRouteContext, "isProduction" | "loginKv">): boolean =>
  ctx.isProduction && ctx.loginKv !== undefined;

/**
 * `GET /api/auth/methods`: what the sign-in screen offers. Public. It calls
 * the sign-in hub only to learn whether Cloudflare login is open, at most
 * once a minute per isolate while it is, and never once it is closed.
 *
 * `cloudflareLogin` is `"open"`, `"closed"`, `"none"` where this deployment
 * doesn't offer it, or `"unavailable"` while the hub can't be reached.
 */
export async function authMethods(ctx: AuthRouteContext): Promise<Response> {
  const methods: string[] = [];
  // Keys exist only where someone signed in as an admin, which takes the
  // env key (now, or before `auth.envKey: false` turned it off), a
  // Cloudflare login, or an admin the host app's `authorize` signed in.
  const signIn = ctx.signIn;
  if (ctx.apiKey !== undefined || ctx.envKeyConfigured || ctx.loginKv !== undefined || ctx.authorize || ctx.jwt || signIn !== undefined) {
    methods.push("key");
  }
  let cloudflareLogin: BootstrapState | "none" | "unavailable" = "none";
  if (offersCloudflareLogin(ctx)) {
    try {
      cloudflareLogin = await ctx.sessions.bootstrap();
    } catch (err) {
      if (!(err instanceof SessionStoreUnavailable)) throw err;
      cloudflareLogin = "unavailable";
    }
  }
  if (cloudflareLogin === "open") methods.push("cloudflare");
  // The host app's own sign-in, which the dashboard links to.
  if (ctx.authorize) methods.push("authorize");
  // A token an identity provider or a proxy puts on each request: nothing to
  // sign in to here, beyond the host's own loginUrl.
  if (ctx.jwt) methods.push("jwt");
  // A proxy that covers the sign-in path, which the dashboard links to.
  if (signIn !== undefined) methods.push("sign-in");
  const signInError = signInMisconfigured(signIn, ctx.signingSecret);
  return json({
    ...(signIn === undefined
      ? {}
      : {
          signIn: {
            label: signIn.signIn!.label,
            issuer: signIn.issuer,
            login: `${ctx.publicMountUrl}/auth/sign-in`,
            cli: `${ctx.publicMountUrl}/auth/sign-in/cli`,
            ...(signIn.signIn!.logoutUrl === undefined ? {} : { logout: signOutUrl(signIn, ctx.publicMountUrl) }),
            ...(signInError === undefined ? {} : { error: signInError }),
          },
        }),
    ...(ctx.loginUrl === undefined ? {} : { loginUrl: ctx.loginUrl }),
    ...(ctx.logoutUrl === undefined ? {} : { logoutUrl: ctx.logoutUrl }),
    environment: ctx.envName,
    isProduction: ctx.isProduction,
    open: ctx.openMode,
    methods,
    cloudflareLogin,
    signing: ctx.signing,
    mount: ctx.publicMountUrl,
    login: `npx runmill login --url ${ctx.publicMountUrl}`,
  });
}

/** `GET /api/auth/me`: the principal or grant this request is. */
export function authMe(ctx: AuthRouteContext): Response {
  const auth = ctx.auth;
  if (auth === undefined || auth.refused) return json({ error: "unauthorized" }, 401);
  return json({
    ...(auth.principal === undefined ? {} : { principal: principalView(auth.principal) }),
    ...(auth.session === undefined
      ? {}
      : { session: { id: auth.session.id, kind: auth.session.kind, expiresAt: auth.session.expiresAt } }),
    ...(auth.grant === undefined ? {} : { grant: { scope: auth.grant.scope, exp: auth.grant.exp } }),
  });
}

type Output = "cookie" | "link" | "cli";
const OUTPUTS: readonly Output[] = ["cookie", "link", "cli"];

/** `POST /api/auth/login`. */
export async function authLogin(ctx: AuthRouteContext): Promise<Response> {
  let body: { link?: unknown; cloudflare?: unknown; want?: unknown; name?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  const header = readAuthorization(ctx.req.headers.get("Authorization"));
  if (header === "malformed") return json({ error: "unauthorized" }, 401);
  const link = body.link;
  const proof = body.cloudflare;
  const inputs = [header !== undefined, link !== undefined, proof !== undefined].filter(Boolean).length;
  if (inputs !== 1) {
    return json(
      {
        error:
          "send exactly one of: an API key or a CLI session as the Bearer, { link } from runmill login, " +
          "or { cloudflare } from runmill login's Cloudflare sign-in",
      },
      400
    );
  }
  const want = body.want === undefined ? (proof !== undefined ? ["link", "cli"] : ["cookie"]) : body.want;
  if (
    !Array.isArray(want) ||
    want.length === 0 ||
    want.some((w) => !OUTPUTS.includes(w as Output)) ||
    new Set(want).size !== want.length
  ) {
    return json({ error: 'want must list one or more of "cookie", "link", "cli"' }, 400);
  }
  const wants = new Set(want as Output[]);
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 200)) {
    return json({ error: "name must be a string of at most 200 characters" }, 400);
  }
  // Login CSRF: a page on another site must not sign the browser in.
  if (wants.has("cookie") && crossSiteCookieRequest(ctx.req, ctx.url, ctx.publicMountUrl, ctx.allowedOrigins)) {
    return crossSiteRefused(ctx.url, ctx.publicMountUrl, { publicOnly: true });
  }
  // A browser on plain http away from loopback drops the `Secure` cookie, so
  // a session made for it would never be used: none is made, and a link is
  // left unspent.
  if (wants.has("cookie") && cookieWouldBeDropped(ctx.req.headers.get("Origin"), ctx.cookie!)) {
    return json(
      {
        error:
          `sessions need https or localhost: a browser at ${new URL(ctx.req.headers.get("Origin")!).origin} ` +
          `drops the Secure session cookie, so no session was created. Open the dashboard over https or on localhost, ` +
          `or send the key as the Bearer on each request`,
      },
      400
    );
  }
  try {
    if (link !== undefined) return await exchangeLink(ctx, link, wants);
    if (proof !== undefined) return await loginWithCloudflare(ctx, proof, wants);
    return await loginWithBearer(ctx, header!.bearer, wants, body.name as string | undefined);
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
}

/** A stored principal, or an unnamed one when the row's JSON can't be read. */
function parsePrincipal(json: string): StoredPrincipal {
  try {
    return JSON.parse(json) as StoredPrincipal;
  } catch {
    return { id: "unknown", role: "viewer", login: "jwt" };
  }
}

/** The session the request's cookie names, which a login that sets a new cookie ends. */
async function replacedSession(ctx: AuthRouteContext): Promise<string | undefined> {
  const value = ctx.cookieValues.length === 1 ? ctx.cookieValues[0]! : undefined;
  return value?.startsWith(BROWSER_PREFIX) ? hashSecret(value) : undefined;
}

async function exchangeLink(ctx: AuthRouteContext, link: unknown, wants: Set<Output>): Promise<Response> {
  if (wants.size !== 1 || !wants.has("cookie")) {
    return json({ error: "a sign-in link signs a browser in: want only \"cookie\"" }, 400);
  }
  if (typeof link !== "string" || !link.startsWith(LINK_PREFIX)) {
    return json({ error: "link must be the rml_ value from the sign-in link" }, 400);
  }
  const secret = newSecret(BROWSER_PREFIX);
  const now = sessionNow();
  const record = await ctx.sessions.exchange(
    link,
    {
      hash: await hashSecret(secret),
      expiresAt: now + ctx.lifetimes.browser,
      ...userAgent(ctx.req),
    },
    await replacedSession(ctx)
  );
  // An unknown, spent or expired link, or one minted with an env key the
  // Worker no longer has: no cookie is set, and the browser's current
  // session, if any, is left alone. A link a sign-in session minted whose
  // identity has no role any more is refused too, after the exchange: by then
  // the hub has spent the link and ended the browser's current session,
  // which fails closed.
  if (record !== undefined && "orphan" in record) {
    // The refused session couldn't be ended: its row stays until it
    // expires, though no cookie names it and no recheck accepts it. The log
    // says which, so an admin can revoke it from Settings → Sessions.
    await ctx.audit.now({
      action: "session.orphaned",
      target: { kind: "session", id: record.orphan.id },
      detail: { reason: "role-gone", expiresAt: record.orphan.expiresAt },
      // Whose link it was: the person the refused session would have signed in.
      actor: sessionActor(parsePrincipal(record.orphan.principal), "browser", record.orphan.id),
    });
    return json({ error: "this sign-in link is unknown, used or expired; run runmill login again" }, 401);
  }
  if (record === undefined) {
    return json({ error: "this sign-in link is unknown, used or expired; run runmill login again" }, 401);
  }
  ctx.setCookies.push(setCookieHeader(ctx.cookie!, secret, record.expiresAt - now));
  let principal: StoredPrincipal;
  try {
    principal = JSON.parse(record.principal) as StoredPrincipal;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }
  ctx.audit.note({
    action: "session.login",
    target: { kind: "session", id: record.id },
    detail: { method: "link", ...(principal.login === undefined ? {} : { login: principal.login }) },
    actor: sessionActor(principal, "browser", record.id),
  });
  return json({
    principal: principalView({ ...principal, source: "session" }),
    session: { id: record.id, kind: "browser", expiresAt: record.expiresAt },
  });
}

async function loginWithBearer(
  ctx: AuthRouteContext,
  bearer: string,
  wants: Set<Output>,
  name: string | undefined
): Promise<Response> {
  let principal: StoredPrincipal;
  let basis: SessionBasis;
  let group: string;
  let fromCli: ResolvedSession | undefined;
  if (ctx.apiKey !== undefined && (await secretsEqual(bearer, ctx.apiKey))) {
    principal = { id: "env-key", ...(name === undefined ? {} : { name }), role: "admin", login: "env-key" };
    basis = { kind: "env-key", keyHash: await envKeyHash(ctx.apiKey) };
    group = "env-key";
  } else if (bearer.startsWith(KEY_PREFIX)) {
    // A key's sessions carry its name, and end when it is revoked.
    const key = await ctx.sessions.resolveKey(bearer);
    if (key === undefined) return json({ error: "unauthorized" }, 401);
    // A key's grants never change, so its sessions carry them as they are.
    const apps = keyApps(key.role, key.apps);
    principal = { id: `key:${key.id}`, name: key.name, role: key.role, login: "key", ...(apps === undefined ? {} : { apps }) };
    basis = { kind: "key" };
    group = keySessionGroup(key.id);
  } else if (bearer.startsWith(CLI_PREFIX)) {
    // A CLI session mints links and cookies but never another CLI session,
    // so its absolute expiry holds.
    if (wants.has("cli")) return json({ error: "a CLI session can't create another CLI session" }, 400);
    fromCli = cliChecksumOk(bearer) ? await ctx.sessions.resolve(bearer, "cli") : undefined;
    if (fromCli === undefined) return json({ error: "unauthorized" }, 401);
    ({ principal, basis, group } = fromCli);
  } else if (isPublicTokenShaped(bearer)) {
    return json({ error: "a public token is a capability for one resource and can't sign in" }, 400);
  } else {
    return json({ error: "unauthorized" }, 401);
  }

  const now = sessionNow();
  const ua = userAgent(ctx.req);
  const stored = JSON.stringify(principal);
  const basisJson = JSON.stringify(basis);
  const rows: AuthRowInput[] = [];
  const secrets: Partial<Record<Output, string>> = {};
  const add = async (output: Output, row: Omit<AuthRowInput, "hash" | "principal" | "group" | "basis">) => {
    const secret = output === "cli" ? newCliSecret() : newSecret(output === "link" ? LINK_PREFIX : BROWSER_PREFIX);
    secrets[output] = secret;
    rows.push({ ...row, hash: await hashSecret(secret), principal: stored, group, basis: basisJson });
  };
  // A browser session from a CLI session never outlives it, nor the cap of
  // the login that CLI session began with.
  const browserMs = basis.kind === "cloudflare" ? CLOUDFLARE_LIFETIMES.browser : ctx.lifetimes.browser;
  const ceiling = Math.min(fromCli?.expiresAt ?? Infinity, basis.kind === "cloudflare" ? now + browserMs : Infinity);
  const cap = (ms: number) => Math.min(now + ms, ceiling);
  if (wants.has("cookie")) await add("cookie", { kind: "browser", expiresAt: cap(browserMs), ...ua });
  // Nor does one a link from a CLI session signs in, which the hub caps by
  // the link's `sessionUntil`.
  if (wants.has("link")) {
    await add("link", {
      kind: "link",
      expiresAt: cap(ctx.lifetimes.link),
      ...(ceiling === Infinity ? {} : { sessionUntil: ceiling }),
    });
  }
  if (wants.has("cli")) {
    await add("cli", { kind: "cli", expiresAt: now + ctx.lifetimes.cliAbsolute, idleMs: ctx.lifetimes.cliIdle, ...ua });
  }
  const created = await ctx.sessions.create(rows, {
    end: wants.has("cookie") ? await replacedSession(ctx) : undefined,
    parent: fromCli?.hash,
    keyHash: bearer.startsWith(KEY_PREFIX) ? await hashSecret(bearer) : undefined,
  });
  // The key, the CLI session or the bootstrap ended a moment ago, though this
  // isolate's cache still held it: nothing was created.
  if ("refused" in created) return created.refused === "closed" ? cloudflareClosed() : json({ error: "unauthorized" }, 401);
  const { ids } = created;
  const idOf = (kind: AuthRowInput["kind"]) => ids[rows.findIndex((r) => r.kind === kind)]!;
  const expiryOf = (kind: AuthRowInput["kind"]) => rows.find((r) => r.kind === kind)!.expiresAt;
  const response: Record<string, unknown> = {
    principal: principalView({ ...principal, source: wants.has("cookie") ? "session" : "cli-session" }),
  };
  if (secrets.cookie !== undefined) {
    ctx.setCookies.push(setCookieHeader(ctx.cookie!, secrets.cookie, expiryOf("browser") - now));
    response.session = { id: idOf("browser"), kind: "browser", expiresAt: expiryOf("browser") };
  }
  if (secrets.link !== undefined) {
    // The fragment never reaches the server, a referrer, or a log.
    response.link = `${ctx.publicMountUrl}/login#${secrets.link}`;
    response.linkExpiresAt = expiryOf("link");
  }
  if (secrets.cli !== undefined) {
    response.cli = { token: secrets.cli, id: idOf("cli"), expiresAt: expiryOf("cli") };
  }
  // One entry per login: the session it made (a browser's, else a CLI's),
  // or for a link alone the CLI session that asked for it. Never a secret.
  const made = secrets.cookie !== undefined ? "browser" : secrets.cli !== undefined ? "cli" : undefined;
  const sessionId = made === undefined ? (fromCli?.id ?? idOf("link")) : idOf(made);
  ctx.audit.note({
    action: "session.login",
    target: { kind: "session", id: sessionId },
    detail: { method: fromCli !== undefined ? "cli-session" : basis.kind, outputs: [...wants].sort().join(",") },
    actor: sessionActor(principal, made ?? "cli", sessionId),
  });
  return json(response);
}

/** A verifier as the CLI makes one: 32 random bytes in base64url. */
const VERIFIER = /^[A-Za-z0-9_-]{43}$/;

/** How far ahead an entry's `exp` may be: its two minutes, and a minute for the CLI's clock. */
const ENTRY_MAX_AHEAD_MS = 3 * 60_000;

/** How long a spent verifier's hash is kept: longer than any entry for it can be accepted. */
const SPENT_MS = 10 * 60_000;

/**
 * Sign in with a Cloudflare proof: the verifier whose hash names the entry
 * `runmill login` wrote to `RUNMILL_LOGIN_KV` with the user's Cloudflare
 * credentials. Checked cheapest first: that this deployment offers
 * Cloudflare login and the bootstrap is open (the isolate's cache, so a closed
 * one costs no read); one KV read, whose entry must name this mount and
 * expire within three minutes; then one hub call that checks the bootstrap
 * again, spends the hash and creates a sign-in link and a CLI session.
 *
 * An entry that isn't there may not have reached this location yet: the
 * answer is a 409 asking for a new verifier, and nothing is spent.
 */
async function loginWithCloudflare(ctx: AuthRouteContext, proof: unknown, wants: Set<Output>): Promise<Response> {
  if (!ctx.isProduction) {
    return json(
      {
        error:
          `Cloudflare sign-in exists only in the production environment, and this is "${ctx.envName}". ` +
          "Sign in with a key instead: runmill login --key <key>.",
      },
      403
    );
  }
  if (ctx.loginKv === undefined) {
    return json(
      { error: "this Worker binds no RUNMILL_LOGIN_KV namespace, so it has no Cloudflare sign-in; sign in with a key" },
      403
    );
  }
  if (wants.has("cookie")) {
    return json({ error: 'a Cloudflare sign-in is for runmill login: want "link" and "cli", not "cookie"' }, 400);
  }
  if (typeof proof !== "object" || proof === null || Array.isArray(proof)) {
    return json({ error: "cloudflare must be { verifier, name }" }, 400);
  }
  const { verifier, name } = proof as { verifier?: unknown; name?: unknown };
  if (typeof verifier !== "string" || !VERIFIER.test(verifier)) {
    return json({ error: "cloudflare.verifier must be 32 random bytes in base64url" }, 400);
  }
  if (name !== undefined && (typeof name !== "string" || name.length > 200)) {
    return json({ error: "cloudflare.name must be a string of at most 200 characters" }, 400);
  }
  if ((await ctx.sessions.bootstrap()) === "closed") return cloudflareClosed();

  const hash = await hashSecret(verifier);
  const entryKey = `login:${hash}`;
  let raw: string | null;
  try {
    raw = await ctx.loginKv.get(entryKey);
  } catch (err) {
    console.warn("[runmill] RUNMILL_LOGIN_KV could not be read", err);
    return json({ error: "could not read RUNMILL_LOGIN_KV; try again shortly" }, 503);
  }
  if (raw === null) {
    return json(
      {
        error: "no sign-in entry for this verifier has reached this location yet; start again with a new verifier",
        retry: "new-verifier",
      },
      409
    );
  }
  let entry: { v?: unknown; aud?: unknown; exp?: unknown };
  try {
    entry = JSON.parse(raw);
  } catch {
    entry = {};
  }
  if (entry === null || typeof entry !== "object" || entry.v !== 1 || typeof entry.aud !== "string" || typeof entry.exp !== "number") {
    return json({ error: "the sign-in entry is not one runmill login writes" }, 401);
  }
  let aud: string | undefined;
  try {
    aud = normalizeMountUrl(entry.aud);
  } catch {
    aud = undefined;
  }
  // The mount's public URL, or the request's own origin with the mount path,
  // so a direct workers.dev login works beside a RUNMILL_PUBLIC_URL.
  if (aud !== ctx.publicMountUrl && aud !== ctx.ownMountUrl) {
    return json({ error: "the sign-in entry names another mount than this one" }, 401);
  }
  // The link opens the mount the CLI named, which it checks before opening.
  const mount = aud;
  const now = sessionNow();
  if (entry.exp <= now) return json({ error: "the sign-in entry has expired; run runmill login again" }, 401);
  if (entry.exp > now + ENTRY_MAX_AHEAD_MS) {
    return json({ error: "the sign-in entry expires too far ahead; check this computer's clock" }, 401);
  }

  const principal: StoredPrincipal = {
    id: "cloudflare",
    ...(name === undefined || name === "" ? {} : { name }),
    role: "admin",
    login: "cloudflare",
  };
  const stored = JSON.stringify(principal);
  const ua = userAgent(ctx.req);
  const rows: AuthRowInput[] = [];
  const secrets: Partial<Record<Output, string>> = {};
  const common = { principal: stored, group: CLOUDFLARE_SESSION_GROUP, basis: CLOUDFLARE_BASIS };
  if (wants.has("link")) {
    secrets.link = newSecret(LINK_PREFIX);
    rows.push({
      ...common,
      hash: await hashSecret(secrets.link),
      kind: "link",
      expiresAt: now + ctx.lifetimes.link,
      // The browser session it signs in lasts 8 hours from this proof at most.
      sessionUntil: now + CLOUDFLARE_LIFETIMES.browser,
    });
  }
  if (wants.has("cli")) {
    secrets.cli = newCliSecret();
    rows.push({
      ...common,
      hash: await hashSecret(secrets.cli),
      kind: "cli",
      expiresAt: now + CLOUDFLARE_LIFETIMES.cliAbsolute,
      idleMs: CLOUDFLARE_LIFETIMES.cliIdle,
      ...ua,
    });
  }
  const result = await ctx.sessions.cloudflareLogin({ verifier: hash, spentUntil: now + SPENT_MS, rows });
  if ("refused" in result) {
    if (result.refused === "closed") return cloudflareClosed();
    return json({ error: "this sign-in entry was used already; run runmill login again" }, 401);
  }
  // Best effort: the entry's TTL removes it anyway, and its hash is spent.
  try {
    await ctx.loginKv.delete(entryKey);
  } catch (err) {
    console.warn("[runmill] a spent sign-in entry could not be deleted from RUNMILL_LOGIN_KV", err);
  }
  const response: Record<string, unknown> = { principal: principalView({ ...principal, source: "cli-session" }) };
  const cliIndex = rows.findIndex((row) => row.kind === "cli");
  const sessionId = result.ids[cliIndex >= 0 ? cliIndex : 0]!;
  ctx.audit.note({
    action: "session.login",
    target: { kind: "session", id: sessionId },
    detail: { method: "cloudflare", outputs: [...wants].sort().join(",") },
    actor: sessionActor(principal, "cli", sessionId),
  });
  rows.forEach((row, i) => {
    if (row.kind === "link") {
      response.link = `${mount}/login#${secrets.link}`;
      response.linkExpiresAt = row.expiresAt;
    } else {
      response.cli = { token: secrets.cli, id: result.ids[i], expiresAt: row.expiresAt };
    }
  });
  return json(response);
}

const cloudflareClosed = () =>
  json(
    {
      error:
        "Cloudflare sign-in is closed for this deployment: an admin key was created, or an admin closed it. " +
        "Sign in with a key: runmill login --key <key>.",
      cloudflareLogin: "closed",
    },
    403
  );

function userAgent(req: Request): { userAgent?: string } {
  const ua = req.headers.get("User-Agent");
  return ua === null || ua === "" ? {} : { userAgent: ua.slice(0, 300) };
}

/** `POST /api/auth/logout`: end this session, or with `{ all: true }` every session of its principal's group. */
export async function authLogout(ctx: AuthRouteContext): Promise<Response> {
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (session === undefined) {
    return json({ error: "this request carries no session to end: sign out ends a session or a CLI session" }, 400);
  }
  let body: { all?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  if (body.all !== undefined && typeof body.all !== "boolean") return json({ error: "all must be a boolean" }, 400);
  let ended: number;
  try {
    ended = await ctx.sessions.revoke(body.all === true ? { group: session.group } : { hash: session.hash });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if (session.kind === "browser" && ctx.cookie !== undefined) ctx.setCookies.push(setCookieHeader(ctx.cookie, undefined));
  ctx.audit.note({
    action: "session.logout",
    target: { kind: "session", id: session.id },
    detail: { all: body.all === true, ended },
  });
  // A session the sign-in path began ends the proxy's session too, when the
  // browser goes to its logout next.
  const out = session.principal.login === "jwt" && ctx.signIn?.signIn?.logoutUrl !== undefined ? signOutUrl(ctx.signIn, ctx.publicMountUrl) : undefined;
  return json({ ended, ...(out === undefined ? {} : { signOut: out }) });
}

/** Where signing out sends the browser next, to end the sign-in proxy's session: its `logoutUrl`, a path resolved on the mount's host. */
const signOutUrl = (method: CompiledJwt, publicMountUrl: string): string => new URL(method.signIn!.logoutUrl!, publicMountUrl).href;

/** A session row as the session list shows it. */
function sessionView(r: AuthRecord, current: string | undefined): Record<string, unknown> {
  let principal: Record<string, unknown> = {};
  try {
    const p = JSON.parse(r.principal) as StoredPrincipal;
    principal = { id: p.id, ...(p.name === undefined ? {} : { name: p.name }), role: p.role, login: p.login };
  } catch {
    // A row whose principal can't be read is still listed, so it can be revoked.
  }
  return {
    id: r.id,
    kind: r.kind,
    principal,
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
    expiresAt: r.expiresAt,
    ...(r.idleUntil === undefined ? {} : { idleUntil: r.idleUntil }),
    ...(r.userAgent === undefined ? {} : { userAgent: r.userAgent }),
    current: r.id === current,
  };
}

/** `GET /api/sessions`: every session for an admin, else the caller's own. */
export async function listSessions(ctx: AuthRouteContext, principal: Principal): Promise<Response> {
  const own = roleMeets(principal.role, "admin") ? undefined : principal.id;
  const current = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session?.id : undefined;
  try {
    const rows = await ctx.sessions.list(own);
    return json({ sessions: rows.map((r) => sessionView(r, current)) });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
}

/** `DELETE /api/sessions/:id`: an admin ends any session, anyone else only their own. */
export async function deleteSession(ctx: AuthRouteContext, principal: Principal, id: string): Promise<Response> {
  const own = roleMeets(principal.role, "admin") ? undefined : principal.id;
  let ended: number;
  try {
    ended = await ctx.sessions.revoke({ id, ...(own === undefined ? {} : { principal: own }) });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if (ended === 0) return json({ error: `unknown session "${id}"` }, 404);
  ctx.audit.note({ action: "session.revoke", target: { kind: "session", id } });
  const current = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (current?.id === id && current.kind === "browser" && ctx.cookie !== undefined) {
    ctx.setCookies.push(setCookieHeader(ctx.cookie, undefined));
  }
  return json({ ended });
}

/** Who did something, as the hub stores it: the principal's id and name. */
/** Who did something, as the hub records it: the principal's id and name, as JSON. */
export const actor = (p: Principal): string => JSON.stringify({ id: p.id, ...(p.name === undefined ? {} : { name: p.name }) });

/** The session this request came with, when closing or revoking ended it: a browser's cookie is cleared. */
function clearEndedCookie(ctx: AuthRouteContext, ended: (session: ResolvedSession) => boolean): void {
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (session !== undefined && session.kind === "browser" && ended(session) && ctx.cookie !== undefined) {
    ctx.setCookies.push(setCookieHeader(ctx.cookie, undefined));
  }
}

/**
 * `POST /api/auth/cloudflare/close`: close the Cloudflare-login bootstrap for
 * good, which ends every session a Cloudflare login began, the caller's own
 * included.
 */
export async function closeCloudflareLogin(ctx: AuthRouteContext, principal: Principal): Promise<Response> {
  let result: { closed: boolean; ended: number };
  try {
    result = await ctx.sessions.closeBootstrap(actor(principal));
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  clearEndedCookie(ctx, (s) => s.basis.kind === "cloudflare");
  if (result.closed) {
    ctx.audit.note({
      action: "auth.bootstrap-close",
      target: { kind: "auth", id: "cloudflare-login" },
      detail: { reason: "closed", ended: result.ended },
    });
  }
  return json({ closed: result.closed, cloudflareLogin: "closed", ended: result.ended });
}

/**
 * What the caller of a key write stands on, for the hub to check in the same
 * write: a session (whose check covers the key or bootstrap it began with),
 * or the key it presented.
 */
async function keyWriteCaller(ctx: AuthRouteContext, principal: Principal): Promise<KeyWriteCaller | undefined> {
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  if (session !== undefined) return { session: session.hash };
  if (principal.source !== "key") return undefined;
  const bearer = readAuthorization(ctx.req.headers.get("Authorization"));
  return {
    group: keySessionGroup(principal.id.replace(/^key:/, "")),
    ...(bearer !== undefined && bearer !== "malformed" ? { keyHash: await hashSecret(bearer.bearer) } : {}),
  };
}

/** A key write refused because its caller ended a moment ago, though this isolate's cache still held it. */
const callerEnded = (refused: "revoked" | "closed" | "ended"): Response =>
  refused === "closed" ? cloudflareClosed() : json({ error: "unauthorized" }, 401);

/** A key as `GET /api/keys` lists it. */
function keyView(k: AuthKeyRecord, now = sessionNow()): Record<string, unknown> {
  let createdBy: Record<string, unknown> = {};
  try {
    const by = JSON.parse(k.createdBy) as { id?: unknown; name?: unknown };
    createdBy = {
      ...(typeof by.id === "string" ? { id: by.id } : {}),
      ...(typeof by.name === "string" ? { name: by.name } : {}),
    };
  } catch {
    // A creator that can't be read is left out; the key is still listed.
  }
  const apps = keyApps(k.role, k.apps);
  return {
    id: k.id,
    name: k.name,
    role: k.role,
    ...(apps === undefined ? {} : { apps }),
    ...(k.expiresAt === undefined ? {} : { expiresAt: k.expiresAt, expired: k.expiresAt <= now }),
    ...(k.lastUsedAt === undefined ? {} : { lastUsedAt: k.lastUsedAt }),
    createdAt: k.createdAt,
    createdBy,
    revocable: true,
  };
}

/**
 * `GET /api/keys`: the keys, newest first, after `RUNMILL_API_KEY`, which is
 * listed as a key that can't be revoked from here. An expired key is listed,
 * marked `expired`, until it is revoked.
 */
export async function listKeys(ctx: AuthRouteContext): Promise<Response> {
  let keys: AuthKeyRecord[];
  try {
    keys = await ctx.sessions.listKeys();
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  const envKey =
    ctx.apiKey === undefined ? [] : [{ id: "env-key", name: "RUNMILL_API_KEY", role: "admin", apps: "*", revocable: false }];
  const now = sessionNow();
  return json({ keys: [...envKey, ...keys.map((k) => keyView(k, now))] });
}

/** Names are labels for people: printable, and short enough to show in a table. */
const KEY_NAME = /^[^\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]{1,100}$/;

/** An app name as a grant names it: what a manifest's `app` may be, printable and at most 100 characters. */
const APP_NAME = /^[^\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]{1,100}$/;

/** At most this many apps in one key's grants. */
const MAX_KEY_APPS = 100;

/**
 * A key's grants as a request asks for them: `"*"`, or a list of app names
 * with no repeats. Undefined when none were asked for.
 */
function parseApps(value: unknown): { apps?: readonly string[] | "*" } | { error: string } {
  if (value === undefined || value === null) return {};
  if (value === "*") return { apps: "*" };
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_KEY_APPS ||
    value.some((a) => typeof a !== "string" || !APP_NAME.test(a) || a === "*") ||
    new Set(value).size !== value.length
  ) {
    return {
      error: `apps must be "*" or a list of 1 to ${MAX_KEY_APPS} distinct app names, such as ["billing"]`,
    };
  }
  return { apps: value as string[] };
}

/** A lifetime as a request gives one: a positive duration such as "90d", from now. */
function expiryOf(value: unknown, now: number): { expiresAt?: number } | { error: string } {
  if (value === undefined) return {};
  let ms: number | undefined;
  try {
    ms = typeof value === "string" ? parseDuration(value) : undefined;
  } catch {
    ms = undefined;
  }
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    return { error: 'expiresIn must be a positive duration such as "24h" or "90d"' };
  }
  return { expiresAt: now + ms };
}

/**
 * `POST /api/keys` `{ name, role?, apps?, expiresIn? }`: create a key,
 * returned once and never again. `role` defaults to `admin`. App grants need
 * at least `operator`, and an admin holds every grant already, so `apps` is
 * refused on an admin key and on a viewer key. The first admin key closes the
 * Cloudflare-login bootstrap and ends every Cloudflare session, the caller's
 * own included, in the same write; a key below admin closes nothing.
 */
export async function createKey(ctx: AuthRouteContext, principal: Principal): Promise<Response> {
  let body: { name?: unknown; role?: unknown; apps?: unknown; expiresIn?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : undefined;
  if (name === undefined || !KEY_NAME.test(name)) {
    return json({ error: "name must be 1 to 100 printable characters, such as \"laptop\" or \"ci\"" }, 400);
  }
  if (body.role !== undefined && !isRole(body.role)) {
    return json({ error: 'role must be "viewer", "operator" or "admin"' }, 400);
  }
  const role: Role = body.role === undefined ? "admin" : body.role;
  const grants = parseApps(body.apps);
  if ("error" in grants) return json({ error: grants.error }, 400);
  if (grants.apps !== undefined && role === "admin") {
    return json({ error: "an admin key holds every app grant already; give apps to an operator key" }, 400);
  }
  if (grants.apps !== undefined && role === "viewer") {
    return json({ error: "a key with app grants needs at least the operator role: registering an app is an operator's write at least" }, 400);
  }
  const now = sessionNow();
  const expiry = expiryOf(body.expiresIn, now);
  if ("error" in expiry) return json({ error: expiry.error }, 400);
  let created: Awaited<ReturnType<SessionStore["createKey"]>>;
  const session = ctx.auth !== undefined && !ctx.auth.refused ? ctx.auth.session : undefined;
  try {
    created = await ctx.sessions.createKey({
      name,
      role,
      ...(grants.apps === undefined ? {} : { apps: grants.apps }),
      ...(expiry.expiresAt === undefined ? {} : { expiresAt: expiry.expiresAt }),
      createdBy: actor(principal),
      caller: await keyWriteCaller(ctx, principal),
    });
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  // The caller's key or session ended a moment ago, though this isolate's
  // cache still held it: no key was made. A Cloudflare session ends when the
  // bootstrap closes, which is answered as a login answers it.
  if ("refused" in created) {
    if (created.refused === "closed") return cloudflareClosed();
    if (session?.basis.kind === "cloudflare") {
      try {
        if ((await ctx.sessions.bootstrap({ fresh: true })) === "closed") return cloudflareClosed();
      } catch (err) {
        if (!(err instanceof SessionStoreUnavailable)) throw err;
      }
    }
    return json({ error: "unauthorized" }, 401);
  }
  // Only an admin key closes the bootstrap, and with it this page's
  // Cloudflare session; a key below admin leaves both alone.
  if (created.closed) clearEndedCookie(ctx, (s) => s.basis.kind === "cloudflare");
  // What the key may do, never the key: its secret is shown once, to its creator.
  ctx.audit.note({
    action: "key.create",
    target: { kind: "key", id: created.key.id },
    detail: {
      name: created.key.name,
      role: created.key.role,
      ...(created.key.apps === undefined ? {} : { apps: created.key.apps === "*" ? "*" : created.key.apps.join(",") }),
      ...(created.key.expiresAt === undefined ? {} : { expiresAt: created.key.expiresAt }),
    },
  });
  if (created.closed) {
    ctx.audit.note({
      action: "auth.bootstrap-close",
      target: { kind: "auth", id: "cloudflare-login" },
      detail: { reason: "admin-key", key: created.key.id, ended: created.ended },
    });
  }
  return json(
    {
      ...keyView(created.key, now),
      key: created.secret,
      closedCloudflareLogin: created.closed,
      ended: created.ended,
    },
    201
  );
}

/**
 * `PATCH /api/keys/:id` `{ name?, expiresIn? }`: rename a key, or set when it
 * expires, from now (`null` for never). Rotating is creating a key with the
 * same name and grants, moving consumers to it, then expiring the old one
 * here. A key's role and grants don't change: a different role is a
 * different key. Its sessions end with it when it expires.
 */
export async function updateKey(ctx: AuthRouteContext, principal: Principal, id: string): Promise<Response> {
  if (id === "env-key") {
    return json({ error: "RUNMILL_API_KEY is the Worker's secret: rotate it there, or turn it off with auth.envKey: false" }, 400);
  }
  let body: { name?: unknown; expiresIn?: unknown; role?: unknown; apps?: unknown };
  try {
    const text = await ctx.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return json({ error: "request body is not valid JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "request body must be a JSON object" }, 400);
  }
  if (body.role !== undefined || body.apps !== undefined) {
    return json({ error: "a key's role and app grants don't change: create a key with the ones you want, then expire this one" }, 400);
  }
  const patch: AuthKeyPatch = {};
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : undefined;
    if (name === undefined || !KEY_NAME.test(name)) {
      return json({ error: "name must be 1 to 100 printable characters, such as \"laptop\" or \"ci\"" }, 400);
    }
    patch.name = name;
  }
  const now = sessionNow();
  if (body.expiresIn === null) {
    patch.expiresAt = null;
  } else if (body.expiresIn !== undefined) {
    const expiry = expiryOf(body.expiresIn, now);
    if ("error" in expiry) return json({ error: `${expiry.error}, or null for no expiry` }, 400);
    patch.expiresAt = expiry.expiresAt!;
  }
  if (patch.name === undefined && patch.expiresAt === undefined) {
    return json({ error: "send name, expiresIn, or both" }, 400);
  }
  let key: Awaited<ReturnType<SessionStore["updateKey"]>>;
  try {
    key = await ctx.sessions.updateKey(id, patch, (await keyWriteCaller(ctx, principal)) ?? {});
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if (key === undefined) return json({ error: `unknown key "${id}"` }, 404);
  if ("refused" in key) return callerEnded(key.refused);
  ctx.audit.note({
    action: "key.update",
    target: { kind: "key", id },
    detail: {
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt ?? "never" }),
    },
  });
  return json(keyView(key, now));
}

/** `DELETE /api/keys/:id`: revoke a key and end its sessions, everywhere within a minute. */
export async function revokeKey(ctx: AuthRouteContext, principal: Principal, id: string): Promise<Response> {
  if (id === "env-key") {
    return json(
      { error: "RUNMILL_API_KEY can't be revoked from here: rotate it in the Worker's secrets, which ends its sessions" },
      400
    );
  }
  let result: Awaited<ReturnType<SessionStore["revokeKey"]>>;
  try {
    result = await ctx.sessions.revokeKey(id, actor(principal), (await keyWriteCaller(ctx, principal)) ?? {});
  } catch (err) {
    if (err instanceof SessionStoreUnavailable) return sessionsUnavailable();
    throw err;
  }
  if ("refused" in result) return callerEnded(result.refused);
  if (!result.revoked) return json({ error: `unknown key "${id}"` }, 404);
  clearEndedCookie(ctx, (s) => s.group === keySessionGroup(id));
  ctx.audit.note({ action: "key.revoke", target: { kind: "key", id }, detail: { ended: result.ended } });
  return json({ revoked: true, ended: result.ended });
}
