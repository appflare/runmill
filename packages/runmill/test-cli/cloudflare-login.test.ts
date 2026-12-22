/**
 * `runmill login`'s Cloudflare proof and `runmill keys`, against a fake
 * Cloudflare API: finding the Worker that serves a host and the namespace it
 * binds as `RUNMILL_LOGIN_KV`, the entry the CLI writes, the retry with a new
 * verifier, and the commands end to end as child processes against a server
 * that plays both the Cloudflare API (`CLOUDFLARE_API_BASE_URL`) and the
 * mount. Nothing here reaches the real Cloudflare API.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountsOf,
  cfBoundProfile,
  cfConfigDir,
  cloudflareApi,
  cloudflareCredential,
  findWorker,
  loginNamespace,
  newVerifier,
  proveWithCloudflare,
  RETRY_WAITS_MS,
  routeMatches,
  SETTLE_MS,
  wranglerConfigPath,
  // @ts-expect-error the CLI ships plain ESM without type declarations
} from "../bin/cloudflare-login.mjs";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
/** A namespace id as Cloudflare makes them: 32 hexadecimal digits. */
const NS_GIVEN = "0123456789abcdef0123456789abcdef";
/** The admin key the fake mount hands out, shaped as a real one. */
const FAKE_KEY = `rmk_${"A1b2C3".repeat(6)}`;
const sha = (v: string) => createHash("sha256").update(v).digest("base64url");

/** A fake Cloudflare API: what each account has, and every request it was sent. */
interface FakeAccount {
  id: string;
  subdomain?: string;
  domains?: Array<{ hostname: string; service: string }>;
  zones?: Array<{ id: string; name: string; status?: string; routes: Array<{ pattern: string; script: string | null }> }>;
  /** Worker name to the bindings of each version of its active deployment. */
  workers?: Record<string, Array<Array<Record<string, unknown>>>>;
  /** An older deployment of a Worker, which the API lists first. */
  older?: Record<string, Array<Array<Record<string, unknown>>>>;
}

function fakeCloudflare(accounts: FakeAccount[]) {
  const seen: Array<{ method: string; path: string; auth: string | null; body?: string }> = [];
  const kv = new Map<string, { value: string; ttl: string | null; namespace: string }>();
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const notFound = () => Response.json({ success: false, errors: [{ code: 10007, message: "not found" }] }, { status: 404 });
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const body = req.method === "PUT" ? await req.text() : undefined;
    seen.push({ method: req.method, path: `${path}${url.search}`, auth: req.headers.get("Authorization"), body });
    if (req.headers.get("Authorization") !== "Bearer cf-token") {
      return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    }
    if (path === "/accounts") return ok(accounts.map((a) => ({ id: a.id, name: a.id })));
    let m = /^\/accounts\/([^/]+)\/(.*)$/.exec(path);
    if (m !== null) {
      const account = accounts.find((a) => a.id === m![1]);
      if (account === undefined) return notFound();
      const rest = m[2]!;
      if (rest === "workers/subdomain") return account.subdomain ? ok({ subdomain: account.subdomain }) : notFound();
      if (rest === "workers/domains") {
        return ok((account.domains ?? []).filter((d) => d.hostname === url.searchParams.get("hostname")));
      }
      const w = /^workers\/scripts\/([^/]+)\/(deployments|versions\/([^/]+))$/.exec(rest);
      if (w !== null) {
        const name = decodeURIComponent(w[1]!);
        const versions = account.workers?.[name];
        if (versions === undefined) return notFound();
        const older = account.older?.[name];
        const deployment = (prefix: string, list: typeof versions, created_on: string) => ({
          id: `d-${prefix}`,
          created_on,
          versions: list.map((_b, i) => ({ version_id: `${prefix}${i}`, percentage: 100 / list.length })),
        });
        if (w[2] === "deployments") {
          return ok({
            deployments: [
              ...(older === undefined ? [] : [deployment("o", older, "2026-01-01T00:00:00Z")]),
              deployment("v", versions, "2026-12-01T00:00:00Z"),
            ],
          });
        }
        const list = w[3]!.startsWith("o") ? older : versions;
        const bindings = list?.[Number(w[3]!.slice(1))];
        return bindings === undefined ? notFound() : ok({ id: w[3], resources: { bindings } });
      }
      const k = /^storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(rest);
      if (k !== null && req.method === "PUT") {
        kv.set(decodeURIComponent(k[2]!), { value: body!, ttl: url.searchParams.get("expiration_ttl"), namespace: k[1]! });
        return ok(null);
      }
      return notFound();
    }
    if (path === "/zones") {
      const name = url.searchParams.get("name");
      const account = accounts.find((a) => a.id === url.searchParams.get("account.id"));
      return ok(
        (account?.zones ?? []).filter((z) => z.name === name).map((z) => ({ id: z.id, name: z.name, status: z.status ?? "active" }))
      );
    }
    m = /^\/zones\/([^/]+)\/workers\/routes$/.exec(path);
    if (m !== null) {
      const zone = accounts.flatMap((a) => a.zones ?? []).find((z) => z.id === m![1]);
      return zone === undefined ? notFound() : ok(zone.routes.map((r, i) => ({ id: `r${i}`, ...r })));
    }
    return notFound();
  };
  const api = cloudflareApi({
    token: "cf-token",
    base: "https://cf.test/client/v4",
    fetch: (input: string, init: RequestInit) => handle(new Request(input, init)),
  });
  return { api, handle, seen, kv };
}

const bound = (namespace_id: string) => [{ type: "kv_namespace", name: "RUNMILL_LOGIN_KV", namespace_id }];

