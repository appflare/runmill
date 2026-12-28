/**
 * `runmill access setup` against a stand-in for the Cloudflare API, and
 * `runmill login` through Cloudflare Access with a stand-in for
 * `cloudflared` (a script named by `CLOUDFLARED`) and a server that answers
 * as the handler's Access CLI route does and records what it was sent.
 * Nothing here reaches Cloudflare.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { accessRoles, loginPathDomain, parseEmails, policyRules, postAccessCli } from "../bin/access.mjs";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
const AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
const ACCESS_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6Im93bmVyQGV4YW1wbGUuY29tIn0.c2lnbmF0dXJl";
const LINK = `rml_${"Ab3-_".repeat(8)}xyz`;

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

let server: ReturnType<typeof Bun.serve>;
let seen: Seen[] = [];
let org: { auth_domain: string } | undefined;
let apps: Array<Record<string, unknown>> = [];
let config = "";
let mount = "";
let methods: Record<string, unknown> = {};
/** KV namespaces the stand-in account has, and their values. */
let namespaces: Array<{ id: string; title: string }> = [];
let kvValues = new Map<string, string>();
/** The application `access join` reads, by id; `policiesAfterPut` stands in for an API that drops them. */
let sharedApp: Record<string, unknown> | undefined;
let policiesAfterPut: unknown[] | undefined;
const APP_ID = "0f8e3c1a-5b2d-4e6f-9a7b-1c2d3e4f5a6b";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" ? undefined : await req.text();
      seen.push({ method: req.method, path: `${url.pathname}${url.search}`, headers: Object.fromEntries(req.headers), body });
      const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
      // The Cloudflare API.
      if (url.pathname === "/client/v4/accounts") return ok([{ id: "acc1" }]);
      if (url.pathname === "/client/v4/accounts/acc1/access/organizations") {
        return org === undefined ? Response.json({ success: false, errors: [{ message: "not found" }] }, { status: 404 }) : ok(org);
      }
      if (url.pathname === "/client/v4/accounts/acc1/access/apps" && req.method === "GET") return ok(apps);
      if (url.pathname === "/client/v4/accounts/acc1/access/apps" && req.method === "POST") {
        return ok({ id: "app1", aud: AUD, ...JSON.parse(body!) });
      }
      if (url.pathname === `/client/v4/accounts/acc1/access/apps/${APP_ID}`) {
        if (sharedApp === undefined) return Response.json({ success: false, errors: [{ message: "not found" }] }, { status: 404 });
        if (req.method === "PUT") {
          const sent = JSON.parse(body!);
          sharedApp = { ...sent, id: APP_ID, aud: AUD, policies: policiesAfterPut ?? sharedApp.policies };
        }
        return ok(sharedApp);
      }
      if (url.pathname === "/client/v4/accounts/acc1/storage/kv/namespaces" && req.method === "GET") return ok(namespaces);
      if (url.pathname === "/client/v4/accounts/acc1/storage/kv/namespaces" && req.method === "POST") {
        const created = { id: "ns-new", title: JSON.parse(body!).title };
        namespaces.push(created);
        return ok(created);
      }
      const value = /^\/client\/v4\/accounts\/acc1\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(url.pathname);
      if (value !== null) {
        const key = `${value[1]}/${decodeURIComponent(value[2]!)}`;
        if (req.method === "PUT") {
          kvValues.set(key, body!);
          return ok(null);
        }
        const v = kvValues.get(key);
        return v === undefined ? Response.json({ success: false, errors: [{ message: "key not found" }] }, { status: 404 }) : new Response(v);
      }
      // The mount.
      if (url.pathname === "/admin/runmill/api/auth/methods") return Response.json(methods);
      if (url.pathname === "/admin/runmill/auth/access/cli") {
        return Response.json({
          principal: { id: "access:sub-1", name: "owner@example.com", role: "admin", source: "cli-session", login: "access" },
          cli: { token: "rmc_from_access", id: "s_1", expiresAt: Date.UTC(2030, 0, 1) },
        });
      }
      if (url.pathname === "/admin/runmill/api/auth/login") {
        return Response.json({ link: `${mount}/login#${LINK}`, linkExpiresAt: Date.now() + 120_000 });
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
  seen = [];
  org = { auth_domain: "acme.cloudflareaccess.com" };
  apps = [];
  methods = { methods: ["key", "access"], cloudflareLogin: "none", access: { login: `${mount}/auth/access` } };
  config = mkdtempSync(join(tmpdir(), "runmill-access-"));
  namespaces = [];
  kvValues = new Map();
  sharedApp = undefined;
  policiesAfterPut = undefined;
});

