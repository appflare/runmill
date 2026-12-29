/**
 * `runmill access setup` against a stand-in for the Cloudflare API, and
 * `runmill login` through Cloudflare Access with a stand-in for
 * `cloudflared` (a script named by `CLOUDFLARED`) and a server that answers
 * as the handler's sign-in CLI route does and records what it was sent.
 * Nothing here reaches Cloudflare.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { loginPathDomain, parseEmails, policyRules, postAccessCli } from "../bin/access.mjs";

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
      // The mount.
      if (url.pathname === "/admin/runmill/api/auth/methods") return Response.json(methods);
      if (url.pathname === "/admin/runmill/auth/sign-in/cli") {
        return Response.json({
          principal: { id: "jwt:https://acme.cloudflareaccess.com#sub-1", name: "owner@example.com", role: "admin", source: "cli-session", login: "jwt" },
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
  methods = {
    methods: ["key", "sign-in"],
    cloudflareLogin: "none",
    signIn: { label: "Cloudflare Access", issuer: "https://acme.cloudflareaccess.com", login: `${mount}/auth/sign-in`, cli: `${mount}/auth/sign-in/cli` },
  };
  config = mkdtempSync(join(tmpdir(), "runmill-access-"));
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
  it("parses who may sign in in lower case, and refuses an entry that is no email", () => {
    expect(parseEmails("Owner@Example.com, *@Ops.Example.com", "--allow")).toEqual(["owner@example.com", "*@ops.example.com"]);
    expect(() => parseEmails("owner", "--allow")).toThrow("--allow");
    expect(() => parseEmails(true, "--allow")).toThrow("needs a value");
  });

  it("covers only the sign-in path, and lets in who --allow lists", () => {
    expect(loginPathDomain("https://Jobs.Example.com/admin/runmill/")).toBe("jobs.example.com/admin/runmill/auth/sign-in");
    expect(policyRules(["a@x.com", "*@x.com", "a@x.com"])).toEqual([
      { email: { email: "a@x.com" } },
      { email_domain: { domain: "x.com" } },
    ]);
  });
});

describe("runmill access setup", () => {
  it("creates the application for the sign-in path and prints the cloudflareAccess() configuration", async () => {
    const out = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--allow", "Owner@example.com,*@example.com"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    const post = seen.find((r) => r.method === "POST")!;
    expect(post.path).toBe("/client/v4/accounts/acc1/access/apps");
    expect(post.headers.authorization).toBe("Bearer cf-token");
    expect(JSON.parse(post.body!)).toMatchObject({
      type: "self_hosted",
      domain: "jobs.example.com/admin/runmill/auth/sign-in",
      destinations: [{ type: "public", uri: "jobs.example.com/admin/runmill/auth/sign-in" }],
      session_duration: "24h",
      policies: [
        {
          name: "Runmill sign-in",
          decision: "allow",
          include: [{ email: { email: "owner@example.com" } }, { email_domain: { domain: "example.com" } }],
        },
      ],
    });
    expect(out.stdout).toContain('import { cloudflareAccess } from "runmill/worker";');
    expect(out.stdout).toContain('teamDomain: "acme",');
    expect(out.stdout).toContain(`aud: "${AUD}",`);
    expect(out.stdout).toContain('role: (claims) => (claims.email === "owner@example.com" ? "admin" : null),');
    expect(out.stdout).toContain("RUNMILL_SIGNING_KEY");
    expect(out.stdout).toContain("https://jobs.example.com/admin/runmill/auth/sign-in");
  });

  it("leaves an application that already covers the login path as it is", async () => {
    apps = [{ id: "app0", aud: AUD, domain: "jobs.example.com/admin/runmill/auth/sign-in" }];
    const out = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--allow", "a@example.com"]);
    expect(out.code).toBe(0);
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    expect(out.stdout).toContain("already covers");
    expect(out.stdout).toContain(`aud: "${AUD}",`);
  });

  it("stops without a Zero Trust organization, without --allow, with the role lists that are gone, and for a plain http URL", async () => {
    org = undefined;
    const noOrg = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--allow", "a@example.com"]);
    expect(noOrg.code).toBe(1);
    expect(noOrg.stderr).toContain("Zero Trust organization");
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    const nobody = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill"]);
    expect(nobody.stderr).toContain("--allow");
    const lists = await cli(["access", "setup", "--url", "https://jobs.example.com/admin/runmill", "--admins", "a@example.com"]);
    expect(lists.code).toBe(1);
    expect(lists.stderr).toContain("are gone");
    const http = await cli(["access", "setup", "--url", "http://jobs.example.com/admin/runmill", "--allow", "a@example.com"]);
    expect(http.stderr).toContain("https");
  });
});

describe("runmill login through Cloudflare Access", () => {
  it("posts cloudflared's token as cf-access-token with nothing a browser sends, and keeps the CLI session", async () => {
    const fake = fakeCloudflared();
    const out = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(readFileSync(fake.log, "utf8").trim()).toBe(`access token -app=${mount}/auth/sign-in`);
    const post = seen.find((r) => r.path === "/admin/runmill/auth/sign-in/cli")!;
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
      `access token -app=${mount}/auth/sign-in`,
      `access login ${mount}/auth/sign-in`,
      `access token -app=${mount}/auth/sign-in`,
    ]);
  });

  it("doesn't run cloudflared when the mount can't sign in yet, signs in with something else, or doesn't offer it", async () => {
    const fake = fakeCloudflared();
    const signIn = methods.signIn as Record<string, string>;
    methods = { ...methods, signIn: { ...signIn, error: "set RUNMILL_SIGNING_KEY (or RUNMILL_API_KEY)" } };
    const broken = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("can't sign people in yet");
    expect(broken.stderr).toContain("RUNMILL_SIGNING_KEY");
    methods = { ...methods, signIn: { ...signIn, label: "Okta", issuer: "https://acme.okta.com" } };
    const other = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("doesn't sign people in with Cloudflare Access");
    methods = { methods: ["key"], cloudflareLogin: "none" };
    const absent = await cli(["login", "--url", mount, "--access", "--no-open"], { CLOUDFLARED: fake.bin });
    expect(absent.code).toBe(1);
    expect(absent.stderr).toContain("doesn't sign people in with Cloudflare Access");
    expect(() => readFileSync(fake.log, "utf8")).toThrow();
    expect(seen.some((r) => r.path.endsWith("/auth/sign-in/cli"))).toBe(false);
  });

  it("gives up on the CLI route after its timeout, and settles", async () => {
    const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const res = await postAccessCli(`http://127.0.0.1:${silent.port}/admin/runmill/auth/sign-in/cli`, ACCESS_TOKEN, {}, { timeoutMs: 200 });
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
