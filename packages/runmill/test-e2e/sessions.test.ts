/**
 * Signing in, end to end, under `wrangler dev` on examples/basic with an API
 * key: `runmill login` with the key prints a sign-in link and stores a CLI
 * session, the link signs a browser in once, the dashboard's migration turns
 * a stored key into a session cookie (and deletes the key, or keeps it when
 * the server can't be reached), the cookie is refused from another site, and
 * `runmill logout` ends the CLI session.
 *
 * Run with `bun run test:e2e`. Like dev-servers.test.ts, the server runs
 * without Cloudflare credentials and with a temporary HOME.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exchangeLink, migrateStoredKey, STORED_KEY, type SignInDeps } from "../../dashboard/src/lib/sign-in";
import { type DevServer, startDevServer } from "./dev-server";

const REPO = resolve(import.meta.dir, "../../..");
const BIN = join(REPO, "packages/runmill/bin/runmill.mjs");
const CWD = join(REPO, "examples/basic");
const MOUNT = "/admin/runmill";
const KEY = `e2e-${crypto.randomUUID()}`;

const HOME = mkdtempSync(join(tmpdir(), "runmill-e2e-sessions-"));
const STATE = mkdtempSync(join(tmpdir(), "runmill-e2e-sessions-state-"));

function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("CLOUDFLARE_") || k.startsWith("RUNMILL_") || k.startsWith("CF_")) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME,
    XDG_CONFIG_HOME: join(HOME, ".config"),
    WRANGLER_SEND_METRICS: "false",
    DO_NOT_TRACK: "1",
    CI: "1",
    ...extra,
  };
}

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

async function cli(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn(["node", BIN, ...args], { cwd: CWD, env: childEnv(extra), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

/** A `Storage` stand-in that records what is left in it. */
function store(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (k: string) => items.get(k) ?? null, removeItem: (k: string) => void items.delete(k) };
}

let server: DevServer | undefined;
let url = "";
let origin = "";

beforeAll(async () => {
  const port = await freePort();
  server = await startDevServer({
    argv: [
      join(REPO, "node_modules/.bin/wrangler"),
      "dev",
      "--port",
      String(port),
      "--persist-to",
      STATE,
      "--var",
      `RUNMILL_API_KEY:${KEY}`,
    ],
    cwd: CWD,
    env: childEnv(),
    // A 401 with Runmill's JSON error says the handler is up.
    readyUrl: `http://localhost:${port}${MOUNT}/api/environment`,
  });
  url = server.readyUrl.slice(0, -"/api/environment".length);
  origin = new URL(url).origin;
}, 180_000);

afterAll(async () => {
  await server?.stop();
  rmSync(STATE, { recursive: true, force: true });
  rmSync(HOME, { recursive: true, force: true });
}, 30_000);

/** The page's fetch: same-origin, so it sends `Origin` on a write, and keeps and sends the cookie it gets. */
function page(): { deps: Omit<SignInDeps, "stores">; cookie: () => string | undefined } {
  let cookie: string | undefined;
  return {
    cookie: () => cookie,
    deps: {
      base: url,
      fetch: async (target, init) => {
        const headers = new Headers(init.headers);
        if ((init.method ?? "GET") !== "GET") headers.set("Origin", origin);
        if (cookie !== undefined) headers.set("Cookie", cookie);
        const res = await fetch(target, { ...init, headers });
        const set = res.headers.get("set-cookie");
        if (set !== null) cookie = set.split(";")[0];
        return res;
      },
    },
  };
}

describe("signing in under wrangler dev with a key", () => {
  it("asks for a credential, and says how to sign in", async () => {
    expect((await fetch(`${url}/api/tasks`)).status).toBe(401);
    const methods = (await (await fetch(`${url}/api/auth/methods`)).json()) as { methods: string[]; login: string };
    expect(methods.methods).toEqual(["key"]);
    expect(methods.login).toBe(`npx runmill login --url ${url}`);
  });

  let link = "";
  it("runmill login with the key prints a sign-in link and stores a CLI session", async () => {
    const out = await cli(["login", "--url", url, "--key", KEY, "--no-open"]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    link = new RegExp(`(${url}/login#rml_[A-Za-z0-9_-]+)`).exec(out.stdout)?.[1] ?? "";
    expect(link).not.toBe("");
    const me = await cli(["whoami", "--url", url]);
    expect(me.code).toBe(0);
    expect(me.stdout).toContain("with a CLI session");
  });

  it("signs a browser in with the link, once", async () => {
    const browser = page();
    const secret = new URL(link).hash.slice(1);
    expect(await exchangeLink({ ...browser.deps, stores: [] }, secret)).toEqual({ kind: "link", ok: true });
    const cookie = browser.cookie()!;
    expect(cookie).toMatch(/^runmill-session-[0-9a-v]{8}=rms_/);
    expect((await fetch(`${url}/api/tasks`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await exchangeLink({ ...browser.deps, stores: [] }, secret)).ok).toBe(false);
  });

  it("migrates a stored key into a session cookie and deletes it; a refused key is deleted too", async () => {
    const browser = page();
    const local = store({ [STORED_KEY]: KEY });
    expect(await migrateStoredKey({ ...browser.deps, stores: [store(), local] })).toEqual({ kind: "migrated" });
    expect(local.items.has(STORED_KEY)).toBe(false);
    expect((await fetch(`${url}/api/tasks`, { headers: { Cookie: browser.cookie()! } })).status).toBe(200);

    const stale = store({ [STORED_KEY]: "rotated-away" });
    expect(await migrateStoredKey({ ...page().deps, stores: [stale] })).toEqual({ kind: "key-rejected" });
    expect(stale.items.has(STORED_KEY)).toBe(false);
  });

  it("keeps a stored key the server can't be reached to exchange", async () => {
    const closed = `http://127.0.0.1:${await freePort()}${MOUNT}`;
    const kept = store({ [STORED_KEY]: KEY });
    const outcome = await migrateStoredKey({ base: closed, fetch: (u, i) => fetch(u, i), stores: [kept] });
    expect(outcome).toEqual({ kind: "kept", key: KEY });
    expect(kept.items.get(STORED_KEY)).toBe(KEY);
  });

  it("refuses the cookie from another site, on a write and on a WebSocket", async () => {
    const browser = page();
    await migrateStoredKey({ ...browser.deps, stores: [store({ [STORED_KEY]: KEY })] });
    const cookie = browser.cookie()!;
    const trigger = (from: string) =>
      fetch(`${url}/api/tasks/no-such-task/trigger`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: from, "Content-Type": "text/plain" },
        body: "{}",
      });
    expect((await trigger("https://elsewhere.example")).status).toBe(403);
    expect((await trigger(origin)).status).toBe(404);
    const opened = (from: string) =>
      new Promise<boolean>((done) => {
        const ws = new WebSocket(`${url.replace(/^http/, "ws")}/api/tags/e2e/stream`, {
          headers: { Cookie: cookie, Origin: from },
        } as unknown as string[]);
        ws.onmessage = () => {
          ws.close();
          done(true);
        };
        ws.onerror = () => done(false);
      });
    expect(await opened("https://elsewhere.example")).toBe(false);
    expect(await opened(origin)).toBe(true);
  });

  it("runmill logout ends the CLI session on the server", async () => {
    const out = await cli(["logout", "--url", url]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Signed out");
    const me = await cli(["whoami", "--url", url]);
    expect(me.code).toBe(1);
  });
});