/** A stand-in cloudflared: prints a token for `access token`, and logs each call. */
function fakeCloudflared(opts: { token?: boolean } = {}): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "runmill-cloudflared-"));
  const log = join(dir, "calls.log");
  const bin = join(dir, "cloudflared");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$@" >> ${JSON.stringify(log)}`,
      `if [ "$1 $2" = "access token" ]; then`,
      opts.token === false ? `  if [ -f ${JSON.stringify(join(dir, "signed-in"))} ]; then echo ${ACCESS_TOKEN}; exit 0; fi; exit 1` : `  echo ${ACCESS_TOKEN}`,
      "fi",
      `if [ "$1 $2" = "access login" ]; then touch ${JSON.stringify(join(dir, "signed-in"))}; fi`,
      "exit 0",
    ].join("\n")
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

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
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

describe("the Access helpers", () => {
  it("parses role lists in lower case, and refuses an entry that is no email", () => {
    expect(parseEmails("Owner@Example.com, *@Ops.Example.com", "--admins")).toEqual(["owner@example.com", "*@ops.example.com"]);
    expect(() => parseEmails("owner", "--admins")).toThrow("--admins");
    expect(() => parseEmails(true, "--admins")).toThrow("needs a value");
    expect(accessRoles({ admins: ["a@x.com"], viewers: [] })).toEqual({ admin: ["a@x.com"] });
  });

  it("covers only the login path, and lets in everyone given a role", () => {
    expect(loginPathDomain("https://Jobs.Example.com/admin/runmill/")).toBe("jobs.example.com/admin/runmill/auth/access");
    expect(policyRules({ admin: ["a@x.com"], viewer: ["*@x.com", "a@x.com"] })).toEqual([
      { email: { email: "a@x.com" } },
      { email_domain: { domain: "x.com" } },
    ]);
  });
});

