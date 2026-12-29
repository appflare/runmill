# Changelog

Changes a caller of `runmill`, `@runmill/engine`, the HTTP API or the
dashboard would notice. Internal fixes that change no answer are left out.

## 0.1.0-alpha.7

An eighth preview under the `next` tag.

### Fixes

- `cloudflareAccess()`, `JwtConfigError`, and the `JwtConfig` and
  `AuthOptions` types now come from `runmill`, not only `runmill/worker`. An
  Alchemy host builds the engine's settings at plan time too, under Bun, where
  `runmill/worker` can't load (`cloudflare:workers`), so `bun alchemy plan`
  failed (#96). `runmill/worker` still exports them. The npm build now checks
  that every entry but `runmill/worker`, `runmill/test` and
  `runmill/effect/test` loads under Node.

### Additions

- `auth.jwt` may be a function of the Worker's env, called on the first
  request under the mount and kept once it returns a valid configuration: `jwt: (env) => env.RUNMILL_ACCESS_AUD ?
  cloudflareAccess({ … }) : []`. An Effect-native Alchemy host
  (`RunmillAlchemy.engine()`) builds its settings at plan time, so it had no
  way to read the `RUNMILL_ACCESS_TEAM_DOMAIN` and `RUNMILL_ACCESS_AUD` that
  `env({ access })` binds; the docs' `import { env } from
  "cloudflare:workers"` failed there as #96 did. What the function returns is
  checked on that request; a throw or a broken configuration answers `500`
  under the mount, naming the rule.

## 0.1.0-alpha.6

A seventh preview under the `next` tag.

### Cloudflare Access (breaking, #93)

Who may sign in is the Access policy's to say; what each person may do is now
your code's, through one callback. Runmill names no groups and keeps no role
lists, so it fits however your Access and identity provider are set up.

```ts
import { cloudflareAccess, createRunmill } from "runmill/worker";

createRunmill({
  tasks,
  auth: {
    jwt: cloudflareAccess({
      teamDomain: "acme",
      aud: "<the application's audience tag>",
      role: async (claims, { identity }) => {
        const { groups = [] } = await identity(); // Access's get-identity
        return groups.some((g) => (typeof g === "string" ? g : g.name) === "eng-leads") ? "admin" : null;
      },
    }),
  },
});
```

- **`cloudflareAccess()` replaces `auth.cloudflareAccess`** and the
  `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` and `RUNMILL_ACCESS_ROLES`
  variables, which Runmill no longer reads. It returns an ordinary `auth.jwt`
  configuration. `role` is asked at sign-in and at every recheck (once a
  minute per isolate): a change applies within a minute, `null` ends the
  session for good, and a throw answers `503` at a recheck and keeps the
  session. `identity()` reads the person's groups and attributes from Access,
  and when Access no longer accepts their token the answer is `null`.
- **The sign-in path is `{mount}/auth/sign-in`** (and `/auth/sign-in/cli`),
  not `/auth/access`. Fix: change the Access application's destinations, or
  run `npx runmill access setup` again.
- **A sign-in session needs a signing secret** (`RUNMILL_SIGNING_KEY`, else
  `RUNMILL_API_KEY`): it keeps the person's token, sealed under it, to ask
  `role` again. Without one, the sign-in path answers `500` saying so.
  Rotating that secret ends every sign-in session.
- **`auth.jwt` gains `signIn: { label?, logoutUrl? }`**, for any proxy that covers only the sign-in
  path, and `role(claims, { token })`, which may be async. A `jwt`
  principal and a session from the sign-in path are both `jwt:<iss>#<sub>`
  (Access's were `access:<sub>`), with `login: "jwt"`. `/api/auth/methods`
  lists `"sign-in"` and a `signIn` object in place of `"access"` and
  `access`, and logout answers `signOut` in place of `accessLogout`.
- **`runmill access setup` takes `--allow`** (who may sign in) in place of
  `--admins`, `--operators` and `--viewers`, and prints the `cloudflareAccess()`
  call. `runmill/alchemy`'s `access` takes `allow` likewise, and binds the team
  and audience tag for that call. `runmill/cf`'s `access` option is gone.
- Existing Access sessions end on upgrade.

## 0.1.0-alpha.5

A sixth preview under the `next` tag.

### Upgrading

Nothing that works today stops working for an admin, which every existing
credential is, except the app isolation rules below, which can refuse a
setup that registered before (breaking). What changes:

- **In production, app URLs must be `https:` to a public host** (breaking,
  #53). There a manifest's `url`, and the `x-runmill-app-url` an app sends,
  must be `https:`, with no user name or password, and a host that is neither
  loopback (`localhost`, `*.localhost`, a trailing dot included) nor an IP
  address in a private or special-use range (private, loopback, link-local,
  shared, multicast and reserved IPv4; unique local, link-local, site-local
  and multicast IPv6; and the IPv6 forms that carry or reach IPv4: mapped,
  compatible, translated, NAT64 and 6to4). Outside production any `http:` or
  `https:` URL without credentials is accepted, so Docker service names, LAN
  addresses and devcontainers keep working. Everywhere, a connected runner's
  `connect:<app>` must name its own app exactly, and the URL header never
  takes `connect:`. Fix: serve a production app's route over `https:` on a
  public host.
- **A queue's settings are declared in one place** (breaking, #53). A
  manifest that declares `concurrency`, `shards` or `rateLimit` for a queue
  another app declared first, or other settings than the Worker's own
  configuration gives a queue it declares, is refused with `409`; it used to
  be accepted, with the Worker's numbers winning. Repeating the Worker's
  settings exactly is still accepted. Settings count wherever a manifest
  gives them: in its `queues`, and in a task's own `queueConfig`. A queue is
  owned by the Worker when its configuration names it or one of its tasks
  runs on it (a task's default queue is its id). Otherwise the apps hub
  records an owner per queue: the first app whose registration used or
  declared the queue while nobody owned it. The owner keeps it while its
  registrations use or declare it, and releases it when it drops the queue
  or is removed; the next app to register with it then takes it. A hub from
  before the record fills it on its next registration, declaring apps first,
  then using ones, each by first registration and name. Fix: declare the
  queue's settings in one place, and have the other side use the queue
  without settings. `DELETE /api/apps/:name` frees an app's queues. Where an
  app repeats the Worker's settings, changing them is a matter of deploy
  order: deploy the Worker's new numbers first, then the app's; until the
  app matches, its registrations are refused and its stored manifest keeps
  serving.
- **Manifest task ids may not contain `::`** (breaking, #53), the separator
  of dynamic schedule keys. Fix: rename the task.
- **A manifest fetched from `x-runmill-app-url` must name the app in
  `x-runmill-app`** (breaking), and a request with the URL header and no app
  header is `400` (breaking). Runmill's own apps always send both. The fetch
  follows no redirects, gives up after 5 seconds and reads at most 1 MB.
- **A registration refused through the identity headers is a log line, not
  an error.** The request it rode on is answered as usual, the Worker logs a
  warning saying why, and the manifest the engine already stored for the
  app keeps serving its tasks. Watch the Worker's logs after changing an
  app's URL or queues, or register with `PUT /api/apps`, which answers the
  refusal.
- **A manifest's `queues` must be an object** when present (`400`).
- **A pass is never sent on through a redirect.** An app route that answers
  a pass with a `3xx` fails that pass, and the run retries on its backoff.
- **With `auth.envKey: false`, a `RUNMILL_SIGNING_KEY` equal to
  `RUNMILL_API_KEY` signs nothing**: public tokens, completion URLs, the
  protocol and in-Worker triggers refuse it, as the handler does.
- **A manifest's `dataRole` must be a role**: anything else is `400` at
  `PUT /api/apps` (#77). SDK-built manifests always are.
- **`destroyEnvironment` refuses another environment outside production**
  (#73), as `POST /api/environments/:name/destroy` already did: a branch or
  preview deployment may destroy only its own environment. Destroying
  production from one would have wiped production's sign-in store, the
  Cloudflare-login closure included. Fix: destroy the environment from the
  production deployment, or from its own. In-Worker code that destroys
  production itself, `destroyEnvironment("production")`, now needs
  `RUNMILL_ENV=production` set on the production Worker: without a binding
  that names the caller's environment, it can't be told apart from a call
  whose `{ env }` left the name out, and it throws.
- **A runner's control socket closes with `4001` when its credential
  expires**: a `runner:` token at its `exp`, a key or session 15 minutes after
  connecting. `runmill/node`'s `connect()` reconnects with a fresh token, as
  after any close, and a pass already running is unaffected. A runner that
  registers as an app other than the one in `?app=` is disconnected.
- **`runmill/client` subscriptions reconnect on `4001`** by themselves (#73).
  Pass `reconnect: false` to get the `SubscriptionClosedError` as before.
- **`GET /api/connect` needs `?app=`.** Every runner sends it.

- **A run object sends a live-tail socket that doesn't say otherwise the
  redacted view.** Sockets the handler forwards carry the view it decided,
  and `runmill/effect`'s in-Worker `watch` asks for the full one. Code that
  opens a run object's WebSocket itself through the `RUNMILL` binding, which
  no documented API does, must send `x-runmill-view: full` to keep getting
  outputs, logs, streams and metadata.
- **A trigger in a deployment with no signing secret returns no `token`.**
  Outside open mode such a token was signed with the open-mode placeholder,
  so no deployment would accept it. The run starts as before.
- **`POST /api/keys` from a Cloudflare session whose bootstrap closed
  elsewhere answers `403` with `"cloudflareLogin": "closed"`**, as a
  Cloudflare login does, instead of `401` (#73).
- **`force` on a trigger below admin says it needs an admin** in its `403`
  message, which used to name the API key.
- **During a gradual deployment, old and new versions answer differently
  until it finishes.** A live tail that an older handler forwards to a newer
  run object carries no view, so it gets the redacted view until it
  reconnects through a newer handler. A newer handler reading a run through
  an older run object answers `500` to a principal below admin, because the
  older object has no `runHeader`. Admins and the env key are unaffected
  either way; the answers line up once every isolate runs the new version.
- **`createRunmillHandler({ auth: { dataRole } })` throws.** Runs are stamped
  inside the engine, which reads `createRunmill({ auth: { dataRole } })`, so
  a handler's own value would change nothing; set it there or on each task.
- **`authorize` returning `undefined` answers `500`**, as any other answer
  that isn't one does. Return `null` for a request the app doesn't know.

### Roles

- **Viewer, operator and admin** (#53): every route needs one, and a principal
  below it gets `403` `{ "error": "forbidden", "role", "need" }`. An action
  over a bulk filter, and its confirmation, needs an admin; over a selection,
  an operator. See the new Roles and redaction guide.
- **`authorize`**: `createRunmill({ auth: { authorize, loginUrl, logoutUrl } })`
  (or a handler's own `auth`) signs people in with the host app's sessions,
  with a role each. It is asked after Runmill's own credentials, and for an
  unknown `Bearer` it counts only when it answers `via: "header"`. A throw
  answers `500`. It ends keyless open mode and lifts the production lock, and
  the first admin it signs in closes the Cloudflare-login bootstrap. An answer
  read from a cookie (the default) is ambient: cross-site writes and upgrades
  are refused, and it mints no public tokens. `runmill/effect` adds the
  `Authorizer` service and `authorizer` layer constructor, which `mount` (and
  `runmill/alchemy`'s) reads on every request. See Sign in with your app.
- **`runmill/client` exports `requiredRole` and `roleMayCall`**, the route
  table the handler enforces, for a UI that hides what a role can't do. The
  dashboard uses it: a viewer sees no buttons that change anything, and an
  operator none of the admin ones.

### Redaction

- **`dataRole`** on `task()`, `schedule()`, `runmill/effect`'s `task` and
  `schedule`, an app's manifest, and `createRunmill({ auth: { dataRole } })`
  (default `"operator"`): the lowest role that sees a run's payload, output,
  step results, error messages, logs, metadata and streams. Each run is
  stamped with it on the write that creates it (its `dataRole` in the run
  snapshot), a replay keeps its source's stamp when that is stricter, and a
  batch outcome row keeps its member's. Readers take the stricter of the
  stamp and the task's current setting; a run with neither is admin-only.
  The stamps ride on writes the engine already makes: no new rows. A run of
  a task an app serves is stamped `admin` until its first pass reads the
  app's manifest, so a run canceled or parked before then shows its payload
  to admins only.
- **Every response that carries run data is projected below that role**,
  writes included: the run and its logs, the trace, batch outcomes, bulk
  members and records (and what `confirm`, `abort` and `kick` return),
  dynamic schedules (and `pause` and `resume`), alert groups (and `ack` and
  `snooze`) and alert activity. A redacted response lists what it withheld
  in `redacted`; `runmill/client` keeps its types and passes `redacted`,
  `dataRole` and `metadataKeys` through on a run. The projections are
  allowlists in `@runmill/engine` (`redactRunSnapshot` and the rest), so a
  field added later stays hidden. Below admin, run listings, batch detail
  and listings, bulk listings, waitpoint rows, queues, metrics and preflight
  go through allowlists too, though they carry no run data. A live tail below the run's `dataRole`
  gets the snapshot redacted, status frames without output or error message,
  and no log, stream or metadata frame. The dashboard shows a withheld field
  as "hidden for your role".

### Public tokens

- **Minting follows the role and the data** (#53, #73), on `POST /api/tokens`
  and the trigger's `token` alike: below admin, `run:` and `trigger:` need
  the run's or task's effective `dataRole`, which a key granted the task's
  app meets too (`403`, or `404` for a run with no object or a task nobody
  serves), `runner:<app>` needs that app's grant, and a token lasts at most
  24 hours (a longer `expiresIn` or `publicTokenExpiresIn` is
  `400`, before anything starts). A trigger returns a `token` below admin
  only at the task's `dataRole`, never for a deduplicated run, and only when
  a signing secret exists. Revoking a key doesn't void the public tokens it
  minted; rotating the signing secret does, which the docs now say.

### Keys and apps

- **Keys with a role, app grants and an expiry** (#53). `POST /api/keys`
  takes `role` (`viewer`, `operator`, or `admin`, the default), `apps` (on an
  operator key: app names or `"*"`) and `expiresIn`; `runmill keys create`
  takes `--role`, `--apps` and `--expires`; **Settings → API keys** has all
  three. A key below admin doesn't close the Cloudflare-login bootstrap. An
  expired key is `401` and its sessions end at their next check.
- **`PATCH /api/keys/:id`** sets a key's `name` or `expiresIn` (`null` for
  none), and `runmill keys update <id> --expires 24h` or **Expire** in
  Settings does it for a rotation. A key's role and grants never change.
- **`lastUsedAt`** on each key in `GET /api/keys` and `runmill keys list`,
  moved at most once an hour per key.
- **`createRunmill({ auth: { envKey: false } })`** stops `RUNMILL_API_KEY`
  signing anyone in and signing anything. `RUNMILL_SIGNING_KEY` must then be
  set and differ from it, or every `/api` request answers `500`; sessions that
  began with the env key end at their next check. A handler's own
  `auth.envKey` throws.
- **Isolation between apps** (#53): registering an app (`PUT /api/apps` and
  the identity headers), connecting its runners and minting `runner:<app>`
  tokens, and trigger parentage onto its runs need an admin or a key granted
  that app (`403` with `"why": "app"` otherwise). A key granted an app reads
  the runs that app served whole and mints `run:` and `trigger:` tokens for
  them: a run belongs to the app named on its latest pass, so the runs an app
  served stay its own when its task id moves to another app, and a run that
  ended before any pass belongs to none. Rows that list several runs (batch
  outcomes, bulk members, alert groups) are judged by the role alone.
  Runner sockets are bound to the app they were authorized for, runners are
  keyed by app and instance, and a pass goes only to a runner of its task's
  app. Roles stay environment-wide: a grant isolates acting as an app, not
  operations on other apps' runs. See Apps and isolation in the Roles guide.
- **`GET /api/apps` and `GET /api/runners` are projected below admin**
  through allowlists (#77), and `PUT /api/apps` is open to a granted
  operator key.
- **A manifest task's `queue` must be a non-empty string** (#83). `null`, an
  empty string or any other value is refused with `400`. It used to fail
  part way through, leaving the app registered with its queue limits and
  schedules never applied. A task that leaves `queue` out runs on its id,
  as the SDK's manifests already say. A registration's writes are now all
  or nothing.

### Sign-in

- **A sign-in link that `runmill login` gets beside a new CLI session stands
  on that session** (#73): `runmill logout`, or an admin ending the session,
  voids the link within its two minutes too.
- **`runmill keys create` warns over plain `http`** to another machine, where
  the new key travels back unencrypted, and `runmill login`'s warning names
  what it sends: the key, or the CLI's stored session (#73).
- **Pass tickets are compared in time that doesn't depend on the guess**
  (#60).
- **`runmill login` signs in with a `cf` CLI login** (#79). The new
  `--cf-profile <name>` flag picks a profile, ahead of `CLOUDFLARE_API_TOKEN`.
  `CLOUDFLARE_ACCOUNT_ID` is ignored for any `cf` profile, since it names the
  environment token's or Wrangler's account. Without the flag, the CLI
  tries `CLOUDFLARE_API_TOKEN`, then `CLOUDFLARE_AUTH_PROFILE`, then a fresh
  Wrangler login, then the profile `cf auth activate` bound to the directory
  or a parent, then a lone profile or the one named `default`. With several
  profiles, none bound and no `default`, it lists them and stops. An expired
  Wrangler login no longer ends the search: it's reported only when no `cf`
  profile can be used. The CLI doesn't refresh an expired `cf` token: it
  names `cf auth whoami --profile <name>`, which does, and the command that
  signs the profile in again. Profiles `cf` encrypts with the system keyring,
  which it does by default on macOS, can't be read, and the CLI says so.

### Cloudflare Access and identity providers

- **Sign in with Cloudflare Access** (#53). An Access self-hosted application
  covers only `{mount}/auth/access`, and a verified `Cf-Access-Jwt-Assertion`
  there becomes a Runmill session: RS256, the team's issuer, a configured
  audience tag, the team's published keys. Roles come from emails (an email
  or `*@domain` per role, compared in lower case, the highest match winning),
  rechecked every minute. The session ends at the earlier of 24 hours and the
  assertion's `exp`. Only a top-level navigation signs in, and `return`
  redirects only to a path under the mount. Configure it with
  `RUNMILL_ACCESS_TEAM_DOMAIN`, `RUNMILL_ACCESS_AUD` and
  `RUNMILL_ACCESS_ROLES`, or `auth.cloudflareAccess`; a half-done
  configuration fails only Access. See the new Sign in with Cloudflare Access
  guide.
- **`POST {mount}/auth/access/cli`** returns a CLI session for the Access
  identity, ending at the assertion's `exp`, and refuses with `403` anything
  a browser sends (`Origin`, `Referer`, `Sec-Fetch-*`, the `CF_Authorization`
  cookie). `runmill login --access` uses it through `cloudflared`, and
  `runmill login` picks it by itself when the mount offers Access and there
  is no key and no open Cloudflare sign-in.
- **`runmill access setup --url <mount> --admins …`** creates the Access
  application with your Cloudflare credential and prints the three
  variables, for Wrangler and for `runmill/cf`, whose `runmill()` takes a
  matching `access` option.
- **`auth.jwt`** signs people in with a token from an identity provider or
  an identity-aware proxy, verified on every request with `jose` (a new
  dependency of the SDK, `jose@6.2.19`) and the issuer's key set: asymmetric
  algorithms only, keys only from an `https:` `jwksUrl`, `exp` required, and
  `iss`, `aud`, `nbf` and `iat` checked within a 60-second tolerance. Claims
  map to roles through `roleClaim` and `roles`, `role(claims)` or
  `defaultRole`. A token from a cookie or a proxy header, or from
  `Authorization` marked `from.ambient`, gets the cross-site checks and
  mints no public tokens. A configuration that breaks a rule throws
  `JwtConfigError` when it loads. When an issuer's keys can't be fetched the
  answer is `503`. See the new Sign in with an identity provider guide.
- **The first admin through Access or `jwt` closes Cloudflare sign-in** for
  good, as an admin key does; the closure records `access` or `jwt` as why.
- **Sign out of both**: ending a session Access began answers
  `accessLogout`, and the dashboard then goes to `/cdn-cgi/access/logout`.
  The sign-in screen shows **Sign in with Cloudflare Access**.
- **A valid token or Access identity with no role gets `403`** naming who
  signed in (`"why": "no-role"`), not `401`.
- **`GET /api/auth/methods`** lists `"jwt"` and `"access"`, with Access's
  login, CLI and logout URLs. The production lock's message names
  `runmill access setup`.

### Alchemy

- **`env({ access })`** creates a Cloudflare Access application for the
  mount's login path on each of `hostnames`, with an allow policy for
  everyone given a role, and binds the three `RUNMILL_ACCESS_*` variables,
  the audience from the application's output (#53). It creates nothing
  under `alchemy dev`.
- **The Cloudflare sign-in hint is printed only by the plan or the deploy.**
  Since alpha.4, `env()` and `variables()` also logged it from the deployed
  Worker, each time an isolate built its props, which on a quiet app was most
  of Workers Logs. The hint now names the mount `engine({ basePath })` answers
  at, instead of always `/admin/runmill`. It also says the Worker's URL isn't
  known until the deploy finishes, and that `GET <mount>/api/auth/methods`
  returns the exact `runmill login` command. Its wording is conditional: it
  says sign-in stays open until the first admin key is created, because the
  deploy can't tell whether one has been (#76).

### Audit trail

- **Runs record who started, canceled and completed them** (#53). A run
  snapshot carries `initiator`: a request's actor (a person, a key, the env
  key or a public token's grant), a replay, a bulk action, a batch, a
  schedule, a parent run, or `{ kind: "code" }` for a trigger from the
  Worker's own code. A canceled run carries `canceledBy`, and a token wait
  `completedBy`. Each rides on a write the run, its queue item or its token
  object makes anyway: no row is added. They are kept in a redacted view.
  A run created before this reads as its other start facts say, else `code`.
- **An audit log per environment** (#53): logins, logouts and ended sessions
  (keys, `runmill login`, Cloudflare and Access), keys created, changed and
  revoked, Cloudflare sign-in closing (by hand, by the first admin key, or by
  the first admin `authorize`, `jwt` or Access signs in), cancels, replays,
  bulk actions, kicks, schedule, queue and app changes, alert controls,
  public tokens over an hour or from a CLI session, and environment destroys.
  Triggers, batch triggers and waitpoint completions are logged for people
  only; a machine's are on the run. Entries are kept 90 days and never
  evicted for space: at 1,000,000 the log refuses new entries, which go to
  the Worker's log instead, and the actions keep working. No entry holds a
  key, a token or a cookie.
- **`GET /api/audit`**: the log, newest first, filtered by `target`, `actor`,
  `action` (or a family, `run.`), `since` and `until`, paged by `before`. An
  operator's; a viewer's for one run that exists (`target=run:<id>`).
- **A key's machine-rate actions fold**: its `token.mint` entries for one
  scope (a run's or a waitpoint's by kind, a tag, task or app by name), and
  its `run.replay` entries for one run, within an hour are one entry with a
  `count` and a `last` time. A session's never fold, even one that began
  with a key, and a trigger token's follow token records no mint.
- **A run read with its public token names its actors by `source` only**
  (`initiator`, `canceledBy`, `completedBy`), on `GET /api/runs/:id` and the
  live tail; a principal sees them whole.
- **`auth.audit`** on `createRunmill` and the handler: `retention` (`"90d"`),
  `maxEntries` (1,000,000), `ip` (`false`; an IP address is personal data),
  or `false` for no log.
- **Two alert events**, off unless a rule names them: `auth.key-created`
  for each new API key (never the key), and `audit.full` when the log
  reaches its cap.
- **An environment's destroy is recorded before its walk starts**, in the
  log of the deployment that served it. Destroying another environment
  wipes that environment's log and sign-in hub; a deployment destroying its
  own keeps both, so the entry survives.
- **A refused Access link exchange whose session can't be ended is
  recorded** as `session.orphaned`, naming the session, which no cookie holds
  and no recheck accepts (#86). It expires within a day; an admin can end it
  from **Settings → Sessions**.

### Service bindings

- **`RunmillInternal`, a named entrypoint for service bindings and
  same-Worker calls** (#53). Re-export it from the Worker that hosts Runmill
  (`export { RunmillInternal } from "runmill/worker"`) and turn it on with
  `createRunmill({ auth: { internal: { role } } })`. A Worker in the same
  account binds to it by entrypoint name, with `props: { caller, role? }`,
  and calls the HTTP API with no key, as `internal:<caller>`; `props.role` is
  capped at `auth.internal.role`, and without it the caller gets that role.
  `ctx.exports.RunmillInternal({ props })` does the same from inside the
  Worker, under the same cap. Off unless `auth.internal` is set: every call
  through the entrypoint then answers `403`, and so does one whose props name
  no `caller` or a role that isn't one. The default export reads nothing that
  makes a request internal, and a call through the entrypoint reads no
  credential from the request: the sign-in routes answer `404` there, and
  the audit trail records no IP address or ray for an internal call.
  `props.caller` is letters, digits, `.`, `_` and `-`, at most 64
  characters. `auth.internal` is refused on
  `createRunmillHandler`, and does not lift the production lock for HTTP
  callers.
- **`runmill/client` works over a binding**: `apiKey` is optional when
  `fetch` is given, so
  `createClient({ url, fetch: env.JOBS.fetch.bind(env.JOBS) })` sends no
  `Authorization` header. With neither `apiKey` nor `fetch` (a key undefined
  at runtime), `createClient` throws a `TypeError` rather than sending
  requests with no credential.
- **An internal caller's machine-rate actions fold**, as a key's do, one
  caller apart from another: its `token.mint` entries for one scope and its
  `run.replay` entries for one run, within an hour.

### Dashboard

- **Runmill has a logo.** The dashboard shows it in place of the plain square,
  and its browser tab has an icon.
- **A run's Activity**: who triggered, replayed, canceled it and completed
  its waitpoints, on the run page, for every role.
- **Settings → Audit log**, for operators and admins: who did what, filtered
  by actor, action, target and time.

## 0.1.0-alpha.4

A fifth preview under the `next` tag.

### Upgrading

- **`destroy.tickCalls` must be at least 2.** `defineRunmill` now throws
  `EngineError` for `1`, which it used to accept: a destroy paced to one call
  a tick could never both read an index page and destroy a run it lists, or
  deactivate and wipe a schedule, so it ran forever. See the `createRunmill`
  reference.

- **The CLI sends a configured key only to the URL configured beside it**
  (breaking). `RUNMILL_API_KEY` from the environment goes only to the
  environment's `RUNMILL_URL`, and from `.dev.vars` or a `.env` file only to
  that file's `RUNMILL_URL` or the project's dev server; either still goes to
  a URL on this machine. A script that sets `RUNMILL_API_KEY` and passes
  another URL with `--url` now stops before sending anything: set
  `RUNMILL_URL` to that URL instead, pass the key with `--key`, or sign in
  once with `runmill login --url <mount> --key <key>`. See the CLI reference,
  Which key goes where.
- **The dashboard signs in with a session, and moves a stored key into one by
  itself.** Nothing to do: on its first load the dashboard exchanges a key an
  earlier version kept in `sessionStorage` or `localStorage` for a session
  cookie and deletes it, and keeps it when it can't (it then works as before
  for that page load). **Remember on this device** is gone: a session lasts
  24 hours.
- **A `Bearer` Runmill doesn't accept is refused even beside a session
  cookie.** A browser tool that sends a stale key while its user is signed in
  to the dashboard gets `401`, as it would without the cookie.
- **A dashboard on plain `http` at an address other than this machine keeps
  using its key.** A dev server reached by LAN address, a Tailscale name, a
  container or a devcontainer can't hold the session cookie, which is
  `Secure`, so the dashboard there doesn't move its stored key into a session
  and goes on sending it, as before; a pasted key is used for that tab only.
  The sign-in screen says so. Serve it over `https` or reach it at
  `localhost` for sessions. Everywhere else the dashboard deletes a stored key
  only once `GET /api/auth/me` shows the browser kept the new session.
- **A `runmill/client` subscription opened with a CLI session can end with
  `SubscriptionClosedError`** (`code` `4001`), which was not thrown before:
  the stream closes within 15 minutes so a sign out reaches it. Catch it and
  subscribe again. A subscription opened with the API key or a public token
  never gets it.
- **A `runmill/alchemy` deploy of the production environment that generates
  the API key now creates a KV namespace for the stage and binds it as
  `RUNMILL_LOGIN_KV`** (#53), so the
  owner can sign in with `npx runmill login` and their Cloudflare login. The
  deploy token needs Workers KV Storage write, which the "Edit Cloudflare
  Workers" template has; without it, pass `env({ login: false })`. A deploy
  given `apiKey` binds nothing new. Until you create an admin key, any API
  token in the account with Workers KV write can sign in to that production
  environment as an admin: create one right after your first sign-in
  (`runmill keys create <name>`, or Settings → API keys), which closes it.
- **A `runmill/client` subscription opened with an admin key can end with
  `SubscriptionClosedError`** (`code` `4001`) within 15 minutes, as one
  opened with a CLI session does, so a revoked key reaches it. Subscribe
  again.
- **A Worker that binds `RUNMILL_LOGIN_KV` is not in open mode, and is not
  locked in production without a key.** Binding it is a way to sign in, so
  it counts as a key does.
- **Under `wrangler dev` with a `routes` entry, set `RUNMILL_PUBLIC_URL`** to
  the local origin (`http://localhost:8787`) in `.dev.vars` before
  `runmill login`. Wrangler shows the Worker the route's host, so the sign-in
  link would name that host, which the CLI refuses to open.

### Signing in

- **Sign in to a fresh deploy with your Cloudflare login** (#53). When the
  deploy generated the key and nobody can read it, `runmill login --url
  <mount>` with no key uses `CLOUDFLARE_API_TOKEN` or `wrangler login`: it
  finds the Worker that serves the URL and the namespace it binds as
  `RUNMILL_LOGIN_KV` through the Cloudflare API, writes a two-minute entry
  there naming the mount, and posts its verifier, which the Worker reads once
  and spends. A look-alike URL stops before anything is written, since no
  Worker in your account serves it. `--worker`, `--account` and
  `--namespace-id` cover a proxy, several accounts, and a token that can only
  write KV. `POST /api/auth/login` takes the proof as
  `{ "cloudflare": { "verifier", "name" } }`, and answers `409` with
  `{ "retry": "new-verifier" }` while the entry hasn't reached the Worker's
  location; the CLI then starts over with a new verifier. Production only,
  as an admin, with shorter sessions (8 hours in a browser; 1 day unused or
  7 days for the CLI).
- **Cloudflare sign-in is a bootstrap that closes for good** at the first
  admin key, or with `POST /api/auth/cloudflare/close` (**Settings →
  Sign-in → Close Cloudflare sign-in**). Closing ends every session it began,
  in the same write, and nothing reopens it. While it is open, admins see a
  banner, and `GET /api/auth/methods` reports `cloudflareLogin`.
- **Admin keys** (#53). `rmk_` keys with a checksum, created, listed and
  revoked with `GET`/`POST /api/keys` and `DELETE /api/keys/:id`,
  `runmill keys create|list|revoke`, or **Settings → API keys**. A key is
  shown once and stored as a hash; it works as a bearer, with
  `runmill login --key`, and pasted into the dashboard. Revoking one ends it
  and its sessions everywhere within a minute. `RUNMILL_API_KEY` is listed as
  a key that can't be revoked there. Every key is an admin for now. When
  creating the first key ends the CLI's or the dashboard's own Cloudflare
  session, each signs in again with the new key.

- **Browser and CLI sessions** (#53). `POST /api/auth/login` exchanges the
  API key for a session cookie, a single-use sign-in link, or a CLI session;
  `POST /api/auth/logout` ends one, or with `{ "all": true }` every session
  that began the same way; `GET /api/sessions` and `DELETE /api/sessions/:id`
  list and end them; `GET /api/auth/methods` and `GET /api/auth/me` say how
  to sign in and who you are. Sessions live in a new per-environment object
  in the Runmill namespace and need no setup. Browser sessions last 24 hours
  with no idle timeout; CLI sessions end after 7 days unused, or 30 days at
  most (`auth.sessions` on `createRunmill` or the handler). Revoking one
  reaches every isolate within a minute. See Signing in.
- **The session cookie** is `__Host-runmill-session-<mountHash>` with
  `Path=/`, `HttpOnly`, `Secure` and `SameSite=Strict`, one per mount. Writes
  and WebSocket upgrades it authenticates must come from the mount's own
  origin, or an origin in `auth.allowedOrigins`. It can't mint public tokens:
  `POST /api/tokens` refuses it, and a trigger made with it returns no
  `token`.
- **`runmill login`, `logout` and `whoami`.** `runmill login --url <mount>`,
  with the key in `RUNMILL_API_KEY` or `--key`, opens the dashboard signed in
  through a link in the URL fragment. The link is opened only when it is
  exactly the mount's own `/login` page, and without a shell. The command
  keeps a CLI session in `~/.config/runmill/credentials.json` (mode `0600`,
  written atomically) for the commands after it, and ends the one it
  replaces.
- **The dashboard's sign-in screen** shows the `runmill login` command for the
  mount and takes a pasted key, which it exchanges and doesn't keep. Settings
  lists sessions, with **Sign out** and **Sign out everywhere**. Open mode
  shows a banner.
- **Live tails opened with a session close with `4001` within 15 minutes**,
  or at the session's expiry if sooner, so a sign out reaches an open socket.
  The dashboard reconnects; `runmill/client` reports the close as a
  `SubscriptionClosedError`. Streams opened with a public token, the API key
  or in open mode behave as before.
- **An environment destroy ends its sessions**, except when a deployment
  destroys its own environment, which it goes on serving.
- **Follow-ups from the sessions review** (#53):
  - **Sign out asks the server first** on a page using a key from memory
    too, so a session cookie the browser also holds is ended, not left
    behind. When the server can't be reached the page stays signed in and
    says so, as a page with a session already did.
  - **No session is made for a cookie that won't be kept.**
    `POST /api/auth/login` answers `400` for a cookie when the request's
    `Origin` is plain `http` on an address other than this machine, where
    the browser drops the `Secure` cookie; a sign-in link sent from there is
    not spent. A dashboard tab that saw the browser drop the cookie elsewhere
    stops exchanging its key in that tab.
  - **A refused cross-site request names the origin it expected**, in a new
    `hint` field beside `error`.
  - **`runmill login` prints the sign-in link when the browser opener
    fails**, not only when it can't start: it waits for the opener's exit
    status (an opener still running after 5 seconds is taken to be the
    browser).
  - **The credentials file**: a `null` or malformed entry counts as no
    session instead of throwing; an unreadable file is reported once per
    command; writes are flushed to disk before the rename.
  - **`RUNMILL_PUBLIC_URL` is used as its parsed origin and path**, so a
    query or fragment in it no longer swallows the mount path.
  - **The dashboard says when a pasted key lasts only until reload**: on the
    sign-in screen and in Settings, where a page can't hold a session.

### Environments

- **Destroying an environment visits only the index objects that hold runs**
  (#61). The walk used to read every hourly bucket of its window on every
  index shard, about 8,600 Durable Objects for the default 90 days, twice,
  even for an environment that ran a handful of runs: some 17,700 calls and a
  minute of work locally, where it also ran workerd out of SQLite memory. Each
  index object now joins an index directory before it is created, once per
  hour per shard rather than once per run, and leaves it when retention
  reclaims it; the walk reads the directory. A destroy of a few runs over 90
  days now makes a few hundred calls.

  Index objects that an earlier Runmill created never joined the directory.
  The walk visits every bucket where those can be, from an hour before the
  environment's first queued run to a day after the directory opened, and
  every bucket of the window when the environment has neither an index nor a
  queue directory to bound them. A finished destroy takes the span it walked
  out of those bounds. They are inferred, not proven: an environment that ran
  on a Runmill from before December 9 2026, one that an earlier release
  destroyed over a window shorter than its age and that was then used again,
  or an older Runmill still writing more than a day after the upgrade (a
  gradual rollout, or a rollback and upgrade again), can leave index objects
  outside them, and a destroy then misses their runs. **Pass `full: true`** to
  `destroyEnvironment`, `"full": true` to `POST
  /api/environments/:name/destroy`, or `--full` to the new `runmill
  environments destroy` command, to visit every bucket of the window as
  before. See Environments.

  The first run listed in each hour on each index shard waits one more call,
  the join, before its row appears in listings; a run's row was never written
  before its trigger returned, so a listing read right after a trigger could
  already miss it.

## 0.1.0-alpha.3

A fourth preview under the `next` tag.

### Upgrading

- **`Authorization` is read strictly.** An `Authorization` value that is
  empty, sent twice, or a credential with no scheme (`Authorization: <key>`)
  now returns `401`, even beside a valid `?token=`. Send `Authorization:
  Bearer <key>`. See HTTP API.
- **`runmill/alchemy` gives task bodies the Worker's environment.** If you
  built `WorkerEnvironment` from `Runmill.Bindings` yourself to make secrets
  and variables resolve inside runs, you can remove it. See Alchemy.

- **A keyless environment answers on a loopback host only.** Open mode (no
  `RUNMILL_API_KEY`, not production) used to answer on any host unless
  `RUNMILL_OPEN` was set; it now answers on `localhost`, `*.localhost`,
  `127.0.0.0/8` and `[::1]` only, whatever `RUNMILL_OPEN` says, except
  `RUNMILL_OPEN=any-host`, which lifts the host rule for a dev server reached
  under another name. A keyless non-production Worker deployed to Cloudflare
  now refuses its API: give it a key. See Environments. Two local setups
  meet this too: `wrangler dev` with `routes` or `dev.host`, where the Worker
  sees the route's host (set `RUNMILL_OPEN=any-host` in `.dev.vars`, never in
  deployed variables, or pass `--local-upstream localhost`), and your own HTTP
  tests of a keyless Worker that call it at a non-loopback URL such as
  `https://example.com` (call `http://localhost/...`, give the test a key, or
  set `RUNMILL_OPEN=any-host` in the test environment).
- **A keyless app trusts a keyless engine only on a loopback URL.** An app
  with no `RUNMILL_API_KEY` or `RUNMILL_SIGNING_KEY` whose `RUNMILL_URL` is
  not a loopback URL refuses the engine's passes with a configuration error
  (`RUNMILL_OPEN=any-host` on the app lifts this too). See Apps.
- **Only production destroys another environment.** `POST
  /api/environments/:name/destroy` on any other deployment may name only that
  deployment's own environment. Call it on the production deployment to
  retire a branch environment. See Environments.

### HTTP API

- **`force` on a trigger needs the API key.** A `trigger:` token that sends
  `force: true` gets a `403` instead of overriding the task's `enabled`
  predicate.
- **A deduplicated trigger by a `trigger:` token returns no `token`.** The run
  an idempotency key matched may have been started by another caller, so the
  route mints a `run:` token only for a run the call created, or for an admin
  caller. `TriggeredRun.token` in `runmill/client` is optional to match.
- **Open mode refuses changes from other sites.** A keyless dev server refuses
  a request that could change something, and every WebSocket upgrade, when it
  comes from a browser page on another site (an `Origin` that is neither the
  server's own nor a loopback origin, or `Sec-Fetch-Site: cross-site`). The
  dashboard, CLI, `runmill/client`, apps and runners are unaffected.
- **API responses carry `Cache-Control: no-store`.** The dashboard's HTML and
  assets keep their own caching.
- **The API key is compared in constant time.**
- **The `Authorization` header is read strictly.** `Bearer` now matches in
  any case. An `Authorization` value that is empty, that is sent twice, or
  that holds a credential with no scheme (`Authorization: <key>`) returns
  `401`, even beside a valid `?token=`, which used to be read in its place.
  Another scheme, such as `Basic`, is still ignored. The env key is compared
  with everything after `Bearer`, so a key holding a space or a comma keeps
  working.
- **A public token is accepted only in the form Runmill mints it.** A token
  with a fourth dot-separated part, or one signed with the right secret under
  another JWT header, returns `401`, and `verifyPublicToken` returns
  `undefined` for it.
- **WebSocket upgrades reach the engine's objects with only the handler's own
  query.** A run stream, tag stream or runner connection ignores `env`, `tag`
  and `pool` in the client's query string, and the executor socket keeps only
  its `ticket` and `pass`.
- **Nothing is signed with the open-mode placeholder outside open mode.** A
  keyless production engine fails an app pass with a configuration error
  instead of signing it with the placeholder, and `POST /api/tokens` never
  signs with it outside open mode.

### Child runs

- **A call outside a step that answers quickly, or that nothing awaits, is
  now warned about** (#45). Before, Runmill saw a body await work outside a
  step only when a timer went by with nothing of its own in flight, so a
  Durable Object, KV, D1 or R2 call or a `fetch` that answered sooner (an
  object in the same isolate answering at once, loopback I/O in an app or
  runner), or one nothing awaited, went unseen. A `trigger`,
  `triggerAndWait` or batch after it whose payload changed then silently kept
  the child an earlier pass started for another call. Runmill now sees a call
  the body makes through a binding in `ctx.env` or the global `fetch` as it
  starts (a plain object or function placed in `env` is passed through
  unwatched). When the timer did not see it and a Runmill call that is still
  matched by order follows, the run goes on as before, and the pass logs one
  warning to the run's logs (shown by the dashboard and the API) naming the
  call (`env.KV.get`, `fetch https://…`) and the step it came after.

  Slow awaited I/O outside a step fails the run as before; its error now
  names the call the body made before the time went by. **A later release
  will fail the run for the warned calls too**, so a warning now is a run
  that will fail then. The contract is unchanged: do side effects and reads
  in a step. A body that already does is unaffected.

  A call counts when the body made it in its own async context: not in a
  step, nor in anything a step started, such as a timer it set. A timer,
  microtask or Effect fiber the body started is the body's.

  What else changes for task code:
  - `ctx.env` is a view of `env`, the same object on every pass, so a cache
    keyed by it keeps working, and a client cached from it
    (`db ??= drizzle(ctx.env.DB)`) is seen on every pass that uses it. It
    reads, writes, spreads, enumerates and freezes like `env`, and what you
    write to it reads back as itself. But `ctx.env !== env` and
    `ctx.env.DB !== env.DB`: each binding (not a plain object or function you put in `env`) is a proxy, the same one however you
    reach it (`ctx.env.DB.self() === ctx.env.DB`). Proxies are unwrapped when
    passed back into a binding call (at the top level, in arrays, in plain
    objects), not inside a class instance.
  - The promise a call returns is the binding's or `fetch`'s own, untouched.
  - The global `fetch` is wrapped once per isolate wherever the SDK loads,
    including a Next.js server, however often the module is loaded again. A
    call outside a task body costs one async-context read and is returned
    untouched.

  See Child runs, "Where order matching stops".

### Apps

- **A run whose app is down gives its queue slot back while it backs off.**
  An app pass that the route answers with an error, or that ends without an
  outcome, is retried 200 ms, 500 ms, 1 s, 5 s, 15 s and 60 s later, then
  every five minutes. The run used to keep its slot through that wait, and
  once the queue's lease ran out (60 s) the queue started another pass, so a
  failing app was retried every minute however long it had been down, and
  each such run blocked a slot on its queue. Now the run parks for the wait,
  as it does for a retry delay, and asks for a slot again when the retry is
  due, waiting at its original position if the queue is full (the slot rule
  in [Queues](/docs/concepts/queues#when-a-run-holds-a-slot)). Each failed
  pass costs its queue one more call and two rows written, for the park,
  where a run held in its slot cost a re-dispatched pass every lease. A queue
  shard on an older engine takes the park as it takes any other; a run on an
  older engine keeps its slot and is retried every lease, as before.
- **A queue holds the runs of an app that keeps failing, and probes it.**
  With slots given back, a queue would start the next run of a failing app
  as soon as the last one failed, draining a backlog onto a dead or
  overloaded app at about its concurrency divided by the failure latency,
  for as long as the backlog lasts. Once passes of two
  different runs of an app fail, the queue holds that app's waiting runs in
  line, with no slot, no rate-limit start and no write per run, and lets one
  probe through 15 s, then 60 s, then every 5 min later. A probe that reaches
  a step, parks or finishes closes the breaker, and the held runs resume at
  the queue's concurrency. Other tasks on the queue, including tasks of the
  same app that keep working, are still admitted. Probes go to the held runs
  in turn, in line order, so runs whose payload breaks the app cannot take
  them all, and the probes stay 60 s apart until every held run has had one:
  a healthy run behind N failing ones waits about N minutes. The
  breaker is per app across a queue's concurrency keys, one per queue shard,
  and lives in the queue object's memory: a restart falls back to the
  behaviour above until two runs fail again. A queue on an
  older engine ignores the app name a run sends with its park, and a run on
  an older engine sends none, so either way that queue has no breaker. See
  [When the app is down](/docs/guides/apps#when-the-app-is-down).
- **A pass that says hello and then dies climbs the backoff.** The failure
  count used to start over at the app's hello, so such an app was retried
  every 200 ms forever. It now starts over at the first step or outcome.

### Queues

- **A canceled run gives its queue slot back when the cancel answers.** Two
  of a queue's calls to one run could overlap: a re-dispatch after a lease ran
  out, say, running a pass while the first dispatch was still answering. If
  the first ended first, the run went on believing a queue call would finish
  its queue item. A later cancel left the item to that call, and nobody
  finished it: the slot stayed held, or the parked item stayed listed, until
  one of the queue's sweeps reached it. A run woken by a token or a timer
  afterwards could also skip its own finish and its last index write, so the
  run listed as waiting after it completed. Each call now keeps what it takes
  on to itself.

### Alchemy

- **Task bodies see Alchemy's `WorkerEnvironment`** (#59). `engine()` gives it
  to every pass of an Effect task, beside `Bindings`, from the env the Durable
  Object runs with. Before, a pass ran without it, so Alchemy's runtime
  accessors (a `Random`'s text, an AI Gateway's id, a Turnstile key, any
  variable or secret bound through an `Output`) read `undefined` inside runs
  and worked only in requests, and an AI Gateway client resolved first by a
  run kept the `undefined` id for the isolate, requests included. The layer
  given to `Runmill.provide` builds with it too, and one that provides its own
  `WorkerEnvironment` keeps it. A layer that builds `WorkerEnvironment` from
  `Runmill.Bindings`, the workaround, can be removed. `runmill/worker` and
  the rest of the SDK are unchanged.
- **The 503 `runmill/alchemy` answers when its engine failed to load carries the
  security headers** (`nosniff`, `X-Frame-Options: DENY`, `frame-ancestors
  'none'`, `no-referrer`, `noindex`), like every other response under the
  mount. The `bindings` and `mount` docs no longer say a failed load is retried
  after five seconds: it is kept for the isolate's life, as `engine()` says.

## 0.1.0-alpha.2

A third preview under the `next` tag.

### Upgrading

- **`reconcileSchedules()` returns `{ applied, refused, failed }`** instead
  of an array of states. A call whose result is ignored, as in the
  documented `ctx.waitUntil(reconcileSchedules(env))`, needs no change. See
  Schedules.
- **The dashboard keeps the API key for the browser tab** (`sessionStorage`)
  unless **Remember on this device** is ticked. A key an earlier version
  stored is kept as remembered. See Dashboard.
- **`settle()` and `refresh()` in `runmill/test` and `runmill/effect/test`
  fail on a run read error** they used to swallow. See Testing.
- **Upgrade the engine Worker before apps and runners.** An app on this
  release sends schedule `enabled` results and `once` step starts that an
  older engine ignores or refuses. See Schedules and Steps.

### Steps

- **`step.do(id, { once: true }, fn)` runs each attempt at most once.**
  Before `fn` runs, the engine stores that the attempt started, and `fn`
  starts only once that write is durable. A pass that finds an attempt
  started with no outcome stored (its pass was cut off by an isolate death,
  an eviction or a pass that ended), or whose `fn` returned a result that
  could not be stored, throws `StepOutcomeUnknown` (exported from `runmill`,
  with `stepId` and `attempt`) instead of running `fn` again, and every later
  pass throws the same. It is not a `StepError`, so a `catch` that
  compensates for a failed step does not run for one that may have
  succeeded; uncaught, it fails the run without a body retry. An attempt
  whose `fn` threw is stored as usual, so `retry` may run the next attempt;
  an outcome-unknown attempt is never retried. In `runmill/effect`,
  `Runmill.step(id, effect, { once: true })` fails with the tagged
  `StepOutcomeUnknown`, which an attempt past its `timeout` also fails with.
  It costs one more storage write per attempt, and in an app pass one
  request to the engine (`POST /api/runs/:id/passes/:pass/starts`) before
  the callback runs. If that request fails, `fn` does not run, the pass
  ends and no attempt is spent; the next pass makes the attempt again, or,
  if the engine stored the start and its answer was lost (or it answered
  `409` because another runner of the same pass started the step first),
  throws `StepOutcomeUnknown`. A `4xx` with the engine's JSON error other
  than `408`, `409` or `429` (an engine without the route, a key it does not
  take) fails the run instead; a `4xx` from something in front of the engine
  (a WAF, Cloudflare Access) ends the pass like a `5xx`.
  Each app pass sends a random start id with its starts, so two runners
  handed the same pass are told apart even when they compute the same start
  time. A connected runner ignores an assignment for a pass it is already
  running. Steps without `once` cost what they did. **Rolling back** to an engine without this change
  loses the stored starts' meaning: a `once` step cut off before the
  rollback runs `fn` again on the next pass.

### Retention

- **A task or schedule can set its own retention.** `retention: {
  completedRuns?, failedRuns? }` on `task()` and `schedule()` overrides
  `createRunmill({ retention })` for that task's runs, one period at a time;
  canceled runs use `completedRuns`, and `archiveTo` stays global. A
  one-minute dispatcher schedule can keep its ticks for an hour instead of 14
  days. The period is taken when the run finishes, so it applies to runs that
  finish after the deploy that sets it. Each period is at least 10 minutes; an
  invalid or shorter one, or a `retention` that is not an object, makes
  `createRunmill` throw, naming the task. `runmill/effect`'s `task` and
  `schedule` take it too, with any Effect duration. A task an app serves
  cannot set it: `serve` and `connect` throw when the module loads.

### Alchemy

- **`engine()` takes `basePath`**, where `mount` answers the dashboard and
  the API (`/admin/runmill` by default), so a Worker routed at part of its
  host, such as `example.com/api/*`, can mount Runmill under it. A token's
  completion URL points at it too.
- **`variables(options)`** returns a Worker's Runmill variables
  (`CF_VERSION_METADATA`, `RUNMILL_ENV`, `RUNMILL_API_KEY`, ...) without the
  `RUNMILL` binding, for a Worker that reads its props before any engine
  exists. Before, they were reachable only through an engine's `env()`.
- **`engine().mount` arms code-defined schedules.** Before, nothing called
  `reconcileSchedules()` for an engine made with `engine()`, so its
  schedules stayed inactive and never ticked on a deployed Worker. The
  first request an isolate serves now reconciles them in its `waitUntil`.
  A failure, or a schedule whose object runs another Worker version, is
  tried again on a later request, after a second and then twice as long
  each time, up to ten minutes; once every schedule has taken its settings,
  that isolate does not reconcile again. A reconcile still running after a
  minute is taken as lost and replaced. A request with no `waitUntil` logs
  a warning once instead of arming nothing silently. Schedules are still
  armed by a request, not by the deploy, and the Worker that mounts must be
  the one that hosts the `Runmill` class.
- **A failed engine load no longer takes the whole Worker down.** Before,
  `engine().mount` and `bindings` waited for the engine to load on every
  request and kept a failed load for the isolate's life, so after one
  failure every route of the app answered 500, including routes that never
  touch Runmill. Now a request outside `basePath` never waits for the load,
  one inside it answers 503 while the engine cannot load, and a call
  through the bindings (`trigger`, `createToken`, ...) fails with
  `RunmillError`. A failed load is logged once and kept for the isolate's
  life, since the same code and settings would fail again; a deploy with the
  fix starts fresh isolates. The Durable Object fails the call whose
  construction needed the load.
- **`createRunmillHandler()` without `basePath` no longer resets the base
  path a token's completion URL uses.** Before, a handler created without
  options put it back to `/admin/runmill`, even after another handler had
  named its own.

### Schedules

- **A schedule an app serves honors its `enabled` predicate.** Before, an
  app's registration armed every schedule in its manifest, so a
  production-only schedule served by an app or a connected runner
  (`runmill/node` `connect`) ticked in a development environment. The app
  now evaluates `enabled` against the engine's environment name, with its own
  variables, and sends the answer as `schedule.active` in the manifest; the
  engine stores a schedule it refused inactive, and a later registration the
  predicate allows arms it again. `register()` and a runner ask the engine
  for its name (`GET /api/environment`) only when some schedule has a
  predicate, and the engine sends it as `x-runmill-env` when it fetches a
  manifest. A schedule without `enabled` is armed as before, and its manifest
  is unchanged. `ServeHandler.manifest` takes an optional engine environment
  name. Upgrade the engine before the app: an engine from before this change
  arms a refused schedule anyway, and after it upgrades, the same manifest
  counts as unchanged and is not applied again. A new deployment of the app
  applies it (for a connected runner, a restart with a new
  `RUNMILL_DEPLOYMENT_ID`).
- **A schedule object takes settings only from code on the Worker version
  it runs.** `reconcileSchedules()` sends the Worker's version id when it
  has `CF_VERSION_METADATA` (or the binding `versionBinding` names), and an
  object running another version changes nothing. During a gradual
  deployment the old version can no longer undo what the new one set. A
  schedule follows the version Cloudflare assigned its object, so one the
  new version adds is armed once its object moves to it; deferred Durable
  Object code updates can delay that by minutes after any deploy. Without
  version metadata, as in local tests, every schedule is applied as before.
- **`reconcileSchedules()` returns `{ applied, refused, failed }`** instead
  of an array of states (breaking; `failed` is described in the next entry). `refused` lists each schedule whose object
  runs another version (`{ refused: true, key, runs }`), logged at info
  level, not as an error. `ScheduleHandle.reconcile` takes an optional
  `version` and can answer a `ScheduleRefusal`. The engine's
  `configureSchedule` takes an optional `version` and answers a
  `ScheduleRefusal` when it refuses.
- **A schedule removed from the code stops ticking at the next reconcile.**
  Before, a schedule taken out of `createRunmill({ tasks })` kept its alarm
  and enqueued a run on every tick, and each run parked as `pending-version`
  for good. `reconcileSchedules()` (and with it `mount`, and the test
  engine's `engine.reconcileSchedules()`) now also deactivates every
  code-defined schedule active in the environment that the code no longer
  registers, including one removed before this release. It deactivates
  rather than deletes: the specification and the runs stay, the state
  reports `removedAt`, and adding the schedule back reactivates it. Dynamic
  schedules are never touched, nor is a schedule a registered app declares
  (`kind: "schedule"`); a Vercel preview whose manifest replaced
  production's without it does not protect it (see the apps guide's
  limits). Deactivating follows the same version rule as
  configuring: an object on another Worker version refuses and is listed in
  `refused`, so an old version cannot take away what a new one added, and
  after a rollback the older code deactivates what only the newer version
  defined. It is best-effort: a failure is logged and listed in a new
  `failed` field of the result (`ReconcileFailure`), never a rejection, and
  `mount` and the documented snippet retry while `failed` is non-empty. A
  reconcile that runs before `createRunmill` registered the schedules
  deactivates nothing and warns. Runs already parked as `pending-version`
  stay parked. Engine: `retireSchedule` on the schedule object (taking
  `version`, answering a `ScheduleRefusal`), `removedAt` on `ScheduleState`,
  and `codeDefined` on the hub's `listSchedules`, read through a partial
  index of keys equal to their task id that an existing hub builds on its
  first such listing.

### Effect

- **`Runmill.step` infers a function of the attempt given with a `success` or
  `error` schema.** `Runmill.step(id, ({ attempt }) => effect, { success,
  error })` used to fail to compile: the effect's types came out as `unknown`
  and `never` unless the parameter was annotated
  (`({ attempt }: { readonly attempt: number }) => …`). The annotation is no
  longer needed. A schema that does not cover the effect still fails to
  compile, as with a plain effect, except for an effect whose success type is
  `unknown` (untyped JSON, say): that one compiles against any `success`
  schema now, in both forms, and a value the schema does not encode fails the
  run when the step stores it.

### Testing

- **Reading a run that is still delayed or queued no longer logs
  `engine object is not initialized`.** In `runmill/test` and
  `runmill/effect/test`, every `settle()` logged it as an unhandled rejection
  until the run started, and `RunHandle.result()` called in the Worker
  logged it on every 25 ms poll, in tests and in production. Reading a run
  object that does not exist yet threw inside the object, and workerd
  reports such a throw where the object runs even when the caller catches
  it. A new `RunHandle.peek()` answers `undefined` instead, for a run that has not started or has no
  object at all; `result()` and the test helpers read through it, so a
  tracked run reads as `"queued"` until it starts. `settle()` and
  `refresh()` now fail on any other error from that read, where they used
  to swallow it.
- **`settle()` and `advance()` in `runmill/test` ask only the queue shards
  that hold work.** They used to call every shard of every registered task's
  queue in the test engine's environment, nearly all of them never
  contacted. Each call instantiated a Durable Object, and each one held a
  SQLite connection. workerd caps SQLite's memory at 512 MiB per process,
  so a suite that makes an engine per test in one workerd could fail with
  `SQLITE_NOMEM` once it registered enough tasks. They now ask the shards
  the engine's own triggers reached and the ones the environment's queue
  directory lists.

### Dashboard

- **The handler sends security headers on every response under the mount.**
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`, plus a
  `Content-Security-Policy`: a strict one on the dashboard HTML (scripts,
  styles, fonts, images and connections from its own origin only, with a
  per-response nonce for the `<style>` elements Radix creates at runtime,
  `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'none'`), and
  `default-src 'none'; frame-ancestors 'none'` on API responses and assets.
  A header a response already carries is left alone, and a `101` WebSocket
  upgrade gets none. Apps that added these around `mount` can drop that.
- **The dashboard keeps the API key in `sessionStorage`,** so it goes when
  the tab closes. A **Remember on this device** checkbox in the key prompt
  keeps it in `localStorage` instead, and a key an earlier version left in
  `localStorage` still works as a remembered one. A key Runmill rejects is
  forgotten in both (a `401` from middleware in front of the mount keeps it),
  and **Sign out** in the command palette forgets it too.
- `index.html` has no inline script or style left, and the handler marks the
  mount with `<meta name="runmill-base">` rather than `<base href>`, which
  `base-uri 'none'` forbids. Asset URLs in the page are absolute and carry the
  build's id, so a browser never pairs a new page with an older bundle it
  cached. An asset fetched under its build's id is cached for a year; one
  fetched under another build's id (a page from a newer version reaching an
  older isolate mid-rollout) is not cached at all. The page itself is
  `private, no-cache`.
- A `401` no longer sets every poller on the page refetching in a loop while
  the key prompt is open.
- **The Schedules page shows schedules removed from the code.** A schedule a
  reconcile deactivated because the code no longer defines it used to vanish
  from the list. It now sits in a collapsed **Removed** group below the list
  with its id, task, last recurrence and when it was removed. The first page
  of `GET /api/schedules` carries them in a new `removed` array, rows with
  `removedAt`. The alert hub remembers the 100 most recent, in at most
  64 KiB; one the code defines again leaves the group. Schedules retired before this release are
  not in it.

## 0.1.0-alpha.1

A second preview under the `next` tag.

### The cf CLI

- **Runmill finds its Durable Object namespace through `ctx.exports` when
  `env` binds none.** The engine and the SDK read `env.RUNMILL` first, as
  before, and otherwise `ctx.exports.Runmill`, the class the Worker's entry
  exports. `defineRunmill` and `createRunmill` take a `className` option for
  a class exported under another name. `ctx.exports` needs a compatibility
  date of 2025-11-17 or later, or the `enable_ctx_exports` flag. Only a
  namespace counts: a class exported without storage declared for it is
  passed over. A `binding` given without `className` gets no fallback,
  since the `Runmill` export may be another Runmill class in the same
  Worker. With neither a binding nor an export, the error names the `cf`
  fix (declare the class in `worker.exports` through `runmill/cf`) and then
  the Wrangler one. A Wrangler project with its `RUNMILL` binding works as
  before. `runmill/test` reads the Worker's exports itself, so a test that
  imports only a task module finds the class.
- **`runmill/cf` declares Runmill in a `cloudflare.config.ts`.**
  `runmill({ environment, signingKey })` returns an `exports` and an `env`
  fragment to spread into `defineConfig`: the `Runmill` class with SQLite
  storage, `CF_VERSION_METADATA`, the `RUNMILL_API_KEY` secret, the
  `RUNMILL_SIGNING_KEY` secret only with `signingKey: true` (tokens are
  signed with the API key otherwise), and `RUNMILL_ENV` when `environment`
  is given. `cf` refuses a deploy while a declared secret has no value, and
  a Worker that does not exist yet cannot have one set in advance, so the
  first deploy passes them with `cf deploy --secrets-file`; `init` says so. It binds nothing to
  the class, so a Preview gets its own Durable Object namespace rather than
  the deployed Worker's. A Preview does not get the Worker's secrets either:
  it takes its own with `cf previews deploy --secrets-file`, and without them
  its API answers 403. The deploy, the first-deploy secrets file, the secret
  update, a Preview and a tagged version were run once by hand against
  Cloudflare with `cf` 1.1.0, on both bundlers. `cf` exposes only the variables a config declares,
  also under `cf dev`, so a `RUNMILL_ENV` line in `.dev.vars` does not reach
  the Worker: name the local environment with `environment`. A payload
  bucket is a `bindings.r2()` line of the project's own. The module loads in
  plain Node.js and imports nothing from `cf`.
- **`runmill init` in a `cf` project prints the config lines.** With a
  `cloudflare.config.ts`, it prints the `runmill/cf` lines (or only what an
  existing `runmill/cf` config lacks: `nodejs_compat`, or the `environment`
  option), warns when the compatibility date is older than 2025-11-17 or
  unreadable (commented-out lines count for nothing), scaffolds the same starter files, and prints `cf workers types`,
  the dev command and the dashboard URL. The dev command is `cf dev` with
  the Cloudflare Vite plugin and `cf dev --mode development` without it, as
  `cf migrate` leaves a project, because Wrangler's bundler passes the config
  no mode unless asked; both run end to end in `test:e2e`, the second with
  wrangler 4.174.0. Beside a Wrangler file, init updates that file as before,
  also prints the `cf` lines, and says which tool reads which file.
- **The 403 of a locked production API names the `cf` command too**
  (`cf workers secrets update RUNMILL_API_KEY --worker <name>`), and says that
  a local environment is opened by naming it with `RUNMILL_ENV`, through
  `runmill/cf`'s `environment` option under `cf`, and that a `cf` project on
  Wrangler's bundler is started with `cf dev --mode development`.
- **With no URL set, the CLI calls the one local dev server the project's
  files imply.** That is `localhost:5173` when `package.json` lists
  `@cloudflare/vite-plugin` (`cf dev` runs Vite), `localhost:8787` otherwise
  (`wrangler dev`, or `cf dev` on Wrangler's bundler), or the port in
  `vite.config`'s `server.port` or Wrangler's `dev.port`; commented-out lines
  are skipped. When that server does not answer, the error names the URL,
  the file that implied it, `cf dev`, `wrangler dev` and `RUNMILL_URL`; when
  something else answers there, as HTML or anything but a JSON object, the
  error says it answered but not as Runmill, and why that URL was chosen.
  `--url` and `RUNMILL_URL` still win. The CLI reads `RUNMILL_URL` and
  `RUNMILL_API_KEY` from `.dev.vars` (or `.dev.vars.development` in its
  place), `.env.development.local`, `.env.development`, `.env.local` and
  `.env`, the first file that sets one winning, the order in which the Vite
  plugin lets them override each other.

### Retries

- **`NonRetryableError` and `RetryAfterError` decide a retry where the error
  is thrown.** A `NonRetryableError` thrown in a step fails the step at once,
  as an exhausted step does: the body gets a catchable `StepError`, and the
  run goes on. Thrown from the body, it fails the run at once.
  `RetryAfterError(message, { delay })` retries after `delay` instead of the
  backoff, such as when a rate limit says when it resets. Both keep their
  message and `cause`, and are exported from `runmill` beside
  `AbortRunError`.
- **`retry.onError` decides a retry for errors from code you don't own.**
  `onError: (error, { attempt }) => void | { retry: false } | { delay }` on a
  task or a step's `retry` is asked about each failed attempt. Returning
  nothing keeps the backoff, `{ retry: false }` stops as `NonRetryableError`
  does, and `{ delay }` sets this retry's delay. Set on a task, it applies to
  the body and to every step without its own. A thrown `NonRetryableError` or
  `RetryAfterError` decides by itself, and `onError` is not asked about it.
  `maxAttempts` caps every retry either asks for. The decision, including
  when the next attempt runs, is made on the pass that saw the failure and
  stored with the step or the run, so a replay never asks again. One that
  throws, or a delay that is not a valid duration, gets the normal backoff,
  and the run log says so. It runs where the pass runs, so an app's manifest
  leaves it out.

### Effect

- **`runmill/effect` defines, runs and triggers tasks as Effect v4
  programs.** `Runmill.task` and `Runmill.schedule` take an Effect body and
  optional Effect schemas for the payload and output; `Runmill.step`,
  `sleep`, `sleepUntil`, `waitForToken`, `createToken`, `completeToken`,
  `metadata`, `stream`, `batch`, `triggerAndWait` and `abort` are Effects;
  every refusal is a tagged error (`TaskDisabled`, `PayloadInvalid`,
  `ChildRunFailed`, `StepFailed`, `WaitTimeout` and the rest).
  `Runmill.provide(tasks, layer | runtime)` turns the tasks into the handles
  `createRunmill`, `serve` and the test engine take, and fails to compile
  when the services do not cover what the bodies need; a layer is built once
  per pass. `CurrentRun` gives a body its run, and `Bindings`, from
  `layerBindings(env, ctx)` on a Worker or `layerApp({ url, apiKey })` in an
  app, says how to reach the engine. `effect` is an optional peer
  (`>=4.1 <5`) that only this entry point imports. Effect v3 is not
  supported. See the [Effect guide](apps/web/content/docs/guides/effect.mdx).
- **A step's typed failure comes back as itself.** When a step exhausts its
  retries, its typed failure is restored in the error channel on that pass
  and on every replay: through the step's `error` schema, as it is for a
  primitive or plain array, or structurally (same `_tag`, name, message and
  fields) for an error or plain object. A defect comes back as `StepFailed`.
  Every failure of a step is retried, typed ones included, unless the step's
  `retry` refuses it.
- **`retry` takes `while`, `until` and `delay` over the typed failure.** On
  a step, a typed failure `while` or `until` refuses ends the step at once,
  as an exhausted one, and the body can catch it; on a task, a body failure
  they refuse fails the run at once. `delay` gives the delay before retrying
  one, in place of the backoff. A task's functions never judge a step's
  failures. Defects are retried under the budget, except that
  `Effect.die(new NonRetryableError(...))` and
  `Effect.die(new RetryAfterError(...))` decide as they do in core. An uncaught `ChildRunFailed` now fails the
  run at once instead of using the body's retry budget, since every attempt
  would read the same stored outcome. There is no `schedule` option: a run
  does not keep the state an Effect `Schedule` decides its delays from.
- **Values are stored through `Schema.toCodecJson` with a schema and
  SuperJSON without one.** A value SuperJSON would not read back as itself,
  such as an `Option`, a `DateTime` or a class instance, fails with a message
  that asks for a schema instead of being stored as a plain object.
- **Engine calls of one pass run one at a time, and ids must be unique
  across concurrent branches.** Steps in `Effect.all` with concurrency run one
  after another. A second step with an id that is already running, and a wait
  without an id entered while another call is pending, fail the run with a
  message saying how to name it; the check sees only calls that overlap in
  time. Concurrent waits run one after another, so the total is the sum of
  their durations.
- **The typed client sees Effect tasks.** `createClient<typeof jobs>` reads
  an Effect task's id, payload and output from a structural marker, so a
  module of Effect tasks no longer makes every `client.trigger` a type error.
  Payload and output are typed by the JSON form the run stores: a schema's
  `Encoded` side, with every value whose JSON form only the schema knows (a
  `Schema.DateTimeUtc`, `Schema.Option` or `Schema.Date` field, say) typed
  as a JSON value. Passing the `DateTime` or `Option` itself, which passed
  the type check and then failed the trigger, is now a type error; the ISO
  string or `{ _tag: "Some", value }` type-checks. A task without a schema
  is typed by its `run` parameter as before, since SuperJSON carries its
  `Date`, `Map` and `Set` values. Effect code that can import the tasks can
  trigger them with `task.trigger` under `layerApp`, which encodes with the
  schema itself.
- **`Run.changes` and `Run.stream(name)` watch a run as Effect `Stream`s.**
  `changes` emits the run's snapshot on every change of status or metadata
  and ends with the first final one, its output decoded with the `success`
  schema; `stream(name)` emits the chunks of one of the run's named streams
  in order, each once, and ends when that stream ends or the run is final.
  Both need `Bindings`: under `layerBindings` they open the run's feed
  through the Durable Object binding, under `layerApp` over the engine's
  WebSocket route with a token for that run. They wait for a queued run to
  start, and interrupting them closes the feed. A stream joined after it
  ended ends only when the run is final, since a run's snapshot does not say
  which of its streams have ended.
- **`wait.for` and `wait.until` take `{ id }`.** A named sleep is recorded
  under its id instead of its position among the body's sleeps, so sleeps in
  branches that run side by side keep their own wake times. Without an id
  nothing changes. An empty id fails the run.
- **The engine gives a run body a signal for the end of its pass.**
  `passEndOf(ctx)` returns an `AbortSignal` that aborts when the pass is over
  for the body: a wait parked, a step retry was scheduled, the engine failed
  the run, or the body settled. A listener must not throw.
- **An adapter can store a detail with a thrown error.**
  `withErrorDetail(err, text)` attaches text the engine stores with the
  error and puts back on it on every replay, up to `MAX_ERROR_DETAIL`
  (16,384 characters); a longer one is dropped whole. Only the step's stored
  entry keeps it, for replay and app passes. Spans, traces, run snapshots,
  the dashboard and the run's own error leave it out.
- **An adapter can mark a pass concurrent.** `markConcurrentOf(ctx)` sets
  the executor's own concurrent flag, so an adapter that queues a body's
  operations and hands them over one at a time does not have reordering
  reported as drift.
- **`runmill/effect/test` tests Effect tasks with Effects.**
  `RunmillTest.layer(options?)` builds a test engine and provides it, with
  the `Bindings` that trigger into it; closing its scope forgets the step
  failures it injected. `settle`, `advance`, `completeWaitpoint` (which
  encodes with a `schema` when given one) and `failStep` are Effects, and
  `RunmillTest.track(run)` turns a `Run` into a `TestRun` that `settle`
  refreshes and whose `result()` decodes with the task's `success` schema.
  The engine's virtual clock is separate from Effect's `TestClock`, and
  these helpers must not run under one. `@effect/vitest` for Effect 4.1
  needs Vitest 5, which `@cloudflare/vitest-pool-workers` does not support,
  so it is not tested. `runmill/test` still does not import `effect`.
- **`engine.track(handle)` in `runmill/test`.** It returns a `TestRun`, which
  `settle` refreshes, for a run started without `engine.trigger`. A `TestRun`
  built with `new TestRun(handle)` is still not refreshed. `engine.dispose()`
  forgets the step failures the engine injected.
- **The operations an app calls are Effects.** `Runmill.runs`,
  `schedules`, `waitpoints`, `queues`, `batches`, `bulk` and `metrics` wrap
  the core namespaces of the same names, and `Runmill.publicToken` and
  `verifyPublicToken` the core functions. Each reads the environment from
  `Bindings` and fails with a tagged error: the new `ScheduleNotFound` and
  `ReplayPayloadUnavailable`, `PayloadInvalid` and `PayloadTooLarge`, or
  `RunmillError`. A dynamic schedule of an Effect task stores its payload in
  the schema's JSON form and reads it back decoded. They need the Durable
  Object binding (`layerBindings` or a task body); under `layerApp` they fail
  saying so, except `publicToken`, which asks the engine to mint, and
  `verifyPublicToken`. Environment destroy, `preflight` and the `kick`
  calls are left to the CLI and the dashboard.
- **`Run.cancel()` stops a triggered run**, under `layerBindings` and
  `layerApp` alike, with `false` when it had already settled. The core
  `RunHandle` has `cancel()` too.
- **A trigger over HTTP keeps its typed refusal.** The trigger route answers
  an unknown queue with `code: "queue_unknown"`, and the SDK's HTTP path
  throws `EngineQueueUnknownError` for it and `PayloadTooLargeError` for a
  413, so `layerApp` fails with `QueueUnknown` and `PayloadTooLarge` as a
  Worker does.
- **Effect tasks are traced through the app's `Tracer`.** Every pass, step
  call, step attempt, wait, `trigger` and `triggerAndWait` makes an Effect
  span (`Runmill.pass <task id>`, `Runmill.step <id>`,
  `Runmill.step.attempt <id>`, `Runmill.sleep`, ...) with the run, task,
  attempt, step and wait as `runmill.*` attributes, through the tracer the
  layer or runtime given to `provide` supplies, such as `OtlpTracer.layer`. A
  step whose result comes from storage has `runmill.step.replayed: true` and
  no attempt span; a wait that parks the run ends interrupted with
  `runmill.wait.parked: true`. Each pass is a trace of its own: a run does
  not carry the trace of the code that triggered it, whose trigger span
  records the run id instead. With only Effect's built-in tracer no spans
  are made.
- **On an app host, a pass's outcome waits for the pass scope to close.**
  With `runmill/serve`, `next`, `node` or a connected runner, an Effect pass
  that parks the run sends its outcome once its asynchronous finalizers
  (a layer's release, an exporter's flush) are done, so a serverless host
  does not freeze them and the next pass does not start beside them. A
  finalizer still running after 10 seconds, or within a second of the
  invocation's deadline, no longer holds it, and the run log says so. The
  engine's `passHoldOf(ctx)` is how an adapter holds an app pass's outcome.
- **Known gaps.** An engine deployed before this release drops the stored
  failure detail, so deploy the engine Worker before apps that use
  `runmill/effect`.

### Alchemy

- **`runmill/alchemy` sets Runmill up in a project deployed with Alchemy
  v2** (`alchemy` and `@alchemy.run/cloudflare` 2.0.0-beta.87 or later,
  optional peers; the tests run on beta.87 and were run once by hand on
  beta.88; Alchemy 0.x is not supported). For an async Worker (`main` and `env`), `env()` returns the
  entries to spread into its `env`: the `RUNMILL` Durable Object binding
  (SQLite storage), `CF_VERSION_METADATA`, `RUNMILL_ENV`, `RUNMILL_API_KEY`,
  and on request `RUNMILL_SIGNING_KEY` (`signingKey: true` generates one) and
  a payload bucket as `RUNMILL_BUCKET`. When Alchemy runs the Worker locally
  (`alchemy dev`, outside any `remote()`), the environment is named
  `development`, no key is bound, and `RUNMILL_OPEN=loopback` keeps the
  keyless API to requests to `localhost`, so a dev Worker that runs live
  anyway is locked. Otherwise (`alchemy deploy`) it is unnamed
  (`production`) and the key is one Alchemy generates once and keeps in the
  stack's state as `RunmillApiKey`. Local or not is what Alchemy decides,
  not the `ALCHEMY_DEV` variable, which can reach a deploy from a shell or
  an env file. `apiKey` takes your own key (an empty one is refused), which
  is then bound under `alchemy dev` too. The module loads in Bun at plan
  time and imports the engine only inside the Worker.
- **`engine(config)` hosts Runmill in an Effect-native Worker**
  (`Cloudflare.Worker<Self>()(...)`), whose generated entry cannot export a
  class of its own. It returns `durableObject`, an Effect Durable Object that
  builds the real engine around the object's state and forwards every call,
  alarm and WebSocket event to it, to yield in the Worker's construction;
  `env()`, the variables without the binding; `bindings`, a `Bindings` layer
  from the Worker's environment and, inside a request, its `waitUntil`; and
  `mount`, which answers `/admin/runmill` in front of the app's `HttpEffect`
  and gives the app `Bindings`. Errors from the engine cross Alchemy's
  bridge as themselves, and a throwing alarm fails the alarm so the platform
  retries it.
- **`RUNMILL_OPEN=loopback`**, a new optional variable any Worker can set:
  with no `RUNMILL_API_KEY` in a non-production environment, open mode then
  applies only to requests whose host is `localhost`, `*.localhost`,
  `127.0.0.0/8` or `[::1]`, and any other host gets a 403 that names the
  fix. Any other value restricts the same way, so a misspelt one does not
  open the API. Unset, nothing changes. It does not protect a dev server
  exposed on a network or behind a tunnel that rewrites the Host header.
- **`mount(handler)` in `runmill/effect`** serves a Runmill handler in front
  of any Effect `HttpEffect`, outside the app's middleware, keeping a `101`
  WebSocket upgrade intact.
- **The CLI finds `alchemy dev`.** With an `alchemy.run.ts` in the working
  directory, or above it up to the repository root when the package has no
  dev server config of its own, and no URL set, it calls the URL `alchemy
  dev` recorded in `.alchemy` state for the Worker that binds the Runmill
  class (the newest stage), else `localhost:1337`, and names `alchemy dev`
  when nothing answers. It takes only a URL on this machine from that
  state, since it sends the API key there. `runmill init` there scaffolds an
  Effect task, says which directory it took as the Alchemy project, and
  prints the lines for both Worker shapes rather than creating a
  `wrangler.jsonc`. `init --engine` now shows `connect` from `runmill/node`
  beside the Next.js route.
- **The missing-namespace error and the locked-production 403** name the
  Alchemy fix beside the Wrangler and `cf` ones.
- **Examples** `examples/alchemy` (Effect-native, Effect tasks with a
  retried step, a sleep, a token wait and a child run) and
  `examples/alchemy-async` run end to end under `alchemy dev` in `test:e2e`
  with alchemy 2.0.0-beta.87 (and, outside the repository, beta.88),
  including the dashboard, the live-update WebSocket, a task served by a
  connected runner, the CLI with no URL, and a sleeping run that wakes after
  the dev server restarts. The local runtime of beta.87 accepts
  compatibility dates up to 2026-11-01. Both were also deployed once by hand
  with `alchemy deploy` on beta.87 and local state: the key is generated on
  the first deploy and kept on the next, `alchemy state read` prints it, the
  Worker refuses calls without it, and tasks, alarms, token waits and the
  WebSocket work on the deployed Effect Durable Object. No test in the
  repository touches a Cloudflare account.

## 0.1.0-alpha.0

The first release, a preview published under the `next` tag. There is no
earlier one to upgrade from, so what follows describes what this release does
rather than what it changes.

### Storage

- **Storage format 1.** Every Durable Object records the format it was
  written in. An engine refuses an object whose format is newer than its own
  without writing anything (`409` over HTTP), so a rollback past a format
  change keeps every object's data but cannot read it until the newer engine
  is deployed again. An alarm that finds such storage logs, puts itself back
  a minute out and backs off to once every 15 minutes, so a sleeping run's
  wake, a schedule's tick and a finished run's retention survive the rollback.
  The count lives under a key of the object's key-value storage that no
  engine version uses otherwise. See
  [Deploy: Storage format](apps/web/content/docs/guides/deploy.mdx).
- **A run object keeps its run and its steps in key-value storage**
  (`ctx.storage.kv`), with no SQL table to create: its format and name are
  fields of the run record, under the key `run`. The start, each step and the
  settle are a row each. A cancel that comes before a run's first start is
  that one key too, so it costs a row and its expiry alarm. Completing a
  waitpoint and a run's status write read the waits they need by their keys,
  so they cost the same on a run of 1,000 steps as on a run of one. Measured
  locally and counted as Cloudflare bills them, which leaves out the alarms
  an object sets, a 5-step run writes 8 rows to its run object and 13 in all
  warm (3 on its queue shard, 2 on its index shard).
- **Every other object holds only its role's tables**, and creates the rarely
  used ones on first write; its identity rides on its format row. A run that
  can start when it is triggered (a queue with room and nothing waiting) is
  stored already started and is started by the trigger call itself.
- **A queue shard writes a few rows per run, busy or quiet.** Counted as
  Cloudflare bills them, so leaving out the alarms a shard sets: a run on
  the default lane that starts at once costs its queue shard 3 rows, its
  item stored executing with one index entry and the item's delete when it
  settles; on a keyed lane 4, as its item is in one more index. A run that
  waits behind others on the default lane costs 5, as its item enters the
  line and then the lease index. On a keyed lane it costs about 6 more, for
  its lane's record, which counts the lane's executing runs: measured, 11.3
  rows a run with one busy keyed lane and 10.5 with 200. Each minute's depth
  sample is written when the minute opens, when the depth at least doubles,
  when the shard empties, and once more when the next minute opens with the
  minute's closing peak; so a busy shard writes a few rows a minute for it,
  shared by every run in the minute.
- **A queue's stats read no backlog on every call.** Each figure a shard
  reports (`pending`, `executing`, `parked`, `duePending`, `lanes`) is
  counted again once it is as many milliseconds old as it is large, and a
  figure of zero on every read, so the figures of one read can come from
  different moments. `lanes` counts lanes holding a waiting or executing
  run, up to 1,000 per shard; a lane whose runs are all parked is not
  counted. The depth sample and the `queue.depth` alert count on the same
  pace.
- A queue's `concurrency` must be a whole number of at least 1 wherever it
  reaches the engine: `createRunmill`, an app's manifest (`registerApp`
  refuses the whole manifest) and a queue shard's own configuration all
  refuse any other value with an `EngineError`.
- **Running the engine locally needs `ctx.storage.kv`**, the synchronous
  key-value storage of SQLite-backed Durable Objects. Cloudflare has it
  everywhere; `wrangler dev` and `@cloudflare/vitest-pool-workers` have it
  from their September 2025 releases (wrangler 4.35, vitest-pool-workers
  0.8.71). On an older local runtime a run fails with an `EngineError` that
  says to update.
- An alarm whose handler fails through the last of Cloudflare's retries logs
  the object and the error and puts itself back, a minute out the first time
  and twice as far each time in a row, up to an hour. That count lives in the
  object's key-value storage too. An object never keeps an alarm at a time
  storage reports as already past, which may never fire.

### Runs

- **`runs.list()` returns a page**, `{ runs, next }`. Pass `next` as `after`
  to read on; no `next` means the end. `limit` is a whole number from 1 to
  1,000. The external client's `runs.list` and `GET /api/runs` (`after=`,
  answering `next`) page the same way.
- **Runs list newest listed first.** Each index row carries `listedAt`, the
  time its run first entered the listing, fixed from then on: within
  milliseconds of `createdAt` for a run that starts at once, and when it
  starts for one that was delayed or waited in a backlogged or paused queue.
  `runs.list`, the external client, `GET /api/runs`, `runmill runs list`, tag
  listings and the tag stream, `batches.get` members and the dashboard's runs
  list order by it. A run keeps its place as it changes, so paging reads each
  run once, and a run listed while you page arrives at the top. Its row
  reaches the index a moment after its `listedAt` is set, later if that write
  has to be retried, so a new listing from the top is what shows every run.
  `since` and `until` (and a bulk filter's `since`/`until`,
  `resolvedSince`/`resolvedUntil`, and an environment destroy's `since`)
  bound `listedAt`. The cursor is `{ listedAt, runId? }` (`RunsCursor`), and
  over HTTP `<listedAt>:<runId>` or `<listedAt>`; `GET /api/runs` answers any
  other form with a `400` that says to list again without `after`.
  `metrics.runs` counts each run in the bucket it was listed in, under its
  current status, and its duration samples are the newest listed finished runs,
  so a run longer than the range is not in them. `deleteIndexRun` and
  `deleteTagRun` take the run's `listedAt`.
- **Run listings accept any window.** One request reads at most the read
  budget of index objects, newest bucket first, and answers the rows found
  with a `next` cursor where the budget ran out. A metrics read over a window
  wider than the budget answers `400` (`IndexWindowTooWideError`).
  `createRunmill({ index: { maxQueryTargets } })` sets the budget.
- **Idempotency keys are scoped to their task**: the same key on two tasks
  never finds the other task's run. A key that starts with `child:`,
  `sched:` or `task:` is reserved: it throws `ReservedIdempotencyKeyError`
  (exported from `runmill`) in the SDK and answers `400` over HTTP, and the
  engine's queue refuses `task:` keys from any caller.
- **`step.do` hands the body its result as stored**, on the pass that runs
  the step as well as on replays: the SuperJSON round trip of the callback's
  value, not the value itself. A class instance comes back as plain data on
  the first pass too.
- **Limits on what a run stores.** A run keeps at most 256 characters of an
  error's name, 8,192 of its message and 16,384 of its stack, and cuts longer
  text with a mark saying how much was cut. An idempotency key is at most 512
  characters; a longer one is refused at trigger with an `EngineError`, as a
  long tag or concurrency key is. A waitpoint token id is at most 512
  characters too: `wait.forToken` fails the run with an `EngineError`,
  `wait.createToken` and `wait.complete` throw one, and
  `POST /api/waitpoints/:id/complete` answers `400`. `payloads.threshold` is
  at most 1 MiB, the most a run's record holds of one value; a larger one is
  refused at startup. A run whose record storage refuses when it completes
  fails with an `EngineError` that says so, without its output; a step that
  storage refuses fails with one too.
- A queued run canceled through `runs.cancel` settles as canceled, and its
  parent and batch hear of it like any other settle.
- Run metadata comes back with its keys sorted.
- A run stays listed until it is deleted. Retention keeps a run whose
  archive or row removal fails, still listed, and tries again on a wait that
  grows from an hour to a day. An environment destroy with a window removes
  the rows of the runs it destroys, and keeps those of runs listed before the
  window. See [Retention](apps/web/content/docs/guides/retention.mdx#listing).
- A run's archive summary is written once. A spilled value that R2 reports is
  gone stays in it as its reference, listed under `unreadable`, and the run is
  deleted as usual. One the deployment cannot read for want of a `payloads`
  option or binding keeps the run for seven days past its deletion time, and
  is then archived the same way.
- A replay keeps its own copy of a payload its source spilled to R2, so
  pruning the source does not take the replay's payload with it. A replay
  whose source payload cannot be read throws `ReplayPayloadUnavailableError`
  (`409` over HTTP) and starts no run.

### Child runs and batches

- **A `triggerAndWait` or batch in a task body is identified by what it asks
  for** (its task, payload and options, or its `idempotencyKey`), never by its
  order, and its child's id is derived from the parent. A body whose waited
  call starts a new child on three passes in a row fails the run with an
  error naming the task and the two usual causes. A call that would start a duplicate child fails the run. See
  [Child runs](apps/web/content/docs/concepts/child-runs.mdx).
- **A `trigger` inside a task body is recorded**: replay returns the same
  child, and the child's id is derived from the parent. `deduplicated` reports
  what the first call was told on every pass.
- **A handle that `trigger` returns inside a task body has no
  `publicAccessToken`.** Reading it throws; call `await handle.publicToken()`
  to mint one. Such a handle sent as JSON or returned from a step or task has
  no `publicAccessToken` key, so a handle read back from `step.do` has it
  `undefined`. A handle from outside a task carries a plain
  `publicAccessToken`.
- `batches.get` takes `runs` (default 100, at most 1,000) and reads members
  under the listing read budget.

### Bulk actions

- **A bulk action acts on up to 16 targets at once**, set by
  `createRunmill({ bulk: { actConcurrency } })`, a whole number of at least
  1. `bulk.actChunk` is at most 166, so a tick stays inside the Workers Free
  plan's 1,000 calls to internal services. A tick takes no new target after
  five seconds. Outcomes are
  recorded as they arrive, every target reaches exactly one, and a target
  whose call fails for good is recorded as failed without holding up the
  rest. An abort starts no target once it lands; the targets already in
  flight finish and keep their outcome, and the action is not settled under
  them. The record's `done`, `skipped` and `failed` move once a tick, so the
  action writes two rows per target to its own object, and a tick reads its
  chunk of members and a few rows besides, about 300 at the default chunk,
  however large the action is. See
  [Limits: Batches and bulk actions](apps/web/content/docs/reference/limits.mdx).
- **A failing callee slows a bulk action down instead of failing its
  targets.** A target whose call fails with a transient error stays pending,
  the record shows it as `retrying` (`runId`, `since`, `error`), and the
  action waits before its next tick as long as that target has been failing,
  from a second to a minute. A target that has itself been failing for four
  minutes is recorded `failed`; a kick meanwhile is one more attempt and
  does not hasten that. An overloaded callee counts as transient
  and is not sent the call again within the tick. An error that is not
  transient records `failed` at once.
- **A bulk replay makes one run per target.** The replay's run id is derived
  from the action and the run it replays (`deriveBulkReplayRunId`), so a
  target the action acts on again, because its object restarted after the
  enqueue and before the outcome was written, names the replay it already
  made instead of starting a second one. This holds while the replay or its
  queue item exists, on the same queue shard count.
- **A bulk cancel the action repeats is `done`.** The action names itself in
  the cancel and the run records it, so a cancel sent again after its answer
  was lost finds the run canceled by this action and records the target
  `done`, not `skipped` as already terminal.

### Waitpoints

- **Completing a waitpoint answers whether the completion was accepted.**
  `wait.complete`, the client's `waitpoints.complete` and
  `POST /api/waitpoints/:id/complete` answer `true` (`200`) when a waiting run
  took the completion or it is stored, and `false` (`404`) only when it was
  refused: ten completions of the id are stored already, or a different one is
  being delivered to the runs waiting on it right now. A completion no waiting
  run takes is stored, up to ten per id, for 30 days. On an id no run has
  waited on, the first run to park there takes the oldest; on an id runs have
  waited on, a run takes the oldest that arrived after the run was created.
  A `true` whose delivery outlived its call can still be let go at the cap,
  and a payload identical to one being delivered is taken for a retry of it;
  an id per wait avoids both.
- A completion reaches every run waiting on the token id. Offers are
  idempotent and retried until the run answers.

### Schedules

- **Dynamic schedules are keyed by `id`**, and `externalId` is an optional
  owner label that many schedules may share. `schedules.create`, `get`,
  `update` (and `PATCH /api/schedules/:task/:id`), `delete`, `pause`,
  `resume` and `list` (by task, `externalId` or `kind`, paged with a cursor),
  with the matching external client calls and HTTP routes (`GET`, `PUT`,
  `PATCH`, `DELETE`, `pause`, `resume`). A schedule can put tags and a
  concurrency key on the runs it starts. `DELETE` of an unknown schedule
  answers `404` in the shared error shape. `update` with
  `payload: undefined` keeps the payload. Creating a schedule again with the
  same recurrence keeps its next tick.
- **Dynamic schedule ids are checked**: at most 256 characters, no `::`, no
  control characters, not `.` or `..`, and no unpaired surrogate.
- **Recurrence is checked.** Cron expressions with a year field are refused.
  Dynamic schedules are held to an interval floor (`schedules.minInterval`,
  one minute by default), and a cron is judged by its gaps on its own clock.
- **A schedule's payload is held to the trigger's size limit**; a larger one
  spills to R2 like a trigger payload, and one over the limit throws
  `PayloadTooLargeError` (`413` over HTTP).
- `ctx.schedule` on a run a schedule started, with the schedule's key; run
  rows carry it, and `runs.list({ schedule: { task, id } })` or
  `{ scheduleKey }` filters on it. A filter that cannot match is refused.
- A schedule more than 1,000 ticks late fires once, for the latest tick.
  Schedule leases on the hub are spread over a quarter of an hour.
- The schedule watchdog reports a schedule as unreachable only when a second
  sweep in a row, 15 minutes later, also gets no answer and nothing came from
  the schedule in between, so a healthy schedule that was slow to answer, and
  whose renewal was lost, is not reported. Late ticks a kick finds are
  reported even when its answer is lost: the schedule hands them to the next
  sweep's kick. An answer that arrives after the hub stopped waiting is
  recorded if the hub object has not restarted in the meantime.
- `POST /api/schedules/:id/kick` answers with the key it was given and the
  route's own fields.

### Alerts

- `run.failed` is alerted once per run, and a schedule's "failing" and
  "payload missing" reports once per run of failures or lost payload copy.
  A schedule's report is marked sent only after the alert hub took it, and
  is sent again until the hub does: on each retry of a failing tick, and on
  each tick of a schedule whose payload copy is gone. Each report carries a
  key the hub drops repeats of, so one sent again because its answer was
  lost is not delivered twice. The hub records the key only once every
  channel took the alert, so a hub reset in the middle of sending can still
  deliver one twice, but never not at all.
- `schedule.missed` alerts carry `reason: "payload-missing"` when a schedule's
  payload copy in R2 is gone, and the alert text says so. Such a schedule
  fires nothing until it is updated with a payload.

### Dashboard

- The runs page polls only the first page of the list, and reads on past it
  when more runs changed than it holds; rows on screen below the first page
  are refreshed one by one while unfinished. The header counts rows loaded.
  It reads older runs on demand when a window holds more than one request's
  read budget, and says so when that read fails.
- The schedules page lists, filters, pauses, resumes and deletes dynamic
  schedules.
