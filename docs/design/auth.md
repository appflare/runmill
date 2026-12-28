# Authentication and authorization for the dashboard, HTTP API and CLI

Design for [#53](https://github.com/appflare/runmill/issues/53). Status:
proposed, revised after two review rounds (§15). Nothing here is implemented
yet.

It covers every route the handler serves, the dashboard, the CLI, the deploy
integrations (`runmill/alchemy`, `runmill/cf`) and the storage they need. Each
phase in §12 is a pull request of its own; the order of the phases is a
sequencing choice, not a scope cut. Claims about Cloudflare, browsers and
standards cite the sources listed at the end.

- §1 describes what exists today, and the hardening that lands before this
  design (§1.8).
- §2 is the threat model.
- §3 to §11 are the design: the principal model, each method, roles per
  route, redaction, sessions and CSRF, the audit trail, deploy integrations,
  compatibility, and cost.
- §12 is the implementation plan, §13 the alternatives rejected, §14 the few
  points left for review, and §15 how the review rounds were answered.

## Decisions at a glance

| Topic | Decision | § |
| --- | --- | --- |
| Principal | `{ id, name?, role, source }`. Public tokens stay *grants* (a capability for one resource), not principals. | 3.1 |
| Order | Internal entrypoint, then open mode (configuration and a loopback host), then an explicit credential (`Authorization: Bearer`, then `?token=`), then ambient ones (session cookie, `authorize`, `jwt`, Access). A `Bearer` decides the request alone: one that no method accepts is a 401, never a cookie's or Access's. | 3.3 |
| Roles | `viewer` < `operator` < `admin`, declared per route in one table. Bulk actions over a filter are admin. | 5 |
| Redaction | An allowlist applied by the handler for HTTP and by the run object for WebSockets, over every route's response, writes included. Per task, `dataRole` names the lowest role that sees run data (default `operator`). Each run is stamped with it (a replay keeps its source's stamp when that is stricter), and minting a token for a run needs it. | 6 |
| Sessions | An opaque id in `__Host-runmill-session-<mountHash>` (`Path=/`), stored hashed in a new per-environment `auth` object and cached in the isolate for at most 60 s; while the object can't be reached, lookups answer 503. Browser sessions last 24 h (8 h from a Cloudflare login), with no idle timeout. Live sockets re-authenticate within 15 minutes. Only key logins, `runmill login` and the Access login path create a session. | 7 |
| CSRF | `SameSite=Strict`, plus an `Origin` / `Sec-Fetch-Site` check on every mutating request and WebSocket upgrade that relies on an ambient credential. Missing headers fail closed, except in open mode. | 7.6 |
| Keys | `rmk_` + 30 random base62 + a 6-character CRC32 checksum, stored as SHA-256 in the `auth` object. P1c ships admin keys, enough to close the bootstrap; P3 adds lower roles, app grants and expiry. Rotation by creating a key and expiring the old one; revocation takes effect everywhere within 60 s. An app grant isolates one app from another. `RUNMILL_API_KEY` stays an unnamed admin key. | 4.5, 5.4 |
| `runmill login` | Proof by an existing key (P1b), or by Cloudflare credentials (P1c): the CLI finds the Worker and its `RUNMILL_LOGIN_KV` namespace through the Cloudflare API and writes `login:<sha256(verifier)>` naming the mount; the Worker reads it once and spends the hash. Cloudflare login is bootstrap-only, and closes for good at the first admin key, which ships with it. Either proof yields a single-use link in the URL fragment (2 min) and a CLI session. | 4.6 |
| Access | Access protects only `{mount}/auth/access`, where a verified assertion creates a Runmill session; roles map from emails. The CLI route refuses anything a browser sends. Gate mode, service tokens and groups come later. Worker-level Access (`ctx.access`) is not used. | 4.3 |
| `jwt` | `jose` and its remote key set, asymmetric algorithms only, keys only from an `https` `jwksUrl`, 60 s clock tolerance, claims mapped to roles. | 4.2 |
| Internal | A named entrypoint, `RunmillInternal`, reached only through service bindings. Off unless `createRunmill` sets `auth.internal.role`, which caps what a binding's props may claim. | 4.4 |
| Audit | Human-scale actions go to a per-environment `audit` object (90 days, never evicted for space). Who started and who canceled a run ride on writes the run already makes. | 8 |
| Alchemy default | The generated key stays. Because nobody can read it, a dedicated `RUNMILL_LOGIN_KV` namespace and a deploy-time message naming `runmill login` come with it; an owner who passes their own `apiKey` gets neither. Access is one option away. | 9 |
| Compatibility | With no `auth`, behavior stays as today. The dashboard moves its stored key into a session by itself. Gaps in today's code that don't need this design are closed first, by a hardening pull request. | 1.8, 10 |
| Phases | P1a `authenticate()` and the route table; P1b sessions, CSRF and `runmill login` with a key; P1c the Cloudflare proof and admin keys (fixes the locked-out owner); P2 roles, redaction and `authorize`; P3 scoped keys and app isolation; P4 `jwt` and Access; P5 audit; P6 service bindings. | 12 |

## 1. What exists today

