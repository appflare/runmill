# Authentication and authorization for the dashboard, HTTP API and CLI

Design for [#53](https://github.com/appflare/runmill/issues/53). Status:
proposed, for review. Nothing here is implemented yet.

It covers every route the handler serves, the dashboard, the CLI, the deploy
integrations (`runmill/alchemy`, `runmill/cf`) and the storage they need. Each
phase in §12 is a pull request of its own; the order of the phases is a
sequencing choice, not a scope cut. Claims about Cloudflare, browsers and
standards cite the sources listed at the end.

- §1 describes what exists today.
- §2 is the threat model.
- §3 to §11 are the design: the principal model, each method, roles per
  route, redaction, sessions and CSRF, the audit trail, deploy integrations,
  compatibility, and cost.
- §12 is the implementation plan, §13 the alternatives rejected, and §14 the
  few points left for review.

## Decisions at a glance

| Topic | Decision | § |
| --- | --- | --- |
| Principal | `{ id, name?, role, source }`. Public tokens stay *grants* (a capability for one resource), not principals. | 3.1 |
| Order | Internal entrypoint, then open mode (decided by configuration alone, as today), then an explicit credential (`Authorization`, `?token=`), then ambient ones (session cookie, `authorize`, `jwt`, Access). A Runmill credential that is present and invalid answers 401 instead of falling through. | 3.3 |
| Roles | `viewer` < `operator` < `admin`, declared per route in one table. | 5 |
| Redaction | An allowlist applied by the handler for HTTP and by the run object for WebSockets. Per task, `dataRole` names the lowest role that sees run data; the default is `operator`. | 6 |
| Sessions | An opaque id in `__Secure-runmill-session`, `Path` = the mount (`__Host-` at a root mount), stored hashed in a new per-environment `auth` object and cached in the isolate for at most 60 s. Browser sessions: 1 h idle, 24 h absolute. Only key logins, `runmill login` and the Access login path create one; methods the browser already presents on every request are checked on every request. | 7 |
| CSRF | `SameSite=Strict`, plus an `Origin` / `Sec-Fetch-Site` check on every mutating request and WebSocket upgrade that relies on an ambient credential. Missing headers fail closed, except in open mode. | 7.6 |
| Keys | `rmk_` + 30 random base62 + a 6-character CRC32 checksum. SHA-256 stored in the `auth` object; keys declared at deploy time come as hashes in `RUNMILL_KEYS`. Rotation with overlap; revocation takes effect everywhere within 60 s. `RUNMILL_API_KEY` stays an unnamed admin key. | 4.5 |
| `runmill login` | Proof by an existing key, by Alchemy state, or by Cloudflare credentials (the CLI writes a challenge into a KV namespace bound to the Worker; the Worker never sees the Cloudflare token). It yields a single-use link in the URL fragment (2 min) and a CLI session. | 4.6 |
| Access | Access protects only `{mount}/auth/access`, where a verified assertion creates a Runmill session. Gating the whole mount is supported but not provisioned. Worker-level Access (`ctx.access`) is not used. | 4.3 |
| `jwt` | `jose`, asymmetric algorithms only, JWKS cached per isolate and at the edge, 60 s clock tolerance, claims mapped to roles. | 4.2 |
| Internal | A named entrypoint, `RunmillInternal`, reached only through service bindings, with the role taken from `ctx.props` and capped by the target. | 4.4 |
| Audit | Human-scale actions go to a per-environment `audit` object (90 days). Who started and who canceled a run ride on writes the run already makes. | 8 |
| Alchemy default | The generated key stays, plus a login KV namespace and a deploy-time message naming `runmill login`. Access is one option away. | 9 |
| Compatibility | With no `auth`, behavior stays as today. The dashboard moves its stored key into a session by itself. Deliberate changes: `force` becomes admin-only (the one breaking change), and open mode refuses requests from other websites. | 10 |
| Phases | P1 principal model, sessions and `runmill login` (fixes the locked-out owner), P2 roles, redaction and `authorize`, P3 keys, P4 `jwt` and Access, P5 audit, P6 service bindings. | 12 |

## 1. What exists today

### 1.1 The handler's credential check

`createRunmillHandler` (`packages/runmill/src/handler.ts`) authenticates a
request in a few lines near the top of `route` (`handler.ts:410-429`):

- `RUNMILL_API_KEY`, sent as `Authorization: Bearer <key>`, makes the caller
  admin: `isAdmin = openMode || (apiKey !== undefined && bearer === apiKey)`.
  The comparison is a plain `===`.
- Any other bearer, or a `?token=` query parameter, is tried as a public token
  (§1.2). `allow(scope)` is true for an admin, or for a token whose `scope`
  and `env` claims match exactly.
- Each route checks `isAdmin` or `allow("<prefix>:<id>")` inline. There is no
  table: the policy is spread across about fifty `if` blocks.
- With no key, `keylessAccess` (`env.ts:34`) returns `open` outside
  production, `locked` in production, and `loopback-only` when `RUNMILL_OPEN`
  is set and the host is not loopback. Open mode makes every request admin.
- Production with neither `RUNMILL_API_KEY` nor `RUNMILL_SIGNING_KEY` answers
  every `/api` request with a 403 that explains how to set the key
  (`handler.ts:437-453`). `loopback-only` on another host answers 403 too
  (`:455`).
- The API key is never read from the query string; only scoped tokens are,
  because URLs reach logs and referrers.
- `POST /api/tokens` (admin) mints a scoped token. The dashboard uses it to
  open WebSockets.
- An admin request that carries app identity headers makes the engine fetch
  and register a manifest from the URL in the header (`noticeApp`, `:516`).
- Trigger parentage (`parentRunId`, `rootRunId`, `childKey`) is honored for
  admins only (`:572`). `force`, which starts a task that its `enabled`
  predicate disables in this environment, is honored for any caller allowed
  to trigger, including a holder of a `trigger:` token (`:594`).
- Every response but a `101` gets `SECURITY_HEADERS` (§1.5).

### 1.2 Public tokens and signed completion URLs

`public-tokens.ts` mints HS256 JWTs with a fixed header and the claims
`{ scope, env, iat, exp }`. The scopes are `run:<id>`, `tag:<tag>`,
`trigger:<taskId>`, `waitpoint:<id>` and `runner:<app>`. They are signed with
`RUNMILL_SIGNING_KEY`, or with `RUNMILL_API_KEY` when that is unset
(`signingSecret`, `:68`), and last 15 minutes unless told otherwise. A trigger
made with a `trigger:` token returns a `run:` token with the same expiry, so a
browser can follow the run it started.

`wait.createToken` (`ambient.ts:171-221`) mints a `waitpoint:` token (24 hours
or the wait's timeout by default) and returns a completion URL,
`…/api/waitpoints/<id>/complete?token=<jwt>`, made absolute by
`RUNMILL_PUBLIC_URL`. The URL is the credential: a webhook posts to it. In an
app, the token is signed with the app's own `RUNMILL_SIGNING_KEY` or
`RUNMILL_API_KEY`, which therefore has to equal the engine's.

`runmill/react` passes a `run:` or `tag:` token as `?token=` on a WebSocket,
and `useTaskTrigger` posts with a `trigger:` token.

### 1.3 Apps, runners and pass tickets

- An app reaches the API with `RUNMILL_URL` and `RUNMILL_API_KEY`
  (`app.ts`). It registers its manifest (`PUT /api/apps`), triggers (with
  parentage, from a pass), completes waitpoints and reads runs.
- The engine calls the app's route once per pass. The body is signed
  `t=<ms>,v1=<hmac>` with `protocolSecret`: `RUNMILL_SIGNING_KEY`, else
  `RUNMILL_API_KEY`, else `"runmill-open-mode"` (`protocol.ts:250-300`). The
  app verifies it with the same secret (`serve/index.ts:194`), within five
  minutes.
- Each pass carries a ticket of 24 random bytes (`newTicket`). The pass
  routes (`/api/runs/:id/passes/:n/…`) and a runner's executor socket
  (`/api/runs/:id/execute?ticket=`) are authorized by that ticket alone,
  which the run object checks against its live session. A replaced pass gets
  409.
- A connected runner (`runner.ts`) registers with the API key, mints a
  `runner:<app>` token for 24 hours, opens `/api/connect?token=` to the
  environment's pool, then one executor socket per pass with its ticket.

So the API key does three jobs for an app: it is the API credential, the
protocol signing secret, and the public-token signing secret. Whoever holds it
can mint any public token, and verify or forge pass signatures.

### 1.4 The dashboard

- The SPA is served without authentication (`dashboard/serve.ts`). The docs
  say to protect the mount with middleware or Cloudflare Access.
- `lib/api.ts` keeps the key in `sessionStorage`, or in `localStorage` when
  **Remember on this device** is ticked (since #13, in alpha.2), and sends it
  as a bearer on every call. Runmill's own 401 makes it forget the key, and
  `KeyGate` asks for one.
- For the live tail, `scopedToken("run:<id>")` calls `POST /api/tokens` and
  puts the token in `?token=` on the WebSocket.
- **Sign out** forgets the stored key. There is no server-side session to end.

### 1.5 Security headers and the CSP

Since #13, the handler sends `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` and
`default-src 'none'; frame-ancestors 'none'` on every response under the
mount. #54 moved the set into `security-headers.ts` and added it to
`runmill/alchemy`'s 503. The dashboard HTML gets
`dashboardCsp(nonce)` (`serve.ts:88`): `script-src 'self'`,
`connect-src 'self'`, `form-action 'none'`, `base-uri 'none'` and a style
nonce per response. No `Cache-Control` is set on API responses.

### 1.6 Where the key comes from

- Wrangler: `wrangler secret put RUNMILL_API_KEY`.
- `runmill/cf` (`cf.ts`) declares `RUNMILL_API_KEY` as a secret, which `cf`
  treats as required, so the first deploy brings it with `--secrets-file`.
- `runmill/alchemy` (`alchemy.ts:128-155`): under `alchemy dev`, no key and
  `RUNMILL_OPEN=loopback`. On a deploy, `RUNMILL_API_KEY` is
  `Alchemy.makeRandom("RunmillApiKey")`, kept in the stack's state. The
  Alchemy guide says to read it with
  `alchemy state read <Stack>/<stage>/RunmillApiKey`, which needs access to
  the state store. When only CI can reach the store, the owner cannot.

### 1.7 What this design fixes

1. A fresh Alchemy deploy is locked against its own owner.
2. One shared key carries no identity, can't be revoked for one person, gives
   everyone full control, and is also the signing secret.
3. The key lives in storage that scripts can read, so an XSS on the host
   origin steals a reusable admin credential. #13 narrowed this; it did not
   close it.
4. Access in front of the mount adds a login without removing the key prompt.
   Covering the whole mount, it also blocks webhooks, apps, runners and
   `runmill/react` (§4.3).
5. Nothing records who did what.
6. Nobody can be shown run status without also being shown run data.
7. A Worker calling another Worker's Runmill needs a key.
8. Found while reading: the key is compared with `===`; `force` is open to
   `trigger:` token holders; API responses carry no `Cache-Control`, which
   matters once cookies authenticate; and a website the developer visits can
   post to a local dev server in open mode.

## 2. Threat model

### 2.1 Assets

| | Asset | Why it matters |
| --- | --- | --- |
| A1 | Run data: payloads, outputs, step results, error messages and stacks, logs, metadata, stream chunks, trace results | Often personal data: IDs, passports, health records. |
| A2 | Control of runs: trigger with any payload, cancel, replay, bulk actions, completing waitpoints, pausing queues | Replay repeats side effects; completing a waitpoint can approve something. |
| A3 | Schedule definitions | They persist and fire with stored payloads. |
| A4 | The app registry | A registered app URL receives every pass of its tasks, payload included, and its answers become step results. Registering a URL is the most powerful write in the API. |
| A5 | Credentials: the env key, the signing key, named keys, sessions, sign-in links, CLI credentials, public tokens | Each one is a way into A1 to A4. |
| A6 | Environments | Destroying one wipes its state. |
| A7 | The audit trail | Its value depends on nobody being able to rewrite it. |

### 2.2 Actors

- **Staff**: admins, on-call operators, support staff who only look.
- **CI**: preflight checks, triggers, deploy gates.
- **Other Workers** in the same account, through service bindings.
- **Apps and runners**, on other infrastructure, holding the protocol secret.
- **The public**: end users holding public tokens, webhook senders holding
  completion URLs.
- **Attackers**: anyone on the internet; a page a staff member visits (CSRF,
  cross-site WebSocket hijacking); script injected into the host app's origin
  (XSS); whoever finds a leaked key; a compromised app.

### 2.3 Trust boundaries

| | Boundary | What crosses it, and on what terms |
| --- | --- | --- |
| B1 | Internet to handler | Everything. Nothing is trusted until a method below vouches for it. |
| B2 | The host app's origin | The dashboard shares an origin with the app that mounts it, so the browser treats the app's scripts as the dashboard's. |
| B3 | Cloudflare Access | Access signs assertions. Runmill verifies them and never trusts a header because it is present. |
| B4 | Service bindings and `ctx.exports` | Same account only. Cloudflare guarantees `ctx.props` can be set only by someone allowed to deploy the target Worker [9]. |
| B5 | The Cloudflare account | Whoever controls the account controls the Worker's code. It is the root of trust. |
| B6 | Apps | Other infrastructure holding the protocol secret (§1.3). |
| B7 | Browser storage | Readable by any script on the origin. |

### 2.4 Threats and where they are handled

| | Threat | Handling | § |
| --- | --- | --- | --- |
| T1 | XSS on the host origin reads the dashboard's key | No credential in JS-readable storage; sessions are `HttpOnly`. The residual risk is in T23. | 7 |
| T2 | CSRF against a cookie or other ambient credential | `SameSite=Strict`, plus an origin check that fails closed | 7.6 |
| T3 | Cross-site WebSocket hijacking reads live run data | Origin check on upgrades that rely on an ambient credential | 7.6 |
| T4 | A key leaks (CI log, client bundle) | Named keys with the least role, revocable one at a time, optional expiry, last-used time, a scannable prefix and checksum | 4.5 |
| T5 | A forged identity header (`Cf-Access-Jwt-Assertion` sent straight to `workers.dev`, a made-up "internal" header) | Signature, `iss` and `aud` checked on every assertion; "internal" decided by entrypoint, never by a header | 4.3, 4.4 |
| T6 | JWT algorithm confusion, `alg: none`, wrong key type | Asymmetric allowlist; key type must match `alg`; `jose` | 4.2 |
| T7 | JWKS unreachable, or keys rotated | Cache with refresh on an unknown `kid`, stale keys for 24 h after an error, fail closed with none | 4.2 |
| T8 | A viewer reads personal data | Server-side allowlist on every response and live frame; `dataRole` per task | 6 |
| T9 | Privilege escalation by minting credentials | Minting public tokens needs `operator` and an explicit credential; runner tokens need an app grant; sign-in links and CLI sessions need an explicit credential or a proof | 5.3, 4.6 |
| T10 | App registry hijack (redirects passes, exfiltrates payloads) | `admin`, or a key granted that app name | 5.4 |
| T11 | Forcing a task its `enabled` predicate disables | `force` needs `admin` (today any trigger token can) | 5.2 |
| T12 | A sign-in link or CLI token intercepted | Link token in the URL fragment, single use, 2 minutes; the CLI opens links only on the mount's origin; `no-referrer` | 4.6 |
| T13 | Session fixation, or a sibling subdomain tossing a cookie | New id at every login; `__Secure-` (`__Host-` at a root mount); an unknown session value is ignored | 7.3 |
| T14 | Anyone with Workers KV write access in the account becomes admin through `runmill login` | By design: account control already implies control of the code (B5). Can be switched off; audited | 4.6 |
| T15 | Guessing, or cost amplification on login and lookup routes | 256-bit secrets, checksums before any I/O, negative caches, a suggested WAF rate limit. The pass routes already expose the same class. | 7.9 |
| T16 | A shared cache stores an authenticated response | `Cache-Control: no-store` on every `/api` response | 7.7 |
| T17 | A website attacks a local dev server in open mode | Open mode refuses foreign origins on writes and upgrades; loopback origins pass | 3.4, 7.6 |
| T18 | Rewriting the audit trail | Append-only; no delete route; pruned by age only | 8 |
| T19 | A CLI credential file is stolen | Mode `0600`, expiry, server-side revocation, `runmill logout` | 4.6 |
| T20 | Untrusted code in the same account binds to the internal entrypoint | The target caps the role; `internal: false`; not exporting the entrypoint | 4.4 |
| T21 | Privileges outlive a role change or revocation | Every 60 s, a session re-derives its principal from current state | 7.2 |
| T22 | Open redirect through the Access login path's `return` | Only paths under the mount | 4.3 |
| T23 | XSS on the host origin acts as the signed-in user while their tab is open | Not preventable from inside the origin. Mint routes are closed to ambient principals (T9), and the docs recommend a dashboard origin of its own where this matters. | 7.3 |

### 2.5 Out of scope

- A compromised Worker (its code or dependencies) or Cloudflare account. It
  owns everything this design protects.
- Containing a compromised app. Apps hold the protocol secret, which mints any
  public token; separate secrets per app are a follow-up (§13).
- Volumetric denial of service, which belongs to Cloudflare's WAF and rate
  limiting.
- The host app's own XSS. The design limits what an XSS can carry away, not
  what it can do inside a tab the victim has open (T23).

## 3. The principal model

### 3.1 Principal and grant

```ts
type Role = "viewer" | "operator" | "admin";

interface Principal {
  /**
   * Stable, and namespaced by the method that produced it: "env-key",
   * "key:ci", "access:<sub>", "authorize:<id>", "jwt:<iss>#<sub>",
   * "internal:<caller>", "open".
   */
  id: string;
  /** What the dashboard and the audit trail show: an email, a key's name. */
  name?: string;
  role: Role;
  /** What authenticated this request. */
  source:
    | "internal" | "env-key" | "key" | "cli-session"
    | "session" | "authorize" | "jwt" | "access" | "open";
  /** For a session or a CLI session: how it began. */
  login?: "env-key" | "key" | "cloudflare" | "access";
  /** App names this principal may register and run as. Keys only; the env key has "*". */
  apps?: readonly string[] | "*";
}

/** A public token: a capability for one resource, not an identity. */
interface Grant {
  scope: string; // "run:<id>", "tag:<tag>", "trigger:<taskId>", "waitpoint:<id>", "runner:<app>"
  env: string;
  exp: number;
}
```

A request resolves to at most one principal and at most one grant. A route
passes when the principal's role meets the route's, or when the grant's scope
is the one the route names (§5.2).

Public tokens stay grants. They name a resource, not a person; they are
handed to the browsers of people Runmill knows nothing about; and they are
narrower than any role in one direction (a `run:` token reads one run) and
wider in another (it reads that run whole, payload included, which is what
`runmill/react` needs). Making them a fourth role would blur both.

A principal is **ambient** when it came from a credential the browser attaches
by itself: the Runmill session cookie, a host-app cookie read by `authorize`,
a `jwt` read from a cookie or from a header a proxy adds because of a cookie,
a Cloudflare Access user identity, or open mode. The CSRF and cross-site
WebSocket checks apply to ambient principals only (§7.6). The handler computes
this; it is not stored.

### 3.2 How each method yields one

| Method | Presented as | Principal | Ambient | Phase |
| --- | --- | --- | --- | --- |
| Internal (§4.4) | A request through the `RunmillInternal` entrypoint | `internal:<props.caller>`, role from `props.role`, capped | No | P6 |
| Env key | `Authorization: Bearer <RUNMILL_API_KEY>` | `env-key`, `admin`, apps `*` | No | P1 |
| Named key (§4.5) | `Authorization: Bearer rmk_…` | `key:<name>`, the key's role and apps | No | P3 |
| CLI session (§4.6) | `Authorization: Bearer rmc_…` | The principal the login produced | No | P1 |
| Public token | `Authorization: Bearer <jwt>` or `?token=` | None: a grant | No | today |
| Session cookie (§7) | `__Secure-runmill-session` | The principal stored with the session, re-derived every 60 s | Yes | P1 |
| `authorize` (§4.1) | Whatever the host app reads | `authorize:<id>`, the returned role | Yes, unless it returns `via: "header"` | P2 |
| `jwt` (§4.2) | Bearer, a configured header, or a cookie | `jwt:<iss>#<sub>`, mapped role | Only from a cookie or a proxy header | P4 |
| Access (§4.3) | `Cf-Access-Jwt-Assertion` | `access:<sub>` (user) or `access-service:<client id>` (service token) | User: yes. Service token: no | P4 |
| Open mode (§3.4) | Nothing | `open`, `admin` | Yes | today |

### 3.3 Order

1. **Internal.** The request came through `RunmillInternal`. This is decided
   by which entrypoint ran, never by anything in the request (§4.4).
2. **Open mode**, when it applies (§3.4). It is decided by configuration and
   the request's host alone, and, as today, nothing the request presents is
   checked.
3. **An explicit credential in `Authorization: Bearer`.**
   1. `rmk_…`: a named key. Unknown, revoked or expired: 401, stop.
   2. `rmc_…`: a CLI session. Unknown, revoked or expired: 401, stop.
   3. A Runmill public token: a JWT under Runmill's fixed HS256 header whose
      claims have Runmill's shape (a `scope` with a known prefix, and an
      `env`). It becomes a grant. Bad signature, expired, or another
      environment: 401, stop. An app's own HS256 token, which lacks those
      claims, is not taken for one.
   4. Equal to `RUNMILL_API_KEY`, compared in constant time, unless
      `auth.envKey` is `false`: the env key.
   5. A JWT whose unverified `iss` is the issuer of a `jwt` method that reads
      `Authorization`: verified (§4.2). Invalid: 401, stop.
   6. Anything else is not Runmill's: go on, so `authorize` can read it.
4. **`?token=`**: a grant only, as today (WebSockets, completion URLs).
   Invalid: 401, stop.
5. **Ambient**, the first that yields: the Runmill session cookie, then
   `authorize`, then `jwt` from a cookie or proxy header, then the Access
   assertion.
6. **Nothing**: 401, or the production lock's 403 when no method is
   configured at all (§3.5).

The first explicit credential found (steps 3 and 4) decides the request:
valid, it is the principal or grant; recognized and invalid, 401. Only a
bearer that is not Runmill's goes on to the ambient methods.

The issue proposes "service binding → session cookie → `authorize` →
`jwt` / Access → key", with `RUNMILL_OPEN=loopback` "as it is". This design
keeps that order among the ambient methods, keeps open mode exactly as it is,
and moves explicit credentials ahead of the ambient methods:

- **An explicit credential is a deliberate statement; a cookie rides along.**
  A script that presents a viewer key from a staff member's browser must act
  as that key, not as whoever is signed in to the dashboard in that browser.
- **CSRF stays simple.** A request that carries an explicit credential is
  never judged by its cookies, so the origin check applies only to requests
  that depend on cookies (§7.6).
- **Cost.** Keys and tokens are recognized by their format, without calling
  the host app's `authorize`.

A credential that is recognizably Runmill's and invalid stops resolution with
401 rather than falling through to a cookie. A revoked key in CI has to fail
loudly, not succeed as whichever developer happens to be signed in.

Among the ambient methods, the session comes first because it is the cheapest
(§7.2) and exists only when someone signed in through Runmill. Then comes the
host app's opinion, then tokens from an identity provider and Access. They
rarely coexist, and when they do they normally describe the same person.

### 3.4 Open mode and `RUNMILL_OPEN=loopback`

The rule stays; it now yields a principal. Open mode applies when nothing that
produces a principal is configured (no `RUNMILL_API_KEY`, no `RUNMILL_KEYS`,
no `authorize`, `jwt` or Access settings, no `RUNMILL_LOGIN` binding) and the
environment is not production. With `RUNMILL_OPEN` set, it also needs a
loopback host, exactly as today; on another host open mode doesn't apply, the
request goes on through the order, and with nothing else configured it ends
in today's 403 that says to add a key. Open mode yields
`{ id: "open", name: "open mode", role: "admin", source: "open" }`, the audit
trail shows "open mode", and credentials the request carries are not checked,
as today: a production key left in a `.env` file still reaches a local dev
server.

Open mode is ambient: any page the developer has open can reach a local dev
server. Writes and WebSocket upgrades are refused when their `Origin` is
neither the server's own origin nor a loopback origin (§7.6). A frontend on
`localhost:3000` talking to an engine on `localhost:8787` keeps working; a
website the developer happens to visit no longer can trigger tasks on their
machine.

Named keys and sessions in storage don't switch open mode off. Checking for
them would cost a storage read on every request a local dev server serves.
Configuring a method in code does: a project that sets `authorize` signs in
to its own app locally too, which is what it asked for.

### 3.5 The production lock

Production stays locked, with the same 403, while no method is configured.
Configured means any of: `RUNMILL_API_KEY`, `RUNMILL_KEYS`,
`RUNMILL_SIGNING_KEY` (scoped tokens only, as today), `authorize`, `jwt`,
Access settings, or a `RUNMILL_LOGIN` binding. Keys and sessions in storage
can only exist once one of these has let someone in. The message gains two
sentences: run `npx runmill login --url <mount>` when the login namespace is
bound, and the Access option.

### 3.6 Configuration

`auth` is accepted by `createRunmill`, which is where most Workers configure
Runmill, by `createRunmillHandler` for settings of one mount (its fields win),
and by `runmill/alchemy`'s `engine()`. It holds no secrets. The deploy
integrations set the variables in the last block, which the handler reads per
request.

```ts
interface AuthConfig {
  authorize?: (request: Request, env: Env) => AuthorizeResult | null | Promise<AuthorizeResult | null>; // §4.1
  loginUrl?: string;  // where the dashboard sends someone to sign in to the host app
  logoutUrl?: string;
  jwt?: JwtConfig | JwtConfig[];                       // §4.2
  cloudflareAccess?: AccessConfig | false;             // §4.3
  internal?: { role?: Role; maxRole?: Role } | false;  // §4.4; default { role: "operator", maxRole: "operator" }
  cloudflareLogin?: { role?: Role } | false;           // §4.6; default { role: "admin" } when RUNMILL_LOGIN is bound
  envKey?: boolean;                                    // §4.5; false stops RUNMILL_API_KEY authenticating (it still signs)
  sessions?: { idle?: Duration; absolute?: Duration; cliIdle?: Duration; cliAbsolute?: Duration }; // §7.4
  dataRole?: Role;                                     // §6.3; default "operator"
  allowedOrigins?: string[];                           // §7.6
  audit?: { retention?: Duration; ip?: boolean; machineTriggers?: boolean } | false; // §8
}

// Variables the deploy integrations set:
// RUNMILL_KEYS                 JSON: keys declared at deploy time, as hashes (§4.5)
// RUNMILL_LOGIN                KV namespace binding for `runmill login` (§4.6)
// RUNMILL_LOGIN_NAMESPACE      that namespace's id, as plain text
// RUNMILL_ACCESS_TEAM_DOMAIN   e.g. "acme" (§4.3)
// RUNMILL_ACCESS_AUD           application audience tag(s), comma-separated
// RUNMILL_ACCESS_ROLES         JSON: { admin: [...], operator: [...], viewer: [...] }
```

The handler's signature gains an optional third argument, the Worker's
`ExecutionContext` or Runmill's own request context, which carries
`waitUntil` and, from the Effect mount, a per-request `authorize` (§4.1).
Leaving it out changes nothing.

## 4. The methods

### 4.1 `authorize`: ask the host app

```ts
interface AuthorizeResult {
  id: string;        // the app's own user id; Runmill stores "authorize:<id>"
  name?: string;
  role: Role;
  /** "header" when the credential was not a cookie, which exempts the request from the CSRF check. Default "cookie". */
  via?: "cookie" | "header";
}
```

- Called when no explicit credential and no Runmill session resolved. It gets
  a copy of the request with the same method, URL and headers and no body, so
  the route can still read its body.
- `null` passes to the next method. A throw answers 500 and is logged: an
  authorizer that fails does not let anyone in.
- Called on every request; Runmill caches nothing. Removing a staff member in
  the app removes their access on their next request, which is the point of
  the method. The dashboard makes about six API calls per 12-second poll per
  open tab, so the app's check should be cheap (for example a signed-cookie
  cache in front of its session store).
- WebSocket upgrades from the dashboard carry the host's cookies, since they
  are same-origin, so `authorize` covers the live tail too.
- `loginUrl` and `logoutUrl` let the dashboard's sign-in screen and **Sign
  out** send people to the app's own pages.

**Effect form.** `runmill/effect` exports an `Authorizer` service and a layer
constructor:

```ts
export class Authorizer extends Context.Service<Authorizer, {
  readonly authorize: (request: HttpServerRequest.HttpServerRequest) =>
    Effect.Effect<AuthorizeResult | null, AuthorizeError>;
}>()("runmill/effect/Authorizer") {}

export const authorizer: <E, R>(
  f: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<AuthorizeResult | null, E, R>,
) => Layer.Layer<Authorizer, never, R>;
```

The app provides the layer with its own session service already in it.
`mount` (in `runmill/effect` and `runmill/alchemy`) reads the service with
`Effect.serviceOption` and hands the handler a per-request `authorize`. A
failure in the effect answers 500, like a throw. This follows how `Bindings`
already reaches the mount (`effect/services.ts`).

### 4.2 `jwt`: generic OIDC and JWT verification

```ts
interface JwtConfig {
  issuer: string;
  /** Required unless set to null on purpose (e.g. Clerk session tokens, which carry azp instead). */
  audience: string | string[] | null;
  jwksUrl: string; // https
  /** Where the token is. Default: the Authorization bearer. */
  from?: { header: string; scheme?: "Bearer" | null } | { cookie: string };
  algorithms?: JwsAlgorithm[]; // default: every asymmetric one Workers implements (below)
  clockTolerance?: Duration;   // default "60s"
  requiredClaims?: Record<string, string | string[]>; // e.g. { azp: "https://app.example.com" }
  roleClaim?: string;          // dot path; a string, an array, or space-separated values
  roles?: Partial<Record<Role, string[]>>; // claim values per role; the highest match wins
  defaultRole?: Role;          // for a valid token that matched nothing; default: none (403)
  role?: (claims: JWTPayload) => Role | null; // instead of roleClaim and roles
  idClaim?: string;            // default "sub"
  nameClaim?: string;          // default "email", then "name"
}
```

This covers Auth0, Clerk, WorkOS, Google, Okta and identity-aware proxies
(oauth2-proxy, Pomerium) without Runmill becoming an OIDC client: Runmill
verifies a token that something else obtained. A login flow run by Runmill
itself (redirects, client secrets, refresh tokens) is out of scope (§13).

**Verification.** Runmill uses `jose` [21] rather than its own code. JWS
verification has sharp edges (algorithm confusion, `crit`, the ECDSA
signature encoding), `jose` handles them, runs on Workers' Web Crypto, and has
no dependencies. It adds one dependency to the SDK, which today has
`superjson` and the engine.

- **Algorithms.** RS256/384/512, PS256/384/512, ES256/384/512 and EdDSA
  (Ed25519): the signature algorithms Workers' Web Crypto implements [14].
  Never `none`, never `HS*`: with a JWKS, an HMAC algorithm would let a public
  key be used as a shared secret. The key's `kty` (and `crv`) must fit the
  header's `alg`, and a JWK that names an `alg` must name the same one.
- **Claims.** `exp` is required. `iss` must equal `issuer`; `aud` must
  contain `audience`; `nbf` and `iat`, when present, must not be in the
  future. Each comparison allows `clockTolerance`, 60 seconds by default.
  `requiredClaims` must match exactly.
- **Several issuers.** With an array of configs, the unverified `iss` picks
  one, and that config's keys and rules verify the token. Picking by an
  unverified claim is safe because the signature check that follows uses only
  that issuer's keys.

**JWKS caching on Workers.** Isolates are short-lived and many, and Cloudflare
says global state must not be relied on [10], so the cache has two layers,
each optional to correctness:

1. **In the isolate**: keys per `jwksUrl` for 10 minutes (clamped between
   5 minutes and 1 hour by the response's `Cache-Control: max-age`), at most
   8 URLs per isolate.
2. **In the data center**: the response is also kept for 10 minutes with
   the Cache API (`caches.default`), so isolates in one data center share
   it. The Cache API is documented to work for Workers on custom domains, and
   its contents stay in the data center that wrote them [11]. `workers.dev`
   isn't listed, so this layer may do nothing there, and the isolate layer
   still bounds the fetches.

Rejected: KV (eventually consistent and an extra binding, and a rotation needs
a refresh regardless); a Durable Object (one location adds latency to every
cold isolate, for public data that needs no coordination); keys copied into
config (Cloudflare explicitly says to fetch, not hard-code [1]).

- **Rotation.** A token whose `kid` is not in the cached set triggers one
  refetch past both layers, at most once per 30 seconds per isolate (the same
  cooldown `jose` uses [21]), so a stream of made-up `kid`s cannot turn into a
  stream of fetches. A `kid` still missing after that fails verification.
- **Failure.** A fetch that fails or exceeds 5 seconds keeps the last good
  keys for up to 24 hours past their expiry, logged once per isolate. With no
  keys at all, the method yields nothing; if no other method yields a
  principal, the response is 503 ("could not fetch the keys to verify this
  token"), not 401, so an outage is not reported as a wrong password.
- **Subrequests.** A JWKS fetch counts toward the request's subrequest limit.
  It happens at most once per isolate per 10 minutes, and the docs already
  tell a large `index.maxQueryTargets` to stay at half the account's limit.

**Roles.** `roleClaim` and `roles`, or `role(claims)`. A valid token that
maps to no role answers 403 ("signed in as `x`, who has no Runmill role"),
not 401: the identity is fine, the authorization is missing. `defaultRole`
lets an organization give every member a role, typically `viewer`.

**Ambient or not.** A token from `Authorization` is explicit (step 3.5 in
§3.3). One from a cookie, or from a header a proxy adds (the usual
`X-Forwarded-Access-Token`), is ambient, because the browser's cookie is what
put it there.

### 4.3 Cloudflare Access

Access can sit in front of the Worker in three ways. Runmill supports the
first two, provisions only the first, and does not use the third.

1. **A login path (the default, and what the integrations provision).** An
   Access self-hosted application covers only `{host}{mount}/auth/access`. A
   verified assertion there creates a Runmill session (§7). Everything else
   under the mount is Runmill's to authenticate.
2. **A gate.** An application covers the whole mount, or the host. Runmill
   verifies the assertion on every request and needs no session.
3. **Worker-level Access**, the `ctx.access` feature Cloudflare released in
   August 2026 [3][4][5].

**Why not a gate by default.** Some routes under the mount must stay reachable
by callers that have no Access identity: completion URLs posted to by
third-party webhooks, `runmill/react` token routes in end users' browsers,
apps calling the API and the pass routes, and runners' WebSockets. They can't
be carved out by path, because the same routes serve people and machines
(`GET /api/runs/:id`, the trigger route, the streams). Access service tokens
could carry the machines, but every app, runner and webhook sender would need
one. A gate stays possible for deployments that have none of those callers,
and Runmill accepts the assertion wherever it appears.

**Why not Worker-level Access.** Cloudflare documents that Worker-level
policies refuse WebSocket upgrades with a 403, that a Worker with Static
Assets doesn't receive `ctx.access` (and the Vite plugin, which `cf` uses, can
add an assets entry to its output), and that `ctx.access` is not forwarded
through service bindings or RPC [3]. Runmill's live tail and runners use
WebSockets, and Worker-level Access covers every route of the Worker, which
is the gate problem again. The assertion header is the one signal that works
in every shape, so Runmill reads it, and doesn't need the handler's
`ExecutionContext` for Access.

**Verification.** On every assertion, wherever it appears:

- the header `Cf-Access-Jwt-Assertion`, not the `CF_Authorization` cookie,
  which Cloudflare says is not guaranteed to be sent [1];
- `iss` equal to `https://<team>.cloudflareaccess.com`, from configuration,
  never from the token [1];
- `aud` containing a configured application audience tag [1];
- `exp` in the future and `nbf` not, within the `jwt` method's tolerance;
- RS256, with the key matched by `kid` from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, cached as in
  §4.2. Access rotates its signing key every six weeks and keeps the previous
  key valid for seven days, publishing both [1], so a 10-minute cache never
  misses a rotation.

The preset is a `jwt` config with these values filled in, plus the login path
and the role mapping below.

**The login path.**

```text
browser                     Access                        Runmill (handler)
GET {mount}/runs ─────────────────────────────────────▶  SPA (public)
SPA: GET /api/auth/me ────────────────────────────────▶  401, methods: access
navigate {mount}/auth/access?return=/runs ─▶ team login
                         ◀─ identity provider ─▶
                      request + Cf-Access-Jwt-Assertion ─▶ verify, map role,
                                                           create session
◀───────────── 302 {mount}/runs, Set-Cookie: __Secure-runmill-session
```

- `return` must be a path under the mount; anything else goes to the mount
  itself (T22).
- The session's absolute expiry is the earlier of 24 hours and the
  assertion's `exp`, so a Runmill session never outlives the Access session
  that started it. Signing in again is a redirect that stays silent while the
  team's Access session is still valid.
- Access-derived sessions keep the email and groups they were created with.
  Each 60-second recheck (§7.2) maps them through the current role settings,
  so a role change applies within a minute. Removing someone from the Access
  policy ends their Runmill session at its expiry, or at once when an admin
  revokes it (§7.5).
- The CLI signs in through Access with
  `cloudflared access token -app=<mount>/auth/access`, sent to
  `POST {mount}/auth/access/cli` as `cf-access-token`. Access turns it into an
  assertion, and Runmill returns a CLI session (§4.6). `POST` keeps the token
  out of a response a cross-site navigation could trigger.

**Roles.** `roles: { admin: [...], operator: [...], viewer: [...] }`, each
entry an email, `*@domain`, or `group:<name>`. Groups come from Access's
`get-identity` endpoint, which takes the user's `CF_Authorization` token as a
cookie [2]: once at login on the login path, and per `identity_nonce`
(cached for 10 minutes) as a gate. The handler sends the assertion's token
there; P4 confirms the endpoint accepts it, and otherwise reads the cookie,
which the browser sends on the navigation to the login path. The JWT's own
`custom.groups` is not used: Access includes it only when the identity
provider is configured to, best effort, and trims it past about 1 KB, which
drops groups for exactly the users in many groups [2]. An identity that
matches nothing gets
`defaultRole`; the default is none, a 403 that names the email. Service tokens
(as a gate) map by `common_name` through `serviceTokens: { "<client id>": Role }`.

**The second login.** With Access configured, nobody pastes a key: the Access
identity is the principal. That closes the problem the issue describes.

### 4.4 Service bindings and same-Worker RPC

`runmill/worker` exports a named entrypoint:

```ts
export class RunmillInternal extends WorkerEntrypoint<Env, { caller?: string; role?: Role }> {
  fetch(request: Request): Promise<Response>; // the HTTP API with an internal principal
}
```

The Worker hosting Runmill re-exports it
(`export { RunmillInternal } from "runmill/worker"`). A calling Worker binds
to it by name:

```jsonc
"services": [
  { "binding": "JOBS", "service": "jobs", "entrypoint": "RunmillInternal",
    "props": { "caller": "billing", "role": "operator" } }
]
```

- **How it is told apart.** Requests from routes, custom domains and
  `workers.dev` run the Worker's default export. A named entrypoint runs only
  when a service binding or `ctx.exports` names it. Cloudflare's own guidance
  for permission roles is a `WorkerEntrypoint` per role, bound by name [7].
  Nothing in the request decides it, so no header can forge it, and the
  default export ignores any header that claims to be internal.
- **Props.** `ctx.props` comes from the binding's configuration, which
  Cloudflare guarantees only someone allowed to deploy the target can set [9].
  Named entrypoints keep their props even when Smart Placement relays a call
  [9]. The principal is `internal:<caller>`. Its role is `props.role` or
  `auth.internal.role` (default `operator`), capped at `auth.internal.maxRole`
  (default `operator`): the target decides how much a binding may claim.
- **Same Worker.** `ctx.exports.RunmillInternal({ props })` is a loopback
  binding whose props the caller chooses, which Cloudflare allows because
  "the caller is the same Worker" [9]. The cap still applies.
- **Clients.** `runmill/client` gains a `fetch` option, so the typed client
  works over a binding with no key:
  `createClient({ url: "https://internal/admin/runmill", fetch: env.JOBS.fetch.bind(env.JOBS) })`.
  Typed RPC methods on the entrypoint can come later with the same principal.
- **Exemptions.** No CSRF check (no browser), and no production lock.
- **Spoofing and limits.** Only Workers in the same account can bind [6].
  Where an account runs code it doesn't trust (Workers for Platforms user
  Workers, say), `auth.internal: false`, or not exporting the entrypoint,
  turns the method off. An Effect-native Alchemy Worker can't export a class
  of its own (`alchemy.ts` explains why), so this method is not available
  there yet.

### 4.5 Named, scoped, rotatable keys

**Format.** `rmk_` + 30 random base62 characters (about 178 bits) + a
6-character base62 CRC32 of the rest, the layout GitHub uses for its tokens
[24]: the prefix makes leaks findable by secret scanners, and the checksum
lets the handler (and a scanner) reject a malformed or made-up key without a
storage read. Runmill's other secrets (`rmc_` CLI sessions, `rms_` browser
sessions, `rml_` sign-in links) carry 32 random bytes and the same checksum
suffix.