describe("finding the Worker", () => {
  const account: FakeAccount = {
    id: "acc1",
    subdomain: "acme",
    domains: [{ hostname: "jobs.example.com", service: "jobs" }],
    zones: [
      {
        id: "z1",
        name: "example.com",
        routes: [
          { pattern: "example.com/*", script: "site" },
          { pattern: "example.com/admin/*", script: "jobs" },
          { pattern: "*.example.com/off/*", script: null },
        ],
      },
    ],
    workers: { jobs: [bound("ns1")], site: [[]] },
  };

  it("matches route patterns with a leading host wildcard and a trailing path wildcard", () => {
    expect(routeMatches("example.com/admin/*", "example.com/admin/runmill/api/auth/login")).toBe(true);
    expect(routeMatches("*.example.com/*", "a.example.com/x")).toBe(true);
    expect(routeMatches("*example.com/*", "example.com/x")).toBe(true);
    expect(routeMatches("example.com/admin/*", "example.com.evil/admin/x")).toBe(false);
    expect(routeMatches("example.com/admin/*", "evil.com/example.com/admin/x")).toBe(false);
    expect(routeMatches("https://example.com/admin/*", "example.com/admin/x")).toBe(true);
  });

  it("ranks routes without their scheme, and skips a zone that isn't active", async () => {
    const zoned = (status: string, routes: Array<{ pattern: string; script: string | null }>): FakeAccount => ({
      id: "acc1",
      zones: [{ id: "z1", name: "example.com", status, routes }],
    });
    // A scheme makes a pattern longer, not more specific.
    const schemed = fakeCloudflare([
      zoned("active", [
        { pattern: "https://example.com/*", script: "site" },
        { pattern: "example.com/admin/*", script: "jobs" },
      ]),
    ]);
    expect(await findWorker(schemed.api, { url: "https://example.com/admin/runmill", accounts: ["acc1"] })).toEqual({
      accountId: "acc1",
      script: "jobs",
    });
    const pending = fakeCloudflare([zoned("pending", [{ pattern: "example.com/*", script: "jobs" }])]);
    expect((await findWorker(pending.api, { url: "https://example.com/admin/runmill", accounts: ["acc1"] })).error).toContain(
      "no Worker"
    );
  });

  it("by its workers.dev name, a custom domain, or the most specific route", async () => {
    const { api } = fakeCloudflare([account]);
    const find = (url: string) => findWorker(api, { url, accounts: ["acc1"] });
    expect(await find("https://jobs.acme.workers.dev/admin/runmill")).toEqual({ accountId: "acc1", script: "jobs" });
    expect(await find("https://jobs.example.com/admin/runmill")).toEqual({ accountId: "acc1", script: "jobs" });
    expect(await find("https://example.com/admin/runmill")).toEqual({ accountId: "acc1", script: "jobs" });
    expect(await find("https://EXAMPLE.com/elsewhere")).toEqual({ accountId: "acc1", script: "site" });
  });

  it("stops at a host no Worker in the account serves: a look-alike, another subdomain, a disabled route", async () => {
    const { api, seen } = fakeCloudflare([account]);
    for (const url of [
      "https://jobs.examp1e.com/admin/runmill",
      "https://jobs.other.workers.dev/admin/runmill",
      "https://a.example.com/off/runmill",
    ]) {
      const found = await findWorker(api, { url, accounts: ["acc1"] });
      expect(found.error, url).toContain("no Worker in your Cloudflare account serves");
    }
    expect(seen.some((r) => r.method === "PUT")).toBe(false);
  });

  it("looks in every account, and asks for --account when two serve the host", async () => {
    const twin = { ...account, id: "acc2" };
    const { api } = fakeCloudflare([{ id: "empty" }, account]);
    expect(await accountsOf(api)).toEqual(["empty", "acc1"]);
    expect(await findWorker(api, { url: "https://jobs.example.com/admin/runmill", accounts: ["empty", "acc1"] })).toEqual({
      accountId: "acc1",
      script: "jobs",
    });
    const both = fakeCloudflare([account, twin]);
    const found = await findWorker(both.api, { url: "https://jobs.example.com/admin/runmill", accounts: ["acc1", "acc2"] });
    expect(found.error).toContain("--account");
    expect(await accountsOf(both.api, { accountId: "acc2" })).toEqual(["acc2"]);
  });

  it("by --worker, for a mount behind a proxy", async () => {
    const { api } = fakeCloudflare([account]);
    expect(await findWorker(api, { url: "https://proxy.example.net/ops", accounts: ["acc1"], worker: "jobs" })).toEqual({
      accountId: "acc1",
      script: "jobs",
    });
    expect((await findWorker(api, { url: "https://x.example.net", accounts: ["acc1"], worker: "nope" })).error).toContain(
      "no Worker named nope"
    );
  });
});

describe("the namespace", () => {
  it("is the one every version of the active deployment binds as RUNMILL_LOGIN_KV", async () => {
    const { api } = fakeCloudflare([
      {
        id: "a",
        workers: {
          one: [bound("ns1")],
          split: [bound("ns1"), bound("ns2")],
          half: [bound("ns1"), []],
          none: [[{ type: "kv_namespace", name: "OTHER", namespace_id: "x" }]],
        },
      },
    ]);
    const of = (script: string) => loginNamespace(api, { accountId: "a", script });
    expect(await of("one")).toEqual({ namespaceId: "ns1" });
    expect((await of("split")).error).toContain("different RUNMILL_LOGIN_KV namespaces");
    expect((await of("half")).error).toContain("not every version");
    expect((await of("none")).error).toContain("binds no RUNMILL_LOGIN_KV");
  });

  it("is read from the newest deployment, whatever order the API lists them in", async () => {
    const { api } = fakeCloudflare([{ id: "a", workers: { jobs: [bound("new")] }, older: { jobs: [bound("old")] } }]);
    expect(await loginNamespace(api, { accountId: "a", script: "jobs" })).toEqual({ namespaceId: "new" });
  });
});

