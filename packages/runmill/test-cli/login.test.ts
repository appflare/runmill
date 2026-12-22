/**
 * `runmill login`, `logout` and `whoami`, the credentials file, and which
 * credential a command sends where. The choice of credential is a pure
 * function; the commands run as child processes against a small server that
 * records what it was sent and answers as the handler's login routes do. The
 * child is spawned without blocking, because the server answers from this
 * same process. Each case gets its own config directory, so no stored
 * session leaks between them or from the machine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import {
  chooseCredential,
  credentialsPath,
  normalizeMount,
  readCredentials,
  storedSession,
  storeSession,
} from "../bin/credentials.mjs";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { browserCommand, checkSignInLink, openInBrowser } from "../bin/browser.mjs";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
/** A link secret shaped as the handler mints one: `rml_` and 43 base64url characters. */
const LINK = `rml_${"Ab3-_".repeat(8)}xyz`;

describe("which credential goes where", () => {
  const remote = "https://jobs.example.com/admin/runmill";
  const lookalike = "https://jobs.examp1e.com/admin/runmill";

  it("normalizes mount URLs as origin and path", () => {
    expect(normalizeMount("HTTPS://Jobs.Example.com:443/admin/runmill/")).toBe(remote);
    expect(normalizeMount("http://localhost:8787/admin/runmill")).toBe("http://localhost:8787/admin/runmill");
    expect(normalizeMount("not a url")).toBeUndefined();
  });

  it("sends --key anywhere", () => {
    expect(chooseCredential({ url: lookalike, flagKey: "k", env: { key: "e", url: remote } })).toEqual({
      key: "k",
      source: "--key",
    });
  });

  it("sends the environment's key to its own RUNMILL_URL and to loopback, and to no other URL", () => {
    const env = { key: "env-key", url: `${remote}/` };
    expect(chooseCredential({ url: remote, env }).key).toBe("env-key");
    expect(chooseCredential({ url: "http://127.0.0.1:8787/admin/runmill", env }).key).toBe("env-key");
    const refused = chooseCredential({ url: lookalike, env });
    expect(refused.key).toBeUndefined();
    expect(refused.refused).toContain(`RUNMILL_API_KEY in the environment is for ${remote}, not ${lookalike}`);
    expect(refused.refused).toContain(`runmill login --url ${lookalike} --key <key>`);
    // With no RUNMILL_URL the environment's key is for no remote URL at all.
    expect(chooseCredential({ url: remote, env: { key: "env-key" } }).refused).toContain("RUNMILL_URL, which is not set");
  });

  it("sends the dev files' key to their RUNMILL_URL, the project's dev server and loopback only", () => {
    const dotenv = { key: "dev-key", url: remote, file: ".dev.vars" };
    expect(chooseCredential({ url: remote, dotenv }).key).toBe("dev-key");
    expect(chooseCredential({ url: "http://localhost:5173/admin/runmill", dotenv }).key).toBe("dev-key");
    expect(chooseCredential({ url: lookalike, dotenv }).refused).toContain("RUNMILL_API_KEY in .dev.vars is for");
    expect(chooseCredential({ url: lookalike, dotenv: { key: "dev-key" }, devServer: lookalike }).key).toBe("dev-key");
  });

  it("orders --key, the environment's key, a stored session, then the dev files' key", () => {
    const stored = { token: "rmc_stored" };
    const env = { key: "env-key", url: remote };
    const dotenv = { key: "dev-key", url: remote };
    expect(chooseCredential({ url: remote, env, dotenv, stored }).key).toBe("env-key");
    expect(chooseCredential({ url: remote, dotenv, stored })).toMatchObject({ key: "rmc_stored", session: true });
    // A session for the mount beats an environment key that is not for it.
    expect(chooseCredential({ url: lookalike, env, stored }).key).toBe("rmc_stored");
    expect(chooseCredential({ url: remote, dotenv }).key).toBe("dev-key");
    expect(chooseCredential({ url: remote })).toEqual({});
  });

  it("keeps CLI sessions per mount, mode 0600, and drops an expired one", () => {
    const dir = mkdtempSync(join(tmpdir(), "runmill-creds-"));
    const path = credentialsPath({ XDG_CONFIG_HOME: dir }, "linux");
    expect(path).toBe(join(dir, "runmill", "credentials.json"));
    expect(credentialsPath({ APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32")).toContain(join("runmill", "credentials.json"));
    storeSession(`${remote}/`, { token: "rmc_a", expiresAt: Date.now() + 60_000 }, path);
    storeSession("http://localhost:8787/admin/runmill", { token: "rmc_b", expiresAt: Date.now() - 1 }, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(storedSession(remote, Date.now(), path).token).toBe("rmc_a");
    expect(storedSession("http://localhost:8787/admin/runmill", Date.now(), path)).toBeUndefined();
  });
});

interface Seen {
  method: string;
  path: string;
  authorization: string | null;
  origin: string | null;
  body: unknown;
}

let server: ReturnType<typeof Bun.serve>;
let minted = 0;
/** The CLI sessions this server minted and has not seen logged out, as `Bearer` values. */
const live = new Set<string>();
let base = "";
let seen: Seen[] = [];
let linkOrigin = "";
/** When set, the login route answers with this link instead. */
let linkOverride: string | undefined;
/** When set, the logout route answers with this response instead. */
let logoutOverride: (() => Response) | undefined;
let config = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      seen.push({
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get("Authorization"),
        origin: req.headers.get("Origin"),
        body: text === "" ? undefined : JSON.parse(text),
      });
      const auth = req.headers.get("Authorization");
      const mount = `http://127.0.0.1:${server.port}/admin/runmill`;
      if (url.pathname === "/admin/runmill/api/auth/login") {
        if (auth !== "Bearer the-key" && !live.has(auth ?? "")) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const want = (JSON.parse(text) as { want: string[] }).want;
        const cli = want.includes("cli") ? `rmc_live${++minted}` : undefined;
        if (cli !== undefined) live.add(`Bearer ${cli}`);
        return Response.json({
          principal: { id: "env-key", role: "admin", source: "cli-session", login: "env-key" },
          link: linkOverride ?? `${linkOrigin || new URL(mount).origin}/admin/runmill/login#${LINK}`,
          linkExpiresAt: Date.now() + 120_000,
          ...(cli === undefined ? {} : { cli: { token: cli, id: `s_${minted}`, expiresAt: Date.now() + 86_400_000 } }),
        });
      }
      if (url.pathname === "/admin/runmill/api/auth/me") {
        if (live.has(auth ?? "")) {
          return Response.json({
            principal: { id: "env-key", name: "me\u0007@box\u202e\u001b", role: "admin", source: "cli-session", login: "env-key" },
            session: { id: "s_1", kind: "cli", expiresAt: Date.parse("2027-01-20T00:00:00.000Z") },
          });
        }
        if (auth === "Bearer the-key") return Response.json({ principal: { id: "env-key", role: "admin", source: "env-key" } });
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (url.pathname === "/admin/runmill/api/auth/logout") {
        if (logoutOverride !== undefined) return logoutOverride();
        if (!live.has(auth ?? "")) return Response.json({ error: "unauthorized" }, { status: 401 });
        live.delete(auth!);
        return Response.json({ ended: (JSON.parse(text) as { all?: boolean }).all ? 3 : 1 });
      }
      if (url.pathname === "/admin/runmill/api/queues") return Response.json({ queues: [] });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}/admin/runmill`;
});
afterAll(() => {
  server.stop(true);
});
beforeEach(() => {
  seen = [];
  linkOrigin = "";
  linkOverride = undefined;
  logoutOverride = undefined;
  minted = 0;
  live.clear();
  config = mkdtempSync(join(tmpdir(), "runmill-login-"));
});

/** Run the CLI in an empty directory, with no Runmill variables but the ones given. */
async function cli(argv: string[], extraEnv: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "runmill-cwd-"));
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: config, XDG_CONFIG_HOME: config, ...extraEnv };
  const child = Bun.spawn(["node", BIN, ...argv], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

const stored = () => JSON.parse(readFileSync(join(config, "runmill", "credentials.json"), "utf8"));

describe("runmill login", () => {
  it("proves the key, prints the sign-in link without a browser, and stores the CLI session at mode 0600", async () => {
    const out = await cli(["login", "--url", base, "--key", "the-key", "--no-open", "--name", "me@box"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/admin/runmill/api/auth/login",
      authorization: "Bearer the-key",
      origin: null,
      body: { want: ["link", "cli"], name: "me@box" },
    });
    expect(out.stdout).toContain(`${base}/login#${LINK}`);
    expect(stored()).toEqual({
      [base]: { token: "rmc_live1", id: "s_1", expiresAt: expect.any(Number), principal: expect.any(Object) },
    });
    expect(statSync(join(config, "runmill", "credentials.json")).mode & 0o777).toBe(0o600);

    // Later commands use the session, and say so when it is the one that ended.
    const me = await cli(["whoami", "--url", base]);
    expect(me.stdout).toContain("me@box (admin), with a CLI session until 2027-01-20");
    expect(seen.at(-1)!.authorization).toBe("Bearer rmc_live1");
  });

  it("signs in with a still-valid CLI session by asking only for a link", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    seen = [];
    const again = await cli(["login", "--url", base, "--no-open"]);
    expect(again.code).toBe(0);
    expect(seen[0]).toMatchObject({ authorization: "Bearer rmc_live1", body: { want: ["link"] } });
    expect(again.stdout).toContain("already signed in");
  });

  it("refuses to open a link on another origin", async () => {
    linkOrigin = "https://elsewhere.example";
    const out = await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("sign-in link for https://elsewhere.example");
    expect(out.stdout).not.toContain(LINK);
  });

  it("refuses a wrong key", async () => {
    const out = await cli(["login", "--url", base, "--key", "wrong", "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("401");
  });
});

describe("runmill logout", () => {
  it("ends the session on the server and forgets it; --all ends every one of the principal", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    const out = await cli(["logout", "--url", base, "--all"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Ended 3 session(s)");
    expect(seen.at(-1)).toMatchObject({ path: "/admin/runmill/api/auth/logout", authorization: "Bearer rmc_live1", body: { all: true } });
    expect(stored()).toEqual({});
    expect((await cli(["logout", "--url", base])).stdout).toContain("no session");
  });
});

describe("the environment's key and --url", () => {
  it("is not sent to a URL it isn't configured for, and nothing is requested", async () => {
    const out = await cli(["queues", "--url", "https://runmill-test.invalid/admin/runmill"], {
      RUNMILL_API_KEY: "the-key",
      RUNMILL_URL: base,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain(`RUNMILL_API_KEY in the environment is for ${base}`);
    expect(seen).toHaveLength(0);
  });

  it("is sent to its own RUNMILL_URL, and to a URL on this machine", async () => {
    expect((await cli(["queues"], { RUNMILL_API_KEY: "the-key", RUNMILL_URL: base })).code).toBe(0);
    expect(seen.at(-1)!.authorization).toBe("Bearer the-key");
    expect((await cli(["queues", "--url", base], { RUNMILL_API_KEY: "the-key" })).code).toBe(0);
    expect(seen.at(-1)!.authorization).toBe("Bearer the-key");
  });

  it("leaves the commands to the stored session when no key is configured", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    const out = await cli(["queues", "--url", base]);
    expect(out.code).toBe(0);
    expect(seen.at(-1)!.authorization).toBe("Bearer rmc_live1");
  });

  it("sends the dev files' key to the project's dev server", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "runmill-dev-"));
    writeFileSync(join(cwd, ".dev.vars"), `RUNMILL_API_KEY=the-key\nRUNMILL_URL=${base}\n`);
    const child = Bun.spawn(["node", BIN, "queues"], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: config, XDG_CONFIG_HOME: config },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
    expect(seen.at(-1)!.authorization).toBe("Bearer the-key");
  });
});