This section describes `main` as of this revision. A hardening pull request
(#57) lands before P1a and changes a few of the details below; §1.8 lists what
it changes, and the rest of the design takes those changes as given.

### 1.1 The handler's credential check

`createRunmillHandler` (`packages/runmill/src/handler.ts`) authenticates a
request in a few lines near the top of `route` (`handler.ts:410-429`):

- `RUNMILL_API_KEY`, sent as `Authorization: Bearer <key>`, makes the caller
  admin: `isAdmin = openMode || (apiKey !== undefined && bearer === apiKey)`.
- Any other bearer, or a `?token=` query parameter when there is no bearer,
  is tried as a public token (§1.2). `allow(scope)` is true for an admin, or
  for a token whose `scope` and `env` claims match exactly.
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
  open WebSockets, and an app uses it for a run handle's `token()`.
- An admin request that carries app identity headers makes the engine fetch
  and register a manifest from the URL in the header (`noticeApp`, `:516`).
- Trigger parentage (`parentRunId`, `rootRunId`, `childKey`) is honored for
  admins only (`:572`). `force` starts a task that its `enabled` predicate
  disables in this environment (`:594`).
- Every response but a `101` gets `SECURITY_HEADERS` (§1.5).

### 1.2 Public tokens and signed completion URLs

`public-tokens.ts` mints HS256 JWTs with a fixed header and the claims
`{ scope, env, iat, exp }`. The scopes are `run:<id>`, `tag:<tag>`,
`trigger:<taskId>`, `waitpoint:<id>` and `runner:<app>`. They are signed with
`RUNMILL_SIGNING_KEY`, or with `RUNMILL_API_KEY` when that is unset
(`signingSecret`, `:68`), and last 15 minutes unless told otherwise. A trigger
made with a `trigger:` token returns a `run:` token with the same expiry, so a
browser can follow the run it started. An admin's trigger returns one lasting
whatever `publicTokenExpiresIn` asks, with no limit (`handler.ts:593`,
`task.ts:699-737`).

`wait.createToken` (`ambient.ts:171-221`) mints a `waitpoint:` token (24 hours
or the wait's timeout by default) and returns a completion URL,
`…/api/waitpoints/<id>/complete?token=<jwt>`, made absolute by
`RUNMILL_PUBLIC_URL`. The URL is the credential: a webhook posts to it. In an
app, the token is signed with the app's own `RUNMILL_SIGNING_KEY` or
`RUNMILL_API_KEY`, which therefore has to equal the engine's.

`runmill/react` passes a `run:` or `tag:` token as `?token=` on a WebSocket,
and `useTaskTrigger` posts with a `trigger:` token. Its subscriptions don't
reconnect: a socket that closes ends the subscription.

### 1.3 Apps, runners and pass tickets

- An app reaches the API with `RUNMILL_URL` and `RUNMILL_API_KEY`
  (`app.ts`). It registers its manifest (`PUT /api/apps`), triggers (with
  parentage, from a pass), completes waitpoints and reads runs.
- The engine calls the app's route once per pass. The body is signed
  `t=<ms>,v1=<hmac>` with `protocolSecret`: `RUNMILL_SIGNING_KEY`, else
  `RUNMILL_API_KEY`, else a fixed string for open mode (`protocol.ts:250-300`,
  §1.8). The app verifies it with the same secret (`serve/index.ts:194`),
  within five minutes.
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

Registration and the runner pool take the caller's word for which app it is:
the `app` a manifest names, and the `app` in a runner's `register` message.
That is sound while one key covers every app, since whoever holds it may act
as any of them. App-scoped keys make it a boundary, which §5.4 enforces.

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
nonce per response. The hardening pull request adds
`Cache-Control: no-store` to API responses (§1.8, §7.7).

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

### 1.8 Hardening that lands first

A separate pull request (#57) hardens today's code before P1a. Its changes
need nothing this design adds, so none of them waits for a phase. The design
takes them as given:

- `force` on a trigger is honored for the env key only, not for a `trigger:`
  token.
- `/api` responses carry `Cache-Control: no-store`.
- The env key is compared in constant time.
- A keyless development server answers only a loopback `Host`, and refuses
  writes and WebSocket upgrades from other websites.
- A trigger made with a `trigger:` token that deduplicates to an earlier run
  returns no `run:` token for that run.
- The fixed signing fallback is used in open mode only; elsewhere a missing
  secret is a configuration error.
- A deployment that is not production can't destroy the production
  environment.

## 2. Threat model

### 2.1 Assets

| | Asset | Why it matters |
| --- | --- | --- |
| A1 | Run data: payloads, outputs, step results, error messages and stacks, logs, metadata, stream chunks, trace results | Often personal data: IDs, passports, health records. |
| A2 | Control of runs: trigger with any payload, cancel, replay, bulk actions, completing waitpoints, pausing queues | Replay repeats side effects; completing a waitpoint can approve something. |
| A3 | Schedule definitions | They persist and fire with stored payloads. |
| A4 | The app registry and the runner pool | A registered app URL, or a connected runner, receives every pass of its tasks, payload included, and its answers become step results. Registering a URL is the most powerful write in the API. |
| A5 | Credentials: the env key, the signing key, named keys, sessions, sign-in links, Cloudflare-login verifiers, CLI credentials, public tokens | Each one is a way into A1 to A4. |
| A6 | Environments | Destroying one wipes its state. |
| A7 | The audit trail | Its value depends on nobody being able to rewrite it. |

### 2.2 Actors

- **Staff**: admins, on-call operators, support staff who only look.
- **CI**: preflight checks, triggers, deploy gates.
- **Other Workers** in the same account, through service bindings.
- **Apps and runners**, on other infrastructure, holding the protocol secret.
- **Holders of narrower Cloudflare credentials**: API tokens made for one
  purpose (KV for another project, DNS, a CI pipeline's deploys). They are not
  account owners, and a token that can't deploy this Worker is not trusted
  with it (B5).
- **The public**: end users holding public tokens, webhook senders holding
  completion URLs.
- **Attackers**: anyone on the internet; a page a staff member visits (CSRF,
  cross-site WebSocket hijacking); a look-alike URL handed to an operator;
  script injected into the host app's origin (XSS); whoever finds a leaked
  key; a compromised app.

### 2.3 Trust boundaries

| | Boundary | What crosses it, and on what terms |
| --- | --- | --- |
| B1 | Internet to handler | Everything. Nothing is trusted until a method below vouches for it. |
| B2 | The host app's origin | The dashboard shares an origin with the app that mounts it, so the browser treats the app's scripts as the dashboard's. |
| B3 | Cloudflare Access | Access signs assertions. Runmill verifies them and never trusts a header because it is present. |
| B4 | Service bindings and `ctx.exports` | Same account only. Cloudflare lets only someone allowed to deploy the target set `ctx.props` [9], and Workers deploy permission is account-wide [27], so in practice anyone who can deploy a Worker in the account can bind with any props. The target caps the role (§4.4). |
| B5 | Deploy rights on the Worker | Whoever can deploy this Worker controls its code. That is the root of trust. Other permissions in the same account (KV write, DNS) are not: a credential that has only those is treated as a credential, not as control of the Worker (§4.6). |
| B6 | Apps | Other infrastructure holding the protocol secret (§1.3). An app key with an app grant is a boundary between apps for the API (§5.4), not for the protocol. |
| B7 | Browser storage | Readable by any script on the origin. |

### 2.4 Threats and where they are handled

| | Threat | Handling | § |
| --- | --- | --- | --- |
| T1 | XSS on the host origin reads the dashboard's key | No credential in JS-readable storage; sessions are `HttpOnly`. The residual risk is in T23. | 7 |
| T2 | CSRF against a cookie or other ambient credential | `SameSite=Strict`, plus an origin check that fails closed | 7.6 |
| T3 | Cross-site WebSocket hijacking reads live run data | Origin check on upgrades that rely on an ambient credential | 7.6 |
| T4 | A key leaks (CI log, client bundle) | Named keys with the least role, revocable one at a time, optional expiry, last-used time, a scannable prefix and checksum | 4.5 |
| T5 | A forged identity header (`Cf-Access-Jwt-Assertion` sent straight to `workers.dev`, a made-up "internal" header) | Signature, `iss` and `aud` checked on every assertion; "internal" decided by entrypoint, never by a header; headers the objects trust are set by the handler, never passed through | 4.3, 4.4, 6.4 |
| T6 | JWT algorithm confusion, `alg: none`, wrong key type, keys named by the token | Asymmetric allowlist; key type must match `alg`; keys only from the configured `jwksUrl`; `jose` | 4.2 |
| T7 | JWKS unreachable, or keys rotated | Refetch on an unknown `kid` with a cooldown; with no usable keys, 503, never a fall-through to another method | 4.2, 3.3 |
| T8 | A viewer reads personal data | Server-side allowlist on every route's response, writes included, and every live frame; `dataRole` per task, stamped on each run and kept by its replays; a missing view fails closed | 6 |
| T9 | Privilege escalation by minting credentials | Public tokens, from `POST /api/tokens` or a trigger's response, need an explicit credential and `operator`, and `run:` and `trigger:` need the effective `dataRole`; tokens minted below admin last at most 24 h; runner tokens need the app's grant; sign-in links and CLI sessions need an explicit credential or a proof; the Access CLI route refuses anything a browser sends | 5.3, 4.3, 4.6 |
| T10 | App registry hijack (redirects passes, exfiltrates payloads) | `admin`, or a key granted that app; the fetched manifest must name the same app; `https` (or the app's own `connect:`) and fetch limits on app URLs | 5.4 |
| T11 | Forcing a task its `enabled` predicate disables | Closed by the hardening pull request; `force` stays admin-only | 1.8, 5.2 |
| T12 | A sign-in link or CLI token intercepted | Link token in the URL fragment, single use, 2 minutes; the CLI opens links only on the mount's origin; `no-referrer` | 4.6 |
| T13 | Session fixation, or a sibling subdomain tossing a cookie | A `__Host-` cookie per mount: no `Domain`, so a sibling can't set it, and `Path=/`, so no longer-path copy is sent first; two values under the name are refused without a lookup; a new value at every login, and an unknown value is never adopted | 7.3 |
| T14 | Anyone holding a token with Workers KV write in the account signs in through `runmill login` | KV write is account-wide [27], so this is a credential, not account control (B5). Cloudflare login exists only where Runmill generated the key, is bootstrap-only, and closes for good at the first admin key, which ships in the same release; a dedicated namespace; shorter sessions; closing ends every Cloudflare session | 4.6 |
| T15 | Guessing, or cost amplification on login and lookup routes | Secrets of at least 178 bits; unknown values cached as unknown; no KV read once bootstrap is closed; a suggested WAF rule | 7.9 |
| T16 | A shared cache stores an authenticated response | Closed by the hardening pull request: `Cache-Control: no-store` on `/api` | 1.8, 7.7 |
| T17 | A website attacks a local development server in open mode | Closed by the hardening pull request: a loopback `Host` and a cross-site refusal | 1.8, 3.4 |
| T18 | Rewriting or losing the audit trail | Append-only; no delete route; pruned by age only, never evicted for space; the entry for an environment's destruction survives it | 8 |
| T19 | A CLI credential file is stolen | Mode `0600`, expiry, server-side revocation, `runmill logout --all`, admin revocation of any session | 4.6, 7.5 |
| T20 | Untrusted code in the same account binds to the internal entrypoint | Off unless the target sets `auth.internal`, whose role caps any binding; not exporting the entrypoint | 4.4 |
| T21 | Privileges outlive a role change or revocation | Every 60 s, a session re-derives its principal from current state, and answers 503 rather than reuse an older answer; a live socket re-authenticates within 15 minutes; a runner's socket closes when its grant expires | 7.2, 6.4, 5.4 |
| T22 | Open redirect through the Access login path's `return` | Parsed with `new URL` and limited to the mount | 4.3 |
| T23 | XSS on the host origin acts as the signed-in user while their tab is open | Not preventable from inside the origin. Mint routes are closed to ambient principals (T9), the Access CLI route refuses browser requests, and the docs recommend a dashboard origin of its own where this matters. | 7.3 |
| T24 | A look-alike URL relays an operator's login proof to the real mount, or collects the key the CLI finds in its environment | The CLI finds the Worker from the URL through the Cloudflare API, and the namespace from its bindings; the KV entry names the mount, and the Worker refuses an entry for another; the CLI sends a key from the environment or the dev files only to the URL configured beside it | 4.6, 10.2 |
| T25 | An `Authorization` header that no method accepts is answered by a cookie or an Access identity instead | A `Bearer` decides the request alone: 401 when nothing accepts it, and for an empty, repeated or scheme-less value; `authorize` may accept it only by saying it read the header | 3.3 |
| T26 | One app's credential acts for another app (registers it, takes its passes, reconfigures its queues) | Runner sockets bound to the authorized app and keyed by it; manifests checked against the principal's grants; queues and schedules owned; parentage checked against the parent run's app | 5.4 |

### 2.5 Out of scope

- A compromised Worker (its code or dependencies), or someone who can deploy
  it. They own everything this design protects.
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
   * "key:<key id>", "cloudflare", "access:<sub>", "authorize:<id>",
   * "jwt:<iss>#<sub>", "internal:<caller>", "open".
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
`runmill/react` needs). Making them a fourth role would blur both. Because a
token reads its run whole, minting one needs the role that may see the run's
data (§5.3).

A principal is **ambient** when it came from a credential the browser attaches
by itself: the Runmill session cookie, a host-app cookie read by `authorize`,
a `jwt` read from a cookie or from a header its config marks `ambient` (one a
proxy fills because of a cookie, §4.2), a Cloudflare Access user identity, or
open mode. The CSRF and cross-site
WebSocket checks apply to ambient principals only (§7.6). The handler computes
this; it is not stored.

### 3.2 How each method yields one

| Method | Presented as | Principal | Ambient | Phase |
| --- | --- | --- | --- | --- |
| Internal (§4.4) | A request through the `RunmillInternal` entrypoint | `internal:<props.caller>`, `props.role` capped by `auth.internal.role` | No | P6 |
| Env key | `Authorization: Bearer <RUNMILL_API_KEY>` | `env-key`, `admin`, apps `*` | No | P1a |
| Named key (§4.5) | `Authorization: Bearer rmk_…` | `key:<id>`, the key's role and apps | No | P1c (admin keys), P3 |
| CLI session (§4.6) | `Authorization: Bearer rmc_…` | The principal the login produced | No | P1b |
| Public token | `Authorization: Bearer <jwt>` or `?token=` | None: a grant | No | today |
| Session cookie (§7) | `__Host-runmill-session-<mountHash>` | The principal stored with the session, re-derived every 60 s | Yes | P1b |
| `authorize` (§4.1) | Whatever the host app reads | `authorize:<id>`, the returned role | Yes, unless it returns `via: "header"` | P2 |
| `jwt` (§4.2) | Bearer, a configured header, or a cookie | `jwt:<iss>#<sub>`, mapped role | From a cookie, or a header marked `ambient` | P4 |
| Access (§4.3) | `Cf-Access-Jwt-Assertion`, on the login paths only | `access:<sub>`, through a session | Yes | P4 |
| Open mode (§3.4) | Nothing, on a loopback host | `open`, `admin` | Yes | today |

### 3.3 Order

1. **Internal.** The request came through `RunmillInternal`. This is decided
   by which entrypoint ran, never by anything in the request (§4.4).
2. **Open mode**, when it applies (§3.4). It is decided by configuration and
   the request's host alone, and, as today, nothing the request presents is
   checked.
3. **`Authorization: Bearer <value>`** (the scheme in any case). The value
   alone decides the request, and must be one token: an empty value, or a
   second `Authorization` header (which `Headers` joins to the first with a
   comma), is a 401. So is a bare token with no scheme
   (`Authorization: rmk_…`): it is a credential missing its scheme, not one
   of the schemes a browser sends by itself. Otherwise:
   1. `rmk_…`: a named key. Unknown, revoked or expired: 401.
   2. `rmc_…`: a CLI session. Unknown, revoked or expired: 401.
   3. `rms_…` or `rml_…`: 401. A browser session is accepted only as its
      cookie, and a sign-in link only in the body of `POST /api/auth/login`.
   4. A Runmill public token: exactly three dot-separated parts, Runmill's
      fixed HS256 header, and claims of Runmill's shape (a `scope` with a
      known prefix, and an `env`). It becomes a grant. Bad signature,
      expired, or another environment: 401. An app's own HS256 token, which
      lacks those claims, is not taken for one.
   5. Equal to `RUNMILL_API_KEY`, compared in constant time, unless
      `auth.envKey` is `false`: the env key.
   6. A JWT whose unverified `iss` is the issuer of a `jwt` method that reads
      `Authorization`: verified (§4.2). Invalid: 401. No usable keys to
      verify it with: 503.
   7. Anything else goes to `authorize`, when it is configured, and counts
      only if `authorize` answers with `via: "header"`, which says the app
      read this header. Otherwise: 401.

   Cookies, `?token=` and Access assertions are not consulted for a request
   that carries a `Bearer`.
4. **`?token=`**, with no `Bearer`: a grant only, as today (WebSockets,
   completion URLs). Invalid: 401.
5. **Ambient**, the first that yields: the Runmill session cookie, then
   `authorize`, then `jwt` from a cookie or proxy header, then the Access
   assertion, on the Access login paths only (§4.3). A method that recognizes its
   credential but can't check it (its keys can't be fetched, say) answers 503
   and ends resolution: an outage never hands the request to the next method.
   A session cookie that doesn't resolve (unknown, expired, revoked) is
   ignored, and the response clears it.
6. **Nothing**: 401, or the production lock's 403 when no method is
   configured at all (§3.5).

**Why a `Bearer` decides alone.** A `Bearer` is never added by a browser on
its own; whoever sends one means it. If one that no method accepts fell
through, a rotated env key in a script, a key after `envKey: false`, a pasted
session value or an identity provider's outage would succeed as whichever
person is signed in to the dashboard in that browser, or whatever identity
Access adds, instead of failing. A revoked key has to fail loudly. Other
schemes are different: a browser sends `Authorization: Basic` by itself to a
site behind HTTP authentication, on every request, so `Basic`, `Digest` and
the rest are left to proxies and to `authorize`, and don't stop the ambient
methods.

**Explicit before ambient.** The issue proposes "service binding → session
cookie → `authorize` → `jwt` / Access → key", with `RUNMILL_OPEN=loopback`
"as it is". This design keeps that order among the ambient methods, keeps
open mode as it is, and moves explicit credentials ahead of the ambient ones:

- **An explicit credential is a deliberate statement; a cookie rides along.**
  A script that presents a viewer key from a staff member's browser must act
  as that key, not as whoever is signed in to the dashboard in that browser.
- **CSRF stays simple.** A request that carries an explicit credential is
  never judged by its cookies, so the origin check applies only to requests
  that depend on cookies (§7.6).
- **Cost.** Keys and tokens are recognized by their format, without calling
  the host app's `authorize`.

Among the ambient methods, the session comes first because it is the cheapest
(§7.2) and exists only when someone signed in through Runmill. Then comes the
host app's opinion, then tokens from an identity provider and Access. They
rarely coexist, and when they do they normally describe the same person.

The pass routes and the executor socket are outside this order: their ticket
is checked by the run object, and the handler doesn't call `authenticate()`
for them (§7.9).

### 3.4 Open mode and `RUNMILL_OPEN=loopback`

The rule stays; it now yields a principal. Open mode applies when nothing that
produces a principal for an HTTP request is configured (no `RUNMILL_API_KEY`,
no `authorize`, `jwt` or Access settings, no `RUNMILL_LOGIN_KV` binding),
the environment is not production, and, from the hardening pull request
(§1.8), the request's `Host` is loopback. On any other host open mode doesn't
apply: the request goes on through the order and, with nothing else
configured, ends in the 403 that says to add a key. Open mode yields
`{ id: "open", name: "open mode", role: "admin", source: "open" }`, the audit
trail shows "open mode", and credentials the request carries are not checked,
as today: a production key left in a `.env` file still reaches a local dev
server.

Open mode is ambient: any page the developer has open can reach a local dev
server. The hardening pull request makes it refuse writes and WebSocket
upgrades whose `Origin` is neither the server's own origin nor a loopback
origin, and the loopback `Host` closes DNS rebinding, where a page's own name
is pointed at `127.0.0.1` to look same-origin. A frontend on `localhost:3000`
talking to an engine on `localhost:8787` keeps working. This design keeps both
checks as part of §7.6.

Open mode still mints public tokens, on `POST /api/tokens` and in a trigger's
response, though it is ambient. Its two checks above already keep other sites
out, and a local frontend that follows its runs with `runmill/react` needs the
token. Refusing it would break that flow for no protection the loopback rule
doesn't already give. (Decided in P2; §5.3's refusal of ambient principals
covers the session cookie and `authorize` answers read from a cookie.)

Named keys and sessions in storage don't switch open mode off. Checking for
them would cost a storage read on every request a local dev server serves.
Configuring a method in code does: a project that sets `authorize` signs in
to its own app locally too, which is what it asked for. That includes an
Effect app that provides an `Authorizer` (§4.1).

### 3.5 The production lock and the signing secret

Production stays locked, with the same 403, while no method is configured.
Configured means any of: `RUNMILL_API_KEY`, `RUNMILL_SIGNING_KEY` (scoped
tokens only, as today), `authorize`, `jwt`, Access settings, or a
`RUNMILL_LOGIN_KV` binding. Keys and sessions in storage can only exist once
one of these has let someone in. `auth.internal` is not on the list: it
authenticates calls through `RunmillInternal`, which the lock doesn't cover
(§4.4), and HTTP callers of a deployment that has only it still get the 403
that says what to set. The message gains the Access option (P4). A
`RUNMILL_LOGIN_KV` binding lifts the lock with no signing secret, as any
method does: Cloudflare login needs none (§4.6), and what does fails as below.

**The signing secret** signs public tokens, completion URLs and the app
protocol. It is `RUNMILL_SIGNING_KEY`, else `RUNMILL_API_KEY` unless
`auth.envKey` is `false`, else, in open mode only, the fixed fallback (§1.8).
Otherwise there is none, and:

- minting a public token, `wait.createToken`, signing a pass and verifying an
  app's signature fail with a configuration error that names
  `RUNMILL_SIGNING_KEY`, while every method that signs people in keeps
  working, and a trigger still starts its run, with no `token` (§5.3).
  So a production deployment that signs people in with Access, `authorize`
  or named keys, and has no `RUNMILL_API_KEY`, sets `RUNMILL_SIGNING_KEY`
  before it uses apps or public tokens. The settings page and
  `/api/auth/methods` say when it is missing;
- `auth.envKey: false` requires `RUNMILL_SIGNING_KEY`, different from
  `RUNMILL_API_KEY`. Otherwise the env key, no longer a credential, would
  still mint any public token and sign passes. Without it, the handler
  answers `/api` with a configuration error (500), as the production lock
  does.

### 3.6 The mount's public URL

Several checks need the URL that a browser or the CLI uses for the mount: the
origin check (§7.6), the session cookie's name (§7.3), the audience of a
Cloudflare login (§4.6), and the Access login path's redirects (§4.3). It is
`RUNMILL_PUBLIC_URL` followed by `basePath`, as completion URLs already build
it (§1.2), when `RUNMILL_PUBLIC_URL` is set, and otherwise the request's own
origin and `basePath`. Two such URLs are compared as origin and path, with
the scheme and host in lower case, no default port, and no trailing slash.

A mount behind a proxy that rewrites the host (a Next.js app that rewrites
`/admin/runmill/*` to the engine Worker) sets `RUNMILL_PUBLIC_URL` to the
origin the browser sees; the docs say so. The checks accept the request's own
origin as well, so the same Worker also works when reached directly.
`auth.allowedOrigins` adds origins the origin check accepts, for a mount
reached under further hostnames.

### 3.7 Configuration

`auth` is accepted by `createRunmill`, which is where most Workers configure
Runmill, by `createRunmillHandler` for settings of one mount (its fields win),
and by `runmill/alchemy`'s `engine()`. `auth.internal` is accepted by
`createRunmill` only, because `RunmillInternal` runs outside any handler
(§4.4). `auth` holds no secrets. The deploy integrations set the variables in
the last block, which the handler reads per request.

```ts
interface AuthConfig {
  authorize?: (request: Request, env: Env) => AuthorizeResult | null | Promise<AuthorizeResult | null>; // §4.1, P2
  loginUrl?: string;  // where the dashboard sends someone to sign in to the host app
  logoutUrl?: string;
  jwt?: JwtConfig | JwtConfig[];                       // §4.2, P4
  cloudflareAccess?: AccessConfig | false;             // §4.3, P4
  internal?: { role: Role } | false;                   // §4.4, P6; createRunmill only; unset: RunmillInternal refuses every call
  envKey?: boolean;                                    // §4.5, P3; false: RUNMILL_API_KEY neither authenticates nor signs
  sessions?: { absolute?: Duration; cliIdle?: Duration; cliAbsolute?: Duration }; // §7.4
  dataRole?: Role;                                     // §6.3, P2; default "operator"
  allowedOrigins?: string[];                           // §3.6, §7.6
  audit?: { retention?: Duration; ip?: boolean } | false; // §8, P5
}

// Variables the deploy integrations set:
// RUNMILL_LOGIN_KV             KV namespace binding, dedicated to `runmill login`; bound where Runmill generated the key (§4.6)
// RUNMILL_PUBLIC_URL           (existing) the mount's public origin (§3.6)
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

- Called when no explicit credential and no Runmill session resolved, and
  for a `Bearer` that no Runmill method recognizes (§3.3, step 3.7). It gets a
  copy of the request with the same method, URL and headers and no body, so
  the route can still read its body.
- For a request that carries a `Bearer`, its answer counts only with
  `via: "header"`. An app that authenticates its own API tokens says so; an
  app that answered from a cookie beside an unknown bearer would be the
  fall-through §3.3 rules out, and gets a 401.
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

Open mode is decided by configuration, and the Effect mount's `Authorizer` is
configuration that arrives per request. The mount therefore passes the
handler, on every request, whether it has one, and the handler decides open
mode after that: an Effect app that provides an `Authorizer` is never in open
mode, as a plain Worker with `authorize` isn't.

### 4.2 `jwt`: generic OIDC and JWT verification

```ts
interface JwtConfig {
  issuer: string;
  /** Required. null only together with non-empty requiredClaims (e.g. Clerk session tokens, which carry azp instead). */
  audience: string | string[] | null;
  jwksUrl: string; // https only
  /** Where the token is. Default: the Authorization bearer. `ambient` defaults to false for Authorization, true for any other header. */
  from?: { header: string; scheme?: "Bearer" | null; ambient?: boolean } | { cookie: string };
  algorithms?: JwsAlgorithm[]; // default: every asymmetric one Workers implements (below)
  clockTolerance?: Duration;   // default "60s"
  requiredClaims?: Record<string, string | string[]>; // e.g. { azp: "https://app.example.com" }
  roleClaim?: string;          // a claim name, or a dot path; a string, an array, or space-separated values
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
`superjson` and the engine. A configuration that breaks a rule below is
refused when the handler first loads it, with a message naming the rule.

- **Algorithms.** RS256/384/512, PS256/384/512, ES256/384/512 and EdDSA
  (Ed25519): the signature algorithms Workers' Web Crypto implements [14].
  Never `none`, never `HS*`: with a JWKS, an HMAC algorithm would let a public
  key be used as a shared secret. The key's `kty` (and `crv`) must fit the
  header's `alg`, and a JWK that names an `alg` must name the same one.
- **Keys** come only from `jwksUrl`, which must be `https:`. A token's `jku`,
  `x5u` and `jwk` headers are ignored: a token never chooses the key it is
  checked with.
- **Claims.** `exp` is required. `iss` must equal `issuer`; `aud` must
  contain `audience`; `nbf` must not be in the future, and neither may `iat`:
  `jose` checks `iat` only against a maximum age, so Runmill checks it
  explicitly. Each comparison allows `clockTolerance`, 60 seconds by default.
  `requiredClaims` must match exactly. `audience: null` is accepted only with
  non-empty `requiredClaims`, so a token minted for some other audience of
  the same issuer can't pass on the issuer alone.
- **Several issuers.** With an array of configs, the unverified `iss` picks
  one, and that config's keys and rules verify the token. Picking by an
  unverified claim is safe because the signature check that follows uses only
  that issuer's keys.
- **Role claims.** `roleClaim` names a claim, or a dot path into one. A claim
  whose whole name equals `roleClaim` wins over the path, since Auth0's
  namespaced claims (`https://example.com/roles`) contain dots. Each step of
  a path uses `Object.hasOwn`, so `__proto__` or `constructor` never match.

**Keys on Workers.** Each isolate keeps one `jose` `createRemoteJWKSet` per
`jwksUrl` (at most 8): it keeps the keys for 10 minutes, refetches when a
token names a `kid` it doesn't have, at most once per 30 seconds, gives up on
a fetch after 5 seconds, and follows no redirects [21]. Isolates are
short-lived and many, and Cloudflare says global state must not be relied on
[10], so this cache is an optimization, never a correctness requirement: an
isolate without it fetches once.

- **Rotation.** An unknown `kid` triggers one refetch, then the 30-second
  cooldown, so a stream of made-up `kid`s can't turn into a stream of fetches.
  A `kid` still missing after that fails verification.
- **Failure.** When the key set can't be fetched and holds no usable keys,
  verification answers 503 ("could not fetch the keys to verify this
  token"), not 401, so an outage is not reported as a wrong password, and it
  never falls through to another method (§3.3). An outage longer than the
  cache makes the method unavailable until the issuer is back. Sessions that
  Access created earlier don't need the keys and keep working.
- **Subrequests.** A JWKS fetch counts toward the request's subrequest limit.
  It happens at most once per isolate per 10 minutes, and the docs already
  tell a large `index.maxQueryTargets` to stay at half the account's limit.

Rejected: a second layer in the Cache API, which the first revision had.
It is shared by every Worker on the zone, so a mistake in its key or in what
it stores becomes a poisoning surface, and the JWKS response's own
`Cache-Control` (`no-store` from some issuers) needs handling of its own; it
saves at most one fetch per isolate per 10 minutes [11]. Also rejected: KV
(eventually consistent and an extra binding, and a rotation needs a refresh
regardless); a Durable Object (one location adds latency to every cold
isolate, for public data that needs no coordination); keys copied into config
(Cloudflare explicitly says to fetch, not hard-code [1]).

**Roles.** `roleClaim` and `roles`, or `role(claims)`. A valid token that
maps to no role answers 403 ("signed in as `x`, who has no Runmill role"),
not 401: the identity is fine, the authorization is missing. `defaultRole`
lets an organization give every member a role, typically `viewer`.

**Ambient or not.** A token from `Authorization` is explicit (step 3.6 in
§3.3), unless `from` marks that header `ambient: true`: a proxy that fills
`Authorization` from the browser's cookie (oauth2-proxy's
`--pass-authorization-header`) makes the token as ambient as the cookie, so
the CSRF check must apply. One from a cookie, or from another header a proxy
adds (the usual `X-Forwarded-Access-Token`), is ambient unless marked
otherwise, because the browser's cookie is what put it there.

### 4.3 Cloudflare Access

Access can sit in front of the Worker in three ways. Runmill supports the
first in P4 and the second later, provisions only the first, and does not use
the third.

1. **A login path (P4, and what the integrations provision).** An Access
   self-hosted application covers only `{host}{mount}/auth/access`, which
   includes the CLI route under it. A verified assertion there creates a
   Runmill session (§7). Everything else under the mount is Runmill's to
   authenticate, and an assertion that arrives anywhere else is ignored.
2. **A gate (later).** An application covers the whole mount, or the host.
   Runmill verifies the assertion on every request and needs no session.
3. **Worker-level Access**, the `ctx.access` feature Cloudflare released in
   August 2026 [3][4][5].

**Why not a gate by default.** Some routes under the mount must stay reachable
by callers that have no Access identity: completion URLs posted to by
third-party webhooks, `runmill/react` token routes in end users' browsers,
apps calling the API and the pass routes, and runners' WebSockets. They can't
be carved out by path, because the same routes serve people and machines
(`GET /api/runs/:id`, the trigger route, the streams). Access service tokens
could carry the machines, but every app, runner and webhook sender would need
one. A gate stays possible for deployments that have none of those callers.

**Why not Worker-level Access.** Cloudflare documents that Worker-level
policies refuse WebSocket upgrades with a 403, that a Worker with Static
Assets doesn't receive `ctx.access` (and the Vite plugin, which `cf` uses, can
add an assets entry to its output), and that `ctx.access` is not forwarded
through service bindings or RPC [3]. Runmill's live tail and runners use
WebSockets, and Worker-level Access covers every route of the Worker, which
is the gate problem again. The assertion header is the one signal that works
in every shape, so Runmill reads it, and doesn't need the handler's
`ExecutionContext` for Access.

**Verification.** On every assertion Runmill accepts:

- the header `Cf-Access-Jwt-Assertion`, not the `CF_Authorization` cookie,
  which Cloudflare says is not guaranteed to be sent [1];
- `iss` equal to `https://<team>.cloudflareaccess.com`, from configuration,
  never from the token [1];
- `aud` containing a configured application audience tag [1];
- `exp` in the future and `nbf` not, within the `jwt` method's tolerance;
- RS256, with the key matched by `kid` from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, through the
  remote key set of §4.2. Access rotates its signing key every six weeks and
  keeps the previous key valid for seven days, publishing both [1], so a
  10-minute cache never misses a rotation.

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
◀───────────── 302 {mount}/runs, Set-Cookie: __Host-runmill-session-<mountHash>
```

- `GET {mount}/auth/access` creates a session only for a top-level
  navigation: when `Sec-Fetch-Mode` or `Sec-Fetch-Dest` is present, they must
  be `navigate` and `document`. A `fetch()` or a frame from a script on the
  origin gets 403, so it can't mint a session without the person seeing a
  page load.
- `return` is resolved with `new URL(return, "<public mount URL>/")` (§3.6).
  It is accepted only when the raw value starts with exactly one `/` and
  holds no `\`, and the result has the mount's origin and a path at or under
  the mount once `..` is resolved. The redirect is built from the parsed path
  and query. Anything else goes to the mount itself (T22).
- The session's absolute expiry is the earlier of 24 hours and the
  assertion's `exp`, so a Runmill session never outlives the Access session
  that started it. Signing in again is a redirect that stays silent while the
  team's Access session is still valid.
- Access-derived sessions keep the email they were created with. Each
  60-second recheck (§7.2) maps it through the current role settings, so a
  role change applies within a minute. Removing someone from the Access
  policy ends their Runmill session at its expiry, or at once when an admin
  revokes it (§7.5).
- **Sign out** ends the Runmill session, then sends the browser to
  `/cdn-cgi/access/logout` on the mount's host, so the Access session ends
  too and the next visit asks the identity provider again.

**The CLI route.** `POST {mount}/auth/access/cli` returns a CLI session for
the assertion Access attached. Access attaches one for a browser's
`CF_Authorization` cookie as well, so a script on the host origin could
otherwise turn that cookie into a bearer it keeps. The route therefore
refuses, with 403, a request that carries any of:

- an `Origin` or `Referer` header;
- any `Sec-Fetch-*` header;
- a `CF_Authorization` cookie.

Browsers send `Origin` on every `POST` [20], and modern browsers send the
`Sec-Fetch-*` headers on every request [18]; a script can't remove either.
The cookie check backs them up, though Access doesn't promise to pass the
cookie on [1]. The CLI presents the token from
`cloudflared access token -app=<mount>/auth/access` as the `cf-access-token`
header [29], which is how Access reads a command-line client's token; the
route doesn't require that header (§15.3). The CLI session it returns
expires with the assertion, at its `exp`, however long CLI sessions
otherwise last (§7.4).

**Roles.** `roles: { admin: [...], operator: [...], viewer: [...] }`, each
entry an email or `*@domain`, compared in lower case on both sides, since
identity providers differ in the case they return. An identity that matches
nothing gets `defaultRole`; the default is none, a 403 that names the email.

**Later: gate mode, groups and service tokens.** Groups would come from
Access's `get-identity` endpoint, because the JWT's own `custom.groups` is
best effort and trimmed past about 1 KB, which drops groups for exactly the
users in many groups [2]. When groups come, a `get-identity` failure answers
503 and never maps the person to a lower role. Service tokens, which only a
gate sees, would map by `common_name`. A gate also stops the CLI's own
requests at the edge unless they carry `cf-access-token`, so the CLI sends it
on every request to a gate-mode mount, beside its CLI session or key.

**The second login.** With Access configured, nobody pastes a key: the Access
identity is the principal. That closes the problem the issue describes.

#### Roles shared across instances (#93)

Several instances on one account can share **one** Access application, whose
policy says only who is on the team, and each instance decides roles from
attributes of the identity. Authentication happens once, at Access, and
authorization happens per instance, at Runmill.

- **The instance's name.** `RUNMILL_INSTANCE` (`cloudflareAccess.instance`)
  is lower case letters, digits, `.`, `_` and `-`, at most 63, and never `*`.
  A Worker can't read its own script name at runtime, so there is no default.
  Reading groups or the table without one is a configuration error.
- **Groups** (`roleClaims`). Values of `claim` (default `groups`, a dot path)
  in what `https://<team>.cloudflareaccess.com/cdn-cgi/access/get-identity`
  returns for the identity's application token (sent as the
  `CF_Authorization` cookie, with redirects off and a 5-second timeout). A
  value `<prefix><instance>:<role>` or `<prefix>*:<role>` gives that role,
  compared in lower case, and a group object counts by its `name`. Whoever
  may name a group in the identity provider may therefore grant roles, up to
  `*:admin`: the guide says to read groups only where that is the admins'
  alone, and to use the table otherwise. A 3xx, 400, 401 or 403 means Access
  no longer accepts the token,
  so the identity has no role at all; any other failure is a 503. The
  answer's email must be the session's email.