describe("runmill access setup", () => {
  it("creates the application for the login path and prints the variables", async () => {
    const out = await cli([
      "access",
      "setup",
      "--url",
      "https://jobs.example.com/admin/runmill",
      "--admins",
      "Owner@example.com",
      "--viewers",
      "*@example.com",
    ]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    const post = seen.find((r) => r.method === "POST")!;
    expect(post.path).toBe("/client/v4/accounts/acc1/access/apps");
    expect(post.headers.authorization).toBe("Bearer cf-token");
    expect(JSON.parse(post.body!)).toMatchObject({
      type: "self_hosted",
      domain: "jobs.example.com/admin/runmill/auth/access",
      destinations: [{ type: "public", uri: "jobs.example.com/admin/runmill/auth/access" }],
      session_duration: "24h",
      policies: [
        {
          decision: "allow",
          include: [{ email: { email: "owner@example.com" } }, { email_domain: { domain: "example.com" } }],
        },
      ],
    });
    expect(out.stdout).toContain("RUNMILL_ACCESS_TEAM_DOMAIN=acme");
    expect(out.stdout).toContain(`RUNMILL_ACCESS_AUD=${AUD}`);
    expect(out.stdout).toContain('RUNMILL_ACCESS_ROLES={"admin":["owner@example.com"],"viewer":["*@example.com"]}');
    expect(out.stdout).toContain(`runmill({ access: { teamDomain: "acme", aud: "${AUD}"`);
  });

  it("leaves an application that already covers the login path as it is", async () => {
    apps = [{ id: "app0", aud: AUD, domain: "jobs.example.com/admin/runmill/auth/access" }];
    const out = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--admins", "a@example.com"]);
    expect(out.code).toBe(0);
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    expect(out.stdout).toContain("already covers");
    expect(out.stdout).toContain(`RUNMILL_ACCESS_AUD=${AUD}`);
  });

  it("stops without a Zero Trust organization, without a role, and for a plain http URL", async () => {
    org = undefined;
    const noOrg = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--admins", "a@example.com"]);
    expect(noOrg.code).toBe(1);
    expect(noOrg.stderr).toContain("Zero Trust organization");
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    const noRole = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill"]);
    expect(noRole.stderr).toContain("--admins");
    const http = await cli(["access", "setup", "--url", "http://jobs.example.com/admin/runmill", "--admins", "a@example.com"]);
    expect(http.stderr).toContain("https");
  });
});

describe("runmill access setup --shared", () => {
  const MOUNT = "https://samarkand.example.com/admin/runmill";

  it("creates one application that lets the team in, the role table, and its super-admins", async () => {
    const out = await cli([
      "access", "setup", "--shared", "--url", MOUNT, "--allow", "*@Example.com,guest@else.example",
      "--super-admins", "Lead@example.com", "--instance", "samarkand",
    ]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    const post = seen.find((r) => r.method === "POST" && r.path === "/client/v4/accounts/acc1/access/apps")!;
    expect(JSON.parse(post.body!)).toEqual({
      name: "Runmill sign-in (shared)",
      type: "self_hosted",
      domain: "samarkand.example.com/admin/runmill/auth/access",
      destinations: [{ type: "public", uri: "samarkand.example.com/admin/runmill/auth/access" }],
      session_duration: "24h",
      app_launcher_visible: false,
      policies: [
        { name: "Runmill team", decision: "allow", include: [{ email_domain: { domain: "example.com" } }, { email: { email: "guest@else.example" } }] },
      ],
    });
    const ns = seen.find((r) => r.method === "POST" && r.path === "/client/v4/accounts/acc1/storage/kv/namespaces")!;
    expect(JSON.parse(ns.body!)).toEqual({ title: "runmill-access-roles" });
    const put = seen.find((r) => r.method === "PUT")!;
    expect(put.path).toBe("/client/v4/accounts/acc1/storage/kv/namespaces/ns-new/values/role%3Alead%40example.com");
    expect(JSON.parse(kvValues.get("ns-new/role:lead@example.com")!)).toMatchObject({ roles: { "*": "admin" }, updatedBy: "runmill access setup" });
    expect(out.stdout).toContain("RUNMILL_ACCESS_TEAM_DOMAIN=acme");
    expect(out.stdout).toContain(`RUNMILL_ACCESS_AUD=${AUD}`);
    expect(out.stdout).toContain("RUNMILL_INSTANCE=samarkand");
    expect(out.stdout).toContain('"kv_namespaces": [{ "binding": "RUNMILL_ACCESS_ROLES_KV", "id": "ns-new" }]');
    expect(out.stdout).toContain('application: "app1", instance: "samarkand", roleTable: "ns-new"');
    expect(out.stdout).toContain("npx runmill access join --application app1");
  });

  it("finds the role table by title, keeps a super-admin's other roles, and reuses an application that covers the mount", async () => {
    namespaces = [{ id: "ns-old", title: "something-else" }, { id: "ns-1", title: "runmill-access-roles" }];
    // A role the Worker can't read is dropped, or the whole entry would give nothing.
    kvValues.set("ns-1/role:lead@example.com", JSON.stringify({ roles: { billing: "viewer", "Bad Name": "admin", other: "owner" } }));
    apps = [{ id: APP_ID, aud: AUD, domain: "samarkand.example.com/admin/runmill/auth/access" }];
    const out = await cli(["access", "setup", "--shared", "--url", MOUNT, "--allow", "*@example.com", "--super-admins", "lead@example.com"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    expect(JSON.parse(kvValues.get("ns-1/role:lead@example.com")!).roles).toEqual({ billing: "viewer", "*": "admin" });
    expect(out.stdout).toContain("already covers");
    expect(out.stdout).toContain("RUNMILL_INSTANCE=<this instance's name>");
  });

  it("refuses role lists, a missing or bad --allow, a domain super-admin, a bad instance name and plain http", async () => {
    for (const [argv, message] of [
      [["--allow", "*@example.com", "--admins", "a@example.com"], "--super-admins"],
      [[], "--allow"],
      [["--allow", "not-an-email"], "--allow"],
      [["--allow", "*@example.com", "--super-admins", "*@example.com"], "not *@domain"],
      [["--allow", "*@example.com", "--instance", "Bad Name!"], "--instance"],
      [["--allow", "*@example.com", "--instance", "*"], "--instance"],
    ] as const) {
      const out = await cli(["access", "setup", "--shared", "--url", MOUNT, ...argv]);
      expect(out.code, argv.join(" ")).toBe(1);
      expect(out.stderr, argv.join(" ")).toContain(message);
    }
    const http = await cli(["access", "setup", "--shared", "--url", "http://samarkand.example.com/admin/runmill", "--allow", "*@example.com"]);
    expect(http.stderr).toContain("https");
    expect(seen.some((r) => r.method !== "GET")).toBe(false);
  });
});

describe("runmill access join", () => {
  const MOUNT = "https://billing.example.com/admin/runmill";
  const live = () => ({
    id: APP_ID,
    aud: AUD,
    type: "self_hosted",
    name: "Runmill sign-in (shared)",
    domain: "samarkand.example.com/admin/runmill/auth/access",
    destinations: [{ type: "public", uri: "samarkand.example.com/admin/runmill/auth/access" }],
    self_hosted_domains: ["samarkand.example.com/admin/runmill/auth/access"],
    session_duration: "24h",
    app_launcher_visible: false,
    allowed_idps: ["idp-1"],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    scim_config: { enabled: false },
    policies: [{ id: "pol-1", name: "Runmill team", decision: "allow", precedence: 1 }],
  });

  it("adds the mount's login path to the destinations, sends back every other field, and never the policies", async () => {
    sharedApp = live();
    const out = await cli(["access", "join", "--application", APP_ID, "--url", MOUNT, "--instance", "billing"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    const put = seen.find((r) => r.method === "PUT")!;
    expect(put.path).toBe(`/client/v4/accounts/acc1/access/apps/${APP_ID}`);
    const sent = JSON.parse(put.body!);
    expect(sent).toEqual({
      type: "self_hosted",
      name: "Runmill sign-in (shared)",
      domain: "samarkand.example.com/admin/runmill/auth/access",
      destinations: [
        { type: "public", uri: "samarkand.example.com/admin/runmill/auth/access" },
        { type: "public", uri: "billing.example.com/admin/runmill/auth/access" },
      ],
      session_duration: "24h",
      app_launcher_visible: false,
      allowed_idps: ["idp-1"],
    });
    expect("policies" in sent).toBe(false);
    expect(out.stdout).toContain("its policies are unchanged");
    expect(out.stdout).toContain("RUNMILL_INSTANCE=billing");
    expect(out.stdout).toContain(`RUNMILL_ACCESS_AUD=${AUD}`);
  });

  it("changes nothing when the login path is a destination already", async () => {
    sharedApp = { ...live(), destinations: [...live().destinations, { type: "public", uri: "billing.example.com/admin/runmill/auth/access" }] };
    const out = await cli(["access", "join", "--application", APP_ID, "--url", MOUNT]);
    expect(out.code).toBe(0);
    expect(seen.some((r) => r.method === "PUT")).toBe(false);
    expect(out.stdout).toContain("nothing changed");
  });

  it("stops loudly when the update changed the application's policies", async () => {
    sharedApp = live();
    policiesAfterPut = [];
    const out = await cli(["access", "join", "--application", APP_ID, "--url", MOUNT]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("policies changed");
  });

  it("leaves an application with SCIM provisioning alone, whose credentials a write-back could lose", async () => {
    sharedApp = { ...live(), scim_config: { enabled: true, idp_uid: "idp-1", remote_uri: "https://scim.example.com" } };
    const out = await cli(["access", "join", "--application", APP_ID, "--url", MOUNT]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("SCIM");
    expect(seen.some((r) => r.method === "PUT")).toBe(false);
  });

  it("refuses a missing or malformed --application, an unknown application, a bad instance name and plain http", async () => {
    expect((await cli(["access", "join", "--url", MOUNT])).stderr).toContain("--application");
    expect((await cli(["access", "join", "--url", MOUNT, "--application", "app1"])).stderr).toContain("UUID");
    expect((await cli(["access", "join", "--url", MOUNT, "--application", APP_ID, "--instance", "-x"])).stderr).toContain("--instance");
    expect((await cli(["access", "join", "--url", "http://billing.example.com/admin/runmill", "--application", APP_ID])).stderr).toContain("https");
    const unknown = await cli(["access", "join", "--url", MOUNT, "--application", APP_ID]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(`no Access application ${APP_ID}`);
    expect(seen.some((r) => r.method === "PUT")).toBe(false);
  });
});

describe("runmill login through Cloudflare Access", () => {
  it("posts cloudflared's token as cf-access-token with nothing a browser sends, and keeps the CLI session", async () => {
    const fake = fakeCloudflared();
    const out = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(readFileSync(fake.log, "utf8").trim()).toBe(`access token -app=${mount}/auth/access`);
    const post = seen.find((r) => r.path === "/admin/runmill/auth/access/cli")!;
    expect(post.method).toBe("POST");
    expect(post.headers["cf-access-token"]).toBe(ACCESS_TOKEN);
    for (const name of Object.keys(post.headers)) {
      expect(name.startsWith("sec-fetch-"), name).toBe(false);
      expect(["origin", "referer", "cookie", "authorization"]).not.toContain(name);
    }
    // A sign-in link from the new CLI session opens the dashboard.
    const login = seen.find((r) => r.path === "/admin/runmill/api/auth/login")!;
    expect(login.headers.authorization).toBe("Bearer rmc_from_access");
    expect(out.stdout).toContain(`${mount}/login#${LINK}`);
    expect(out.stdout).toContain("when the Access session ends");
    const creds = JSON.parse(readFileSync(join(config, "runmill", "credentials.json"), "utf8"));
    expect(JSON.stringify(creds)).toContain("rmc_from_access");
  });

  it("runs cloudflared access login when it has no token yet, and is chosen by itself with no key", async () => {
    const fake = fakeCloudflared({ token: false });
    const out = await cli(["login", "--url", mount, "--no-open"], { CLOUDFLARED: fake.bin });
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(readFileSync(fake.log, "utf8").trim().split("\n")).toEqual([
      `access token -app=${mount}/auth/access`,
      `access login ${mount}/auth/access`,
      `access token -app=${mount}/auth/access`,
    ]);
  });

  it("doesn't run cloudflared when the mount reports Access misconfigured, or doesn't offer it", async () => {
    const fake = fakeCloudflared();
    methods = { methods: ["key", "access"], cloudflareLogin: "none", access: { error: "RUNMILL_ACCESS_AUD is not set" } };
    const broken = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("misconfigured");
    expect(broken.stderr).toContain("RUNMILL_ACCESS_AUD is not set");
    methods = { methods: ["key"], cloudflareLogin: "none" };
    const absent = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(absent.code).toBe(1);
    expect(absent.stderr).toContain("doesn't sign people in with Cloudflare Access");
    expect(() => readFileSync(fake.log, "utf8")).toThrow();
    expect(seen.some((r) => r.path.endsWith("/auth/access/cli"))).toBe(false);
  });

  it("gives up on the CLI route after its timeout, and settles", async () => {
    const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const res = await postAccessCli(`http://127.0.0.1:${silent.port}/admin/runmill/auth/access/cli`, ACCESS_TOKEN, {}, { timeoutMs: 200 });
      expect(res.error?.message).toContain("no answer within");
    } finally {
      silent.stop(true);
    }
    const refused = await postAccessCli("http://127.0.0.1:9/x", ACCESS_TOKEN, {}, { timeoutMs: 2_000 });
    expect(refused.error).toBeDefined();
  });

  it("says how to install cloudflared when it isn't there", async () => {
    const out = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: join(config, "no-such-cloudflared") });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("cloudflared is not installed");
  });
});