**Two kinds.**

| | Stored keys | Declared keys |
| --- | --- | --- |
| Created by | The CLI, the dashboard, the API (admins) | Deploy-time configuration |
| Lives in | The environment's `auth` object, as SHA-256 | `RUNMILL_KEYS`, a JSON list of `{ name, role, apps?, sha256 }`, hashes only |
| Revoked by | `DELETE /api/keys/:id`; effective everywhere within 60 s | Removing it and deploying |
| Verification | Isolate cache, then one `auth` object call | A hash lookup in the variable, no I/O |
| For | People, CI, Grafana, anything made by hand | Keys wired between resources in one stack (an Alchemy Worker and the Vercel app it serves) |

Stored keys live in a new `${env}:auth:hub` object (one per environment, like
the alert hub). Its table holds the hash (primary key), a public id, the name
(unique among active keys), role, app grants, creator, creation time, optional
expiry, revocation, the key it rotated from, and `lastUsedAt`. The secret is
never stored or logged. A 256-bit random secret needs no slow hash: SHA-256 is
right for high-entropy tokens, and slow hashes exist for low-entropy
passwords.

Keys are per environment, as public tokens are: a key created in a preview
environment does not open production.

**Creating.**

- CLI: `runmill keys create ci --role operator [--apps billing] [--expires 90d]`,
  using an admin credential. The key is printed once.