- **The table** (the binding `RUNMILL_ACCESS_ROLES_KV`; `roleTable: false` ignores it). KV
  keys `role:<email or *@domain>` hold `{ roles: { <instance or *>: role },
  updatedAt, updatedBy }`. A lookup reads the email's own entry and its
  domain's. The Team page writes each value as the key's metadata too, so a
  listing makes no read per entry. A change is also logged under
  `log:<inverted ms>:<random>`, for 400 days. A read that throws is a 503. A
  log line that can't be written goes to the Worker's log, since the change
  is made either way. Writes are last-writer-wins per entry (KV has no
  compare-and-set), and both writes are logged.
- **Rechecks.** The email lists are read on every request. The shared
  sources are read at sign-in, at each hub lookup (once a minute per
  isolate), when a sign-in link is exchanged, and afresh on every Team
  request. `ResolvedSession.accessExternal` carries the last answer for the
  rest of the minute. A source that can't be read makes the session lookup
  throw `SessionStoreUnavailable` (a 503) instead of ending the session.
- **The token a session keeps.** Asking `get-identity` again needs the
  application token. The principal stores it as `accessToken`: AES-256-GCM
  under HKDF-SHA-256(signing secret, salt `runmill`, info
  `access-identity-token/v1`), with the principal id as additional data. The
  hub's storage alone therefore can't replay it against the shared
  application. Every instance accepts that application's audience, so a
  replayed token would sign in elsewhere. No view returns it. Groups without
  a signing secret are a configuration error.
- **Super-admins.** `*:admin` from groups or the table (never from an email
  list, which is per instance) reads and edits the table through
  `/api/access/team`. Those routes need admin first, and they check
  super-admin on every request, not from the session's cache. KV may still
  serve a read up to about a minute old in a location, and Access refreshes
  groups on its own schedule, so a removal can take that long to stop
  edits. A super-admin may remove their own entry; `runmill access setup
  --shared --super-admins` gives it back.
- **The audience.** Every instance accepts the same `aud`, so an assertion
  for one instance verifies on all of them. Roles are decided per instance,
  so an identity with no role on an instance gets `403` there. Each
  instance's Worker sees the raw assertions of whoever visits it, so
  per-instance roles don't isolate instances from each other's deployers
  (B5, §2.5). The guide says to give such an instance its own application.
- **Bootstrap.** The first admin who signs in on an instance through the
  shared application closes that instance's Cloudflare-login bootstrap, as
  with an application of its own.
- **Deploys can't remove the table.** `runmill/alchemy` only looks up the
  shared application (`Access.Application.lookup`) and the namespace
  (`KV.Namespace.lookup`). It never creates them, so no instance's destroy
  deletes them. `runmill access setup --shared` creates both once.
  `runmill access join` adds a destination with a PUT of the fields it read,
  less `policies`. It then reads the application back and refuses to go on
  if the policies changed, because Cloudflare's reference doesn't say that a
  PUT without `policies` keeps them.

### 4.4 Service bindings and same-Worker RPC

`runmill/worker` exports a named entrypoint:

```ts
export class RunmillInternal extends WorkerEntrypoint<Env, { caller?: string; role?: Role }> {
  fetch(request: Request): Promise<Response>; // the HTTP API with an internal principal
}
```

The Worker hosting Runmill re-exports it
(`export { RunmillInternal } from "runmill/worker"`) and turns it on in
`createRunmill`:

```ts
createRunmill({ tasks, auth: { internal: { role: "operator" } } });
```

A calling Worker binds to it by name:

```jsonc
"services": [
  { "binding": "JOBS", "service": "jobs", "entrypoint": "RunmillInternal",
    "props": { "caller": "billing", "role": "viewer" } }
]
```

- **How it is told apart.** Requests from routes, custom domains and
  `workers.dev` run the Worker's default export. A named entrypoint runs only
  when a service binding or `ctx.exports` names it. Cloudflare's own guidance
  for permission roles is a `WorkerEntrypoint` per role, bound by name [7].
  Nothing in the request decides it, so no header can forge it, and the
  default export ignores any header that claims to be internal.
- **Off by default.** `RunmillInternal` runs outside any handler, so it reads
  the `auth.internal` that `createRunmill` registered; a handler's own `auth`
  can't reach it. With none, every call answers 403 naming the setting.
  There is no default role.
- **The role.** `props.role`, capped at `auth.internal.role`; without
  `props.role`, `auth.internal.role`. One setting on each side: the binding
  asks, and the target caps. The principal is `internal:<caller>`.
- **Who sets props.** Cloudflare lets only someone allowed to deploy the
  target set `ctx.props` [9], and Workers deploy permission is granted per
  account [27]. In practice, then, anyone who can deploy any Worker in the
  account can bind to `RunmillInternal` with any props, a role included. That
  is why the target's cap is the setting that matters, and why it has no
  default. Named entrypoints keep their props even when Smart Placement
  relays a call [9].
- **Same Worker.** `ctx.exports.RunmillInternal({ props })` is a loopback
  binding whose props the caller chooses, which Cloudflare allows because
  "the caller is the same Worker" [9]. The cap still applies.
- **Clients.** `runmill/client` gains a `fetch` option, so the typed client
  works over a binding with no key:
  `createClient({ url: "https://internal/admin/runmill", fetch: env.JOBS.fetch.bind(env.JOBS) })`.
  Typed RPC methods on the entrypoint can come later with the same principal.
- **Exemptions.** No CSRF check (no browser), and no production lock: a call
  through the entrypoint has its principal.
- **Limits.** Only Workers in the same account can bind [6]. Where an account
  runs code it doesn't trust (Workers for Platforms user Workers, say),
  leaving `auth.internal` unset, or not exporting the entrypoint, keeps the
  method off. An Effect-native Alchemy Worker can't export a class of its own
  (`alchemy.ts` explains why), so this method is not available there yet.

#### As implemented in P6

- **`props.caller` is required**: letters, digits, `.`, `_` and `-`, at
  most 64 characters, read from the props' own fields only. Without it, or with a `props.role` that isn't a role, the
  call answers 403 naming the prop, rather than a principal with no name or
  a role silently dropped. The principal's `name` is the caller.
- **Where it serves**: the same routes as the handler, at the mount path
  `createRunmillHandler` registered (`basePath`, default `/admin/runmill`),
  without the dashboard or the sign-in routes (`login: true`: they read a
  key, a cookie or an Access assertion from the request), and with
  `createRunmill`'s `auth` alone. A path outside the mount answers 404.
- **No IP address or ray** is recorded for an internal actor: the calling
  Worker set those headers, and varying them would defeat folding.
- **What it skips**: open mode, the production lock and the loopback rule,
  which are about HTTP callers, and `authenticate()`: no credential, cookie
  or `?token=` in the request is read. So a call through the entrypoint
  never signs with open mode's fallback secret. The `auth.envKey: false`
  configuration error still applies, since it is a misconfiguration of
  signing, not a lock.
- **Folding**: an internal caller's machine-rate entries (`token.mint`,
  `run.replay`) fold like a key's, keyed by the actor's source and id, so
  `internal:billing` and `internal:search` fold apart and never into a key's
  entry. Every Worker in the account can bind with any props, so an
  unfolded caller could fill the log's cap as a key could.
- **Tests** run in a suite of their own (`vitest.internal.config.ts`):
  `ctx.exports` needs the `experimental` flag in the workerd the test pool
  ships, and the main suite does not run under it.

### 4.5 Named, scoped, rotatable keys

**Format.** `rmk_` + 30 random base62 characters (about 178 bits) + a
6-character base62 CRC32 of the rest, the layout GitHub uses for its tokens
[24]. The prefix makes leaks findable by secret scanners, and the checksum
lets a scanner, or the handler, reject a mistyped key without a storage read.
The checksum is public, so it doesn't stop a made-up key from costing a
lookup; §7.9 says what bounds that. CLI sessions (`rmc_`), which live for weeks in a
file, carry 32 random bytes and the same checksum. Browser sessions (`rms_`)
and sign-in links (`rml_`), short-lived and never typed or stored by a person,
carry 32 random bytes and no checksum.

**Storage.** Keys live in a new `${env}:auth:hub` object (one per
environment, like the alert hub). Its table holds the hash (primary key), a
public id (`k_…`), the name, role, app grants, creator, creation time,
optional expiry, revocation, and `lastUsedAt`. The secret is never stored or
logged. A secret of 178 bits or more needs no slow hash: SHA-256 is right for
high-entropy tokens, and slow hashes exist for low-entropy passwords.

A key's principal id is `key:<public id>`, and its name is what the dashboard
and the audit trail show. Names are labels, not identities, so two keys may
share one, which is what a rotation does for a while.

Keys are per environment, as public tokens are: a key created in a preview
environment does not open production.

**Phases.** P1c ships what closing the Cloudflare-login bootstrap needs: admin
keys, created, listed and revoked by an admin, from the CLI and the dashboard.
Creating one closes the bootstrap (§4.6). P3 adds lower roles, app grants,
expiry, `PATCH`, `lastUsedAt` and `envKey: false`.

**Creating.**

- CLI: `runmill keys create ci --role operator [--apps billing] [--expires 90d]`,
  using an admin credential (P1c: `runmill keys create <name>`, an admin key).
  The key is printed once.
- Dashboard: **Settings → API keys** (admins). The key is shown once. From
  P5, creation raises the `auth.key-created` alert event (§8.4), so a Slack
  rule can watch for it.

**Rotating** is creating and expiring: create a key with the same name and
grants, move consumers to it, then `PATCH /api/keys/:id { "expiresIn": "24h" }`
on the old one, or revoke it. The list shows both, the old one with its
expiry. A dedicated rotate route would do the same with one more route.

**Revoking.** `DELETE /api/keys/:id`. Revocation is immediate in the `auth`
object and reaches every isolate within the 60-second cache (§11). Sessions
that began with the key end at their next recheck (§7.2).

**Verifying a stored key.** Checksum, then the isolate cache (60 seconds;
1,000 entries per isolate, LRU; unknown keys are cached for 60 seconds too),
then one call to the `auth` object. `lastUsedAt` is written only when the
stored value is more than an hour old, so a busy key costs no write per
request.

**`RUNMILL_API_KEY`.** Stays the unnamed admin key, `env-key`, with every app
grant. It is listed in `GET /api/keys` as a row that can't be revoked from
there. It is the signing secret when `RUNMILL_SIGNING_KEY` is unset (§3.5).
`auth.envKey: false` stops it authenticating and signing, for a deployment
that has moved its apps and people to named keys; it then requires
`RUNMILL_SIGNING_KEY` (§3.5), and sessions that began with the env key end at
their next recheck.

**App grants.** `apps: ["billing"]` (or `"*"`) lets a key:

- register or refresh that app (`PUT /api/apps`, and the identity headers that
  make the engine fetch a manifest);
- mint `runner:<app>` tokens;
- pass trigger parentage (`parentRunId`, `rootRunId`, `childKey`), which app
  passes send, when the parent run is that app's (§5.4);
- read that app's runs whole, the ones it served (§5.4): for them a grant
  meets the `dataRole` (§6.3), since an app reads its own runs' outputs.

A key with grants needs at least `operator`: registering an app is the most
powerful write in the API (A4), and a viewer has no business doing it. An
admin holds every grant. §5.4 says what makes a grant hold between apps, and
what it doesn't do. An app given a named key
still needs `RUNMILL_SIGNING_KEY` for the protocol (§1.3). A named app key
therefore buys per-app revocation of API access, an audit identity, and
isolation through the API, not containment of a compromised app. The docs say
so; containment needs a protocol secret per app (§13).

### 4.6 `runmill login`

`runmill login --url https://example.com/admin/runmill` opens the dashboard
signed in, and leaves the CLI signed in, using a credential the operator
already has. Every path ends in the same two outputs, minted by
`POST /api/auth/login`:

- a **sign-in link**, `{mount}/login#rml_<32 random bytes>`: single use,
  valid for 2 minutes, stored hashed in the `auth` object. The dashboard
  reads the fragment, posts it to `/api/auth/login` once per page load
  (§7.8), gets the session cookie, and removes the fragment with
  `history.replaceState`. A fragment never reaches the server, a referrer, or
  a log;
- a **CLI session**, `rmc_…`: a bearer for the CLI's later commands, stored
  in `~/.config/runmill/credentials.json` (`%APPDATA%` on Windows), mode
  `0600`, keyed by mount URL. How long it lasts depends on the proof (§7.4).
  `runmill logout` revokes it server-side and deletes it, and
  `runmill logout --all` ends every session of the same principal (§7.5).

The CLI opens a link only if its origin is the `--url` origin, so a server can
not point the browser elsewhere.

**One input per login.** `POST /api/auth/login` takes exactly one of: an
explicit credential as the `Bearer` (a key, the env key, or a CLI session), a
link, or a Cloudflare proof (P1c) in the body. Two, or none, is a 400, and a
grant is never one. A session cookie on the request plays no part: a login
that sets a cookie replaces it and ends the session it named. Links and CLI
sessions are minted only for an explicit credential or a proof (Cloudflare
credentials, or an Access assertion on the CLI route of §4.3), never for an ambient
principal, which would let a script on the host origin turn a victim's open
tab into a credential it keeps (T23). A CLI session mints links but never
another CLI session, so its absolute expiry holds. Pasting a key into the
dashboard sends it as an explicit credential and asks for a cookie.

**The proofs, tried in order:**