describe("the entry and the retry", () => {
  it("writes login:<sha256(verifier)> naming the mount, with a 120 s TTL, and starts over with a new verifier on a 409", async () => {
    const { api, kv } = fakeCloudflare([{ id: "a" }]);
    const sleeps: number[] = [];
    const verifiers: string[] = [];
    let now = 1_000_000;
    const res = await proveWithCloudflare({
      api,
      accountId: "a",
      namespaceId: "ns1",
      url: "HTTPS://Jobs.Example.com/admin/runmill/",
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      signIn: async (verifier: string) => {
        verifiers.push(verifier);
        const entry = kv.get(`login:${sha(verifier)}`);
        expect(entry).toBeDefined();
        return verifiers.length < 3
          ? { status: 409, body: { retry: "new-verifier" } }
          : { status: 200, ok: true, body: { entry: JSON.parse(entry!.value), ttl: entry!.ttl } };
      },
    });
    expect(new Set(verifiers).size).toBe(3);
    expect(verifiers.every((v) => /^[A-Za-z0-9_-]{43}$/.test(v))).toBe(true);
    expect(sleeps).toEqual([SETTLE_MS, RETRY_WAITS_MS[0], SETTLE_MS, RETRY_WAITS_MS[1], SETTLE_MS]);
    expect(res.body).toEqual({
      entry: { v: 1, aud: "https://jobs.example.com/admin/runmill", exp: now - SETTLE_MS + 120_000 },
      ttl: "120",
    });
  });

  it("gives up after about 90 seconds, naming KV propagation", async () => {
    const { api } = fakeCloudflare([{ id: "a" }]);
    let waited = 0;
    await expect(
      proveWithCloudflare({
        api,
        accountId: "a",
        namespaceId: "ns1",
        url: "https://jobs.example.com/admin/runmill",
        sleep: async (ms: number) => void (waited += ms),
        signIn: async () => ({ status: 409, body: { retry: "new-verifier" } }),
      })
    ).rejects.toThrow(/Workers KV/);
    expect(waited).toBe(5 * SETTLE_MS + RETRY_WAITS_MS.reduce((a: number, b: number) => a + b, 0));
    expect(waited).toBeLessThan(90_000);
  });

  it("makes each verifier from 32 random bytes", () => {
    const { verifier, entryKey } = newVerifier();
    expect(Buffer.from(verifier, "base64url")).toHaveLength(32);
    expect(entryKey).toBe(`login:${sha(verifier)}`);
  });
});