- Dashboard: **Settings → API keys** (admins). The key is shown once. From
  P5, creation raises the `auth.key-created` alert event (§8.4), so a Slack
  rule can watch for it.
- Deploy time: `RunmillAlchemy.env({ keys: { "billing-app": { role: "operator", apps: ["billing"] } } })`
  generates each secret with `makeRandom`, keeps it in state for other
  resources in the stack to consume (a Vercel project's environment, say), and
  binds only the hashes in `RUNMILL_KEYS`. With `runmill/cf` and Wrangler,
  `RUNMILL_KEYS` is a variable the project sets.

**Rotating.** `POST /api/keys/:id/rotate { "overlap": "24h" }` creates a
successor with the same name, role and apps, returns it once, and sets the old
key to expire after the overlap. Both are accepted until then, and the list
shows the old one as rotating out. A declared key rotates by declaring the new
one beside it, moving consumers over, then removing the old one.

**Revoking.** Revocation is immediate in the `auth` object and reaches every
isolate within the 60-second cache (§11). Sessions that began with the key end
at their next recheck (§7.2).

**Verifying a stored key.** Checksum, then the isolate cache (60 seconds;
1,000 entries per isolate, LRU; unknown keys are cached for 60 seconds too),
then one call to the `auth` object. `lastUsedAt` is written only when the
stored value is more than an hour old, so a busy key costs no write per
request.

**`RUNMILL_API_KEY`.** Stays the unnamed admin key, `env-key`, with every app
grant. It is listed in `GET /api/keys` as a row that can't be revoked from
there. It is still the signing fallback for public tokens and the protocol.
`auth.envKey: false` stops it authenticating while it keeps signing, for a
deployment that has moved its apps and people to named keys.

**App grants.** `apps: ["billing"]` (or `"*"`) lets a key:

- register or refresh that app (`PUT /api/apps`, and the identity headers that
  make the engine fetch a manifest);
- mint `runner:<app>` tokens;
- pass trigger parentage (`parentRunId`, `rootRunId`, `childKey`), which app
  passes send.

An app given a named key still needs `RUNMILL_SIGNING_KEY` for the protocol
(§1.3). A named app key therefore buys per-app revocation of API access and an
audit identity, not containment. The docs say so; containment needs a
protocol secret per app (§13).

### 4.6 `runmill login`

`runmill login --url https://example.com/admin/runmill` opens the dashboard
signed in, and leaves the CLI signed in, using a credential the operator
already has. Every path ends in the same two outputs, both minted by
`POST /api/auth/login`:

- a **sign-in link**, `{mount}/login#rml_<32 random bytes>`: single use,
  valid for 2 minutes, stored hashed in the `auth` object. The dashboard
  reads the fragment, posts it to `/api/auth/login`, gets the session cookie,
  and removes the fragment with `history.replaceState`. A fragment never
  reaches the server, a referrer, or a log;
- a **CLI session**, `rmc_<32 random bytes>`: a bearer for the CLI's later
  commands, 7 days idle and 30 days absolute (Trigger.dev's CLI login also
  lapses after 7 days unused [23]). It is stored in
  `~/.config/runmill/credentials.json` (`%APPDATA%` on Windows), mode `0600`,
  keyed by mount URL. `runmill logout` revokes it server-side and deletes it.

The CLI opens a link only if its origin is the `--url` origin, so a server can
not point the browser elsewhere.

**The proofs, tried in order:**

1. **A key**: `--key`, `RUNMILL_API_KEY`, or the key files the CLI already
   reads (§10.2). It is sent as the bearer, so the principal is whatever that
   key is.
2. **Alchemy state**: with an `alchemy.run.ts` in the project, the CLI runs
   `alchemy state read <Stack>/<stage>/RunmillApiKey` (`--stage` names the
   stage when the state holds several) and, when that works, uses the key as
   in 1. The key is used once and not written to disk; the CLI session takes
   its place.
3. **Cloudflare credentials**, for a Worker with the login namespace bound:

   ```text
   CLI                        Cloudflare API              Runmill (handler)
   GET {mount}/api/auth/methods ───────────────────────▶ { cloudflareLogin: { namespace } }
   verifier = 32 random bytes; nonce = 16 random bytes
   PUT KV runmill-login:<nonce> = { challenge: sha256(verifier) }, TTL 120 s
                        ──────▶ (user's Cloudflare token or wrangler login)
   POST {mount}/api/auth/login { cloudflare: { nonce, verifier }, name }
                                ───────────────────────▶ read the KV entry,
                                                         check sha256(verifier),
                                                         burn the nonce in the auth object,
                                                         delete the entry
   ◀──────────────────────────── { link, session } ─────
   ```

   - **What it proves.** Only someone who can write to the Worker's KV
     namespace through the Cloudflare API can create the entry: an account
     member, or a token, with Workers KV write access. The Worker never sees
     the Cloudflare credential, so a mistyped or malicious `--url` learns
     nothing it can use. The verifier stops someone who can read the namespace
     from finishing a login someone else started.
   - **Which credential.** `CLOUDFLARE_API_TOKEN` (with
     `CLOUDFLARE_ACCOUNT_ID`) when set; otherwise the CLI runs
     `wrangler kv key put … --remote` (or the `cf` equivalent) and inherits
     that tool's login. The namespace id comes from `/api/auth/methods`, which
     reports `RUNMILL_LOGIN_NAMESPACE` (an id is not a credential), or from the
     Worker's bindings through the API given `--worker`.
   - **Consistency.** KV promises no read-after-write across locations, and
     caches negative lookups [12]. The Worker reads a key it has never read
     before, which is usually visible at once, and the CLI retries the login
     for up to 60 seconds when the entry isn't there yet.
   - **Principal.** `admin` by default (`auth.cloudflareLogin.role`), because
     account control already implies control of the code (B5). The name is
     self-declared (`--name`, else `user@host`) and is shown as such in the
     audit trail. A CLI session started this way re-derives its role from
     current configuration at each recheck, so `cloudflareLogin: false` ends
     it within a minute.
   - **Switched off** by `auth.cloudflareLogin: false`, or by not binding
     `RUNMILL_LOGIN`.
4. **Access**: when the methods include Access, the CLI uses `cloudflared`
   (§4.3).

**Which credentials can mint what.** Sign-in links and CLI sessions are minted
only for an explicit credential (a key, the env key, a CLI session) or a proof
(Cloudflare credentials, or an Access assertion on the login path). Never for
an ambient principal: a script injected into the host origin could otherwise
turn a tab the victim has open into a credential it keeps (T23). The dashboard
has no use for minting either; pasting a key into it sends the key as an
explicit credential and asks for a cookie.

**Rejected proofs.**

- *Reading a code from the Worker's logs through `wrangler tail`.* Workers
  Logs, Logpush and tail Workers would carry the code too, so anyone who can
  read logs in a third-party sink could sign in as admin.
- *Sending the Cloudflare token to the Worker to check against the API.* A
  wrong or phishing `--url` would receive the user's account credential.
- *Setting a Worker secret with the API.* That deploys a new version, gradual
  deployments refuse it, and the next Alchemy deploy overwrites it.
- *Secrets Store, D1, R2, or a Queue as the channel.* Each works, but adds a
  product the account may not have enabled (R2 needs one-time enablement) or
  more moving parts than one KV namespace.
- *The first visitor claims the dashboard.* A race with scanners.
- *A sign-in link printed by the deploy.* CI logs are often readable by many
  people, and public for public repositories.

## 5. Roles and routes

### 5.1 Roles

| Role | Can |
| --- | --- |
| `viewer` | See runs, schedules, queues, batches, bulk actions, waitpoints, alerts, apps, metrics and errors. Run data is redacted below the task's `dataRole` (§6). |
| `operator` | Everything a viewer can, plus trigger, cancel, replay, bulk cancel or replay, complete waitpoints, pause and resume queues and schedules, kick stuck objects, acknowledge and snooze alerts, mint public tokens. |
| `admin` | Everything an operator can, plus define and delete schedules, register and remove apps, destroy environments, `force` triggers, and manage keys and sessions. |

"Schedule changes" in the issue are read as definition changes (create,
replace, patch, delete), which are admin. Pausing, resuming and kicking a
schedule is operational and reversible, so operators may, as they may with a
queue. Bulk actions are operator: they drive the same cancel and replay an
operator may do one at a time, and a filter action already waits at
"awaiting confirmation" for a person to confirm the true count.

### 5.2 Every route

Requirement: the lowest role that passes, or the grant that does. "Redacted"
means a principal below the task's `dataRole` gets the projection in §6.
Audit: an entry in the environment log (§8) when an action succeeds. "Run"
means the action is recorded on the run instead of, or as well as, the log.

| Route | Today | Requirement | Redacted | Audit |
| --- | --- | --- | --- | --- |
| `POST /api/tokens` | admin | operator, explicit credential only; `runner:<app>` needs that app's grant | | |
| `POST /api/tasks/:id/trigger` | admin or `trigger:<id>` | operator or `trigger:<id>`; `force` admin; parentage needs an app grant | | log (people) and run |
| `POST /api/tasks/:id/batch-trigger` | admin or `trigger:<id>` | operator or `trigger:<id>` | | log (people) and run |
| `GET /api/runs` | admin, or `tag:<t>` with `tag=<t>` | viewer, or `tag:<t>` with `tag=<t>` | index rows carry no data | |
| `GET /api/tags/:tag/stream` | admin or `tag:<t>` | viewer or `tag:<t>` | index rows | |
| `GET /api/runs/:id` (`?logs=1`) | admin or `run:<id>` | viewer or `run:<id>` | yes | |
| `GET /api/runs/:id/stream` | admin or `run:<id>` | viewer or `run:<id>` | yes, in the run object | |
| `GET /api/runs/:id/trace` | admin or `run:<id>` | viewer or `run:<id>` | yes | |
| `POST /api/runs/:id/cancel` | admin | operator | | log and run |
| `POST /api/runs/:id/replay` | admin | operator | | log and run |
| `GET /api/waitpoints` | admin | viewer | | |
| `GET /api/waitpoints/:id` | admin | viewer | | |
| `POST /api/waitpoints/:id/complete` | admin or `waitpoint:<id>` | operator or `waitpoint:<id>` | | log (people) and run |
| `GET /api/batches` | admin | viewer | | |
| `GET /api/batches/:id` | admin | viewer | | |
| `GET /api/batches/:id/outcomes` | admin | viewer | outputs | |
| `POST /api/batches/:id/kick` | admin | operator | | log |
| `POST /api/bulk` | admin | operator | | log |
| `GET /api/bulk` | admin | viewer | | |
| `GET /api/bulk/:id` | admin | viewer | error messages | |
| `POST /api/bulk/:id/confirm`, `/abort`, `/kick` | admin | operator | | log |
| `POST /api/alerts/test` | admin | operator | | log |
| `GET /api/alerts/activity` | admin | viewer | | |
| `GET /api/alerts/groups` | admin | viewer | the last event's error message | |
| `POST /api/alerts/groups/:key/ack`, `/snooze` | admin | operator | | log |
| `GET /api/alerts/channels` | admin | viewer | | |
| `GET /api/tasks` | admin | viewer | | |
| `PUT /api/apps` | admin | admin, or a key granted `manifest.app` | | log, when the manifest changed |
| `GET /api/apps` | admin | viewer (records say only whether a bypass secret is on file) | | |
| `DELETE /api/apps/:name` | admin | admin | | log |
| `GET /api/connect` | `runner:<app>` or admin | `runner:<app>`, or a principal with that app's grant | | |
| `GET /api/runs/:id/execute` | pass ticket, checked by the run object | unchanged | | |
| `GET /api/runners` | admin | viewer | | |
| `POST /api/runs/:id/passes/:n/children`, `/batches`, `/starts` | pass ticket | unchanged | | |
| `GET /api/runs/:id/passes/:n/wait/:key` | pass ticket | unchanged | | |
| `GET /api/runs/:id/passes/:n/batches/:id/outcomes` | pass ticket | unchanged | | |
| `GET /api/environment` | admin | viewer | | |
| `GET /api/preflight` | admin | viewer | counts only | |
| `GET /api/queues` | admin | viewer | | |
| `GET /api/metrics/runs` | admin | viewer | aggregates only | |
| `GET /api/metrics/queues` | admin | viewer | | |
| `POST /api/queues/:name/pause`, `/resume` | admin | operator | | log |
| `POST /api/environments/:name/destroy` | admin | admin (the confirm echo stays) | | log |
| `GET /api/environments/:name/destroy` | admin | viewer | | |
| `GET /api/schedules` | admin | viewer | | |
| `GET /api/schedules/:task/:id` | admin | viewer | payload | |
| `PUT`, `PATCH /api/schedules/:task/:id` | admin | admin | | log |
| `DELETE /api/schedules/:task/:id` | admin | admin | | log |
| `POST /api/schedules/:task/:id/pause`, `/resume` | admin | operator | | log |
| `POST /api/schedules/:id/kick` | admin | operator | | log |
| Any other `GET` under the mount (the SPA) | public | public: it holds no data | | |

New routes:

| Route | Requirement | Phase |
| --- | --- | --- |
| `GET /api/auth/methods` | public: the environment, whether it is production, and which sign-in methods exist | P1 |
| `GET /api/auth/me` | any principal or grant | P1 |
| `POST /api/auth/login` | a proof (§4.6) or an explicit credential; a cookie output is origin-checked | P1 |
| `POST /api/auth/logout` | a session or CLI session (ends it) | P1 |
| `GET {mount}/login` | public (the SPA reads the fragment) | P1 |
| `GET {mount}/auth/access`, `POST {mount}/auth/access/cli` | an Access assertion | P4 |
| `GET`, `POST /api/keys`; `POST /api/keys/:id/rotate`; `DELETE /api/keys/:id` | admin | P3 |
| `GET /api/sessions`; `DELETE /api/sessions/:id` | admin; anyone for their own | P3 |
| `GET /api/audit` | operator; viewer when the filter is one run | P5 |

Answers: no credential, or a bad one, is 401 `{ "error": "unauthorized" }`
(the body the dashboard and the clients already test for) plus the methods to
sign in. A principal below the route's role gets 403
`{ "error": "forbidden", "role": "viewer", "need": "operator" }`. A grant that
doesn't cover the route keeps today's 401. A refused cross-site request gets
403 `{ "error": "cross-site request refused" }`.

The table lives in code beside the routes, and a test walks every route the
handler matches and fails when one has no requirement.

### 5.3 Public tokens

Token scopes, lifetimes and verification don't change, and neither does what a
holder of each scope may do. Minting changes in P2:

- `POST /api/tokens` takes an explicit credential only. The dashboard stops
  using it once its WebSockets authenticate by cookie (§7.8), and an ambient
  principal minting a long-lived token is the T23 escalation.
- `run:`, `tag:`, `trigger:` and `waitpoint:` need `operator`. A token reads
  its run whole, so a viewer minting one could step around redaction.
- `runner:<app>` needs that app's grant (the env key has every grant).
- A `trigger:` token no longer carries `force` (T11).

### 5.4 Apps and runners

Apps are principals when they call the API: they present a key (the env key
today, a named key with an app grant from P3) like any other client, so they
get an audit identity and per-app revocation. Pass tickets stay a separate
mechanism, unchanged. A ticket authenticates one pass of one run, not a
caller; only the run object knows whether the pass is still live; and turning
tickets into principals would put a run-object read on the handler's path for
every pass callback. The engine's signature on its calls to an app is also
unchanged: it authenticates the engine to the app, the other direction.

A runner is not a principal either: its `runner:<app>` token is a grant,
minted by the app's key, which is the principal the audit trail records.

### 5.5 The dashboard

`GET /api/auth/me` returns the principal (or grant). The dashboard imports the
same role table the handler uses and hides what the role can't do: buttons,
pages (**Settings → API keys** for admins, the audit log for operators), and
the payload editor in a replay sheet. The handler enforces regardless. A
redacted field reads "hidden for your role", not "empty".

## 6. Payload redaction

### 6.1 The rule

Redaction is a projection the server applies: an **allowlist** of fields
copied into the response, never a list of fields deleted from it. A field
added to a snapshot later stays hidden from redacted views until someone adds
it to the allowlist, so a new field can't leak by default. Hiding data only in
the UI was rejected: the API is what a viewer's key calls.

A principal sees a run's data when its role is at least the run's task's
`dataRole` (§6.3). A public token sees its resource whole, as today.

### 6.2 What a redacted view keeps

| Shape | Kept | Withheld |
| --- | --- | --- |
| Run snapshot (`GET /api/runs/:id`) | id, task, status, attempts (times and error *name*), tags, queue, concurrency and idempotency keys, parent, root, batch, replay source, retry policy, timestamps, pending-version, session state, code versions, drift findings, interrupted passes (reasons), step list (key, id, kind, sequence, status, attempts, times, token id), metadata keys, stream names with chunk counts | payload, output, error message and stack, step results, step error messages, metadata values, stream chunks |
| `?logs=1` | the count of log lines | the lines |
| Trace (`/trace`) | spans: id, parent, kind, name, times, attempt, status, child run, error *name*, and these `meta` keys: memo key, pass, wait target, code version | `resultJson`, error messages, any other `meta` key, log lines |
| Batch outcomes | ordinal, run id, status | outputs, error messages |
| Bulk detail | member ordinal, run, task, state, outcome, reason, detail, created run, time, error *name* | error messages |
| Dynamic schedule detail | every field but the payload | `payload`, `payloadSuperjson` |
| Alert groups | the event's type, task, run, error *name*, counts | the event's error message |

Run lists, tag streams, batch member rows, waitpoint rows, queues, metrics,
preflight and the alert activity log carry no run data, so they don't change.
Alert channels list names and types, never secrets, as today.

Exports and downloads in the dashboard work from what the API returned, so
redaction covers them. Bulk actions can't be started by a viewer, and a bulk
detail page shows redacted member errors.

A redacted response says which fields it withheld:
`"redacted": ["payload", "output", "steps.result", "error.message", "logs", "metadata", "streams"]`.
`runmill/client` keeps its types and documents that a field named there is
absent, the way `payloadMissing` already works for a schedule whose R2 copy is
gone. Changing every payload type to `T | undefined` would break callers that
can never be redacted (the env key is admin).

### 6.3 Per task: `dataRole`

```ts
task({ id: "kyc-check", dataRole: "admin", run });         // only admins see its data
task({ id: "rebuild-sitemap", dataRole: "viewer", run });  // every signed-in role sees it
createRunmill({ tasks, auth: { dataRole: "operator" } });  // the default for the rest
```

- `schedule()` and `runmill/effect`'s `task` take it too. An app's manifest
  carries it per task, an optional field older engines ignore and older apps
  leave out (the default applies).
- The deployed task's setting decides, read when the response is built:
  from the registry for a Worker task, and from the app's manifest for an app
  task, cached for 60 seconds per isolate. A run of a task no longer deployed
  gets the default. Raising a task's `dataRole` therefore covers its existing
  runs at once.

### 6.4 Live updates over WebSockets

The run object, not the handler, sends a socket's frames after the 101, so
redaction has to happen in the run object:

- For a principal below `admin`, the handler reads the run's task id with a
  light call to the run object (`runHeader()`), computes the view, and
  forwards the upgrade with `x-runmill-view: full` or `redacted`. It builds a
  new request and deletes any client-sent copy of that header. The object is
  reachable only through the Worker, so it can trust the header. An admin's
  upgrade needs no extra call, and neither does one made with a `run:` token,
  which sees its run whole as today.
- The run object stores the view in the socket's attachment and redacts per
  socket. The snapshot uses the projection in §6.2. A `status` frame keeps
  status, time and the error name. `log`, `stream`, `stream-end`, `metadata`
  and `metadata-append` frames are not sent to a redacted socket. A message is
  serialized once per view that has subscribers.
- Tag streams carry index rows only, so they need no view. They still go
  through an allowlist so a field added later is caught.
- The projection functions live in `@runmill/engine`, shared by the handler
  and the run object, with one test suite.

### 6.5 Identifiers

Task ids, step ids, queue names, tags, concurrency and idempotency keys, and a
dynamic schedule's `externalId` stay visible to viewers. Support staff look
runs up by them ("runs tagged `user:4711`"), and an opaque id is not the
personal data this protects. The docs say to keep names and emails out of
identifiers, or to use `dataRole` for tasks that can't.

## 7. Sessions, cookies and CSRF

### 7.1 Which methods create a session

A session exists where the browser would otherwise have to hold a secret, or
where an identity is proven at one path only:

- pasting a key into the dashboard (it is exchanged, then forgotten);
- a sign-in link from `runmill login`;
- the Access login path.

Methods whose credential the browser already sends on every request (a host
cookie through `authorize`, a `jwt` cookie or proxy header, Access as a gate)
are checked on every request and create no Runmill session. That is what
makes "removing a staff member removes their access" true at once, and what
makes the host's or Access's own logout end access. A Runmill session layered
over them would either go stale or need revalidation that costs as much as
checking per request.

This departs from the issue's "whatever the method, the dashboard holds a
session cookie" in mechanism, not in aim. Whatever the method, no secret is
kept in `sessionStorage` or `localStorage`: the dashboard itself holds no
credential, and relies on cookies the browser sends (Runmill's own is
`HttpOnly`). **Sign out** ends the session that exists: Runmill's, or,
through `logoutUrl` and Access's `/cdn-cgi/access/logout`, the upstream one.

### 7.2 Where sessions live, and how a request finds one

- **Value**: `rms_` + 32 random bytes in base64url, from a CSPRNG (OWASP asks
  for at least 128 bits [19]), plus the checksum suffix (§4.5). There is no
  signature: the value is a lookup
  key, so there is no session-signing key to keep or rotate. Each session's
  own random value is its only secret.
- **Store**: the environment's `auth` object, keyed by SHA-256 of the value.
  Each row holds the kind (browser or CLI), the principal, the *basis* (how
  it began: a key id, a hash of the env key, a Cloudflare login, or an Access
  identity with its email and groups), creation time, last-seen time, idle and
  absolute deadlines, revocation, and the user agent.
- **Per request**: the handler keeps a cache in the isolate (1,000 entries,
  LRU) of session to principal and deadlines. Within 60 seconds of the last
  check, it uses the cache and does no I/O. After that, one call to the
  `auth` object rechecks.
- **Recheck** re-derives the principal from current state: a key session
  checks that the key exists, is not revoked or expired, and takes the key's
  current role; an env-key session checks that `RUNMILL_API_KEY` still hashes
  to the stored value (rotating the env key ends its sessions); an Access
  session maps its stored email and groups through the current role settings;
  a Cloudflare-login session reads the current `cloudflareLogin` setting.
  `lastSeenAt` is written only when it is more than five minutes old. That
  write is the whole of "refreshed while in use": the idle deadline slides on
  the server, and ordinary responses carry no `Set-Cookie`.
- **Rejected**: signed stateless cookies (logout would end nothing until
  expiry, and rotation would need its own key management); a lookup on every
  request (a storage round trip per dashboard call for no gain over a
  one-minute bound); KV or D1 as the store (eventual consistency, or a second
  database, where the Durable Object is already there).

### 7.3 The cookie

```text
Set-Cookie: __Secure-runmill-session=rms_…; Path=/admin/runmill; Secure; HttpOnly; SameSite=Strict; Max-Age=86400
```

- **Name and prefix.** `__Secure-runmill-session`. `__Secure-` makes the
  browser refuse the cookie unless it was set with `Secure` [15]. `__Host-`
  would also forbid a `Domain` attribute, which defeats cookie tossing from a
  sibling subdomain, but it requires `Path=/` [15], and the cookie wants the
  mount's path (below). At a root mount (`basePath: ""`) the path is `/`, so
  the name is `__Host-runmill-session`. The newer `__Http-` prefix would also
  stop scripts setting the cookie [17], but a browser that doesn't implement
  a prefix accepts the cookie without checking it [17], and support for
  `__Http-` is not yet universal. It can replace `__Secure-` once it is.
- **Path.** The mount's `basePath`, so the host app's routes never receive
  Runmill's session, not even in a request logger. Path is not a security
  boundary [15][16][19]: a script on the same origin can still make requests
  to the mount (T23). It limits *exposure*, which is all it is used for here.
  A path matches the mount and everything below it, and not
  `/admin/runmillx` [15]. Two mounts on one origin have different paths and
  separate sessions, stored per environment. Mounts must not nest, which the
  handler's routing already requires.
- **`HttpOnly`, `Secure`, `SameSite=Strict`.** Strict is safe for an SPA
  whose HTML holds no data: a link to the dashboard from Slack loads the
  public HTML without the cookie, and the page's own same-origin calls carry
  it. A cookie set on a top-level navigation is accepted whatever the
  initiator [15], which the Access path relies on.
- **Local development.** On an `http:` loopback origin the cookie is
  `runmill-session` without `Secure`, because some browsers refuse `Secure`
  cookies over plain HTTP even on localhost.
- **More than one cookie of that name** (a tossed one beside the real one):
  each value is looked up, and the first that resolves is used. A new random
  value is issued at every login, so a fixed value never becomes a session.

### 7.4 Lifetime

| | Idle | Absolute | Why |
| --- | --- | --- | --- |
| Browser session | 1 h | 24 h | NIST AAL2's reauthentication limits, as the OWASP sheet cites them [19]. The dashboard polls while visible, which keeps a session in use alive. |
| Browser session from Access | 1 h | the earlier of 24 h and the assertion's `exp` | Never outlives the Access session that started it. |
| CLI session | 7 days | 30 days | A CLI that is used weekly stays signed in [23]. |
| Sign-in link | | 2 min, single use | Long enough to open a browser. |

All are configurable under `auth.sessions`. The cookie's `Max-Age` is the
absolute lifetime left at login. The idle deadline is enforced by the `auth`
object at recheck, to within five minutes.

### 7.5 Logout and revocation

- **Sign out** (`POST /api/auth/logout`) deletes the session row, clears the
  cookie (`Max-Age=0` on the same path), and evicts the isolate's cache entry.
  Other isolates stop accepting it within 60 seconds. OWASP requires the
  server-side half [19]; a cookie deleted only in the browser leaves a stolen
  copy working.
- **Revoking** a key ends the sessions that began with it at their next
  recheck. Admins can list and revoke sessions in **Settings → Sessions**
  (P3), and anyone can end their own.
- Sessions and expired rows are pruned by the `auth` object's alarm, routed
  through `scaledMs` as AGENTS.md requires.

### 7.6 CSRF and cross-site WebSockets

These checks run on every request that changes state (`POST`, `PUT`,
`PATCH`, `DELETE`) and every WebSocket upgrade, when its principal is ambient
(§3.1), and on `POST /api/auth/login` when it sets a cookie (login CSRF [18]):

1. If `Origin` is present, it must equal the mount's own origin, an entry of
   `auth.allowedOrigins`, or, in open mode only, a loopback origin.
   `Origin: null` never passes [18].
2. Otherwise, if `Sec-Fetch-Site` is present, it must be `same-origin` or
   `none`.
3. Otherwise, with neither header: open mode lets the request through, since
   it has no credential to protect and every browser sends `Origin` on these
   requests (below), so the caller is not a browser (the CLI against a local
   dev server, say). Any other ambient principal is refused: OWASP recommends
   failing closed when neither signal is present [18], and a non-browser
   client that relies on an ambient credential (`cloudflared access curl`,
   say) can send `Origin` itself, or use a key.

Why this is enough: the Fetch standard has browsers send `Origin` on every
WebSocket handshake and every request whose method is not `GET` or `HEAD`, and
`fetch()` in its default `cors` mode always sends the real origin, whatever
the page's referrer policy [20]. That matters because the dashboard sends
`Referrer-Policy: no-referrer`, which would turn `Origin` into `null` for a
form submission, but not for `fetch()`. OWASP accepts Fetch Metadata with an
`Origin` fallback as a defense on its own for modern browsers [18], and
`SameSite=Strict` stands behind it.

A synchronizer token or a signed double-submit cookie was considered and
dropped: it needs state or another secret, and protects nothing the checks
above don't. The content type is not relied on: the handler parses JSON
bodies whatever the `Content-Type`, so `text/plain` form posts are exactly
what the origin check is for.

`auth.allowedOrigins` is for deployments where the browser's origin differs
from the Worker's, such as a Next.js app that rewrites `/admin/runmill/*` to
the engine Worker.

### 7.7 Authenticated responses and caches

Every `/api` response gets `Cache-Control: no-store` unless a route sets its
own. With a bearer, shared caches already decline to reuse a response, since
a request's `Authorization` header forbids it [8]. A cookie carries no such
rule, so a "cache everything" rule in front of the host could otherwise serve
one person's run list to another. The SPA's assets keep their caching (§1.5).

### 7.8 The CSP, the WebSocket tickets, and leaving browser storage

- **CSP.** No change. Login is `fetch()`, so `form-action 'none'` stays.
  `connect-src 'self'` covers `/api/auth/*`. The link is read by the page's
  own script, which `script-src 'self'` allows, and the Access path is a
  top-level navigation the CSP doesn't govern.
- **WebSocket tickets.** The dashboard's live tail stops minting `run:` tokens
  through `POST /api/tokens`. Its upgrade carries the session cookie (or the
  host's cookie, or Access's) like any same-origin request, and the origin
  check in §7.6 covers it. `?token=` stays for `runmill/react`.
- **Migration.** On load, the new dashboard looks for `runmill:apiKey` in
  `sessionStorage` and `localStorage`, the key name alpha.2 used. When one is
  there it posts it to `/api/auth/login` (`want: ["cookie"]`), deletes it from
  both stores whatever the answer, and continues with the cookie. People
  signed in today stay signed in, and the first load leaves no key behind.
  During a gradual deployment the new page can reach an isolate on the old
  version, which answers `/api/auth/login` with 404; then, for that page load
  only, the page uses the key from memory as a bearer, as before. That
  fallback goes in the alpha after the one that adds it.
- **The key prompt** becomes a sign-in screen built from
  `/api/auth/methods`: Access when configured, the exact `runmill login`
  command for this mount, and **Paste an API key**, which exchanges the key
  and keeps nothing.

### 7.9 Abuse of the unauthenticated routes

`/api/auth/login` and session or key lookups can be called by anyone. Their
secrets are 256-bit (178-bit for keys), so guessing is hopeless; the concern is
cost. Every Runmill secret carries a checksum (§4.5) and is rejected without
I/O when malformed. A well-formed unknown value costs one `auth` object call,
then sits in the isolate's negative cache for 60 seconds. The pass routes already let an
anonymous caller reach a run object with a made-up ticket, so this adds no new
class of exposure. The deploy guide will suggest a WAF rate-limiting rule on
`{mount}/api/auth/*`.

## 8. The audit trail

### 8.1 What is recorded

```ts
interface AuditEntry {
  seq: number;   // order within the environment
  at: number;
  actor: { id: string; name?: string; source: Principal["source"] | "grant"; role?: Role; scope?: string };
  action: string;              // "run.cancel", "schedule.update", "key.create", "session.login", …
  target: { kind: string; id: string };   // { kind: "run", id: "run_…" }
  detail?: Record<string, string | number | boolean>; // small: counts, the method, a reason; never payloads
  ray?: string;  // cf-ray, to find the request in Cloudflare's logs
  ip?: string;   // only with audit.ip: true (an IP address is personal data)
}
```

Every action marked "log" in §5.2, plus logins, logouts, session and key
changes, and failed sign-ins counted per minute and method (one row per
minute, not per attempt, so a flood can't fill the log).

### 8.2 Where

Two places, by volume:

- **On the run**, at no extra request: the run records how it started (its
  `initiator`: a principal, a grant's scope, a schedule, a parent run, a
  replay, a batch, a bulk action, or the Worker's own code), who canceled it
  (`canceledBy`), and who completed each waitpoint it took (`completedBy` on
  the wait). Each rides on a write the run, its queue item or its token
  object already makes. A trigger from code inside the Worker records
  `{ kind: "code" }`: there is no request to attribute it to.
- **In the environment's log**: a new object, `${env}:audit:hub`, with one
  table, `seq` as its primary key and indexes on target and actor. It takes
  every action in §8.1 except triggers, batch triggers and waitpoint
  completions by machine callers (keys, the env key, service bindings, public
  tokens), which can run at thousands a second and are already on the run.
  `audit.machineTriggers: true` sends those to the log too.

The handler writes the log entry after the action succeeds and awaits it, with
`retryDOCall`. If the write still fails, the full entry goes to the Worker's
log and the response still succeeds: the action happened and can't be undone.
It is not written in `waitUntil`, so an entry can't be lost to an isolate that
ends early.

### 8.3 Retention and cost

- 90 days by default (`audit.retention`), with a cap of 1,000,000 rows as a
  backstop. A daily alarm (through `scaledMs`) deletes old rows in batches.
- One entry is one request to the audit object and three rows written: the
  row and its two index entries. D1 counts an index update as a written row
  [13], and Durable Object SQLite bills rows the way D1 does [12]. That is
  about $3 per million audited actions on the paid plan.
- The log takes nothing on the paths a run takes: the run-side fields add
  bytes to existing writes, not rows (§11).
- The audit and `auth` objects are wiped by `destroyEnvironment`, in its last
  step with the other per-environment hubs. The destroy itself is recorded in
  the environment that served the request.

### 8.4 Shown

- **On the run page**: "Triggered by alice@example.com (Access)", "Canceled
  by key `ci`", "Token completed by webhook (token)", "Replayed by bob → run_…",
  from the run's own fields plus the log's entries for that run
  (`GET /api/audit?target=run:<id>`, open to viewers).
- **Settings → Audit log**, for operators and admins: filter by actor, action,
  target and time, paged by `seq`.
- **Alerts**: `auth.key-created` and `auth.login` (admin sign-ins) are new
  alert event types, off unless a rule names them, so a team can route them to
  Slack.

There is no route that deletes an entry. Pruning by age is the only removal.

## 9. Deploy integrations

### 9.1 `runmill/alchemy`: the default

On `alchemy deploy`, `env()` (both Worker shapes) does what it does today
(the environment is unnamed, `RUNMILL_API_KEY` is generated and kept in state)
and two more things:

- creates a KV namespace for the stage with Alchemy's KV resource, binds it as
  `RUNMILL_LOGIN`, and binds its id as `RUNMILL_LOGIN_NAMESPACE`, so
  `runmill login` works with the owner's Cloudflare login. The "Edit
  Cloudflare Workers" token template that deploy tokens usually start from
  includes Workers KV Storage write [26]. `env({ login: false })` leaves it
  out;
- prints, at the end of the deploy, once the Worker's URL is known:

```text
Runmill: the dashboard is at https://jobs.example.workers.dev/admin/runmill
  Sign in:  npx runmill login --url https://jobs.example.workers.dev/admin/runmill
            (proves you control this Cloudflare account; no key needed)
  Or sign in with Cloudflare Access: RunmillAlchemy.env({ access: { admins: ["you@example.com"] } })
```

How Alchemy prints after a deploy (a stack output, or a log line once the
Worker's URL resolves) is settled in P1 against Alchemy beta.87. The same
lines appear on the dashboard's sign-in screen and in the production lock's
403, so the owner finds them without the deploy log.

`alchemy dev` is unchanged: no key, `RUNMILL_OPEN=loopback`, no namespace.

The default is a generated key plus `runmill login`, not Access, because
Access needs a Zero Trust organization on the account and a deploy token
allowed to manage Access applications, and neither can be assumed. The issue
offers either default; this one works on every account.

### 9.2 `runmill/alchemy`: Access

```ts
env: { ...(yield* RunmillAlchemy.env({
  access: {
    admins: ["owner@example.com"],
    operators: ["*@example.com"],   // emails, "*@domain", "group:<name>"
    viewers: ["group:support"],
    sessionDuration: "24h",
  },
})) }
```

- Creates a `Cloudflare.Access.Application` (Alchemy's resource) of type
  `self_hosted` with one public destination per hostname,
  `{host}{basePath}/auth/access`, and an allow policy that includes everyone
  listed in any role.
- Binds `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` (the application's
  audience output) and `RUNMILL_ACCESS_ROLES`.
- **Hostnames.** The Worker's `workers.dev` hostname and custom domains are
  outputs of the Worker, whose `env` this is, so taking them from there would
  be a cycle. P4 derives the `workers.dev` hostname from the Worker's script
  name and the account's subdomain, and takes custom domains from an explicit
  `hostnames` option.
- **Account members.** Cloudflare's Worker-level Access can admit "Cloudflare
  account membership" [4]. If the Access policy API exposes that rule to
  self-hosted applications, `admins: "account-members"` becomes the shortest
  way to "log in with your Cloudflare identity"; P4 checks the API.
- The docs warn against Alchemy's own Worker `access` prop for this Worker.
  It enrolls the whole Worker in Worker-level Access, which refuses
  WebSockets and every machine caller (§4.3).
- Needs a Zero Trust organization and a token allowed to edit Access
  applications. Without them the deploy fails with that message, before
  anything else changes.

### 9.3 `runmill/cf`

```ts
const jobs = runmill({
  environment: mode === "development" ? "development" : undefined,
  login: true,     // declares RUNMILL_LOGIN as { type: "kv" }, what bindings.kv() returns
  access: { teamDomain: "acme", aud: "…", roles: { admin: ["owner@example.com"] } }, // declares the three text variables
  keys: [/* declared key hashes */], // declares RUNMILL_KEYS
});
```

- `cf` requires its declared secret, so a `cf` owner already knows
  `RUNMILL_API_KEY` and is not locked out. `login` is therefore off by
  default here. With it on, the CLI finds the namespace through the Worker's
  bindings, since the id is not known at config time. Whether `cf deploy`
  provisions a KV namespace as it does an R2 bucket is checked in P1; if not,
  `runmill init` prints the command that creates one.
- `cf` can't create Access applications, so
  `runmill access setup --url <mount> --admins you@example.com` does it with
  the Cloudflare API and the user's token, then prints the `access` block
  above (P4).

### 9.4 Wrangler and `runmill init`

`runmill init` keeps adding what it adds, and prints the optional KV binding
for `runmill login`. A Wrangler user sets their own key, so `runmill login`
with that key (proof 1) already opens the dashboard signed in.

### 9.5 The locked-out owner, end to end (P1)

1. CI runs `alchemy deploy`. The Worker gets a generated key (in CI's state),
   the login namespace and the message.
2. The owner opens the dashboard. The sign-in screen shows
   `npx runmill login --url <this mount>`.
3. The owner runs it in a terminal signed in to Cloudflare
   (`wrangler login`). The CLI writes the challenge, calls
   `/api/auth/login`, opens the sign-in link, and keeps its CLI session.
4. The dashboard exchanges the link and is signed in as admin.
5. From P3, the owner creates named keys for CI and apps from the dashboard
   or the CLI. From P4, they can switch to Access with one option.

## 10. Compatibility and migration

### 10.1 With no `auth`

Behavior stays as today: `RUNMILL_API_KEY` is the admin key, public tokens and
completion URLs work unchanged, open mode and `RUNMILL_OPEN=loopback` behave
the same, and production stays locked until a key is set. What changes
regardless of configuration:

| Change | Phase | Who notices |
| --- | --- | --- |
| The dashboard keeps a session cookie instead of a stored key, and migrates the stored key on first load | P1 | Nobody has to do anything. **Remember on this device** goes away: sessions last 24 hours. |
| Cross-site writes and upgrades that rely on a cookie or open mode are refused | P1 | A website posting to a local dev server; a dev server opened through a tunnel that rewrites `Host` to `localhost` (set a key first, as the docs already say). |
| `Cache-Control: no-store` on `/api` responses | P1 | Nobody, unless something cached API responses on purpose. |
| The key is compared in constant time | P1 | Nobody. |
| The production lock's message mentions `runmill login` and Access | P1 | People reading it. |
| `force` needs admin | P2 | A `trigger:` token holder who forced a disabled task. Listed under Upgrading; it closes T11. |
| `POST /api/tokens` refuses ambient principals | P2 | Nobody: only the dashboard was ambient, and it stops calling the route in P1. |
| Run snapshots gain `initiator` and `canceledBy`, and redacted responses gain `redacted` | P5, P2 | Additive fields. |

### 10.2 Each client

- **`runmill/client`**: unchanged (bearer key). P6 adds an optional `fetch`
  for service bindings, and `apiKey` becomes optional only when `fetch` is
  given.
- **The CLI**: `--url`, `--key` and the variables work as before. New:
  `login`, `logout`, `whoami`, `keys`, `access setup`. A key is chosen in this
  order: `--key`, then `RUNMILL_API_KEY` in the process environment, then a
  CLI session stored for that exact mount URL, then `RUNMILL_API_KEY` from the
  dev server's variable files. A stored login names a URL explicitly; the dev
  files describe the local server.
- **The dashboard**: same URL. The sign-in screen replaces the key prompt.
- **Apps and runners**: unchanged. They keep the env key for the API and the
  signing secret for the protocol. Named keys with app grants are optional
  (P3).
- **Public tokens and signed completion URLs**: unchanged format, lifetime and
  verification. From P2, minting needs operator, which the env key (admin)
  exceeds.
- **`runmill/react`**: unchanged.

### 10.3 What breaks, and when

Nothing that authenticates today stops authenticating, and no stored data
changes shape. Three changes are deliberate, each under **Upgrading** in the
alpha that ships it:

- **`force` becomes admin-only (P2).** A caller that forced a disabled task
  with a `trigger:` token is refused. That breaks a caller, so P2's commit
  carries `!` and a `BREAKING CHANGE:` footer, as AGENTS.md asks.
- **The open-mode origin check (P1)** refuses only requests from other
  websites, which no supported setup makes. An Upgrading note, not `!`.
- **The Alchemy default gains a KV namespace (P1)**, which needs a deploy
  token with Workers KV write. The usual template has it [26], and
  `login: false` is the way out. An Upgrading note.

Phases land in successive alphas after `0.1.0-alpha.2`, one or more per
alpha, in the order of §12.

## 11. Cost and performance

### 11.1 Per request

| Credential | CPU | Durable Object calls | Notes |
| --- | --- | --- | --- |
| Env key | a SHA-256 and a constant-time compare | 0 | today: a `===` |
| Public token | an HMAC verify (key cached) | 0 | unchanged |
| Declared key | a checksum and a SHA-256 | 0 | |
| Stored key | a checksum and a SHA-256 | 0 when cached; 1 per key per isolate per 60 s | |
| Session or CLI session | a SHA-256 | 0 when cached; 1 per session per isolate per 60 s | about 1 to 5 a minute for an open dashboard tab |
| `authorize` | whatever the app does | the app's | about 6 per 12 s poll per open tab |
| `jwt`, Access | one signature verify (RS256, well under a millisecond) | 0 | one JWKS fetch per isolate per 10 min; Access groups at login, or per identity per 10 min as a gate |
| Internal | none | 0 | |
| CSRF check | header comparisons | 0 | |
| Redacted run read | an allowlist copy | 0 for a Worker task; for an app task, 1 apps-hub call per task per isolate per 60 s (the manifest's `dataRole`) | |
| Redacted WebSocket upgrade | | +1 light call to the run object being subscribed to | admins need none |

On the Workers Free plan, Durable Objects get 100,000 requests a day [12]. An
open dashboard tab's session rechecks come to a few thousand a day, which is
worth knowing there and negligible on the paid plan.

Caches in the isolate are bounded: sessions 1,000, keys 1,000, negative
entries 1,000, JWKS 8 URLs, app `dataRole`s 1,000, each LRU. They live in the
Worker, not in an engine object, so AGENTS.md's `noteGauge` rule doesn't apply
to them. The `auth` and `audit` objects keep nothing in memory beyond a
request.

### 11.2 Per action

| Action | Extra |
| --- | --- |
| An audited action | 1 call to the audit object, 3 rows written |
| A trigger (`initiator`) | bytes on the queue item and the run record; 0 rows |
| A cancel (`canceledBy`) | bytes on the run's status write; 0 rows |
| A completion (`completedBy`) | bytes on the token's and the run's existing writes; 0 rows |
| A login | 1 to 2 `auth` calls; a few rows |

### 11.3 What needs the local compares

AGENTS.md asks for both local compares on performance claims. These phases
make none, but they touch measured paths, so each pull request attaches the
output of `bun run ledger:compare` (Layer 1) and `bun run sim:compare`
(Layer 2), run from `packages/engine`:

| Phase | Touches | Expected |
| --- | --- | --- |
| P1 | the handler's request path; a new object role | no change to rows, requests or calls on any object a run touches |
| P2 | the run and tag objects' broadcast and upgrade code | no change to rows or requests; Layer 2 confirms no memory growth (a view per socket attachment, serialized once per view) |
| P3 | the handler's request path; the `auth` object | no change (the ledger's apps use the env key) |
| P5 | run creation, cancel and token completion | **zero extra rows** in every scenario: the new fields must ride on existing rows. A new row here, more than a tenth of a warm run's writes, fails the design |

P4 and P6 don't touch engine objects. No phase needs a deployed A/B; the
fields in P5 are verified by the ledger's exact row counts.

## 12. Implementation plan

Each phase is one pull request with its tests and docs, and is merged before
the next starts. P1 has to be the largest: anything smaller either leaves the
owner locked out or reworks the dashboard twice.

### P1: principal model, sessions and `runmill login`

`feat(engine,sdk,dashboard,cli): sessions and runmill login, with a principal for every request (#53)`

- **Engine**: the `auth` role (`${env}:auth:hub`) in `naming.ts` and its
  parse; sessions, sign-in links and spent login nonces; the pruning alarm
  through `scaledMs`; the destroy walk wipes it.
- **Handler**: `authenticate()` returns `{ principal?, grant? }`, built from
  the order in §3.3 with the env key, CLI and browser sessions, public tokens
  and open mode. The route table of §5.2, with its roles declared; every
  principal in P1 is admin, so nothing behaves differently yet. The routes
  `/api/auth/methods`, `/me`, `/login`, `/logout` and `{mount}/login`; the
  CSRF and upgrade checks (§7.6); `Cache-Control: no-store`; the
  constant-time key compare; the production lock's message.
- **Dashboard**: the sign-in screen, the migration from stored keys, the link
  exchange, live tails over the cookie, **Sign out**, and an open-mode banner.
- **CLI**: `login` (key, Alchemy state, Cloudflare credentials), `logout`,
  `whoami`, and the credentials file.
- **Integrations**: `runmill/alchemy` provisions and binds the login
  namespace and prints the message; `runmill/cf` gets `login`; `runmill init`
  prints the binding.
- **Docs**: dashboard (sign-in, sessions, the cookie), deploy (sessions, the
  login namespace, the WAF rule), alchemy (locked-out owner), HTTP API (auth
  routes, 401 and 403 bodies), CLI reference, CHANGELOG.
- **Tests**: precedence (each pair of methods, and a Runmill credential that
  is invalid not falling through); route-table coverage (every matched route
  has a requirement); cookie attributes at a custom path, a root mount, and
  `http://localhost`; idle and absolute expiry and the 60 s recheck with a
  fake clock; logout ends the session in other isolates after the window;
  env-key rotation ends its sessions; CSRF (same origin, a foreign origin,
  `null`, `Sec-Fetch-Site` only, neither header, a bearer from a foreign
  origin, open mode from `localhost:3000` and from a foreign site, a
  cross-site upgrade); links (single use, expiry, the fragment); Cloudflare
  login (valid, wrong verifier, expired, replayed nonce, entry not yet
  visible, switched off); the dashboard's migration (unit, and end to end in
  `test-e2e`); the CLI's three proofs against a mock server and a mock
  Cloudflare API, and the credential file's mode and precedence; `env()`
  binds the namespace on deploy only; the destroy walk wipes the `auth`
  object.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P2: roles, redaction and `authorize`

`feat(engine,sdk,dashboard)!: viewer, operator and admin roles, payload redaction, and the authorize hook (#53)`,
with a `BREAKING CHANGE:` footer for `force` (§10.3).

- Enforce the role table; `force` admin-only; the minting rules of §5.3.
- `authorize` and `loginUrl`/`logoutUrl`; `runmill/effect`'s `Authorizer`
  and `authorizer`; the Effect mount passes it through.
- Redaction (§6): projections in `@runmill/engine`; the handler applies them;
  `runHeader()` and per-socket views in the run object; `dataRole` on
  `task`, `schedule`, Effect tasks and app manifests; `redacted` in responses
  and in `runmill/client`.
- The dashboard hides what a role can't do.
- **Tests**: table-driven over every route for each role and each grant;
  projection snapshots per shape, including a field added to the snapshot
  type that must stay hidden (the allowlist test); a redacted socket receives
  no output, log, stream or metadata frame while an admin socket on the same
  run does; `dataRole` for a Worker task, an app task, and a task no longer
  deployed; `authorize` returning null, throwing, and `via: "header"`; the
  Effect layer.
- **Compares**: Layer 1 and Layer 2 (run and tag object code).

### P3: named keys

`feat(engine,sdk,dashboard,cli): named, scoped and rotatable keys, and session management (#53)`

- Stored keys in the `auth` object; declared keys from `RUNMILL_KEYS`; the
  format and checksum; app grants; `envKey: false`; the `/api/keys` and
  `/api/sessions` routes; `runmill keys …`; **Settings → API keys** and
  **Sessions**; Alchemy `env({ keys })`; `runmill/cf` `keys`.
- **Tests**: create, list, rotate with overlap, revoke (effective after the
  cache window); checksum rejection without I/O; no secret at rest; declared
  keys; app grants for registration, identity headers, runner tokens and
  parentage; sessions ending when their key is revoked; `lastUsedAt`
  throttling.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P4: `jwt` and Cloudflare Access

`feat(sdk,dashboard,cli): sign in with Cloudflare Access or any JWT issuer (#53)`

- `jwt` with `jose`; the JWKS cache; the Access preset; the login path and
  `/auth/access/cli`; gate mode; role mapping with `get-identity`; Alchemy
  `env({ access })`; `runmill access setup`; the CLI through `cloudflared`.
- **Tests** against a local JWKS server with RS256, ES256 and Ed25519 keys:
  `alg: none` and HS256 signed with a public key refused; a wrong `aud` or
  `iss`; clock tolerance at both edges; an unknown `kid` refetched once, then
  the cooldown; JWKS down with and without cached keys; claim mapping; the
  Access path's session expiry capped by `exp`; `return` limited to the
  mount; groups from a mocked `get-identity`; service tokens; Alchemy's
  resource graph for `access`.

### P5: the audit trail

`feat(engine,sdk,dashboard): an audit trail of who did what (#53)`

- The `audit` role and its alarm; `initiator`, `canceledBy` and
  `completedBy` in the engine; entries from every route marked "log"; the
  `/api/audit` route; the run page's activity and **Settings → Audit log**;
  the `auth.key-created` and `auth.login` alert events; `audit.ip` and
  `audit.machineTriggers`.
- **Tests**: table-driven, one entry per audited route; `initiator` for each
  way a run starts; machine triggers kept off the log by default; retention
  and the row cap with a fake clock; permissions on `/api/audit`; the destroy
  walk.
- **Compares**: Layer 1 (must show zero extra rows) and Layer 2.

### P6: service bindings

`feat(sdk): service bindings and same-Worker calls as internal principals (#53)`

- `RunmillInternal`; `auth.internal`; `runmill/client`'s `fetch` option.
- **Tests**: props and the role cap; the default export ignoring a header
  that claims to be internal; a `ctx.exports` loopback call; the typed client
  over a binding; the audit actor `internal:<caller>`.

## 13. Alternatives considered

Beyond those rejected in place above:

- **Fixed roles versus permission sets.** Three roles plus `dataRole` cover
  the issue's cases. A permission matrix would need its own UI and storage, and
  `authorize` can already decide the role in code.
- **Runmill as an OIDC client** (redirects, client secrets, refresh tokens).
  `jwt` verifies tokens that a provider, a proxy or the host app obtained;
  Access provides the hosted login; `authorize` covers the rest. Adding a
  relying-party flow later would be one more method producing a session,
  without changing the model.
- **One audit log for everything**, including machine triggers: it would put a
  write on the hottest path, more than a tenth more rows on a warm run, and
  fill one object at trigger rates. **Analytics Engine** for the log: sampled,
  and not queryable per run. **Workers Logs**: limited retention, and the
  dashboard can't query it.
- **Containing apps** with a protocol secret per app (the engine derives one
  per app name and signs that app's passes with it; tokens minted by an app
  carry its name). This is the real fix for B6, and it changes the app
  protocol, so it follows #53 rather than riding in it. Binding child-trigger
  parentage to the pass ticket belongs with it.
- **Browser-approved CLI login** (a device code approved in the dashboard),
  for teams whose people sign in only through `authorize`. Until then they use
  a named key. It is a separate flow with its own phishing considerations.
- **"Sudo mode"** (a recent login required before creating keys from the
  dashboard). It wouldn't stop the persistence it targets: an admin script can
  also create a schedule or register an app. Origin separation does, and the
  docs recommend it.

### How comparable tools do it

- **Temporal** splits the decision in two plugins: a `ClaimMapper` that turns
  a JWT into roles (by default from a `permissions` claim of
  `<namespace>:<role>` entries) and an `Authorizer` that allows or denies each
  call. Its Web UI signs in through the identity provider's OAuth settings,
  and the server's keys come from JWKS refreshed on an interval [22].
  Runmill's `jwt` role mapping and `authorize` hook play the same two parts,
  and its roles are per environment as Temporal's are per namespace.
- **Trigger.dev** signs its CLI in with a browser approval that mints a
  personal access token per login, lets an unused login lapse after 7 days,
  and asks CI to use an environment API key instead [23]. `runmill login`'s
  CLI session follows the same lifetime, and keys play the CI part.
- **Inngest**, self-hosted, protects only the SDK-facing endpoints with its
  signing and event keys; the dashboard and its API are open unless a proxy
  adds a login [25]. That is the state #53 starts from.

## 14. For review

Decisions above that the maintainer may want to change, each with its reason in
place:

1. Explicit credentials before ambient ones, which reverses the issue's order
   between a session cookie and a key (§3.3).
2. Methods the browser presents on every request don't create a Runmill
   session (§7.1).
3. Browser sessions last 1 hour idle and 24 hours absolute, and **Remember on
   this device** goes away (§7.4).
4. Bulk cancel and replay are operator actions, not admin (§5.1).
5. Identifiers (tags, keys, `externalId`) stay visible to viewers (§6.5).
6. The Alchemy default gains a KV namespace, rather than becoming Access
   (§9.1).
7. Names: `dataRole`, `RunmillInternal`, the `rmk_`/`rmc_`/`rms_`/`rml_`
   prefixes, `RUNMILL_LOGIN`.

## References

1. Cloudflare Access, *Validate JWTs*.
   https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
2. Cloudflare Access, *Application token* (claims, `custom`, `get-identity`).
   https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
3. Cloudflare Workers, *Cloudflare Access* (Worker-level policies, `ctx.access` and its limits).
   https://developers.cloudflare.com/workers/configuration/cloudflare-access/
4. Cloudflare changelog, *You can now enable Access on a Worker or all Workers at once*, 2026-08-14.
   https://developers.cloudflare.com/changelog/post/2026-08-14-workers-access/
5. Cloudflare blog, *Secure all your internal vibe-coded applications — in one click*, 2026-08-14.
   https://blog.cloudflare.com/workers-protected-by-access/
6. Cloudflare Workers, *Service bindings* (configuration: the target "must be on your Cloudflare account").
   https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/
7. Cloudflare Workers, *Service bindings: RPC (WorkerEntrypoint)*, named entrypoints per role.
   https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/
8. IETF, RFC 9111, *HTTP Caching*, §3.5 (storing responses to authenticated requests).
   https://www.rfc-editor.org/rfc/rfc9111#section-3.5
9. Cloudflare Workers, *Context* (`ctx.props`, `ctx.exports`, `waitUntil`).
   https://developers.cloudflare.com/workers/runtime-apis/context/
10. Cloudflare Workers, *How Workers works* (isolates, global state).
    https://developers.cloudflare.com/workers/reference/how-workers-works/
11. Cloudflare Workers, *Cache API*.
    https://developers.cloudflare.com/workers/runtime-apis/cache/
12. Cloudflare, *Durable Objects pricing*; *How KV works* (consistency, negative lookups).
    https://developers.cloudflare.com/durable-objects/platform/pricing/ ;
    https://developers.cloudflare.com/kv/concepts/how-kv-works/
13. Cloudflare D1, *Pricing* (indexes add written rows).
    https://developers.cloudflare.com/d1/platform/pricing/
14. Cloudflare Workers, *Web Crypto* (supported algorithms, `timingSafeEqual`).
    https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
15. IETF, *Cookies: HTTP State Management Mechanism*, draft-ietf-httpbis-rfc6265bis-22: §4.1.2.4 (Path is no security boundary), §4.1.2.7 and §5.7 (SameSite), §4.1.3 (prefixes), §5.1.4 (path matching).
    https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis
16. IETF, RFC 6265, *HTTP State Management Mechanism*, §4.1.2.4 ("the Path attribute cannot be relied upon for security").
    https://www.rfc-editor.org/rfc/rfc6265#section-4.1.2.4
17. MDN, *Set-Cookie*, cookie prefixes including `__Http-` and `__Host-Http-`, and the warning that browsers without prefix support accept prefixed cookies unchecked.
    https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie
18. OWASP, *Cross-Site Request Forgery Prevention Cheat Sheet* (Fetch Metadata, Origin verification, SameSite, login CSRF).
    https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
19. OWASP, *Session Management Cheat Sheet* (entropy, timeouts, cookie attributes, server-side invalidation).
    https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
20. WHATWG, *Fetch*, "append a request `Origin` header".
    https://fetch.spec.whatwg.org/#append-a-request-origin-header
21. `jose`, `RemoteJWKSetOptions` (cache age, cooldown, timeout).
    https://github.com/panva/jose/blob/main/docs/jwks/remote/interfaces/RemoteJWKSetOptions.md
22. Temporal, *Self-hosted security* (ClaimMapper, Authorizer, `permissions` claim, JWKS refresh).
    https://docs.temporal.io/self-hosted-guide/security
23. Trigger.dev, *CLI login command*, and v4.8.3 release notes.
    https://trigger.dev/docs/cli-login-commands ; https://trigger.dev/changelog/v4-8-3
24. GitHub, *Behind GitHub's new authentication token formats*, 2021-04-05.
    https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/
25. Inngest, *Self-hosting* (the dashboard has no login of its own).
    https://www.inngest.com/docs/self-hosting
26. Cloudflare, *API token templates* ("Edit Cloudflare Workers" includes Workers KV Storage write).
    https://developers.cloudflare.com/fundamentals/api/reference/template/