1. **A key** (P1b): `--key`, or a key the CLI holds for this URL (§10.2). It
   is sent as the bearer, so the principal is whatever that key is. A CLI
   session that is still valid counts too: `runmill login` then just opens
   the dashboard.
2. **Cloudflare credentials** (P1c), for a Worker that binds
   `RUNMILL_LOGIN_KV`, while its bootstrap is open (below).
3. **Access** (P4): when the methods include Access, the CLI uses
   `cloudflared` and the CLI route of §4.3.

**The Cloudflare proof (P1c).**

```text
CLI                                    Cloudflare API              Runmill (handler)
which Worker serves the --url host? ──▶ routes, custom domains,
                                        workers.dev subdomain
which namespace is RUNMILL_LOGIN_KV? ─▶ bindings of the active
                                        deployment's versions
verifier = 32 random bytes
PUT login:<sha256(verifier)> = { aud: --url, exp }, TTL 120 s ──────▶
wait 2 s
POST {mount}/api/auth/login { cloudflare: { verifier, name } } ────▶ bootstrap open?; one KV read:
                                                                    aud is this mount, exp ok?;
                                                                    spend the hash, create link
                                                                    and session (one auth call)
◀──────────────────────────────────── { link, session } ─────────
```

1. **The Worker.** The CLI asks the Cloudflare API, in the account its
   credential reaches (with several, `--account` picks one, or the CLI looks
   in each), which Worker serves the `--url` host: a
   `*.workers.dev` host names the script and must be under the account's
   workers.dev subdomain; a custom domain or a route names it through the
   Workers domains and routes APIs. `--worker <name>` names it directly, for
   a mount reached through a proxy. A host that no Worker in the account
   serves stops the CLI before it writes anything.
2. **The namespace.** The CLI reads the bindings of the versions in that
   Worker's active deployment and takes the namespace bound as
   `RUNMILL_LOGIN_KV`; every version must bind the same one [30]. The
   namespace never comes from the server, which a look-alike URL would
   control. A token that can write KV but can't read Workers settings passes
   `--namespace-id <id>`; the CLI then skips steps 1 and 2, and the entry's
   audience alone stops a relay (below).
3. **The entry.** The CLI picks a verifier of 32 random bytes and writes
   `login:<base64url(SHA-256(verifier))>` =
   `{ "v": 1, "aud": "<--url>", "exp": <now + 2 min> }` with a 120-second
   TTL. It uses `CLOUDFLARE_API_TOKEN` (with `CLOUDFLARE_ACCOUNT_ID`) when
   set, and otherwise the login of `wrangler` or `cf`. The verifier is the one
   secret: the entry's key is its hash, so someone who can read the namespace
   learns nothing that finishes the login.
4. **Signing in.** Two seconds after the write is acknowledged, the CLI posts
   the verifier and a display name (`--name`, else `user@host`). The Worker
   checks, cheapest first:
   - that the bootstrap is open, from the isolate's cached state, so a closed
     one costs no read (below);
   - one KV read of `login:<SHA-256(verifier)>`: the entry must exist, its
     `aud` must be this mount, and its `exp` must not have passed and be at
     most three minutes away (two, and a minute for the CLI's clock);
   - one `auth` call that checks the bootstrap again, spends the hash (kept
     for ten minutes, longer than any entry can be accepted), and creates the
     link and the session, so a verifier signs in once.

   A failed check is a 401 that names it, with two exceptions: a closed
   bootstrap is a 403 that says so, and an entry that isn't there is the 409
   under **Consistency** below. On success the Worker deletes the entry (best
   effort; the TTL removes it anyway). No step needs the signing secret.

**Relay and replay.** `runmill login --url https://jobs.examp1e.com/admin/runmill`
stops at step 1: no Worker in the operator's account serves that host. If
`--worker` or `--namespace-id` points the CLI at the real namespace anyway,
the entry names the URL the CLI was given, so a look-alike that relays the
verifier to the real mount gets a 401, whatever the CLI's version. The Worker
takes as its audience the mount's public URL or the request's own origin with
`basePath` (§3.6). The second makes a direct `workers.dev` login work beside a
`RUNMILL_PUBLIC_URL`, and is safe because Cloudflare hands a Worker only
requests for hostnames routed to it, so a request from the internet never
carries a look-alike's origin. (A request that reaches the Worker through a
service binding or another Worker's `fetch` can carry any URL, but sending
one takes deploy rights in the account, the root of trust, B5.) A verifier
replayed to the real mount finds its hash spent.

**Consistency.** KV promises no read-after-write across locations, and it
caches a read that found nothing for the read's cache TTL: 60 seconds by
default, 30 at least, and the caching can't be turned off [12][28]. The
Worker reads each entry once, at sign-in, after the write was acknowledged
and two seconds have passed, so it usually finds it. When it doesn't, the
Worker answers 409 `{ "retry": "new-verifier" }` and spends nothing, and the
CLI starts over with a new verifier, a key no location has read, so no cached
miss can hide it. It waits 2, 5, 15 and then 45 seconds between attempts,
and gives up after about 90 seconds with a message that names KV
propagation.

**The bootstrap.** Cloudflare login exists only while the owner has no other
way in:

- **Open** in an environment whose Worker binds `RUNMILL_LOGIN_KV` and whose
  `auth` object holds no closure. `runmill/alchemy` binds the namespace only
  when it generates the key, which is what leaves the owner unable to read
  it (§9.1); an owner who passes their own `apiKey` gets none, and there is
  nothing to close.
- **Closed** by a row the `auth` object writes once, with who, when and why,
  in the same call as the first of:
  - creating an admin key (P1c, §4.5);
  - **Close Cloudflare sign-in** in Settings → Sign-in (P1c);
  - the first request on which `authorize` (P2), `jwt` or Access (P4) signs
    an admin in while the namespace is bound: the handler closes it before
    answering, at most once per isolate, and an Access login does it in the
    call that creates the session.

  The same call deletes every session that began with a Cloudflare login,
  the closer's own included. The dashboard and the CLI say so before they
  close it, and sign in again with the new key when there is one.
- **Production only.** The bootstrap exists only in the production
  environment. A branch or preview environment on the same Worker never
  offers Cloudflare login, even with `RUNMILL_LOGIN_KV` bound: its people get
  in with a key minted by a production admin, or their own `apiKey`. Each
  environment has its own `auth` object, while the namespace belongs to the
  Worker, so a per-environment bootstrap would open a fresh one in every
  branch environment.
- **Final.** No route deletes the row, and no configuration reopens it:
  removing `authorize`, `jwt` or Access later, or rotating the env key,
  changes nothing, and a self-destroy keeps the `auth` object (§8.3). No other
  environment can destroy production (only production destroys another
  environment, since the handler hardening in §1.8), so nothing outside
  production reaches its closure. An
  owner locked out after the closure sets a key of their own
  (`env({ apiKey })`), which takes the deploy rights that are the root of
  trust (B5).
- **Cached per isolate**: closed for the isolate's life, since it never
  reopens; open for 60 seconds. `/api/auth/methods` therefore makes no `auth`
  call in steady state. The cache only decides what to show and whether to
  read KV; the call that signs someone in checks the row itself.

A key with a role below admin (P3) doesn't close it, because it isn't a way
back in for the owner. The env key doesn't either: Runmill can't tell whether
anyone can read it, and the generated one is why this proof exists. While
the bootstrap is open, the dashboard shows admins a banner that says what it
allows and how to close it. The role it gives is `admin`, because the owner
has to be able to create keys and set up Access; a standing Cloudflare login,
with a role named in code, is Later (§12).

**What it proves, honestly.** Only a credential that can write KV in the
Worker's account can create the entry, and the Worker never sees that
credential, so a mistyped or malicious `--url` learns nothing it can use. It
is not proof of control of the Worker. Workers KV Storage Write is an
account-level permission that can't be limited to one namespace [27], so an
API token made for another project's KV, or for a KV-backed tool, can write
`RUNMILL_LOGIN_KV` too, and while the bootstrap is open its holder can sign
in as admin. That is why it opens only where the owner has no other way in,
ships with the admin keys that close it, and gives shorter sessions (§7.4).

**A namespace of its own.** `RUNMILL_LOGIN_KV` must be dedicated: bound to
this Worker only, under that name, and written by nothing but the CLI.
Runmill's own code reads it and deletes from it, and never writes it. If the
app or another Worker could write to it, anything that made them write a
chosen key would sign someone in. `runmill/alchemy` creates one per stage
(§9.1); the docs say how to create one by hand.

**The principal** is `cloudflare`, named with the self-declared name, which
the audit trail shows as self-declared. Its sessions last while their rows
do: closing the bootstrap deletes them, and a recheck that finds the
namespace no longer bound ends them too.

**Rejected proofs.**

- *Reading the generated key from Alchemy state* (the first revision's
  second proof). The people who can read a stack's state store are, in
  practice, the people who deploy it and have Cloudflare credentials, so it
  duplicated the Cloudflare proof, and it put the production env key into a
  terminal.
- *Taking the namespace id from the server* (the first revision). A
  look-alike URL could then aim the CLI's write.
- *A challenge the Worker issues and the entry names* (the second revision).
  Anyone could get one for free, so it bounded no cost, and the entry's
  audience and the spent hash already close relay and replay. Without it
  there is one route, one prefix (`rmh_`) and one derived key fewer, and
  login doesn't need the signing secret.
- *Reading a code from the Worker's logs through `wrangler tail`.* Workers
  Logs, Logpush and tail Workers would carry the code too, so anyone who can
  read logs in a third-party sink could sign in as admin.
- *Sending the Cloudflare token to the Worker to check against the API.* A
  wrong or phishing `--url` would receive the user's account credential.
- *Setting a Worker secret with the API.* That deploys a new version, gradual
  deployments refuse it, and the next Alchemy deploy overwrites it.
- *Secrets Store, D1, R2, or a Queue as the channel.* Each works, but adds a
  product the account may not have enabled (R2 needs one-time enablement) or
  more moving parts than one KV namespace. Their write permissions are
  account-wide too.
- *The first visitor claims the dashboard.* A race with scanners.
- *A sign-in link printed by the deploy.* CI logs are often readable by many
  people, and public for public repositories.

## 5. Roles and routes

### 5.1 Roles

| Role | Can |
| --- | --- |
| `viewer` | See runs, schedules, queues, batches, bulk actions, waitpoints, alerts, apps, metrics and errors. Run data is redacted below the run's `dataRole` (§6). |
| `operator` | Everything a viewer can, plus trigger, cancel, replay, bulk cancel or replay of a selection, complete waitpoints, pause and resume queues and schedules, kick stuck objects, acknowledge and snooze alerts, mint public tokens lasting up to 24 hours. |
| `admin` | Everything an operator can, plus bulk actions over a filter, define and delete schedules, register and remove apps, destroy environments, `force` triggers, mint longer tokens, and manage keys, sessions and sign-in settings. |

"Schedule changes" in the issue are read as definition changes (create,
replace, patch, delete), which are admin. Pausing, resuming and kicking a
schedule is operational and reversible, so operators may, as they may with a
queue.

Bulk actions over a **selection** of runs are operator: they drive the same
cancel and replay an operator may do one at a time, on runs the operator
listed, at most 10,000 per action. A bulk action over a **filter** is admin:
nothing bounds how many runs a filter resolves to, so it is the one action in
the API that can cancel or replay an environment's whole history at once.
Confirming one is admin too, since confirming is what makes it act.

### 5.2 Every route

Requirement: the lowest role that passes, or the grant that does. "Redacted"
lists what a principal below the `dataRole` of the run or task concerned
doesn't get (§6). Audit: an entry in the environment log (§8) when an action
succeeds. "Run" means the action is recorded on the run instead of, or as well
as, the log.

| Route | Today | Requirement | Redacted | Audit |
| --- | --- | --- | --- | --- |
| `POST /api/tokens` | admin | operator, explicit credential only (from P1b); `run:` and `trigger:` need the effective `dataRole`, and a run or task the environment doesn't know is 404 below admin; `runner:<app>` needs that app's grant; at most 24 h below admin (§5.3) | | log, for a CLI session or a token lasting over an hour |
| `POST /api/tasks/:id/trigger` | admin or `trigger:<id>` | operator or `trigger:<id>`; `force` admin (§1.8); parentage needs the grant of the parent run's app (§5.4) | the `token`, as §5.3 says | log (people) and run |
| `POST /api/tasks/:id/batch-trigger` | admin or `trigger:<id>` | operator or `trigger:<id>` | | log (people) and run |
| `GET /api/runs` | admin, or `tag:<t>` with `tag=<t>` | viewer, or `tag:<t>` with `tag=<t>` | index rows carry no data | |
| `GET /api/tags/:tag/stream` | admin or `tag:<t>` | viewer or `tag:<t>` | index rows | |
| `GET /api/runs/:id` (`?logs=1`) | admin or `run:<id>` | viewer or `run:<id>` | yes | |
| `GET /api/runs/:id/stream` | admin or `run:<id>` | viewer or `run:<id>` | yes, in the run object | |
| `GET /api/runs/:id/trace` | admin or `run:<id>` | viewer or `run:<id>` | yes | |
| `POST /api/runs/:id/cancel` | admin | operator | | log and run |
| `POST /api/runs/:id/replay` | admin | operator; the new run keeps the source's stamp when it is stricter (§6.3) | | log and run |
| `GET /api/waitpoints` | admin | viewer | | |
| `GET /api/waitpoints/:id` | admin | viewer | | |
| `POST /api/waitpoints/:id/complete` | admin or `waitpoint:<id>` | operator or `waitpoint:<id>` | | log (people) and run |
| `GET /api/batches` | admin | viewer | | |
| `GET /api/batches/:id` | admin | viewer | | |
| `GET /api/batches/:id/outcomes` | admin | viewer | per member: outputs and error messages | |
| `POST /api/batches/:id/kick` | admin | operator | | log |
| `POST /api/bulk` | admin | operator with `runIds`; admin with `filter` | | log |
| `GET /api/bulk` | admin | viewer | | |
| `GET /api/bulk/:id` | admin | viewer | per member: error messages; the action's `retrying.error.message` | |
| `POST /api/bulk/:id/confirm` | admin | admin (only a filter action waits for it) | the record, as `GET /api/bulk/:id` | log |
| `POST /api/bulk/:id/abort`, `/kick` | admin | operator | the record, as `GET /api/bulk/:id` | log |
| `POST /api/alerts/test` | admin | operator | | log |
| `GET /api/alerts/activity` | admin | viewer | `detail`, below admin | |
| `GET /api/alerts/groups` | admin | viewer | per group: the last event's error message | |
| `POST /api/alerts/groups/:key/ack`, `/snooze` | admin | operator | the group, as `GET /api/alerts/groups` | log |
| `GET /api/alerts/channels` | admin | viewer | | |
| `GET /api/tasks` | admin | viewer | | |
| `PUT /api/apps` | admin | admin, or a key granted `manifest.app` (§5.4) | | log, when the manifest changed |
| Any `/api` request with app identity headers | admin | admin, or a key granted the header's app; the fetched manifest must name it; a URL header without an app header is a 400 (§5.4) | | log, when the manifest changed |
| `GET /api/apps` | admin | viewer (records say only whether a bypass secret is on file) | | |
| `DELETE /api/apps/:name` | admin | admin; frees the queues the app owned (§5.4) | | log |
| `GET /api/connect` | `runner:<app>` or admin | `runner:<app>`, or a principal with that app's grant; the socket is bound to `<app>`, and closes when the grant expires (§5.4) | | |
| `GET /api/runs/:id/execute` | pass ticket, checked by the run object | unchanged; outside `authenticate()` (§7.9) | | |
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
| `POST /api/environments/:name/destroy` | admin | admin (the confirm echo stays) | | log, before the walk starts (§8.3) |
| `GET /api/environments/:name/destroy` | admin | viewer | | |
| `GET /api/schedules` | admin | viewer | list rows carry no payload | |
| `GET /api/schedules/:task/:id` | admin | viewer | payload | |
| `PUT`, `PATCH /api/schedules/:task/:id` | admin | admin | | log |
| `DELETE /api/schedules/:task/:id` | admin | admin | | log |
| `POST /api/schedules/:task/:id/pause`, `/resume` | admin | operator | payload | log |
| `POST /api/schedules/:id/kick` | admin | operator | | log |
| Any other `GET` under the mount (the SPA) | public | public: it holds no data | | |

New routes:

| Route | Requirement | Phase |
| --- | --- | --- |
| `GET /api/auth/methods` | public: the environment, whether it is production, which sign-in methods exist, and (from P1c) whether Cloudflare login is open | P1b |
| `GET /api/auth/me` | any principal or grant | P1b |
| `POST /api/auth/login` | one explicit credential, link or proof (§4.6); a cookie output is origin-checked | P1b |
| `POST /api/auth/logout` | a session or CLI session; `{ "all": true }` ends every session of the same principal | P1b |
| `GET /api/sessions`; `DELETE /api/sessions/:id` | admin; anyone for their own | P1b |
| `GET {mount}/login` | public (the SPA reads the fragment) | P1b |
| `POST /api/auth/cloudflare/close` | admin | P1c |
| `GET`, `POST /api/keys`; `DELETE /api/keys/:id` | admin; every key is admin until P3 | P1c |
| `PATCH /api/keys/:id` | admin | P3 |
| `GET {mount}/auth/access` | an Access assertion, on a top-level navigation | P4 |
| `POST {mount}/auth/access/cli` | an Access assertion, from a request no browser sent | P4 |
| `GET /api/audit` | operator; viewer when the filter is one run | P5 |

Answers: no credential, or a bad one, is 401 `{ "error": "unauthorized" }`
(the body the dashboard and the clients already test for) plus the methods to
sign in. A principal below the route's role gets 403
`{ "error": "forbidden", "role": "viewer", "need": "operator" }`. A grant that
doesn't cover the route keeps today's 401. A refused cross-site request gets
403 `{ "error": "cross-site request refused", "hint": … }`, the hint naming
the origin it expected. A method that can't check its
credential gets 503 (§3.3).

The table lives in code beside the routes, and a test walks every route the
handler matches and fails when one has no requirement. A second test calls
every route as each role, writes included, against runs whose tasks have each
`dataRole`, and fails when a response carries a field outside the projection
for a principal below that `dataRole`. That keeps "every route's response" audited as routes
are added, instead of once in this table.

### 5.3 Public tokens

Token scopes, lifetimes and verification don't change, and neither does what a
holder of each scope may do. Minting changes, through `POST /api/tokens` and
the trigger route's `token` alike:

- **Explicit credentials only (P1b).** `POST /api/tokens` refuses an ambient
  principal, and the trigger route returns it no `token`. The dashboard
  follows runs over its cookie from the same phase (§7.8), and an ambient
  principal minting a long-lived token is the T23 escalation.