describe("the sign-in link", () => {
  const mount = "http://127.0.0.1:8787/admin/runmill";
  const good = `${mount}/login#${LINK}`;

  it("is opened only as the mount's own /login page with an rml_ fragment", () => {
    expect(checkSignInLink(good, mount)).toEqual({ href: good });
    expect(checkSignInLink(`http://127.0.0.1:8787/login#${LINK}`, "http://127.0.0.1:8787")).toEqual({
      href: `http://127.0.0.1:8787/login#${LINK}`,
    });
    for (const link of [
      `${mount}/login#${LINK}&calc.exe`,
      `${mount}/login#${LINK}|whoami`,
      `${mount}/login#rml_^%PATH%${"a".repeat(36)}`,
      `${mount}/login?x=1&y=2#${LINK}`,
      `${mount}/login&calc#${LINK}`,
      `${mount}/other#${LINK}`,
      `${mount}/login#${LINK}a`,
      `${mount}/login#${LINK.slice(0, -1)}`,
      `${mount}/login#rmc_${LINK.slice(4)}`,
      `${mount}/login`,
      `http://user:pw@127.0.0.1:8787/admin/runmill/login#${LINK}`,
      `https://127.0.0.1:8787/admin/runmill/login#${LINK}`,
      `file:///admin/runmill/login#${LINK}`,
      `javascript:alert(1)`,
      "not a url",
    ]) {
      expect(checkSignInLink(link, mount).error, link).toBeString();
    }
  });

  it("is started without a shell: rundll32 on Windows, never cmd", () => {
    expect(browserCommand(good, "win32")).toEqual(["rundll32.exe", ["url.dll,FileProtocolHandler", good]]);
    expect(browserCommand(good, "darwin")).toEqual(["open", [good]]);
    expect(browserCommand(good, "linux")).toEqual(["xdg-open", [good]]);
  });

  it("reports an opener that could not start, so the link is printed instead", async () => {
    const fake = (...events: Array<["spawn"] | ["error", Error] | ["exit", number | null]>) => () => {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      setTimeout(() => {
        for (const [event, arg] of events) child.emit(event, arg);
      });
      return child;
    };
    const enoent = Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" });
    expect(await openInBrowser(good, "linux", fake(["error", enoent]))).toBe(false);
    expect(await openInBrowser(good, "linux", fake(["spawn"], ["exit", 0]))).toBe(true);
    // Started, then failed: xdg-open with no browser to hand the link to exits 3.
    expect(await openInBrowser(good, "linux", fake(["spawn"], ["exit", 3]))).toBe(false);
    expect(await openInBrowser(good, "linux", fake(["spawn"], ["exit", null]))).toBe(false);
    // Still running: the opener is the browser itself, so the link is open.
    expect(await openInBrowser(good, "linux", fake(["spawn"]), 20)).toBe(true);
    expect(
      await openInBrowser(good, "linux", () => {
        throw new Error("EACCES");
      })
    ).toBe(false);
  });

  it("is printed when the opener fails", async () => {
    // An `xdg-open` on PATH that exits 3, as it does when it finds no browser.
    const bin = mkdtempSync(join(tmpdir(), "runmill-opener-"));
    writeFileSync(join(bin, "xdg-open"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const out = await cli(["login", "--url", base, "--key", "the-key"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain(`Open this link within two minutes`);
    expect(out.stdout).toContain(`${base}/login#${LINK}`);
    expect(out.stdout).not.toContain("in your browser");
  });

  it("is checked before the CLI session is stored, and a refused one ends the session it came with", async () => {
    linkOverride = `${base}/login#${LINK}&calc.exe`;
    const out = await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("not opening it");
    expect(() => statSync(join(config, "runmill", "credentials.json"))).toThrow();
    expect(seen.at(-1)).toMatchObject({ path: "/admin/runmill/api/auth/logout", authorization: "Bearer rmc_live1" });
  });
});

describe("review round 1: the CLI", () => {
  it("ends the CLI session a login with a key replaces", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    const again = await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    expect(again.code).toBe(0);
    expect(stored()[base].token).toBe("rmc_live2");
    expect(seen.at(-1)).toMatchObject({ path: "/admin/runmill/api/auth/logout", authorization: "Bearer rmc_live1" });
    expect(live.has("Bearer rmc_live1")).toBe(false);
  });

  it("forgets the stored session only on Runmill's own 401, not a proxy's", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    logoutOverride = () => new Response("<html>sign in to the proxy</html>", { status: 401 });
    const proxied = await cli(["logout", "--url", base]);
    expect(proxied.code).toBe(1);
    expect(proxied.stderr).toContain("still stored");
    expect(stored()[base].token).toBe("rmc_live1");
    logoutOverride = () => Response.json({ error: "unauthorized" }, { status: 401 });
    expect((await cli(["logout", "--url", base])).code).toBe(0);
    expect(stored()).toEqual({});
  });

  it("says --key needs a value", async () => {
    const out = await cli(["queues", "--url", base, "--key"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("--key needs a value");
    expect(seen).toHaveLength(0);
  });

  it("prints server-supplied names without control characters", async () => {
    await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    const me = await cli(["whoami", "--url", base]);
    expect(me.stdout).toContain(": me@box (admin)");
    expect(me.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u202e]/);
  });

  it("treats a null or malformed entry as no session", () => {
    const dir = mkdtempSync(join(tmpdir(), "runmill-creds-"));
    const path = credentialsPath({ XDG_CONFIG_HOME: dir }, "linux");
    mkdirSync(join(dir, "runmill"));
    writeFileSync(path, JSON.stringify({ "https://a.example": null, "https://b.example": "rmc_x", "https://c.example": [] }));
    for (const mount of ["https://a.example", "https://b.example", "https://c.example"]) {
      expect(storedSession(mount, Date.now(), path), mount).toBeUndefined();
    }
    // Storing over a null entry works, and keeps the others.
    storeSession("https://a.example", { token: "rmc_a" }, path);
    expect(storedSession("https://a.example", Date.now(), path).token).toBe("rmc_a");
    expect(readCredentials(path)["https://b.example"]).toBe("rmc_x");
  });

  it("says once per command that it is ignoring a credentials file it can't read", async () => {
    mkdirSync(join(config, "runmill"), { recursive: true });
    writeFileSync(join(config, "runmill", "credentials.json"), "{ not json");
    // `login` reads the stored session twice: to choose the credential, and to find the one it replaces.
    const out = await cli(["login", "--url", base, "--key", "the-key", "--no-open"]);
    expect(out.stderr.match(/ignoring the stored CLI sessions/g)).toHaveLength(1);
  });

  it("refuses to overwrite a credentials file it can't read, and tightens the directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "runmill-creds-"));
    const path = credentialsPath({ XDG_CONFIG_HOME: dir }, "linux");
    mkdirSync(join(dir, "runmill"), { mode: 0o755 });
    writeFileSync(path, "{ not json");
    expect(() => readCredentials(path)).toThrow(/not valid JSON/);
    expect(() => storeSession("https://a.example", { token: "rmc_x" }, path)).toThrow(/not valid JSON/);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
    // A command with a key still runs: the file is reported and holds nothing.
    expect(storedSession("https://a.example", Date.now(), path)).toBeUndefined();
    writeFileSync(path, "{}");
    storeSession("https://a.example", { token: "rmc_x" }, path);
    expect(statSync(join(dir, "runmill")).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readCredentials(path)).toEqual({ "https://a.example": { token: "rmc_x" } });
  });
});