describe("the Cloudflare credential", () => {
  const home = () => mkdtempSync(join(tmpdir(), "runmill-cfhome-"));

  it("is CLOUDFLARE_API_TOKEN first, with CLOUDFLARE_ACCOUNT_ID", () => {
    expect(cloudflareCredential({ env: { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", HOME: home() } })).toEqual({
      token: "t",
      accountId: "a",
      source: "CLOUDFLARE_API_TOKEN",
    });
  });

  it("is wrangler login's OAuth token while it is fresh, from where Wrangler keeps it on each platform", () => {
    const h = home();
    expect(wranglerConfigPath({ HOME: h }, "linux")).toBe(join(h, ".config", ".wrangler", "config", "default.toml"));
    expect(wranglerConfigPath({ HOME: h, XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", ".wrangler", "config", "default.toml"));
    expect(wranglerConfigPath({ HOME: h }, "darwin")).toBe(join(h, "Library", "Preferences", ".wrangler", "config", "default.toml"));
    expect(wranglerConfigPath({ HOME: h, APPDATA: "C:\\A" }, "win32")).toBe(join("C:\\A", "xdg.config", ".wrangler", "config", "default.toml"));

    const path = wranglerConfigPath({ HOME: h }, "linux");
    mkdirSync(join(path, ".."), { recursive: true });
    const now = Date.parse("2026-12-22T10:00:00Z");
    writeFileSync(path, `oauth_token = "oauth-t"\nexpiration_time = "2026-12-22T11:00:00.000Z"\nrefresh_token = "r"\n`);
    expect(cloudflareCredential({ env: { HOME: h }, platform: "linux", now })).toMatchObject({ token: "oauth-t", source: "wrangler login" });
    writeFileSync(path, `oauth_token = "oauth-t"\nexpiration_time = "2026-12-22T09:00:00.000Z"\n`);
    expect(cloudflareCredential({ env: { HOME: h }, platform: "linux", now }).error).toContain("wrangler whoami");
    // An older Wrangler's ~/.wrangler wins, as it does for Wrangler.
    mkdirSync(join(h, ".wrangler", "config"), { recursive: true });
    expect(wranglerConfigPath({ HOME: h }, "linux")).toBe(join(h, ".wrangler", "config", "default.toml"));
  });

  it("says how to get one when there is none", () => {
    expect(cloudflareCredential({ env: { HOME: home() }, platform: "linux" }).error).toContain("CLOUDFLARE_API_TOKEN");
  });
});

describe("a cf CLI profile", () => {
  const now = Date.parse("2026-12-22T10:00:00Z");
  const home = () => mkdtempSync(join(tmpdir(), "runmill-cfprofiles-"));
  /** A logged-in profile as cf 1.x writes it, with a token named for the profile. */
  const profile = (name: string, over: Record<string, unknown> = {}) => ({
    oauth_token: `oauth-${name}-secret`,
    expiration_time: "2026-12-22T11:00:00.000Z",
    refresh_token: `refresh-${name}-secret`,
    scopes: ["account:read", "workers:read", "workers:write", "workers_kv:write", "workers-kv-storage.write", "zone:read"],
    ...over,
  });
  /** A fixture config directory: profiles in cloudflare/config, bindings in cloudflare/profiles. */
  function fixture(profiles: Record<string, unknown>, bindings?: Record<string, string>) {
    const h = home();
    const dir = join(h, ".config", "cloudflare");
    mkdirSync(join(dir, "config"), { recursive: true });
    for (const [name, p] of Object.entries(profiles)) {
      writeFileSync(join(dir, "config", `${name}.json`), typeof p === "string" ? p : JSON.stringify(p));
    }
    if (bindings !== undefined) {
      mkdirSync(join(dir, "profiles"), { recursive: true });
      writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify(bindings, null, "\t"));
    }
    const project = join(h, "project");
    mkdirSync(join(project, "a", "b"), { recursive: true });
    return { h, dir, project };
  }
  const credential = (h: string, opts: { cwd?: string; cfProfile?: string; env?: Record<string, string> } = {}) =>
    cloudflareCredential({ env: { HOME: h, ...opts.env }, platform: "linux", now, cwd: opts.cwd ?? h, cfProfile: opts.cfProfile });
  const wrangler = (h: string, expires = "2026-12-22T11:00:00.000Z") => {
    const path = wranglerConfigPath({ HOME: h }, "linux");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `oauth_token = "wrangler-secret"\nexpiration_time = "${expires}"\n`);
  };

  it("lives in cloudflare under the config directory cf's xdg-app-paths picks on each platform", () => {
    const h = home();
    expect(cfConfigDir({ HOME: h }, "linux")).toBe(join(h, ".config", "cloudflare"));
    expect(cfConfigDir({ HOME: h, XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", "cloudflare"));
    expect(cfConfigDir({ HOME: h, XDG_CONFIG_HOME: "/x" }, "darwin")).toBe(join("/x", "cloudflare"));
    expect(cfConfigDir({ HOME: h }, "darwin")).toBe(join(h, "Library", "Preferences", "cloudflare"));
    expect(cfConfigDir({ HOME: h, APPDATA: "C:\\A" }, "win32")).toBe(join("C:\\A", "xdg.config", "cloudflare"));
    expect(cfConfigDir({ HOME: h }, "win32")).toBe(join(h, "AppData", "Roaming", "xdg.config", "cloudflare"));
    // Unlike Wrangler's, an older ~/.cloudflare is never used.
    mkdirSync(join(h, ".cloudflare"));
    expect(cfConfigDir({ HOME: h }, "linux")).toBe(join(h, ".config", "cloudflare"));
  });

  it("honours XDG_CONFIG_HOME", () => {
    const { h } = fixture({ work: profile("work") });
    const xdg = join(h, ".config");
    const elsewhere = home();
    expect(cloudflareCredential({ env: { HOME: elsewhere, XDG_CONFIG_HOME: xdg }, platform: "linux", now, cwd: elsewhere })).toMatchObject({
      token: "oauth-work-secret",
    });
  });

  it("is --cf-profile, then CLOUDFLARE_API_TOKEN, then CLOUDFLARE_AUTH_PROFILE, then Wrangler, then a bound profile", () => {
    const { h, project } = fixture({ work: profile("work"), home: profile("home") }, {});
    writeFileSync(join(h, ".config", "cloudflare", "profiles", "directory-bindings.json"), JSON.stringify({ [project]: "home" }));
    wrangler(h);
    const env = { CLOUDFLARE_API_TOKEN: "env-t", CLOUDFLARE_AUTH_PROFILE: "home", CLOUDFLARE_ACCOUNT_ID: "acc" };
    // 1. The flag outranks everything ambient, and the environment's account,
    // which goes with the environment's token, doesn't narrow it.
    const flagged = credential(h, { cwd: project, cfProfile: "work", env });
    expect(flagged).toMatchObject({ token: "oauth-work-secret", source: "cf profile work", ignoredAccountId: true });
    expect(flagged.accountId).toBeUndefined();
    // 2. The environment's token beats CLOUDFLARE_AUTH_PROFILE.
    expect(credential(h, { cwd: project, env })).toMatchObject({ token: "env-t", source: "CLOUDFLARE_API_TOKEN", accountId: "acc" });
    // 3. CLOUDFLARE_AUTH_PROFILE beats Wrangler and the binding.
    expect(credential(h, { cwd: project, env: { CLOUDFLARE_AUTH_PROFILE: "work" } })).toMatchObject({ token: "oauth-work-secret" });
    // 4. Wrangler's fresh login beats the binding, and takes the account.
    expect(credential(h, { cwd: project, env: { CLOUDFLARE_ACCOUNT_ID: "acc" } })).toMatchObject({
      token: "wrangler-secret",
      source: "wrangler login",
      accountId: "acc",
    });
    // 5. With no Wrangler login, the bound profile.
    rmSync(join(h, ".config", ".wrangler"), { recursive: true });
    expect(credential(h, { cwd: project })).toMatchObject({ token: "oauth-home-secret", source: "cf profile home" });
  });

  it("never narrows a cf profile, however it was found, to the environment's CLOUDFLARE_ACCOUNT_ID", () => {
    const { h, dir, project } = fixture({ work: profile("work"), home: profile("home") }, {});
    writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify({ [project]: "home" }));
    const env = { CLOUDFLARE_ACCOUNT_ID: "acc" };
    for (const found of [
      credential(h, { cwd: project, env }),
      credential(h, { cwd: project, env: { ...env, CLOUDFLARE_AUTH_PROFILE: "work" } }),
      credential(fixture({ only: profile("only") }).h, { env }),
      credential(fixture({ default: profile("default"), x: profile("x") }).h, { env }),
    ]) {
      expect(found.token).toMatch(/^oauth-/);
      expect(found.accountId).toBeUndefined();
      expect(found.ignoredAccountId).toBe(true);
    }
    // Without the variable, there's nothing to say.
    expect(credential(h, { cwd: project }).ignoredAccountId).toBeUndefined();
  });

  it("falls through an expired Wrangler login to a cf profile, and reports it only when none can be used", () => {
    const { h, dir, project } = fixture({ work: profile("work"), home: profile("home") }, {});
    writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify({ [project]: "home" }));
    wrangler(h, "2026-12-22T09:00:00.000Z");
    expect(credential(h, { cwd: join(project, "a") })).toMatchObject({ token: "oauth-home-secret", source: "cf profile home" });
    // Several profiles, none bound here and no default: both routes are named.
    const neither = credential(h).error;
    expect(neither).toContain("Wrangler's Cloudflare login has expired");
    expect(neither).toContain("npx wrangler whoami");
    expect(neither).toContain("several cf profiles");
    // A bound profile that has expired too: its renew comes first, since
    // renewing Wrangler's would make Wrangler outrank it from then on.
    writeFileSync(join(dir, "config", "home.json"), JSON.stringify(profile("home", { expiration_time: "2026-12-22T09:00:00.000Z" })));
    const bound = credential(h, { cwd: project }).error!;
    expect(bound.startsWith("the cf profile home's Cloudflare login has expired")).toBe(true);
    expect(bound.indexOf("cf auth whoami --profile home")).toBeLessThan(bound.indexOf("npx wrangler whoami"));
    expect(bound).toContain("instead of the bound profile");
    // With no bound profile, Wrangler's renew stays first.
    expect(neither.indexOf("npx wrangler whoami")).toBeLessThan(neither.indexOf("several cf profiles"));
    // No cf profile at all.
    const bare = home();
    wrangler(bare, "2026-12-22T09:00:00.000Z");
    const none = credential(bare).error;
    expect(none).toContain("npx wrangler whoami");
    expect(none).toContain("`cf auth login`");
  });

  it("finds the profile bound to a parent of a nested directory, the nearest binding winning", () => {
    const { h, dir, project } = fixture({ outer: profile("outer"), inner: profile("inner"), other: profile("other") }, {});
    const bindings = { [h]: "outer", [join(project, "a")]: "inner", [`${project}-other`]: "other" };
    writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify(bindings));
    expect(cfBoundProfile(dir, join(project, "a", "b"))).toEqual({ profile: "inner", dir: join(project, "a") });
    expect(credential(h, { cwd: join(project, "a", "b") })).toMatchObject({ token: "oauth-inner-secret" });
    expect(credential(h, { cwd: join(project, "a") })).toMatchObject({ token: "oauth-inner-secret" });
    // A sibling whose name merely starts the same is not a parent.
    expect(credential(h, { cwd: project })).toMatchObject({ token: "oauth-outer-secret" });
    expect(cfBoundProfile(dir, home())).toBeUndefined();
  });

  it("treats a bindings file that isn't a JSON object as binding nothing", () => {
    const { h, dir, project } = fixture({ only: profile("only") }, {});
    for (const text of ["{not json", "[\"x\"]", "\"text\"", "null", JSON.stringify({ [project]: 42 })]) {
      writeFileSync(join(dir, "profiles", "directory-bindings.json"), text);
      expect(cfBoundProfile(dir, project)).toBeUndefined();
      expect(credential(h, { cwd: project })).toMatchObject({ token: "oauth-only-secret", source: "cf profile only" });
    }
  });

  it("uses a lone profile with no binding", () => {
    const { h } = fixture({ work: profile("work") });
    expect(credential(h)).toMatchObject({ token: "oauth-work-secret", source: "cf profile work" });
  });

  it("uses the default profile among several unbound ones, as plain cf does", () => {
    const { h, dir } = fixture({ work: profile("work"), default: profile("default") });
    expect(credential(h)).toMatchObject({ token: "oauth-default-secret", source: "cf profile default" });
    rmSync(join(dir, "config", "default.json"));
    writeFileSync(join(dir, "config", "default.enc"), "{}");
    expect(credential(h).error).toContain("cf keeps the profile default (cf's default profile) encrypted");
  });

  it("stops and names the profiles when there are several, none bound here and no default", () => {
    const { h, dir, project } = fixture({ work: profile("work"), home: profile("home") }, {});
    writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify({ [join(h, "elsewhere")]: "work" }));
    const out = credential(h, { cwd: project });
    expect(out.token).toBeUndefined();
    expect(out.error).toContain("several cf profiles (home, work)");
    expect(out.error).toContain("--cf-profile <name>");
  });

  it("names the command that renews an expired token, and doesn't refresh it", () => {
    const expired = { expiration_time: "2026-12-22T09:00:00.000Z" };
    const { h, dir } = fixture({
      work: profile("work", expired),
      default: profile("default", expired),
      norefresh: profile("norefresh", { ...expired, refresh_token: "" }),
    });
    const before = readFileSync(join(dir, "config", "work.json"), "utf8");
    const out = credential(h, { cfProfile: "work" });
    expect(out.token).toBeUndefined();
    expect(out.error).toContain("has expired");
    expect(out.error).toContain("`cf auth whoami --profile work` with CLOUDFLARE_API_TOKEN unset");
    expect(out.error).toContain("`cf auth create work`");
    const def = credential(h, { cfProfile: "default" }).error;
    expect(def).toContain("`cf auth whoami --profile default`");
    expect(def).toContain("`cf auth login`");
    // With no refresh token, only a new login renews it.
    const bare = credential(h, { cfProfile: "norefresh" }).error;
    expect(bare).not.toContain("whoami");
    expect(bare).toContain("`cf auth create norefresh`");
    expect(readFileSync(join(dir, "config", "work.json"), "utf8")).toBe(before);
  });

  it("takes a missing or unparseable expiry as expired, and one within 30 seconds too", () => {
    const at = (offset: number) => new Date(now + offset).toISOString();
    const { h } = fixture({
      missing: profile("missing", { expiration_time: undefined }),
      garbage: profile("garbage", { expiration_time: "soon" }),
      number: profile("number", { expiration_time: now + 3_600_000 }),
      close: profile("close", { expiration_time: at(29_000) }),
      clear: profile("clear", { expiration_time: at(31_000) }),
    });
    for (const name of ["missing", "garbage", "number", "close"]) {
      expect(credential(h, { cfProfile: name }).error).toContain("has expired");
    }
    expect(credential(h, { cfProfile: "clear" })).toMatchObject({ token: "oauth-clear-secret" });
  });

  it("leaves scopes to the Cloudflare API: a KV-only login is used, for --namespace-id", () => {
    const { h } = fixture({ kv: profile("kv", { scopes: ["workers-kv-storage.write"] }), none: profile("none", { scopes: undefined }) });
    expect(credential(h, { cfProfile: "kv" })).toMatchObject({ token: "oauth-kv-secret" });
    expect(credential(h, { cfProfile: "none" })).toMatchObject({ token: "oauth-none-secret" });
  });

  it("says which profiles exist for an unknown --cf-profile, and refuses a name that isn't one", () => {
    const { h, dir } = fixture({ work: profile("work"), home: profile("home") });
    const out = credential(h, { cfProfile: "nope" });
    expect(out.error).toContain("no cf profile named nope (--cf-profile)");
    expect(out.error).toContain("cf has: home, work");
    expect(credential(h, { cfProfile: "../work" }).error).toContain("is not a cf profile name");
    // A binding naming a profile that's gone is an error, not a fallback.
    mkdirSync(join(dir, "profiles"));
    writeFileSync(join(dir, "profiles", "directory-bindings.json"), JSON.stringify({ [h]: "gone" }));
    expect(credential(h).error).toContain("no cf profile named gone");
  });

  it("says an encrypted profile can't be read, even beside a plaintext copy, alone, and for a bad file", () => {
    const { h, dir } = fixture({ broken: '{"oauth_token": "oauth-broken-secret",', both: profile("both") });
    writeFileSync(join(dir, "config", "locked.enc"), JSON.stringify({ v: 1, ciphertext: "x" }));
    writeFileSync(join(dir, "config", "both.enc"), JSON.stringify({ v: 1, ciphertext: "x" }));
    mkdirSync(join(dir, "config", "folder.json"));
    expect(credential(h, { cfProfile: "locked" }).error).toContain("encrypted with your system keyring");
    // cf reads the .enc when there is one, so the plaintext copy may be stale.
    expect(credential(h, { cfProfile: "both" }).error).toContain("encrypted with your system keyring");
    expect(credential(h, { cfProfile: "folder" }).error).toContain("a directory, not a file");
    const broken = credential(h, { cfProfile: "broken" }).error;
    expect(broken).toContain("not JSON");
    expect(broken).not.toContain("secret");
    // A lone profile that is encrypted.
    const lone = fixture({});
    writeFileSync(join(lone.dir, "config", "only.enc"), "{}");
    expect(credential(lone.h).error).toContain("cf keeps the profile only (the only cf profile) encrypted");
  });

  it("never puts a token in what it says", () => {
    const expired = { expiration_time: "2026-12-22T09:00:00.000Z" };
    const { h, dir } = fixture({
      work: profile("work", expired),
      home: profile("home", { expiration_time: "never" }),
      empty: profile("empty", { oauth_token: "" }),
    });
    writeFileSync(join(dir, "config", "locked.enc"), "oauth-locked-secret");
    wrangler(h, "2026-12-22T09:00:00.000Z");
    const said = [
      credential(h),
      credential(h, { cfProfile: "work" }),
      credential(h, { cfProfile: "home" }),
      credential(h, { cfProfile: "empty" }),
      credential(h, { cfProfile: "locked" }),
      credential(h, { cfProfile: "nope" }),
    ].map((c) => JSON.stringify({ error: c.error, source: c.source }));
    for (const text of said) {
      expect(text).toContain("error");
      expect(text).not.toContain("secret");
    }
  });
});

// End to end, as child processes against one server that is both the
// Cloudflare API and the mount.

let server: ReturnType<typeof Bun.serve>;
let cloudflare: ReturnType<typeof fakeCloudflare>;
let mount = "";
let config = "";
let mountSeen: Array<{ path: string; authorization: string | null; body: unknown }> = [];
let bootstrap: "open" | "closed" = "open";
const cliSessions = new Map<string, { login: string }>();

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/client/v4/")) return cloudflare.handle(req);
      const text = await req.text();
      const auth = req.headers.get("Authorization");
      mountSeen.push({ path: url.pathname, authorization: auth, body: text === "" ? undefined : JSON.parse(text) });
      const route = url.pathname.replace(/^\/admin\/runmill/, "");
      if (route === "/api/auth/methods") return Response.json({ cloudflareLogin: bootstrap, methods: ["key", ...(bootstrap === "open" ? ["cloudflare"] : [])] });
      if (route === "/api/auth/login") {
        const body = JSON.parse(text) as { cloudflare?: { verifier: string; name: string }; want: string[] };
        let login = "key";
        if (body.cloudflare !== undefined) {
          // As the handler does: the entry must exist and name this mount.
          const entry = cloudflare.kv.get(`login:${sha(body.cloudflare.verifier)}`);
          if (entry === undefined) return Response.json({ retry: "new-verifier", error: "not yet" }, { status: 409 });
          if (JSON.parse(entry.value).aud !== mount) return Response.json({ error: "another mount" }, { status: 401 });
          cloudflare.kv.delete(`login:${sha(body.cloudflare.verifier)}`);
          login = "cloudflare";
        } else if (auth !== `Bearer ${FAKE_KEY}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const token = `rmc_${login}${cliSessions.size}`;
        cliSessions.set(`Bearer ${token}`, { login });
        return Response.json({
          principal: { id: login, role: "admin", source: "cli-session", login },
          ...(body.want.includes("link") ? { link: `${mount}/login#rml_${"A".repeat(43)}`, linkExpiresAt: Date.now() + 120_000 } : {}),
          cli: { token, id: `s_${cliSessions.size}`, expiresAt: Date.now() + 86_400_000 },
        });
      }
      const signedIn = cliSessions.has(auth ?? "") || auth === `Bearer ${FAKE_KEY}`;
      if (route === "/api/keys" && req.method === "POST") {
        if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401 });
        const asked = JSON.parse(text) as { name: string; role?: string; apps?: string[] | "*"; expiresIn?: string };
        const role = asked.role ?? "admin";
        // The first admin key closes the bootstrap and ends Cloudflare sessions.
        const closed = role === "admin" && bootstrap === "open";
        if (role === "admin") {
          for (const [k, v] of cliSessions) if (v.login === "cloudflare") cliSessions.delete(k);
          bootstrap = "closed";
        }
        return Response.json(
          {
            id: "k_1",
            name: asked.name,
            role,
            ...(asked.apps === undefined ? {} : { apps: asked.apps }),
            ...(asked.expiresIn === undefined ? {} : { expiresAt: Date.UTC(2027, 0, 1), expired: false }),
            key: FAKE_KEY,
            closedCloudflareLogin: closed,
            ended: closed ? 1 : 0,
          },
          { status: 201 }
        );
      }
      if (route.startsWith("/api/keys/") && req.method === "PATCH") {
        if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401 });
        const asked = JSON.parse(text) as { name?: string; expiresIn?: string | null };
        return Response.json({
          id: route.slice("/api/keys/".length),
          name: asked.name ?? "laptop",
          role: "operator",
          ...(asked.expiresIn === null || asked.expiresIn === undefined ? {} : { expiresAt: Date.UTC(2027, 0, 1), expired: false }),
          revocable: true,
        });
      }
      if (route.startsWith("/api/keys/") && req.method === "DELETE") {
        if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({ revoked: true, ended: 0 });
      }
      if (route === "/api/keys") {
        if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({
          keys: [
            { id: "env-key", name: "RUNMILL_API_KEY", role: "admin", revocable: false },
            { id: "k_1", name: "laptop", role: "admin", apps: "*", createdAt: 0, createdBy: { id: "cloudflare", name: "me@box" }, revocable: true },
            {
              id: "k_2", name: "billing-app", role: "operator", apps: ["billing"], expiresAt: Date.UTC(2026, 0, 1), expired: true,
              lastUsedAt: Date.UTC(2025, 11, 31), createdAt: 0, createdBy: { id: "key:k_1", name: "laptop" }, revocable: true,
            },
          ],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  mount = `http://127.0.0.1:${server.port}/admin/runmill`;
});
afterAll(() => {
  server.stop(true);
});
beforeEach(() => {
  cloudflare = fakeCloudflare([{ id: "acc1", workers: { jobs: [bound("ns-login")] } }]);
  mountSeen = [];
  bootstrap = "open";
  cliSessions.clear();
  config = mkdtempSync(join(tmpdir(), "runmill-cflogin-"));
});

async function cli(argv: string[], extraEnv: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "runmill-cwd-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: config,
    XDG_CONFIG_HOME: config,
    CLOUDFLARE_API_TOKEN: "cf-token",
    CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${server.port}/client/v4`,
    ...extraEnv,
  };
  const child = Bun.spawn(["node", BIN, ...argv], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

const stored = () => JSON.parse(readFileSync(join(config, "runmill", "credentials.json"), "utf8"));

describe("runmill login with Cloudflare credentials", () => {
  it(
    "writes the entry to the Worker's namespace, signs in, and keeps the CLI session; keys create then replaces it",
    async () => {
      const out = await cli(["login", "--url", mount, "--worker", "jobs", "--no-open", "--name", "me@box"]);
      expect(out.stderr).toBe("");
      expect(out.code).toBe(0);
      expect(out.stdout).toContain("Signing in with your Cloudflare login (CLOUDFLARE_API_TOKEN), through the Worker jobs.");
      expect(out.stdout).toContain(`${mount}/login#rml_`);
      expect(out.stdout).toContain("runmill keys create <name>");
      const put = cloudflare.seen.find((r) => r.method === "PUT")!;
      expect(put.path).toMatch(/^\/accounts\/acc1\/storage\/kv\/namespaces\/ns-login\/values\/login%3A[A-Za-z0-9_-]{43}\?expiration_ttl=120$/);
      expect(JSON.parse(put.body!)).toMatchObject({ v: 1, aud: mount });
      const login = mountSeen.find((r) => r.path.endsWith("/api/auth/login"))!;
      expect(login.authorization).toBeNull();
      expect(login.body).toMatchObject({ cloudflare: { name: "me@box" }, want: ["link", "cli"] });
      // The Cloudflare credential never goes to the mount.
      expect(mountSeen.every((r) => r.authorization !== "Bearer cf-token")).toBe(true);
      expect(stored()[mount]).toMatchObject({ token: "rmc_cloudflare0", principal: { login: "cloudflare" } });

      const created = await cli(["keys", "create", "laptop", "--url", mount]);
      expect(created.code).toBe(0);
      expect(created.stdout).toContain("this first admin key closes it for good");
      expect(created.stdout.indexOf("closes it for good")).toBeLessThan(created.stdout.indexOf(FAKE_KEY));
      expect(created.stdout).toContain(FAKE_KEY);
      expect(created.stdout).toContain("Cloudflare sign-in is now closed for good");
      expect(created.stdout).toContain("now signed in");
      expect(stored()[mount]).toMatchObject({ token: "rmc_key0", principal: { login: "key" } });
      expect((await cli(["keys", "list", "--url", mount])).stdout).toContain("k_1");
    },
    30_000
  );

  it("stops before writing anything when no Worker in the account serves the host", async () => {
    const out = await cli(["login", "--url", mount, "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("no Worker in your Cloudflare account serves 127.0.0.1");
    expect(cloudflare.seen.some((r) => r.method === "PUT")).toBe(false);
    expect(mountSeen.some((r) => r.path.endsWith("/api/auth/login"))).toBe(false);
  });

  it("writes to --namespace-id without reading the Worker's settings", async () => {
    const out = await cli(["login", "--url", mount, "--namespace-id", NS_GIVEN, "--no-open"]);
    expect(out.code).toBe(0);
    expect(cloudflare.seen.some((r) => r.path.includes("/workers/"))).toBe(false);
    expect(cloudflare.seen.find((r) => r.method === "PUT")!.path).toContain(`/namespaces/${NS_GIVEN}/`);
  }, 30_000);

  it("says so when Cloudflare sign-in is closed, and asks for a key", async () => {
    bootstrap = "closed";
    const out = await cli(["login", "--url", mount, "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("Cloudflare sign-in is closed");
    expect(cloudflare.seen).toHaveLength(0);
  });

  it("signs in with --cf-profile, and the token appears nowhere in what it prints", async () => {
    const dir = join(config, "cloudflare", "config");
    mkdirSync(dir, { recursive: true });
    const scopes = ["account:read", "workers:read", "workers_kv:write"];
    writeFileSync(join(dir, "work.json"), JSON.stringify({ oauth_token: "cf-token", expiration_time: "2999-01-01T00:00:00.000Z", refresh_token: "cf-refresh", scopes }));
    writeFileSync(join(dir, "old.json"), JSON.stringify({ oauth_token: "cf-token", expiration_time: "2000-01-01T00:00:00.000Z", refresh_token: "cf-refresh", scopes }));
    const out = await cli(["login", "--url", mount, "--worker", "jobs", "--cf-profile", "work", "--no-open"], { CLOUDFLARE_API_TOKEN: "" });
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Signing in with your Cloudflare login (cf profile work), through the Worker jobs.");
    expect(cloudflare.seen.find((r) => r.method === "PUT")?.auth).toBe("Bearer cf-token");
    // The cf token goes to the Cloudflare API only, never to the mount.
    expect(mountSeen.every((r) => r.authorization !== "Bearer cf-token" && !JSON.stringify(r.body ?? "").includes("cf-token"))).toBe(true);
    expect(readFileSync(join(config, "runmill", "credentials.json"), "utf8")).not.toContain("cf-token");
    // Without the CLI session that login stored, so the next ones prove with Cloudflare again.
    const signOut = () => rmSync(join(config, "runmill"), { recursive: true, force: true });
    signOut();
    const expired = await cli(["login", "--url", mount, "--worker", "jobs", "--cf-profile", "old", "--no-open"], { CLOUDFLARE_API_TOKEN: "" });
    expect(expired.code).toBe(1);
    expect(expired.stderr).toContain("cf auth create old");
    for (const text of [out.stdout, out.stderr, expired.stdout, expired.stderr]) {
      expect(text).not.toContain("cf-token");
      expect(text).not.toContain("cf-refresh");
    }
    // The flag outranks CLOUDFLARE_API_TOKEN, and the environment's account
    // goes unused with it.
    signOut();
    const env = await cli(["login", "--url", mount, "--worker", "jobs", "--cf-profile", "work", "--no-open"], {
      CLOUDFLARE_API_TOKEN: "wrong",
      CLOUDFLARE_ACCOUNT_ID: NS_GIVEN,
    });
    expect(env.stderr).toBe("");
    expect(env.code).toBe(0);
    expect(env.stdout).toContain("CLOUDFLARE_ACCOUNT_ID is ignored with a cf profile (cf profile work)");
    expect(env.stdout).toContain("(cf profile work)");
  }, 30_000);

  it("names the permissions a refused Cloudflare credential lacks", async () => {
    const out = await cli(["login", "--url", mount, "--worker", "jobs", "--no-open"], { CLOUDFLARE_API_TOKEN: "wrong" });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("403");
    expect(out.stderr).toContain("--namespace-id");
  });
});

describe("review round 1: the CLI", () => {
  it("refuses Cloudflare sign-in over plain http to another machine, before Cloudflare is called", async () => {
    const out = await cli(["login", "--url", "http://jobs.example.test/admin/runmill", "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("Cloudflare sign-in is refused there");
    expect(cloudflare.seen).toHaveLength(0);
  });

  it("signs in with a key over plain http to another machine, with a warning", async () => {
    // 0.0.0.0 reaches this machine's server on Linux, but isn't a loopback name.
    const plain = mount.replace("127.0.0.1", "0.0.0.0");
    const out = await cli(["login", "--url", plain, "--key", FAKE_KEY, "--no-open"]);
    expect(out.stderr).toContain("travel unencrypted");
    expect(mountSeen.find((r) => r.path.endsWith("/api/auth/login"))?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(cloudflare.seen).toHaveLength(0);
  });

  it("warns before creating a key over plain http to another machine, where the key travels back unencrypted", async () => {
    const plain = mount.replace("127.0.0.1", "0.0.0.0");
    const out = await cli(["keys", "create", "laptop", "--url", plain, "--key", FAKE_KEY]);
    expect(out.stderr).toContain("the new key travels back unencrypted");
  });

  it("tries Cloudflare sign-in instead of stopping on a key configured for another URL, and never sends it", async () => {
    const out = await cli(["login", "--url", "https://runmill-test.invalid/admin/runmill", "--no-open"], {
      RUNMILL_API_KEY: "the-other-key",
      RUNMILL_URL: "https://elsewhere.example/admin/runmill",
    });
    expect(out.code).toBe(1);
    // It asked the mount whether Cloudflare sign-in is open, with no credential.
    expect(out.stderr).toContain("could not reach https://runmill-test.invalid");
    expect(out.stderr).not.toContain("RUNMILL_API_KEY in the environment is for");
  });

  it("checks --account and --namespace-id are Cloudflare ids, and says --worker is ignored beside --namespace-id", async () => {
    const bad = await cli(["login", "--url", mount, "--namespace-id", "not-an-id", "--no-open"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("--namespace-id must be a Cloudflare id");
    expect(cloudflare.seen).toHaveLength(0);
    const both = await cli(["login", "--url", mount, "--namespace-id", NS_GIVEN, "--worker", "jobs", "--no-open"]);
    expect(both.code).toBe(0);
    expect(both.stdout).toContain("--worker is ignored");
  }, 30_000);

  it("asks for --yes before revoking the last admin key once Cloudflare sign-in is closed", async () => {
    bootstrap = "closed";
    const refused = await cli(["keys", "revoke", "k_1", "--url", mount, "--key", FAKE_KEY]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("last admin key");
    expect(mountSeen.some((r) => r.path.startsWith("/admin/runmill/api/keys/"))).toBe(false);
    const forced = await cli(["keys", "revoke", "k_1", "--url", mount, "--key", FAKE_KEY, "--yes"]);
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("Revoked k_1");
    // While it is open, the last key is not the only way in: no question.
    bootstrap = "open";
    expect((await cli(["keys", "revoke", "k_1", "--url", mount, "--key", FAKE_KEY])).code).toBe(0);
  });
});

describe("runmill keys with roles, grants and expiry", () => {
  const sent = (path: string, method = "POST") =>
    mountSeen.filter((r) => r.path.endsWith(path)).map((r) => r.body).filter(Boolean).at(-1);

  it("creates a key with --role, --apps and --expires, below admin closing nothing", async () => {
    const out = await cli(["keys", "create", "billing-app", "--url", mount, "--key", FAKE_KEY, "--role", "operator", "--apps", "billing,reports", "--expires", "90d"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(sent("/api/keys")).toEqual({ name: "billing-app", role: "operator", apps: ["billing", "reports"], expiresIn: "90d" });
    expect(out.stdout).toContain('Created the operator key "billing-app" (k_1, granted billing, reports, expiring 2027-01-01');
    expect(out.stdout).not.toContain("closes it for good");
    expect(bootstrap).toBe("open");
    const every = await cli(["keys", "create", "ops", "--url", mount, "--key", FAKE_KEY, "--role", "operator", "--apps", "*"]);
    expect(every.code).toBe(0);
    expect(sent("/api/keys")).toMatchObject({ apps: "*" });
  }, 30_000);

  it("refuses --apps on an admin or a viewer key, and a role that isn't one, before calling the mount", async () => {
    for (const args of [["--apps", "billing"], ["--role", "viewer", "--apps", "billing"], ["--role", "root"], ["--role", "operator", "--apps", ","]]) {
      const before = mountSeen.length;
      const out = await cli(["keys", "create", "x", "--url", mount, "--key", FAKE_KEY, ...args]);
      expect(out.code, args.join(" ")).toBe(1);
      expect(mountSeen.slice(before).some((r) => r.path.endsWith("/api/keys")), args.join(" ")).toBe(false);
    }
  });

  it("updates a key's expiry or name with PATCH, and lists role, apps, expiry and last use", async () => {
    const out = await cli(["keys", "update", "k_2", "--url", mount, "--key", FAKE_KEY, "--expires", "24h"]);
    expect(out.code).toBe(0);
    const patch = mountSeen.filter((r) => r.path.endsWith("/api/keys/k_2")).at(-1);
    expect(patch?.body).toEqual({ expiresIn: "24h" });
    expect(out.stdout).toContain("it expires 2027-01-01");
    await cli(["keys", "update", "k_2", "--url", mount, "--key", FAKE_KEY, "--expires", "never", "--name", "old"]);
    expect(mountSeen.filter((r) => r.path.endsWith("/api/keys/k_2")).at(-1)?.body).toEqual({ name: "old", expiresIn: null });
    expect((await cli(["keys", "update", "k_2", "--url", mount, "--key", FAKE_KEY])).code).toBe(1);

    const list = await cli(["keys", "list", "--url", mount, "--key", FAKE_KEY]);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/ROLE\s+APPS\s+EXPIRES\s+LAST USED/);
    expect(list.stdout).toMatch(/k_2\s+billing-app\s+operator\s+billing\s+2026-01-01T00:00:00.000Z \(expired\)\s+2025-12-31/);
    expect(list.stdout).toMatch(/k_1\s+laptop\s+admin\s+\*\s+never/);
  }, 30_000);
});