- **The data role (P2).** `run:<id>` and `trigger:<taskId>` need `operator`
  and at least the effective `dataRole` (§6.3), because a `run:` token reads
  its run whole and a `trigger:` token is exchanged for one. For `run:<id>`
  that is the run's own, read with `runHeader()` (§6.4); a run with no object
  yet (unknown, or not started) is a 404 below admin, as is a `trigger:` scope
  for a task that neither the Worker nor the apps hub knows. `tag:` and
  `waitpoint:` need `operator`: a tag token lists index rows, and a waitpoint
  token completes one wait. Admins mint as today.
- **Lifetime (P2).** Below admin, a token lasts at most 24 hours: an
  `expiresIn` or `publicTokenExpiresIn` past that is a 400 naming the cap,
  before anything starts. Admins choose any lifetime, and the audit trail
  records tokens over an hour from either route (§8.1).
- **The trigger's `token`** goes only to a caller who may read the new run:
  never to an ambient principal; to a `trigger:` grant, as a `run:` token
  with the grant's expiry, only when the call created the run (§1.8); below
  admin, only with the task's `dataRole` and never for a `deduplicated` run,
  whose idempotency key may have matched someone else's; to an admin, lasting
  `publicTokenExpiresIn`. `routeStart` mints only when a token will be
  returned and a signing secret exists, so a trigger never fails for the
  lack of one: the response then has `runId` and no `token`. A `trigger:`
  grant needed the `dataRole` when it was minted; a `dataRole` raised since
  reaches it when it expires.
- `runner:<app>` needs that app's grant (the env key has every grant).
- `force` is admin-only (§1.8).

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

**Isolation between apps (P3).** An app grant is a boundary only if every
path that acts for an app checks it. Today each of these takes the caller's
word (§1.3); from P3 none does:

- **Runner sockets.** `/api/connect?app=<app>` passes with `runner:<app>` or
  a principal granted `<app>`. The handler forwards the upgrade with the
  authorized app in a header it sets itself (§6.4), and the pool stores it in
  the socket's attachment. A `register` message that names another app is
  refused, and the socket closed. Instances are keyed by `(app, instance)`,
  so one app's runner can't replace another's by reusing its instance id, and
  the pool offers a pass only to instances of the app that serves the pass's
  task (the run asks the pool with that app).
- **Registration.** `PUT /api/apps` and the identity headers
  (`x-runmill-app`, `x-runmill-app-url`) need `admin` or a grant for the app
  they name. A manifest fetched from `x-runmill-app-url` must name that same
  app, and a URL header without `x-runmill-app` is a 400: what the URL
  answers can't register an app the caller wasn't granted.
- **App URLs.** `manifest.url` is either exactly `connect:` followed by
  `manifest.app`, which a connected runner registers (`runner.ts:124`,
  `CONNECT_URL_PREFIX`) and whose passes go to the pool, or an `https:` URL
  in production (`http:` only for a loopback host outside production, as
  `next dev` uses), with no user name or password, and not an IP address in
  a private, loopback or link-local range. `x-runmill-app-url` must be such
  an `https:` URL, never `connect:`: the engine fetches a manifest from it.
  The manifest fetch follows no redirects, gives up after 5 seconds, and
  reads at most 1 MB. A manifest URL receives every pass of its tasks,
  payloads included (A4), so the engine doesn't send them anywhere a caller
  names without these checks.
- **Queues and schedules.** The apps hub decides who owns each queue: the
  Worker, for every queue its configuration declares or one of its tasks
  runs on (a task's default queue is its id); otherwise the app the hub's
  owner record (`app_queue_owner`) names: the first app whose registration
  used (`task.queue`) or declared (`queues`, a task's `queueConfig`) the
  queue while nobody owned it, claimed in the same write as that
  registration. The owner keeps the queue while its registrations use or
  declare it; dropping it, or removing the app, releases it to the next app
  that registers with it. A hub from before the record fills it on its next
  registration: declarers first, then users, each by first registration and
  name. A manifest that declares settings for a
  queue the Worker or another app owns is refused with 409, except an exact
  repeat of the Worker's own declared settings, which changes nothing; one
  app's registration can't change another's limits, or the Worker's. (As
  implemented in P3.)
  `DELETE /api/apps/:name` frees the queues the app owned. A manifest arms
  only the schedules of tasks it serves: a task id already belongs to one app
  (the hub refuses a clash today), and a manifest task id may not contain
  `::`, the separator of dynamic schedule keys, so no manifest reaches a
  schedule object that isn't its own.
- **Parentage.** A trigger that passes `parentRunId` needs the grant of the
  app the parent run belongs to, read with `runHeader()` on the parent: one
  app's key can't attach runs to another app's. Below admin the child's root
  is the parent's.
- **Which app a run belongs to** (as implemented in P3). A grant is judged
  by the app that served the run: `runHeader()` reports `servedBy`, the app
  named on the run's latest session row, which every app pass already
  writes, so nothing new is stored. A run no pass has reached yet, and that
  hasn't ended, belongs to the app serving its task now, which is who will
  serve it; a run that ended before any pass, or one no app ever served,
  belongs to none, and only the role and its `dataRole` decide. So the runs
  an app served stay its own when its task id moves to another app. Rows
  that list several runs (batch outcomes, bulk members, alert groups) are
  judged by the role alone.
- **Runner grants expire.** A runner's grant lasts 24 hours, and today a
  connected runner stays connected past that, so revoking an app's key
  doesn't reach its runners. From P3, the pool keeps the grant's `exp` in the
  socket's attachment, checks it on every message (runners send a heartbeat
  every 15 seconds) and before every offer, and closes the socket with 4001
  once it has passed. Every released runner reconnects after a close,
  registering and minting a fresh token with its key (`runner.ts`, `dial`),
  so a revoked key disconnects its runners within a day, with no new
  protocol message. A pass already running keeps its executor socket. A
  runner that connects with a key instead of a grant gets a principal's
  15-minute deadline (§6.4).

**What a grant doesn't do.** Roles are environment-wide: an `operator` key
granted `billing` may cancel or replay any app's runs, as every operator may,
and sees other apps' run data as its role allows. A grant isolates acting
*as* an app (registering it, taking its passes, attaching children to its
runs) and reading its own tasks' data. Roles per app are not in this design.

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

A principal sees a run's data when its role is at least the run's effective
`dataRole` (§6.3). A public token sees its resource whole, as today; minting
one needs that role (§5.3).

### 6.2 What a redacted view keeps

| Shape | Kept | Withheld |
| --- | --- | --- |
| Run snapshot (`GET /api/runs/:id`) | id, task, status, attempts (times and error *name*), tags, queue, concurrency and idempotency keys, parent, root, batch, replay source, retry policy, timestamps, pending-version, session state, code versions, drift findings, interrupted passes (pass, attempt, times), step list (key, id, kind, sequence, status, attempts, times, token id), metadata keys, stream names with chunk counts | payload, output, error message and stack, the session's `error`, step results, step error messages and stacks, metadata values, stream chunks |
| `?logs=1` | the count of log lines | the lines |
| Trace (`/trace`) | spans: id, parent, kind, name, times, attempt, status, child run, error *name*, and the `meta` keys `app`, `pass`, `session`, `deploymentId`, `region`, `codeVersion`, `memoKey`, `execution`, `resumeAt`, `tokenId` and `internal` | `resultJson`, error messages and stacks (a dispatch span's included), any other `meta` key, log lines |
| Batch outcomes (`BatchOutcomeRow`) | per member, by its stamped `dataRole` (§6.3): `ordinal`, `taskId`, `runId`, `ok`, the error's `name` | `outputJson`, the error's `message` |
| Bulk detail, and the record `confirm`, `abort` and `kick` return | per member, by its task's `dataRole` (a member with no task id is redacted): ordinal, run, task, state, outcome, reason, detail, created run, time, error *name*; the action's `retrying.error` name | members' error messages; `retrying.error.message`, below admin |
| Dynamic schedule (`GET`, `pause`, `resume`) | every field but the payload | `payload`, `payloadSuperjson` |
| Alert groups, and the group `ack` and `snooze` return | per group, by its event's task (an event with no task is redacted): the event's type, task, run, error *name*, counts | the event's error message |
| Alert activity | every field but `detail` | `detail` (the channel's answer, which can quote the alert), below admin |
| Trigger response | `runId`, `deduplicated` | `token` (§5.3) |

A shape is projected wherever a response carries it, writes included. Run
lists, tag streams, batch member rows, bulk directory rows, waitpoint rows,
queues, metrics and preflight carry no run data, so they don't change. Alert
channels list names and types, never secrets, as today. A replay's validation
error needs no row: a replay without a payload enqueues the stored one as
recorded, unvalidated (`runs.ts:362-397`), and one with a payload validates
only the caller's own value.

Exports and downloads in the dashboard work from what the API returned, so
redaction covers them. A bulk detail page shows redacted member errors.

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
  carries it per task, an optional field older engines ignore; a manifest
  without it (an older SDK) gets the environment default.
- **Stamped and current.** A run records its task's `dataRole` when it is
  created, on the write that creates it, so the stamp costs no row. Reads use
  the stricter of the stamp and the task's current setting, from the registry
  for a Worker task and from the app's manifest for an app task (cached for 60
  seconds per isolate). Raising a task's `dataRole` covers its existing runs
  at once; lowering it applies to runs created after; and a task removed from
  the code keeps its runs at their stamp. A run with neither, created before
  P2 by a task no longer deployed, is treated as `admin`.
- **Replays keep the stricter stamp.** A replay, single or in bulk, copies
  its source's payload, so it is stamped with the stricter of the source's
  stamp (which `replaySource()` returns) and the task's current setting:
  lowering a `dataRole` must not expose old payloads through a replay.
- Where a response holds rows of several tasks (batch outcomes, bulk members,
  alert groups), each row is judged by its own run or task, and a row with no
  task id is redacted. A batch outcome row carries its member's stamp,
  written by the write that records the outcome, so a page of outcomes needs
  no call per member; a row written before P2 goes by its task's current
  setting.
- A principal granted an app meets the `dataRole` of that app's tasks (§5.4).

### 6.4 Live updates over WebSockets

The run object, not the handler, sends a socket's frames after the 101, so
redaction has to happen in the run object:

- **The view.** The handler always sets the view on the upgrade it forwards:
  `x-runmill-view: full` or `redacted`. For a principal below admin it reads
  the run's task and stamp with a light call to the run object
  (`runHeader()`); an admin, or a `run:` token, which sees its run whole as
  today, needs no call.
- **What the objects trust.** The handler builds a new request for every
  upgrade it forwards (run and tag streams, the pool's connect, the executor
  socket). Its URL carries only the query parameters the handler sets itself:
  `env`, `tag` and `pool` from the route, and, for the executor socket,
  `ticket` and `pass` copied from the client, whose credential they are.
  Today a client's `?env=`, `?tag=` or `?pool=1` on a run stream reaches the
  run object, which reads all three (`handler.ts:813`, `runmill.ts:5151-5156`).
  The request carries none of the client's copies of the headers the objects
  trust (`x-runmill-view`, `x-runmill-until`, `x-runmill-authorized-app`),
  only the handler's own. The objects are reachable only through the Worker.
  The run object treats a missing or unknown view as `redacted`, so a
  forwarding path that forgets the header fails closed.
- The run object stores the view in the socket's attachment and redacts per
  socket. The snapshot uses the projection in §6.2. A `status` frame keeps
  status, time and the error name. `log`, `stream`, `stream-end`, `metadata`
  and `metadata-append` frames are not sent to a redacted socket. A message is
  serialized once per view that has subscribers.
- **The deadline.** The handler also sets `x-runmill-until`, when the socket
  must authenticate again: for a principal, the earlier of its session's
  absolute expiry and 15 minutes from now. The object keeps it in the
  attachment and checks it before every frame it sends and on every message
  it receives. Past it, the object closes the socket with code 4001 instead
  of sending. The dashboard and the CLI reconnect on 4001, which
  authenticates again and gets a fresh snapshot, so a logout, a revoked key,
  an expired session or a raised `dataRole` reaches an open socket within 15
  minutes, with no alarm and nothing sent after the deadline. A socket opened
  with a public token has no deadline, as today: `runmill/react` doesn't
  reconnect (§1.2), and a token is a capability for its run that can't be
  revoked anyway (§15.3).
- Tag streams carry index rows only, so they need no view. They take the
  same deadline, and still go through an allowlist so a field added later is
  caught.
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
  for at least 128 bits [19]). There is no signature: the value is a lookup
  key, so there is no session-signing key to keep or rotate. Each session's
  own random value is its only secret.
- **Store**: the environment's `auth` object, keyed by SHA-256 of the value.
  Each row holds a public id (`s_…`, for listing and revoking), the kind
  (browser or CLI), the principal, the *basis* (how it began: a key id, a
  hash of the env key, a Cloudflare login, or an Access identity with its
  email), creation time, last-seen time, the absolute deadline (and a CLI
  session's idle one), and the user agent.
- **Per request**: the handler keeps a cache in the isolate (1,000 entries,
  LRU) of session to principal and deadlines. Within 60 seconds of the last
  check, it uses the cache and does no I/O. After that, one call to the
  `auth` object rechecks.
- **Recheck** re-derives the principal from current state:
  - a key session checks that the key exists, is not revoked or expired, and
    takes the key's current role;
  - an env-key session checks that `auth.envKey` is not `false` and that
    `RUNMILL_API_KEY` still hashes to the stored value, so rotating the env
    key, or turning it off, ends its sessions;
  - an Access session maps its stored email through the current role
    settings;
  - a Cloudflare-login session is valid while its row exists, since closing
    the bootstrap deletes them all (§4.6), and while the namespace is bound.

  The recheck moves `lastSeenAt` when it is more than five minutes old, and a
  CLI session's idle deadline with it, so being in use costs no call of its
  own, and ordinary responses carry no `Set-Cookie`.
- **When the `auth` object can't be reached**, a request that needs a lookup
  or a recheck answers 503. A cached answer is never used past its 60
  seconds, so revocation always takes effect within a minute.
- **Rejected**: signed stateless cookies (logout would end nothing until
  expiry, and rotation would need its own key management); a lookup on every
  request (a storage round trip per dashboard call for no gain over a
  one-minute bound); KV or D1 as the store (eventual consistency, or a second
  database, where the Durable Object is already there); serving cached
  sessions while the object is slow (the previous revision), which took a
  race, a background refresh and a grace period, and stretched revocation to
  six minutes, for an outage a 503 reports honestly.

### 7.3 The cookie

```text
Set-Cookie: __Host-runmill-session-k3f9a2qd=rms_…; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400
```

- **Name and prefix.** `__Host-runmill-session-<mountHash>`. The `__Host-`
  prefix makes the browser refuse the cookie unless it is `Secure`, has
  `Path=/`, and has no `Domain` [15][17]. No `Domain` means a sibling
  subdomain can't set it, which defeats cookie tossing; `Path=/` means no
  copy with a longer path exists, which browsers would send first [16]. The
  hash is the first 8 characters of base32(SHA-256(the mount's public path))
  (§3.6), so two mounts on one origin have different cookies, and a mount
  keeps its name across deploys.
- **What `Path=/` costs.** The host app's routes receive the cookie too, so
  it can appear in the host's request logs. The host shares the origin
  already (B2, T23); the docs tell hosts not to log `Cookie` headers, and a
  session's 24 hours bound a value that was logged. The first revision
  scoped a `__Secure-` cookie to the mount's path to avoid this, and the
  review showed why that doesn't hold: `__Secure-` allows `Domain=`, so a
  sibling subdomain could set a cookie of the same name with a longer
  `Path`, which the browser sends first (§13).
- **`HttpOnly`, `Secure`, `SameSite=Strict`.** Strict is safe for an SPA
  whose HTML holds no data: a link to the dashboard from Slack loads the
  public HTML without the cookie, and the page's own same-origin calls carry
  it. A cookie set on a top-level navigation is accepted whatever the
  initiator [15], which the Access path relies on.
- **Local development.** On an `http:` loopback origin the cookie is
  `runmill-session-<mountHash>` with `Path=/` and without `Secure` or a
  prefix, because some browsers refuse `Secure` cookies over plain HTTP even
  on localhost. A login asking for a cookie from a page on plain `http:`
  that isn't loopback (by its `Origin`) gets a 400 and no session row:
  browsers drop the `Secure` cookie there, so the row would never be used.
  A dashboard tab that sees a cookie dropped anywhere else stops exchanging
  its key in that tab, for the same reason.
- **More than one value under the name.** A browser that implements the
  prefix can't hold two `__Host-` cookies of one name for one host, so two
  values mean something is wrong. The request is treated as having no session
  (nothing is looked up), and the response clears the name. A new random
  value is issued at every login, and an unknown value is never adopted, so a
  value a script on the origin planted never becomes a session.
- **Later.** The newer `__Http-` prefix would also stop scripts on the origin
  setting the cookie [17], but a browser that doesn't implement a prefix
  accepts the cookie without checking it [17], and support for `__Http-` is
  not yet universal. `__Host-Http-` can replace `__Host-` once it is.

### 7.4 Lifetime

| | Idle | Absolute | Why |
| --- | --- | --- | --- |
| Browser session from a key or the env key | | 24 h | NIST AAL2's overall limit, as the OWASP sheet cites it [19]; not its idle limit (below). |
| Browser session from Access | | the earlier of 24 h and the assertion's `exp` | Never outlives the Access session that started it. |
| Browser session from a Cloudflare login | | 8 h | A KV-write token is a weaker proof than a key (§4.6). |
| CLI session from a key | 7 days | 30 days | A CLI that is used weekly stays signed in [23]. |
| CLI session from a Cloudflare login | 1 day | 7 days | As above: shorter for the weaker proof. |
| CLI session from Access | | the assertion's `exp` | Never outlives the Access session (§4.3). |
| Sign-in link | | 2 min, single use | Long enough to open a browser. |

All but the Access and Cloudflare caps are configurable under
`auth.sessions`. The cookie's `Max-Age` is the absolute lifetime left at
login.

**No idle timeout in the browser.** An hourly sign-in would teach people to
keep the key at hand, the habit this design removes, and the dashboard's
polls would keep an open tab's session alive anyway, which took a header to
tell them apart. A stolen cookie is bounded by its 24 hours and by
revocation; a stale socket by its 15-minute deadline (§6.4).

### 7.5 Logout and revocation

All of this ships in P1b, with the 30-day CLI sessions it governs.

- **Sign out** (`POST /api/auth/logout`) deletes the session row, clears the
  cookie (`Max-Age=0`, `Path=/`), and evicts the isolate's cache entry.
  Other isolates stop accepting it within 60 seconds. OWASP requires the
  server-side half [19]; a cookie deleted only in the browser leaves a stolen
  copy working. With Access, the dashboard then goes to
  `/cdn-cgi/access/logout` (§4.3); with `authorize`, to `logoutUrl`.
- **Everywhere.** `runmill logout --all`, and **Sign out everywhere** in the
  dashboard, end every session of the same principal: for a key, every
  session that began with it; for the env key or a Cloudflare login, every
  session of everyone who signed in that way.
- **Settings → Sessions.** Admins list sessions (who, how, created, last
  seen, user agent) and revoke any of them; anyone can end their own.
  Closing the Cloudflare-login bootstrap ends every Cloudflare session in
  the same statement (§4.6).
- **Revoking** a key ends the sessions that began with it at their next
  recheck.
- Sessions and expired rows are pruned by the `auth` object's alarm, routed
  through `scaledMs` as AGENTS.md requires.

### 7.6 CSRF and cross-site WebSockets

These checks run on every request that changes state (`POST`, `PUT`,
`PATCH`, `DELETE`) and every WebSocket upgrade, when its principal is ambient
(§3.1), and on `POST /api/auth/login` when it sets a cookie (login CSRF [18]):

1. If `Origin` is present, it must equal the mount's public origin or the
   request's own origin (§3.6), an entry of `auth.allowedOrigins`, or, in
   open mode only, a loopback origin. `Origin: null` never passes [18].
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

Accepting the request's own origin is safe against DNS rebinding because a
rebound name is a different site to the browser, which sends that site's
cookies, not the mount's; and in open mode, which has no cookie, the loopback
`Host` rule refuses the rebound name (§3.4).

A synchronizer token or a signed double-submit cookie was considered and
dropped: it needs state or another secret, and protects nothing the checks
above don't. The content type is not relied on: the handler parses JSON
bodies whatever the `Content-Type`, so `text/plain` form posts are exactly
what the origin check is for.

### 7.7 Authenticated responses and caches

From the hardening pull request (§1.8), every `/api` response gets
`Cache-Control: no-store` unless a route sets its own. With a bearer, shared
caches already decline to reuse a response, since a request's `Authorization`
header forbids it [8]. A cookie carries no such rule, so a "cache everything"
rule in front of the host could otherwise serve one person's run list to
another. This design relies on it from P1b, when cookies start to
authenticate. The SPA's assets keep their caching (§1.5).

### 7.8 The CSP, the live tail, and leaving browser storage

- **CSP.** No change. Login is `fetch()`, so `form-action 'none'` stays.
  `connect-src 'self'` covers `/api/auth/*`. The link is read by the page's
  own script, which `script-src 'self'` allows, and the Access path is a
  top-level navigation the CSP doesn't govern.
- **The live tail.** The dashboard stops minting `run:` tokens through
  `POST /api/tokens`. Its upgrade carries the session cookie (or the host's
  cookie) like any same-origin request, the origin check in §7.6 covers it,
  and it reconnects when the socket's deadline closes it (§6.4). `?token=`
  stays for `runmill/react`.
- **The link exchange** runs once per page load: the page keeps the exchange
  in a module-level promise, so React StrictMode, which runs effects twice in
  development, doesn't spend the single-use link twice and show an error for
  a sign-in that worked.
- **Migration.** On load, the new dashboard looks for `runmill:apiKey` in
  `sessionStorage` and `localStorage`, the key name alpha.2 used. When one is
  there it posts it to `/api/auth/login` (`want: ["cookie"]`). It deletes the
  key from both stores on a 2xx (exchanged) or a 401 (the key no longer
  works), and on nothing else: on a 503 while the `auth` object can't be
  reached, a network error, or a 404 from an isolate still on the old version
  during a gradual deployment, it keeps the key, uses it from memory as a
  bearer for that page load, as before, and tries again on the next. People
  signed in today stay signed in, and the key is gone after the first load
  that can exchange it. The bearer fallback is removed one alpha later.
- **The key prompt** becomes a sign-in screen built from
  `/api/auth/methods`: Access when configured, the exact `runmill login`
  command for this mount, and **Paste an API key**, which exchanges the key
  and keeps nothing.

### 7.9 Abuse of the unauthenticated routes

`/api/auth/login` and every lookup of a key or session can be reached by
anyone. Their secrets are at least 178 bits, so guessing is hopeless; the
concern is cost.

- **Lookups.** The checksum on `rmk_` and `rmc_` values rejects typos without
  I/O, but it is public: a made-up value with a valid checksum, or any
  made-up `rms_` value, costs one `auth` object call. Unknown values are
  cached as unknown for 60 seconds per isolate, so repeating one costs nothing
  more. Nothing else limits them, by choice:
  - a budget of lookups per isolate (the previous revision) let anyone deny
    sign-in to everyone an isolate serves for a few requests a second;
  - a MAC in session values would spare the lookup for made-up sessions but
    not for made-up keys (§13), and needs a key every isolate holds: the
    signing secret would make sessions depend on it, which login no longer
    does, and a key of the `auth` object's own adds a fetch and a rotation
    story, while a flood of made-up keys still needs a rate limit.

  A flood of distinct made-up values is volumetric (§2.5). Saturating the one
  `auth` object then makes every session and named-key request answer 503
  within 60 seconds (there is no stale serving), while the env key, which
  never reaches the `auth` object, keeps working: it is the path that
  survives. The deploy guide suggests a WAF rate-limiting rule scoped to
  `{mount}/api/auth/*` and to responses with status 401, not to all of
  `{mount}/api/*`, so an app server's triggers and pass callbacks from one
  egress IP are not throttled.
- **Cloudflare login** costs one KV read per attempt while the bootstrap is
  open, and none once the isolate knows it is closed (§4.6).
- **Pass routes** and the executor socket don't call `authenticate()`: their
  ticket is checked by the run object, so a pass callback costs no `auth`
  lookup and meets no CSRF check. They already let an anonymous caller reach
  a run object with a made-up ticket, so this adds no new class of exposure.

## 8. The audit trail

### 8.1 What is recorded

```ts
interface AuditEntry {
  seq: number;   // order within the environment
  at: number;
  actor: {
    id: string; name?: string; source: Principal["source"] | "grant";
    role?: Role; scope?: string;
    session?: string; // the session's public id, for a session or CLI session
  };
  action: string;              // "run.cancel", "schedule.update", "key.create", "session.login", …
  target: { kind: string; id: string };   // { kind: "run", id: "run_…" }
  detail?: Record<string, string | number | boolean>; // small: counts, the method, a reason; never payloads
  ray?: string;  // cf-ray, to find the request in Cloudflare's logs
  ip?: string;   // only with audit.ip: true (an IP address is personal data)
}
```

Every action marked "log" in §5.2, plus:

- logins, logouts, and session and key changes;
- the Cloudflare-login bootstrap closing;
- public tokens minted by a CLI session, or lasting longer than an hour,
  whoever minted them;
- app manifest changes, whether through `PUT /api/apps` or the identity
  headers, with the principal that presented them.

Failed sign-ins are not rows. They go to the Worker's log with the method and
the reason, at most once a second per isolate, where Workers Logs or a tail
can count them; a row per failure, or per minute, would let a flood fill the
log or cost a write per attempt.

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
  There is no option to send those to the log too: it would put an awaited
  write on the trigger path.

The handler writes the log entry after the action succeeds and awaits it, with
`retryDOCall`. If the write still fails, the full entry goes to the Worker's
log and the response still succeeds: the action happened and can't be undone.
It is not written in `waitUntil`, so an entry can't be lost to an isolate that
ends early.

### 8.3 Retention, space and destruction

- **Retention.** 90 days by default (`audit.retention`). A daily alarm
  (through `scaledMs`) deletes older rows in batches. Age is the only reason a
  row is removed.
- **Space.** At 1,000,000 rows, far beyond what people do in 90 days, the
  object stops accepting entries instead of evicting old ones, and raises the
  `audit.full` alert event (P5). Entries refused then go to the Worker's log
  in full, as a failed write does. The actions themselves are not refused: an
  audit log that blocked cancels during an incident would do more harm than
  one that records them in the Worker's log. Raising `audit.retention` or the
  cap is a configuration change; nothing deletes rows to make room.
- **Cost.** One entry is one request to the audit object and three rows
  written: the row and its two index entries. D1 counts an index update as a
  written row [13], and Durable Object SQLite bills rows the way D1 does [12].
  That is about $3 per million audited actions on the paid plan. The log
  takes nothing on the paths a run takes: the run-side fields add bytes to
  existing writes, not rows (§11).
- **Destruction.** The destroy is recorded in the log of the environment that
  served the request, before the walk starts. `destroyEnvironment` wipes the
  audit and `auth` objects of the environment it destroys, in its last step
  with the other per-environment hubs, except when that environment is the
  one that served the request (a deployment destroying its own environment):
  then the walk leaves both in place. The entry that records the destroy, and
  everything before it, survives, and so do the keys, sessions and bootstrap
  closure of a deployment that keeps running; wiping them would sign everyone
  out and reopen Cloudflare login (§4.6). Audit rows still age out with
  retention, and the docs say how to remove either object by hand. Another
  environment's destroy, which only production may run, wipes that
  environment's `auth` object: its keys and sessions end. Because the
  bootstrap is production-only (§4.6), this never opens one. The confirmation
  says what ends.

### 8.4 Shown

- **On the run page**: "Triggered by alice@example.com (Access)", "Canceled
  by key `ci`", "Token completed by webhook (token)", "Replayed by bob → run_…",
  from the run's own fields plus the log's entries for that run
  (`GET /api/audit?target=run:<id>`, open to viewers).
- **Settings → Audit log**, for operators and admins: filter by actor, action,
  target and time, paged by `seq`.
- **Alerts**: `auth.key-created` and `audit.full` are new alert event types,
  off unless a rule names them, so a team can route them to Slack.

There is no route that deletes an entry. Pruning by age is the only removal.

### 8.5 As implemented in P5

- **The cap is `audit.maxEntries`** (default 1,000,000), beside `retention`
  and `ip`. An append that would cross it stores the entries that fit and
  refuses the rest; `audit.full` goes out on the first refusal after the log
  last had room.
- **The row count costs two seeks.** The log keeps `at` from decreasing as
  `seq` grows (an entry from an isolate whose clock is behind takes the time
  of the entry before it), so the prune only ever removes the lowest seqs,
  the range stays contiguous, and its two ends give the count without a
  scan. An emptied log goes on from the last seq it handed out.
- **A listing reads at most 5,000 rows**, so a filter that matches little
  answers a short page with a `next` instead of reading the whole log.
- **`initiator` on the queue item** is a nullable `initiator` column, set
  only for an item a request started. A shard created before it gains the
  column the first time it is handed such an item; an item without one is
  written exactly as before. A nullable column is read the same by an older
  and a newer engine, so it takes no format of its own (a format change
  would also need run objects to climb, which they can't yet). Batch members
  carry it in their existing `options`, and bulk replays name their action.
- **`completedBy`** rides on the token object's delivery row, its kept
  completions and its owed offers, and on the wait's memo write in the run.
- **`ip`** is shown by `GET /api/audit` to admins only. Addresses recorded
  while it was on stay until retention removes their entries.
- **Machine-rate actions fold** (review rounds 1 and 2). A key's or the env
  key's `token.mint` entries for one scope (`run:` and `waitpoint:` by kind,
  `tag:<tag>`, `trigger:<task>`, `runner:<app>`; never a run id), and its
  `run.replay` entries for one run, within one clock hour fold into one entry
  with a `count` and a `last` time: one row rewritten, nothing added to the
  count. A folding row is stored with its fold key (the action, the actor's
  source and id, and the IP address when recorded), and only a row with the
  same key takes a fold: a session that began with a key carries the key's
  id, and must never take a key's actions. A folded entry keeps the longest
  `expiresInMs` and the first `ray`, and `since` matches it by `last`. An
  append that only folded doesn't clear `audit.full`.
  A backend minting an hour-long token per user session would otherwise
  fill the cap in about three months. A person's actions never fold. A
  trigger token's follow token records no mint, since it adds nothing the
  grant can't do and ends with it, so a public trigger path makes no call
  to the log.
- **A public token's holder sees a run's actors by `source` only**, on the
  read and on the live tail (a third socket view, `grant`, which an engine
  that doesn't know it reads as redacted).
- **Every write route declares its actions** in the route table, or why it
  records none, and a test walks the table.
- **A refused Access link exchange** whose session can't be ended records
  `session.orphaned` with the session's public id; the row expires on its
  own and no recheck accepts it. `jwt` makes no session, so it has no login
  to record; the bootstrap closure an `authorize`, `jwt` or Access admin
  makes is recorded as `auth.bootstrap-close`.

## 9. Deploy integrations

### 9.1 `runmill/alchemy`: the default

On `alchemy deploy`, `env()` (both Worker shapes) does what it does today
(the environment is unnamed, `RUNMILL_API_KEY` is generated and kept in state)
and, when it generates the key, two more things (P1c):

- creates a KV namespace for the stage with Alchemy's KV resource and binds it
  as `RUNMILL_LOGIN_KV`, and nowhere else, so `runmill login` works with the
  owner's Cloudflare login. The "Edit Cloudflare Workers" token template that
  deploy tokens usually start from includes Workers KV Storage write [26].
  `env({ login: false })` leaves it out;
- prints, at the end of the deploy, once the Worker's URL is known:

```text
Runmill: the dashboard is at https://jobs.example.workers.dev/admin/runmill
  Sign in:  npx runmill login --url https://jobs.example.workers.dev/admin/runmill
            (uses your Cloudflare login, until you create an admin key)
  Or sign in with Cloudflare Access: RunmillAlchemy.env({ access: { admins: ["you@example.com"] } })
```

An owner who passes their own key (`env({ apiKey })`) knows it, so gets
neither: `runmill login` with that key signs them in (P1b), and nobody is
locked out. How Alchemy prints after a deploy (a stack output, or a log line
once the Worker's URL resolves) is settled in P1c against Alchemy beta.87.
The same lines appear on the dashboard's sign-in screen, so the owner finds
them without the deploy log.

Cloudflare login starts in bootstrap (§4.6): the owner signs in once and
creates an admin key, which P1c ships alongside and which closes it; from P4, the
first admin to sign in through Access closes it too. Until then, any token in
the account with KV write can sign in as admin, and the dashboard's banner
says so.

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
    operators: ["*@example.com"],   // emails or "*@domain"
    sessionDuration: "24h",
  },
})) }
```

- Creates a `Cloudflare.Access.Application` (Alchemy's resource) of type
  `self_hosted` with one public destination per hostname,
  `{host}{basePath}/auth/access`, and an allow policy that includes everyone
  listed in any role.
- Binds `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` (the application's
  audience output) and `RUNMILL_ACCESS_ROLES`. The first admin who signs in
  through it closes the Cloudflare-login bootstrap (§4.6).
- **Hostnames and team.** The Worker's `workers.dev` hostname and custom
  domains are outputs of the Worker, whose `env` this is, so taking them from
  there would be a cycle. P4 takes every hostname, the `workers.dev` one
  included, from an explicit `hostnames` option, and the team from
  `teamDomain`: deriving the `workers.dev` host needs the account's subdomain,
  which Alchemy exposes only as a resource that claims or renames it, and
  `env()` doesn't know the Worker's script name; there is no lookup of the
  Zero Trust organization either. (As implemented in P4.)
- **Account members.** Cloudflare's Worker-level Access can admit "Cloudflare
  account membership" [4]. If the Access policy API exposes that rule to
  self-hosted applications, `admins: "account-members"` becomes the shortest
  way to "log in with your Cloudflare identity"; P4 checks the API.
- Groups (`group:<name>`) come with groups in Access (§4.3), later.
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
  access: { teamDomain: "acme", aud: "…", roles: { admin: ["owner@example.com"] } }, // declares the three text variables
});
```

- `runmill/cf` binds no login namespace: `cf` requires its declared secret,
  so a `cf` owner already knows `RUNMILL_API_KEY`, and `runmill login` with
  that key signs them in.
- `cf` can't create Access applications, so
  `runmill access setup --url <mount> --admins you@example.com` does it with
  the Cloudflare API and the user's token, then prints the `access` block
  above (P4).

### 9.4 Wrangler and `runmill init`

`runmill init` keeps adding what it adds. A Wrangler user sets their own key,
so `runmill login` with that key (proof 1) opens the dashboard signed in, with
no namespace. A team whose key only CI can read may bind a dedicated
namespace by hand; the docs say how, and what KV write then allows (§4.6).

### 9.5 The locked-out owner, end to end (P1c)

1. CI runs `alchemy deploy`. The Worker gets a generated key (in CI's state),
   the `RUNMILL_LOGIN_KV` namespace and the message.
2. The owner opens the dashboard. The sign-in screen shows
   `npx runmill login --url <this mount>`.
3. The owner runs it in a terminal signed in to Cloudflare
   (`wrangler login`). The CLI finds the Worker and its namespace through the
   Cloudflare API, writes the entry, signs in, opens the sign-in link, and
   keeps its CLI session.
4. The dashboard exchanges the link and is signed in as admin, with a banner
   saying Cloudflare login is open and what that allows.
5. The owner creates an admin key for themselves (Settings → API keys, or
   `runmill keys create`), which closes Cloudflare login for good and ends
   the Cloudflare sessions; the dashboard and the CLI sign in again with the
   new key. From P3 they create keys for CI and apps; from P4 they can switch
   to Access with one option.

If the response that carries the first admin key is lost, the bootstrap is
already closed and the Cloudflare sessions have ended, so the owner has no
key. The recovery is the root of trust: set a key with `env({ apiKey })` and
deploy.

## 10. Compatibility and migration

### 10.1 With no `auth`

Behavior stays as today: `RUNMILL_API_KEY` is the admin key, public tokens and
completion URLs work unchanged, open mode and `RUNMILL_OPEN=loopback` behave
as the hardening pull request leaves them, and production stays locked until
a key is set. What changes regardless of configuration:

| Change | Phase | Who notices |
| --- | --- | --- |
| The dashboard keeps a session cookie instead of a stored key, and migrates the stored key on first load | P1b | Nobody has to do anything. **Remember on this device** goes away: sessions last 24 hours. |
| Cross-site writes and upgrades that rely on a cookie are refused | P1b | Nobody: only the dashboard uses the cookie, from its own origin. |
| A request whose `Bearer` no method accepts gets 401 even when it also carries a session cookie | P1b | A browser tool that sends a stale key while its user is signed in to the dashboard. |
| `POST /api/tokens` and the trigger's `token` refuse ambient principals | P1b | Nobody: only the dashboard is ambient, and it stops relying on both in the same phase. |
| The CLI sends a key from the environment or the dev files only to the URL configured beside it | P1b | A script that passes another `--url` with the key in the environment: it sets `RUNMILL_URL` or passes `--key` (§10.3). |
| The Alchemy default binds a login namespace when it generates the key | P1c | A deploy token without Workers KV write; `login: false` leaves it out. |
| Tokens minted below admin, by either route, last at most 24 hours | P2 | Nobody yet: today only admins mint. |
| Run snapshots gain `initiator` and `canceledBy`, and redacted responses gain `redacted` | P5, P2 | Additive fields. |
| App URLs must be `https:` in production, or a connected runner's own `connect:<app>`; one queue's settings are declared in one place; task ids exclude `::` | P3 | An app served over plain HTTP in production, or one that declares settings for a queue the Worker declares too. |

### 10.2 Each client

- **`runmill/client`**: unchanged (bearer key). P6 adds an optional `fetch`
  for service bindings, and `apiKey` becomes optional only when `fetch` is
  given.
- **The CLI**: `--url`, `--key` and the variables work as before, except that
  from P1b a key the CLI didn't get from `--key` goes only where it was
  configured to go. Today `RUNMILL_API_KEY` goes to whatever `--url` names,
  so a look-alike URL in a pasted command collects it (T24). From P1b, the
  environment's key goes only to the environment's `RUNMILL_URL`, the dev
  files' only to their `RUNMILL_URL` or the dev server the project implies,
  and either to a loopback URL, compared as §3.6 normalizes them. Elsewhere
  the CLI sends `--key` or a CLI session stored for that mount, or says how
  to pass one. Precedence: `--key`, the environment's key, a stored CLI
  session, the dev files' key. New commands: `login`, `logout [--all]`,
  `whoami`, `keys`, `access setup`.
- **The dashboard**: same URL. The sign-in screen replaces the key prompt.
- **Apps and runners**: unchanged. They keep the env key for the API and the
  signing secret for the protocol. Named keys with app grants are optional
  (P3). From P3 the pool closes a runner's socket when its grant expires, and
  the runner reconnects with a fresh token, as every released runner already
  does after a close (§5.4).
- **Public tokens and signed completion URLs**: unchanged format, lifetime and
  verification. From P1b, ambient principals can't mint them; from P2,
  minting needs operator, which the env key (admin) exceeds.
- **`runmill/react`**: unchanged.

### 10.3 What breaks, and when

Nothing that authenticates today stops authenticating, except a CLI command
that would send an environment key to a URL it wasn't configured for, and no
stored data changes shape: the `dataRole` stamps and the audit fields are
additive,
and the pool's runner table, which P3 keys by app, holds only connected
runners, which reconnect on any deploy anyway. The change to `force` is the
hardening pull request's (§1.8). The deliberate changes in these phases, each
under **Upgrading** in the alpha that ships it:

- **A `Bearer` decides alone (P1b).** A request that sends a credential
  Runmill doesn't accept is refused even if a cookie would have let it in.
  An Upgrading note, not `!`: no supported client depends on the fall-through.
- **The CLI binds a key to its URL (P1b).** A script that sets
  `RUNMILL_API_KEY` and passes another URL with `--url` sets `RUNMILL_URL`
  instead, or passes `--key`. That breaks a working script, so P1b's commit
  carries `!` and a `BREAKING CHANGE:` footer.
- **The Alchemy default gains a KV namespace (P1c)**, only when it generates
  the key, which needs a deploy token with Workers KV write. The usual
  template has it [26], and `login: false` is the way out. An Upgrading note.
- **App isolation (P3)** refuses `http:` app URLs in production, a manifest
  that declares settings for a queue the Worker or another app owns, and
  manifest task ids with `::`. Each can break a working setup, so P3's commit
  carries `!` and a `BREAKING CHANGE:` footer that names each case and its
  fix, as AGENTS.md asks.

Phases land in successive alphas after `0.1.0-alpha.2`, one or more per
alpha, in the order of §12.

## 11. Cost and performance

### 11.1 Per request

| Credential | CPU | Durable Object calls | Notes |
| --- | --- | --- | --- |
| Env key | a SHA-256 and a constant-time compare | 0 | the compare is the hardening pull request's |
| Public token | an HMAC verify (key cached) | 0 | unchanged |
| Stored key | a checksum and a SHA-256 | 0 when cached; 1 per key per isolate per 60 s | |
| Session or CLI session | a SHA-256 | 0 when cached; 1 per session per isolate per 60 s | about 1 to 5 a minute for an open dashboard tab |
| Cloudflare login (P1c) | a SHA-256 | 1 `auth` call per sign-in | plus 1 KV read; none once the isolate knows the bootstrap is closed |
| Bootstrap state (P1c) | | 0 in steady state; while open, 1 per isolate per 60 s | for `/api/auth/methods` and the banner |
| `authorize` | whatever the app does | the app's | about 6 per 12 s poll per open tab |
| `jwt`, Access | one signature verify (RS256, well under a millisecond) | 0 | one JWKS fetch per isolate per 10 min |
| Internal | none | 0 | |
| CSRF check | header comparisons | 0 | |
| Redacted run read | an allowlist copy | 0 for a Worker task; for an app task, 1 apps-hub call per task per isolate per 60 s (the manifest's `dataRole`) | the stamp rides on the run read |
| WebSocket upgrade below admin | | +1 light call to the run object being subscribed to | admins and token holders need none |
| Socket deadline | a comparison per frame sent | 0 | runner sockets too, from P3 |

On the Workers Free plan, Durable Objects get 100,000 requests a day [12]. An
open dashboard tab's session rechecks come to a few thousand a day, which is
worth knowing there and negligible on the paid plan.

Caches in the isolate are bounded: sessions 1,000, keys 1,000, negative
entries 1,000, JWKS key sets 8, app `dataRole`s 1,000, each LRU, plus the
bootstrap state. They live in the Worker, not in an engine object, so
AGENTS.md's `noteGauge` rule doesn't apply to them. The `auth` and `audit`
objects keep nothing in memory beyond a request.

### 11.2 Per action

| Action | Extra |
| --- | --- |
| An audited action | 1 call to the audit object, 3 rows written |
| A trigger or replay (`initiator`, the `dataRole` stamp) | bytes on the queue item and the run record; 0 rows |
| A batch member's outcome (its stamp) | bytes on the outcome row; 0 rows |
| A cancel (`canceledBy`) | bytes on the run's status write; 0 rows |
| A completion (`completedBy`) | bytes on the token's and the run's existing writes; 0 rows |
| A login | 1 to 2 `auth` calls; a few rows; a Cloudflare login adds 1 KV read and 1 KV delete |
| A runner's reconnect when its grant expires (P3) | 1 token mint and 1 registration per runner per 24 h, as on any reconnect |

### 11.3 What needs the local compares

AGENTS.md asks for both local compares on performance claims. These phases
make none, but they touch measured paths, so each pull request attaches the
output of `bun run ledger:compare` (Layer 1) and `bun run sim:compare`
(Layer 2), run from `packages/engine`:

| Phase | Touches | Expected |
| --- | --- | --- |
| P1a | the handler's request path; forwarded upgrades | no change to rows, requests or calls on any object |
| P1b | a new `auth` object; the run and tag objects' socket code (the deadline) | no change to rows or requests on any object a run touches; Layer 2 confirms no memory growth (the deadline lives in the socket's attachment) |
| P1c | the handler's request path (`rmk_` lookups); the `auth` object | no change to rows or requests on any object a run touches |
| P2 | run creation and replay (the `dataRole` stamp); batch outcome rows; the run and tag objects' broadcast and upgrade code | **zero extra rows**: the stamps ride on existing writes; Layer 2 confirms no memory growth (a view per socket attachment, serialized once per view) |
| P3 | the pool's runner table, placement and grant expiry; the `auth` object | no change to rows or requests per pass (the ledger's apps use the env key) |
| P5 | run creation, cancel and token completion | **zero extra rows** in every scenario: the new fields must ride on existing rows. A new row here, more than a tenth of a warm run's writes, fails the design |

P4 and P6 don't touch engine objects. No phase needs a deployed A/B; the
fields in P2 and P5 are verified by the ledger's exact row counts.

## 12. Implementation plan

Each phase is one pull request with its tests and docs, and is merged before
the next starts. The hardening pull request (#57, §1.8) lands first. P1 is
split in three. P1a, which every later phase builds on, changes no behavior
and is small enough to review line by line. P1b brings sessions. P1c brings
the Cloudflare proof together with the admin keys that close it, so no
release opens the bootstrap without a way to close it.

### P1a: `authenticate()` and the route table

`fix(sdk): authenticate every request into a principal or a grant, against one route table (#53)` (a fix, not a refactor: it refuses a few inputs that pass today, such as a scheme-less `Authorization` beside a valid `?token=`)

- **Handler**: `authenticate()` returns `{ principal?, grant? }` by the order
  in §3.3, with what exists today: the env key, public tokens and open mode.
  That includes the `Bearer` rule and the one-token rule for `Authorization`,
  the strict public-token parsing (three parts, Runmill's header), the pass
  routes and executor socket outside `authenticate()`, and the mount's public
  URL (§3.6). The route table of §5.2, with each route's role declared; every
  principal is admin in P1a, so nothing behaves differently, except that a
  malformed public token (four parts, another header) or `Authorization`
  value (empty, repeated, no scheme) is refused and the `Bearer` scheme
  matches in any case, which the pull request says in its body. Every upgrade
  forwarded to an object is rebuilt with only the query parameters the
  handler sets, and without client copies of the headers the objects trust
  (§6.4).
- **No** dashboard change, no new object, no new route.
- **Tests**:
  - precedence: each explicit credential; an invalid one never falling
    through; `Basic` not stopping open mode or a token;
  - `Authorization` values: empty, two headers, a bare token with no scheme,
    the scheme in lower case;
  - route-table coverage: every matched route has a requirement;
  - public-token parsing: four parts, another header;
  - forwarded upgrades: a client's `env`, `tag`, `pool` and trusted headers
    never reach an object; the executor socket keeps its `ticket` and `pass`.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P1b: sessions, CSRF and `runmill login` with a key

`feat(engine,sdk,dashboard,cli)!: browser and CLI sessions, CSRF checks, and runmill login with a key (#53)`,
with a `BREAKING CHANGE:` footer for the CLI's key binding (§10.3).

- **Engine**: the `auth` role (`${env}:auth:hub`) in `naming.ts` and its
  parse; sessions and sign-in links; the pruning alarm through `scaledMs`;
  the destroy walk wipes it, except on a self-destroy (§8.3). The run and tag
  objects keep a deadline per socket (§6.4).
- **Handler**: sessions and CLI sessions in the order; the cookie (§7.3); the
  routes `/api/auth/methods`, `/me`, `/login` (one explicit credential or
  link, §4.6), `/logout`, `/api/sessions`, and `{mount}/login`; the CSRF and
  upgrade checks for the cookie (§7.6); 503 when the `auth` object can't be
  reached (§7.2); `POST /api/tokens` and the trigger's `token` closed to
  ambient principals (§5.3).
- **Dashboard**: the sign-in screen with **Paste an API key**; the migration
  from stored keys (§7.8); the link exchange, once per page load; live tails
  over the cookie that reconnect on 4001; **Sign out** and **Sign out
  everywhere**; **Settings → Sessions**; an open-mode banner.
- **CLI**: `login` with a key, `logout [--all]`, `whoami`, the credentials
  file, and keys bound to their URL (§10.2).
- **Docs**: dashboard (sign-in, sessions, the cookie and host logs), deploy
  (sessions, the WAF rule), HTTP API (auth routes, 401, 403 and 503 bodies),
  CLI reference, CHANGELOG with the CLI's breaking change.
- **Tests**:
  - precedence with cookies: a `Bearer` nobody accepts beside a valid cookie
    is 401; `Basic` beside a cookie uses the cookie;
  - the cookie: name, attributes and hash at a custom path, a root mount,
    behind `RUNMILL_PUBLIC_URL`, and on `http://localhost`; two values refused
    without a lookup;
  - lifetimes, with a fake clock: absolute expiry; the 60 s recheck; a
    recheck against an unreachable `auth` object answering 503, never a
    cached principal; unknown values cached as unknown;
  - revocation: logout and `logout --all` reaching other isolates within the
    window; env-key rotation ending its sessions; an admin revoking another's
    session;
  - `POST /api/auth/login`: two inputs at once refused; a link replacing an
    existing cookie and ending its session; a grant refused;
  - CSRF: same origin, a foreign origin, `null`, `Sec-Fetch-Site` only,
    neither header, a bearer from a foreign origin, a cross-site upgrade;
  - socket deadlines: no frame after the deadline, close with 4001, the
    dashboard reconnecting;
  - links: single use, expiry, the fragment, a doubled exchange under
    StrictMode;
  - tokens: `POST /api/tokens` and the trigger's `token` refused to a cookie;
  - the migration: the key deleted on a 2xx and a 401, kept on a 503, a
    network error and a 404 (unit, and end to end in `test-e2e`);
  - the CLI: the key proof against a mock server; the credentials file's mode
    and precedence; an environment key not sent to another `--url`, and sent
    to its own `RUNMILL_URL` and to loopback;
  - the destroy walk wiping the `auth` object, and keeping it on a
    self-destroy.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P1c: the Cloudflare proof and admin keys

`feat(sdk,dashboard,cli): sign in with Cloudflare credentials on a fresh deploy, and admin keys that close it (#53)`

- **Engine**, in the `auth` object: the bootstrap closure, spent verifier
  hashes, and admin keys (hash, id, name, creator, times, revocation).
- **Handler**: `rmk_` keys in the order, with the checksum and the isolate
  cache; the Cloudflare proof in `POST /api/auth/login` (§4.6); `/api/keys`
  (`GET`, `POST`, `DELETE`; every key admin); `POST /api/auth/cloudflare/close`;
  the bootstrap state cached per isolate and reported by `/api/auth/methods`.
- **Dashboard**: the bootstrap banner; **Settings → Sign-in**, to close it;
  **Settings → API keys**: create an admin key, shown once, then sign in with
  it; list; revoke. Both say first that closing ends every Cloudflare
  session, the admin's own included.
- **CLI**: `login` with Cloudflare credentials (the Worker and namespace
  found through the API, `--worker`, `--namespace-id`, the retry with a new
  verifier); `keys create|list|revoke`, where creating the first admin key
  replaces the CLI's Cloudflare session with one from the new key.
- **Integrations**: `runmill/alchemy` provisions and binds `RUNMILL_LOGIN_KV`
  only when it generates the key, and prints the message (§9.1).
- **Docs**: alchemy (the locked-out owner), deploy (the login namespace, and
  what KV write allows while the bootstrap is open), CLI reference, HTTP API
  (keys, closing), CHANGELOG.
- **Tests**:
  - the proof: a valid login; a look-alike host refused before any write; an
    entry for another audience refused; the public URL and the request's own
    `workers.dev` origin both accepted as the audience; an entry whose `exp`
    has passed or is too far away; a replayed verifier; a missing entry
    answered with a new-verifier retry; `--namespace-id`;
  - the bootstrap: open only with the binding; closed by the first admin key
    and by hand; closing deleting every Cloudflare session, the closer's
    included; staying closed when the binding, the env key or the
    configuration changes; a closed isolate making no KV read;
    `/api/auth/methods` making no `auth` call once warm;
  - keys: create, list, revoke (effective after the cache window); checksum
    rejection without I/O; no secret at rest;
  - the CLI against a mock Cloudflare API; `env()` binding the namespace only
    on a deploy that generates the key.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P2: roles, redaction and `authorize`

`feat(engine,sdk,dashboard): viewer, operator and admin roles, payload redaction, and the authorize hook (#53)`

- Enforce the role table; filter bulk actions admin-only; the minting rules
  of §5.3 on both routes: the effective `dataRole`, a 404 below admin for an
  unknown run or task, the 24-hour cap, no `token` for a deduplicated run
  below admin, and minting only when a token is returned and a signing
  secret exists.
- `authorize` and `loginUrl`/`logoutUrl`, with the `Bearer` rule
  (`via: "header"`); `runmill/effect`'s `Authorizer` and `authorizer`; the
  Effect mount passes it through, and open mode is decided after it (§4.1).
  The first admin it signs in closes the bootstrap (§4.6).
- Redaction (§6): projections in `@runmill/engine`; the handler applies them
  to every route in §6.2, writes included; the `dataRole` stamp at run
  creation, on replays (the stricter of the source's and the task's) and on
  batch outcome rows; `runHeader()` and per-socket views in the run object,
  with a missing view redacted; `dataRole` on `task`, `schedule`, Effect
  tasks and app manifests; `redacted` in responses and in `runmill/client`.
- The dashboard hides what a role can't do.
- **Tests**: table-driven over every route for each role and each grant; the
  response-shape test of §5.2 for each route, role and `dataRole`, the bulk
  `confirm`, `abort` and `kick` and the alert `ack` and `snooze` responses
  included; projection snapshots per shape, including a field added to the
  snapshot type that must stay hidden (the allowlist test); a redacted socket
  receives no output, log, stream or metadata frame while an admin socket on
  the same run does; an upgrade forwarded without a view is redacted;
  `dataRole` for a Worker task, an app task, a task no longer deployed, and a
  run created before P2, with the stamp raised and lowered; a replay and a
  bulk replay of a run stamped above its task's current role; batch outcomes
  judged by their stamps; a bulk member and an alert group with no task;
  schedule pause and resume; minting `run:` and `trigger:` below the
  effective `dataRole`, for a run with no object, and for an unknown task;
  the 24-hour cap on both routes; the trigger's `token` for a deduplicated
  run, below the `dataRole`, and with no signing secret (the run still
  starts); `authorize` returning null, throwing, `via: "header"`, and a
  cookie answer beside a `Bearer`; its first admin closing the bootstrap; the
  Effect layer in and out of open mode.
- **Compares**: Layer 1 (zero extra rows for the stamps) and Layer 2 (run and
  tag object code).

### P3: scoped keys and app isolation

`feat(engine,sdk,dashboard,cli)!: scoped keys, isolation between apps, and envKey: false (#53)`,
with a `BREAKING CHANGE:` footer for the app isolation rules (§10.3).

- Keys below admin, expiry, `PATCH /api/keys/:id` and `lastUsedAt`; app
  grants, which need at least `operator`, with admins holding every grant;
  `runmill keys` with `--role`, `--apps` and `--expires`; `envKey: false`
  with the signing-key requirement (§3.5).
- App grants and isolation (§5.4): the authorized app in the pool socket,
  instances keyed by app and placement by the task's app; the grant's `exp`
  in the socket's attachment, closing with 4001; manifests checked against
  the principal and the header, and a URL header without an app refused; app
  URL rules (`https:`, or exactly `connect:<app>` in `PUT /api/apps`) and
  fetch limits; queue ownership, freed by `DELETE /api/apps`, and the `::`
  rule; parentage by the parent run's app; a grant as the data role of its
  app's tasks.
- **Tests**: create, list, expire and revoke below admin; two keys with one
  name; a viewer key with grants refused; app grants for registration,
  identity headers, runner tokens and parentage, with a parent run of another
  app's task refused; a key granted an app reading that app's runs whole and
  another app's redacted; a runner registering as another app; a reused
  instance id from another app; a pass offered only to its app's runners; a
  manifest naming another app; app URLs (`http:` in production, a private
  address, a redirect, a slow or oversized answer, `connect:` for the
  manifest's own app, for another app, and in the header); a manifest
  declaring another owner's queue, and the queue free again after
  `DELETE /api/apps`; a task id with `::`; a runner socket closed at its
  grant's expiry, the runner reconnecting with a fresh token, and its pass in
  flight unaffected; sessions ending when their key is revoked or when
  `envKey` turns false; `envKey: false` without a distinct signing key;
  `lastUsedAt` throttling.
- **Compares**: Layer 1 and Layer 2, expected unchanged.

### P4: `jwt` and Cloudflare Access

`feat(sdk,dashboard,cli): sign in with Cloudflare Access or any JWT issuer (#53)`

- `jwt` with `jose`'s remote key set, and `from.ambient` (§4.2); the Access
  preset; the login path with email roles; `/auth/access/cli` with its
  refusals; the `return` rules; the navigation requirement; signing out of
  both; Alchemy `env({ access })`; `runmill access setup`; the CLI through
  `cloudflared`; the first admin through Access or `jwt` closing the
  Cloudflare-login bootstrap.
- **Tests** against a local JWKS server (through an injected fetch) with
  RS256, ES256 and Ed25519 keys: `alg: none` and HS256 signed with a public
  key refused; a `jku`, `x5u` or `jwk` header ignored; a wrong `aud` or
  `iss`; `audience: null` without `requiredClaims` refused at load; a future
  `iat`; clock tolerance at both edges; an unknown `kid` refetched once, then
  the cooldown; no usable keys answered with 503 and no fall-through; role
  claims with dots and `__proto__`; a proxy-filled `Authorization` marked
  `ambient` meeting the CSRF check; the Access path's session expiry capped
  by `exp`; `return` values (`//evil`, `/\evil`, `..`, another origin); a
  `fetch()` to the login path refused; the CLI route refusing `Origin`,
  `Referer`, `Sec-Fetch-*` and `CF_Authorization`, and capping its session at
  `exp`; emails in mixed case; the first admin through Access or `jwt`
  closing the bootstrap; Alchemy's resource graph for `access`.

### P5: the audit trail

`feat(engine,sdk,dashboard): an audit trail of who did what (#53)`

- The `audit` role and its alarm; `initiator`, `canceledBy` and
  `completedBy` in the engine; entries from every route marked "log", token
  mints and manifest changes; the `/api/audit` route; the run page's activity
  and **Settings → Audit log**; the `auth.key-created` and `audit.full` alert
  events; `audit.ip`.
- **Tests**: table-driven, one entry per audited route; `initiator` for each
  way a run starts; machine triggers kept off the log; retention with a fake
  clock; the cap refusing entries without evicting any, raising `audit.full`,
  and leaving actions working; permissions on `/api/audit`; the destroy walk,
  including a deployment destroying its own environment and the entry
  surviving.
- **Compares**: Layer 1 (must show zero extra rows) and Layer 2.

### P6: service bindings

`feat(sdk): service bindings and same-Worker calls as internal principals (#53)`

- `RunmillInternal`; `auth.internal` on `createRunmill` only;
  `runmill/client`'s `fetch` option.
- **Tests**: off without `auth.internal`; `props.role` capped, and absent;
  the default export ignoring a header that claims to be internal; a
  `ctx.exports` loopback call; the typed client over a binding; the audit
  actor `internal:<caller>`.

### Later

Not scheduled; each is its own pull request when it is wanted:

- Access as a gate, with the CLI sending `cf-access-token` on every request;
  Access service tokens; groups through `get-identity` (§4.3).
- Keys declared at deploy time (`RUNMILL_KEYS`, hashes only), for keys wired
  between resources in one stack. Alchemy's `makeRandom` doesn't produce the
  `rmk_` format, so the integration would draw the random part from it and
  add the prefix and checksum itself.
- A standing Cloudflare login (`cloudflareLogin: { role }`), open whatever
  else is configured, with its role named in code, where the deployment's own
  review sees it (§4.6).
- A read audit for run data whose `dataRole` is admin (§15.3).
- `runmill/react` subscriptions that reconnect with a fresh token, after
  which token sockets get a deadline at the token's expiry (§6.4).
- A protocol secret per app, and roles per app (§13, §5.4).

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
- **A session cookie scoped to the mount's path** (`__Secure-`, the first
  revision). It kept the cookie away from the host app's routes, but a
  sibling subdomain could set a same-named cookie with `Domain=` and a longer
  path, which browsers send first, and telling the two apart needed lookups
  of every value and a rule for conflicts. `__Host-` with `Path=/` removes the
  problem (§7.3).
- **A keyed MAC in Runmill secrets**, so the handler could reject a made-up
  value without a lookup. In keys it would tie every key to a server secret
  whose rotation ends them all; in sessions alone it would still leave
  made-up keys costing a lookup, and need a key in every isolate (§7.9). The
  negative cache and the WAF bound the cost instead.
- **A nonce, or a Worker-issued challenge, beside the verifier** in the
  Cloudflare proof (the first and second revisions). One secret does both
  jobs when the entry's key is its hash, and the entry's audience and the
  spent hash close relay and replay (§4.6).
- **A Cloudflare login that yields `operator` by default.** It would close
  the KV-write risk for admin, but leave the locked-out owner unable to create
  keys or set up Access, which is what the proof is for. Bootstrap-only admin,
  closed by the first admin key, which ships with it, keeps the fix
  and bounds the risk.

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
   between a session cookie and a key, and a `Bearer` that no method accepts
   is a 401 rather than a fall-through (§3.3).
2. Methods the browser presents on every request don't create a Runmill
   session (§7.1).
3. Browser sessions last 24 hours with no idle timeout (8 hours from a
   Cloudflare login), and **Remember on this device** goes away (§7.4).
   Changed in round 2: there was a 1-hour idle timeout.
4. Bulk actions over a selection are operator; over a filter, admin (§5.1).
5. Identifiers (tags, keys, `externalId`) stay visible to viewers (§6.5).
6. The Alchemy default gains a dedicated `RUNMILL_LOGIN_KV` namespace, only
   when it generates the key, rather than becoming Access. Cloudflare login
   is admin and bootstrap-only, and P1c ships it with the admin keys that
   close it for good (§4.6, §9.1). Changed in round 2: a standing Cloudflare
   login moved to Later.
7. The session cookie is `__Host-` with `Path=/`, so the host app's routes
   receive it too (§7.3).
8. Public tokens minted below admin, by `POST /api/tokens` or a trigger, last
   at most 24 hours (§5.3).
9. A flood of made-up credentials is left to the negative cache and a WAF
   rule, with no budget per isolate and no MAC in session values (§7.9). New
   in round 2.
10. Roles stay environment-wide: an app grant isolates acting as that app and
    reading its tasks' data, not operations on other apps' runs (§5.4). New
    in round 2.
11. The CLI sends a key from its environment only to the URL configured
    beside it, which breaks a script that passes another `--url` (§10.2,
    §10.3). New in round 2.
12. Names: `dataRole`, `RunmillInternal`, the `rmk_`/`rmc_`/`rms_`/`rml_`
    prefixes, `RUNMILL_LOGIN_KV`.

## 15. Review rounds

Two reviewers, Fable and Gemini, reviewed each revision independently. Their
findings, merged, are answered here so the next round can check each one.
Problems they confirmed in today's code are fixed by the hardening pull
request (§1.8), not deferred to a phase. Resolutions are stated as the design
now stands.

### 15.1 Round 1

| # | Finding | Now | § |
| --- | --- | --- | --- |
| 1 | `runmill login` could be relayed | The CLI finds the Worker and its namespace through the Cloudflare API; the entry names the mount, and its hash is spent once | 4.6 |
| 2 | Any KV-write token became production admin | Bootstrap-only, only with a generated key, closed for good by the first admin key; a dedicated namespace; shorter sessions | 4.6, 9.1 |
| 3 | The Access CLI route turned an ambient cookie into a bearer | Refuses browser requests; ends at the assertion's `exp` (P4 dropped the `cf-access-token` requirement, §15.3) | 4.3 |
| 4 | `dataRole` could be bypassed through tokens and the schedule routes | Mints need the effective `dataRole`; every response, writes included, projected and tested | 5.2, 5.3, 6 |
| 5 | An `Authorization` header fell through to cookies or Access | A `Bearer` decides alone; `authorize` takes one only `via: "header"`; 503 without keys | 3.3 |
| 6 | Cookie tossing and session fixation | `__Host-` with `Path=/`; two values refused without a lookup | 7.3 |
| 7 | WebSockets outlived logout and revocation | A 15-minute deadline per socket; Runmill's clients reconnect on 4001 | 6.4 |
| 8 | App-scoped keys didn't isolate apps | Sockets bound to their app; manifests, URLs, queues and schedules checked; runner sockets close when their grant expires | 5.4 |
| 9 | No signing secret without the env key, and `envKey: false` still signed | `RUNMILL_SIGNING_KEY` required then; the fixed fallback only in open mode | 3.5 |
| 10 | The audit trail could lose entries | No eviction; the destroy's entry survives; mints and manifest changes audited | 8 |
| 11 | Operators could act on an unbounded filter | Filter actions, and their confirmation, are admin | 5.1 |

Round 1's follow-ups, nits and simplifications are folded into the sections
they concern.

### 15.2 Round 2

Fable found P1a ready and one scope blocker in P1b. Gemini found P1 ready and
five blockers in the P2 and P3 specs. Decisions D1 to D4 were made under the
maintainer's direction to do it right. Each item, and its resolution:

| # | Finding | Resolution | § |
| --- | --- | --- | --- |
| D1 | Nothing closed the bootstrap until P3, so any KV-write token was admin on every Alchemy default for two releases | Split: P1c ships the Cloudflare proof with the admin keys that close it. The namespace comes only with a generated key. The closure is a row, written by the first admin key, a click, or the first admin through `authorize`, `jwt` or Access, and nothing deletes it. | 4.6, 9.1, 12 |
| D2 | The Worker-issued challenge was free to get, so it bounded no cost | Cut, with its route, `rmh_`, the HKDF key and login's need for a signing secret; the entry's `aud` and a single-use spend of its hash close relay and replay. Gemini's follow-ups: the audience is the public URL or the request's own origin, which covers `workers.dev` (2); the namespace lifts the lock and needs no secret (3). | 4.6, 3.5 |
| D3 | A browser idle timeout teaches people to keep the key at hand | Cut, with the poll header; 24 h absolute and the 15-minute socket deadline remain. Moots Fable's F8. | 7.4 |
| D4a | The runner `renew` frame and its older-SDK exemption | Cut: 4001 at the grant's `exp`, and runners reconnect with a fresh token, as every version already does. Fixes Gemini's 5b. | 5.4 |
| D4b | Stale sessions while the `auth` object is slow | Cut: 503 while it can't be reached; revocation within 60 s. | 7.2 |
| D4c | `loginEpoch` and `/end-sessions` | Cut: closing the bootstrap deletes the Cloudflare sessions in one statement. | 4.6 |
| D4d | A standing Cloudflare login | Moved to Later; the `cloudflareLogin` field is gone. | 4.6, 12 |
| D4e | The lookup budget, a cheap sign-in denial (Fable's F6) | Cut, for the negative cache and a WAF rule; no MAC in session values, which would still leave made-up keys costing a lookup. | 7.9 |
| G1 | The trigger route minted `run.publicAccessToken` with any lifetime | No `token` to an ambient principal (P1b); below admin, the 24 h cap, the `dataRole`, and none for a deduplicated run, as #57 does for grants; tokens over 1 h audited; minted only when returned and signable, so a trigger never fails for lack of a secret. | 5.3 |
| G2 | A replay took the task's current `dataRole` | Stamped with the stricter of the source's stamp and the current setting, single and bulk. | 6.3 |
| G3 | Alert `ack`/`snooze` and bulk `confirm`/`abort`/`kick` returned unredacted records | Projected as their `GET`s are, and marked in §5.2; the shape test covers write responses. | 5.2, 6.2 |
| G4 | `POST /api/tokens` judged `run:` by the task, and minted for ids nobody knows | The run's effective `dataRole` through `runHeader()`; a run with no object, or a task nobody serves, is a 404 below admin. | 5.3 |
| G5a | `https:`-only app URLs broke connected runners' `connect:<app>` | `PUT /api/apps` accepts exactly `connect:` plus the manifest's app; the URL header never takes `connect:`. | 5.4 |
| F2 | The migration deleted the key on any answer | Deleted on a 2xx or a 401 only. | 7.8 |
| F3 | A self-destroy wiped `auth:hub`, reopening Cloudflare login | Kept, as `audit:hub` is; another environment's destroy says what it ends. | 8.3 |
| F4, F5 | App grants and data roles; roles per app; parentage | A grant meets its app's tasks' `dataRole`; roles stay environment-wide, said plainly; parentage needs the grant of the parent run's app. | 4.5, 5.4 |
| F7 | Forwarded upgrades passed the client's query to objects | Rebuilt with only the handler's own parameters, in P1a. | 6.4 |
| F9 | A proxy-filled `Authorization` counted as explicit | `jwt.from.ambient`. | 4.2 |
| Gemini 1 | `/api/auth/methods` called the `auth` object | Bootstrap state cached per isolate: closed for good, open for 60 s. | 4.6 |
| Gemini 4 | Precedence in `POST /api/auth/login` | One input per request; a login that sets a cookie replaces the old one and ends its session; a grant never signs in. | 4.6 |
| Gemini 5 | Batch outcomes carried no stamp | `BatchOutcomeRow` carries its member's stamp, and §6.2 lists its real fields. | 6.2, 6.3 |
| Gemini 6 | App rules | A URL header needs the app header; admins hold every grant; grants need `operator`; `DELETE /api/apps` frees the app's queues. | 4.5, 5.4 |
| Gemini 7 | Ambient principals could mint until P2 | Both token routes closed to them in P1b, when cookies arrive. | 5.3, 12 |
| Nits | | A `Bearer` value must be one token, and a bare token without a scheme is a 401 (§3.3); the replay sentence was wrong: a replay's errors quote only the caller's payload (§6.2); interrupted passes have no reason (§6.2); closing tells the closer it ends their own session (§4.6); `--namespace-id` (§4.6); the CLI's environment key is bound to its URL, in T24 (§10.2). | |

### 15.2a Final check (before merge)

| # | Finding | Resolution | Section |
| --- | --- | --- | --- |
| N1 | The closure was per environment while the namespace is per Worker, so a branch environment on the same Worker opened its own bootstrap, and (before the handler hardening) could destroy production and reopen its closure | The bootstrap is production-only; only production may destroy another environment (since §1.8's hardening); another environment's destroy never opens a bootstrap | 4.6, 8.3 |
| N2 | A lost response carrying the first admin key leaves the owner with no key | Recovery stated: `env({ apiKey })` | 9.5 |
| N3 | "Never a look-alike's origin" was absolute | Qualified: a service binding or another Worker's `fetch` can carry any URL, which needs deploy rights (B5) | 4.6 |
| N4 | Saturating the `auth` object now ends sessions and named keys within 60 s | Stated; the env key survives | 7.9 |
| N5 | A WAF rule over all of `{mount}/api/*` throttles app servers behind one IP | Scoped to `/api/auth/*` and 401 responses | 7.9 |
| N6 | P1a refuses a few inputs that pass today | Titled `fix(sdk)` | 12 |

### 15.3 Open items

- **Access and `cf-access-token`.** Cloudflare documents the header as how a
  CLI presents its token [29], and documents forwarding
  `Cf-Access-Jwt-Assertion` to the origin [1], not this header. Requiring it
  would add nothing (any client can set a header) and would break CLI sign-in
  if Access strips it, so the route doesn't (decided in P4's review). The CLI
  still sends it, and the route relies on its refusals of browser requests
  and on the assertion Access attached.
- **The bindings API.** The script settings endpoint that lists bindings is
  marked deprecated [30]. P1c uses whichever current endpoint returns the
  active deployment's versions with their bindings.
- **Departures from the reviews' wording**, each argued in place:
  - bootstrap closes on a key with the `admin` role, not on any named key,
    because a lower-role key isn't a way back in for the owner (§4.6);
  - the no-fall-through rule covers `Authorization: Bearer` and bare tokens,
    not every `Authorization` header, because a browser sends `Basic` by
    itself to a site behind HTTP authentication, and a rule over every scheme
    would lock such a site out of the dashboard (§3.3);
  - the internal entrypoint needs `auth.internal` on the target, rather than
    accepting `props.role` alone, because any deployer in the account can set
    props (§4.4).
- **Token sockets keep no deadline** until `runmill/react` can reconnect with
  a fresh token (§6.4, §12 Later).
- **A read audit** for runs whose `dataRole` is admin (who looked at what)
  would put a write on reads; it is worth designing once someone needs it for
  compliance, deduplicated per person, run and hour.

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
9. Cloudflare Workers, *Context* (`ctx.props`: set only by someone with permission to deploy the Worker that receives it; `ctx.exports`; `waitUntil`).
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
16. IETF, RFC 6265, *HTTP State Management Mechanism*, §4.1.2.4 ("the Path attribute cannot be relied upon for security") and §5.4 (cookies with longer paths are listed first).
    https://www.rfc-editor.org/rfc/rfc6265#section-4.1.2.4
17. MDN, *Set-Cookie*, cookie prefixes including `__Host-`, `__Http-` and `__Host-Http-`, and the warning that browsers without prefix support accept prefixed cookies unchecked.
    https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie
18. OWASP, *Cross-Site Request Forgery Prevention Cheat Sheet* (Fetch Metadata, Origin verification, SameSite, login CSRF).
    https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
19. OWASP, *Session Management Cheat Sheet* (entropy, timeouts, cookie attributes, server-side invalidation).
    https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
20. WHATWG, *Fetch*, "append a request `Origin` header".
    https://fetch.spec.whatwg.org/#append-a-request-origin-header
21. `jose`, `createRemoteJWKSet` and `RemoteJWKSetOptions` (cache age, cooldown, timeout).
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
27. Cloudflare, *API token permissions* (Workers KV Storage and Workers Scripts are account permissions; none is scoped to one namespace or script).
    https://developers.cloudflare.com/fundamentals/api/reference/permissions/
28. Cloudflare KV, *Read key-value pairs* (`cacheTtl`: default 60, minimum 30; negative lookups cached; caching can't be turned off).
    https://developers.cloudflare.com/kv/api/read-key-value-pairs/
29. Cloudflare One, *Connect through Access using a CLI* (`cloudflared access token -app=`, the `cf-access-token` header).
    https://developers.cloudflare.com/cloudflare-one/tutorials/cli/
30. Cloudflare API, *Workers scripts: get settings* (a script's bindings, including `kv_namespace` with `namespace_id`; marked deprecated).
    https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/script_and_version_settings/methods/get/
