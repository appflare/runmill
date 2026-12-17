/**
 * Which URL and key the CLI calls. With no URL set, it calls the one dev
 * server the project's files imply: Vite (5173) when package.json lists the
 * Cloudflare Vite plugin, Wrangler (8787) otherwise, with the port from
 * vite.config's server.port or Wrangler's dev.port in place of the default.
 * The cases put small servers on free ports and point those settings at
 * them, so the real defaults, which another dev server on this machine may
 * hold, are never called. One server listens on `[::1]` only, as Vite does.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** A stand-in for Runmill's handler whose one run is named after the server. */
function runmillServer(label: string, opts: { hostname?: string; key?: string } = {}) {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: opts.hostname ?? "localhost",
    fetch(req) {
      const url = new URL(req.url);
      hits.push(url.pathname);
      if (opts.key !== undefined && req.headers.get("authorization") !== `Bearer ${opts.key}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const at = Date.parse("2026-12-01T10:00:00.000Z");
      return Response.json({
        runs: [{ runId: `run_${label}`, taskId: label, status: "completed", createdAt: at, listedAt: at, updatedAt: at }],
      });
    },
  });
  servers.push(server);
  return { port: server.port, hits };
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function project(opts: { vitePlugin?: boolean; files?: Record<string, string> }) {
  const dir = mkdtempSync(join(tmpdir(), "runmill-local-"));
  const devDependencies = opts.vitePlugin ? { "@cloudflare/vite-plugin": "^2.0.0", cf: "^1.1.0" } : {};
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "scratch", devDependencies }));
  for (const [file, content] of Object.entries(opts.files ?? {})) writeFileSync(join(dir, file), content);
  return dir;
}

const viteConfig = (port: number) => `export default { plugins: [], server: { port: ${port} } };\n`;
const wranglerConfig = (port: number) => JSON.stringify({ name: "w", dev: { port } });

async function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  if (!("RUNMILL_URL" in env)) delete childEnv.RUNMILL_URL;
  if (!("RUNMILL_API_KEY" in env)) delete childEnv.RUNMILL_API_KEY;
  const child = Bun.spawn(["node", BIN, ...args], { cwd, env: childEnv, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("the URL the CLI calls with none set", () => {
  it("is Vite's, on [::1], when package.json lists the Vite plugin, and nothing else is called", async () => {
    const vite = runmillServer("vite", { hostname: "::1" });
    const wrangler = runmillServer("wrangler");
    const dir = project({
      vitePlugin: true,
      files: { "vite.config.ts": viteConfig(vite.port), "wrangler.jsonc": wranglerConfig(wrangler.port) },
    });
    const { code, stdout } = await cli(dir, ["runs"]);
    expect(code).toBe(0);
    expect(stdout).toContain(" vite ");
    expect(wrangler.hits).toEqual([]);
  });

  it("is Wrangler's without the Vite plugin", async () => {
    const vite = runmillServer("vite");
    const wrangler = runmillServer("wrangler");
    const dir = project({
      files: { "vite.config.ts": viteConfig(vite.port), "wrangler.jsonc": wranglerConfig(wrangler.port) },
    });
    expect((await cli(dir, ["runs"])).stdout).toContain(" wrangler ");
    expect(vite.hits).toEqual([]);
  });

  it("ignores a port in a commented-out line", async () => {
    const real = runmillServer("real");
    const dir = project({
      vitePlugin: true,
      files: {
        "vite.config.ts": `export default {\n  // server: { port: 1111 },\n  /* server: { port: 2222 } */\n  server: { port: ${real.port} },\n};\n`,
      },
    });
    expect((await cli(dir, ["runs"])).stdout).toContain(" real ");

    const jsonc = project({
      files: { "wrangler.jsonc": `{\n  // "dev": { "port": 1111 },\n  "dev": { "port": ${real.port} }\n}\n` },
    });
    expect((await cli(jsonc, ["runs"])).stdout).toContain(" real ");
  });

  it("takes no port from a Wrangler file beside cloudflare.config.ts when cf dev runs Vite", async () => {
    const vite = runmillServer("vite", { hostname: "::1" });
    const wrangler = runmillServer("wrangler");
    const dir = project({
      vitePlugin: true,
      files: {
        "cloudflare.config.ts": "export default {};\n",
        "vite.config.ts": viteConfig(vite.port),
        "wrangler.jsonc": wranglerConfig(wrangler.port),
      },
    });
    expect((await cli(dir, ["runs"])).stdout).toContain(" vite ");
    expect(wrangler.hits).toEqual([]);
  });

  it("names the URL, the file that implied it, both dev servers and RUNMILL_URL when the call fails", async () => {
    const port = await closedPort();
    const dir = project({ files: { "wrangler.jsonc": wranglerConfig(port) } });
    const started = Date.now();
    const { code, stderr } = await cli(dir, ["runs"]);
    expect(code).toBe(1);
    expect(stderr).toContain(`could not reach http://localhost:${port}/admin/runmill`);
    expect(stderr).toContain("the port in wrangler.jsonc (dev.port)");
    expect(stderr).toContain("cf dev");
    expect(stderr).toContain("wrangler dev");
    expect(stderr).toContain("RUNMILL_URL");
    // No probe and no timeout to wait out: a refused connection fails at
    // once. The bound only catches a wait, so it allows for a loaded machine.
    expect(Date.now() - started).toBeLessThan(15_000);

    const plain = project({ vitePlugin: true });
    expect((await cli(plain, ["runs"], { RUNMILL_URL: `http://localhost:${port}/admin/runmill` })).stderr).toContain(
      "(RUNMILL_URL in the environment)"
    );
  });
});

/** A state row as `alchemy dev` writes one for a Worker on `port`, binding the Runmill class unless `className` says otherwise. */
function alchemyRow(
  port: number,
  opts: { className?: string; scriptName?: string; providerMode?: string | null; url?: string } = {}
) {
  const binding = { type: "durable_object_namespace", name: "RUNMILL", className: opts.className ?? "Runmill", scriptName: opts.scriptName };
  return JSON.stringify({
    resourceType: "Cloudflare.Worker",
    providerMode: opts.providerMode === null ? undefined : (opts.providerMode ?? "local"),
    attr: { url: opts.url ?? `http://localhost:${port}` },
    bindings: [{ sid: "Runmill", data: { bindings: [binding] } }],
  });
}

/** Write a state row at .alchemy/state/<stack>/<stage>/<id>.json, `age` seconds old. */
function writeState(dir: string, path: string, row: string, age = 0) {
  const file = join(dir, ".alchemy/state", path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, row);
  const at = Date.now() / 1000 - age;
  utimesSync(file, at, at);
}

describe("an Alchemy project", () => {
  it("calls the URL alchemy dev recorded for the Worker that binds the Runmill class", async () => {
    const api = runmillServer("api");
    const other = runmillServer("other");
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n", "wrangler.jsonc": wranglerConfig(other.port) } });
    writeState(dir, "App/dev_me/Api.json", alchemyRow(api.port));
    // Newer, but a Worker that binds another class, or Runmill in another script.
    writeState(dir, "App/dev_me/Web.json", alchemyRow(other.port, { className: "Counter" }));
    writeState(dir, "App/dev_me/Calls.json", alchemyRow(other.port, { scriptName: "jobs" }));
    const { code, stdout } = await cli(dir, ["runs"]);
    expect(code).toBe(0);
    expect(stdout).toContain(" api ");
    expect(other.hits).toEqual([]);
  });

  it("ignores a deployed Worker's row and an unstamped one, which Alchemy treats as deployed", async () => {
    const port = await closedPort();
    const live = runmillServer("live");
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    writeState(dir, "App/dev_me/Api.json", alchemyRow(port), 60);
    writeState(dir, "App/prod/Api.json", alchemyRow(live.port, { providerMode: "live" }));
    writeState(dir, "App/old/Api.json", alchemyRow(live.port, { providerMode: null }));
    const { stderr } = await cli(dir, ["runs"]);
    expect(stderr).toContain(`could not reach http://localhost:${port}/admin/runmill`);
    expect(live.hits).toEqual([]);
  });

  it("sends no key to a recorded URL that is not on this machine, and says why", async () => {
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    writeState(dir, "App/dev_me/Api.json", alchemyRow(0, { url: "https://jobs.example.com" }));
    const { stderr } = await cli(dir, ["runs"], { RUNMILL_API_KEY: "k" });
    expect(stderr).not.toContain("jobs.example.com/admin");
    expect(stderr).toContain("records a URL that is not on this machine");
  });

  it("finds alchemy.run.ts and its state above a workspace package", async () => {
    const api = runmillServer("api");
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    mkdirSync(join(dir, ".git"));
    writeState(dir, "App/dev_me/Api.json", alchemyRow(api.port));
    const pkg = join(dir, "apps/api");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "api" }));
    expect((await cli(pkg, ["runs"])).stdout).toContain(" api ");

    // A package with a Wrangler config of its own keeps it.
    const own = runmillServer("own");
    const wranglerPkg = join(dir, "apps/jobs");
    mkdirSync(wranglerPkg, { recursive: true });
    writeFileSync(join(wranglerPkg, "package.json"), JSON.stringify({ name: "jobs" }));
    writeFileSync(join(wranglerPkg, "wrangler.jsonc"), wranglerConfig(own.port));
    expect((await cli(wranglerPkg, ["runs"])).stdout).toContain(" own ");
    expect(api.hits.length).toBe(1);
  });

  it("stops looking at the repository root", async () => {
    const outer = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    const repo = join(outer, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "repo" }));
    const port = await closedPort();
    writeFileSync(join(repo, "wrangler.json"), wranglerConfig(port));
    const pkg = join(repo, "pkg");
    mkdirSync(pkg);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg" }));
    const { stderr } = await cli(pkg, ["runs"]);
    expect(stderr).not.toContain("alchemy");
  });

  it("calls the stage alchemy dev ran last", async () => {
    const old = runmillServer("old");
    const recent = runmillServer("recent");
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    writeState(dir, "App/dev_me/Api.json", alchemyRow(old.port), 60);
    writeState(dir, "App/e2e/Api.json", alchemyRow(recent.port));
    expect((await cli(dir, ["runs"])).stdout).toContain(" recent ");
    expect(old.hits).toEqual([]);
  });

  it("names the state file and alchemy dev when the call fails", async () => {
    const port = await closedPort();
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    writeState(dir, "App/dev_me/Api.json", alchemyRow(port));
    const { code, stderr } = await cli(dir, ["runs"]);
    expect(code).toBe(1);
    expect(stderr).toContain(`could not reach http://localhost:${port}/admin/runmill`);
    expect(stderr).toContain(`the URL alchemy dev recorded in ${join(".alchemy/state/App/dev_me/Api.json")}`);
    expect(stderr).toContain("Start the Worker with alchemy dev");
  });

  it("calls alchemy dev's port, 1337, before any state is recorded, and says why", async () => {
    if (await new Promise<boolean>((done) => {
      const s = createServer().once("error", () => done(true)).listen(1337, () => s.close(() => done(false)));
    })) {
      console.warn("skipped: port 1337 is busy");
      return;
    }
    const dir = project({ files: { "alchemy.run.ts": "export default {};\n" } });
    const { code, stderr } = await cli(dir, ["runs"]);
    expect(code).toBe(1);
    expect(stderr).toContain("could not reach http://localhost:1337/admin/runmill");
    expect(stderr).toContain("alchemy.run.ts is here, so alchemy dev serves on 1337");
  });
});

describe("a server on that URL that is not Runmill", () => {
  it("is reported as answering, but not as Runmill, with why the URL was chosen", async () => {
    const other = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("<!doctype html><p>hi</p>", { headers: { "content-type": "text/html" } }) });
    servers.push(other);
    const dir = project({ files: { "wrangler.jsonc": wranglerConfig(other.port) } });
    for (const args of [["runs"], ["trigger", "some-task"]]) {
      const { code, stdout, stderr } = await cli(dir, args);
      expect(code).toBe(1);
      expect(stdout).not.toContain("undefined");
      expect(stderr).toContain(
        `http://localhost:${other.port}/admin/runmill answered, but not as Runmill ` +
          `(no URL is set, and the port in wrangler.jsonc (dev.port)): 200 text/html`
      );
      expect(stderr).not.toContain("TypeError");
    }
  });
});

describe("what takes precedence", () => {
  it("--url, then RUNMILL_URL in the environment, then the files, then the project's dev server", async () => {
    const flag = runmillServer("flag");
    const envVar = runmillServer("envvar");
    const file = runmillServer("file");
    const derived = runmillServer("derived");
    const url = (s: { port: number }) => `http://localhost:${s.port}/admin/runmill`;
    const dir = project({
      files: { ".env.local": `RUNMILL_URL=${url(file)}\n`, "wrangler.jsonc": wranglerConfig(derived.port) },
    });
    expect((await cli(dir, ["runs", "--url", url(flag)], { RUNMILL_URL: url(envVar) })).stdout).toContain(" flag ");
    expect((await cli(dir, ["runs"], { RUNMILL_URL: url(envVar) })).stdout).toContain(" envvar ");
    expect((await cli(dir, ["runs"])).stdout).toContain(" file ");
    expect(derived.hits).toEqual([]);
  });

  it("reads .dev.vars over every .env file, and .env.local over .env", async () => {
    const server = runmillServer("keyed", { key: "dev-vars-key" });
    const dir = project({
      files: {
        "wrangler.jsonc": wranglerConfig(server.port),
        ".dev.vars": "RUNMILL_API_KEY=dev-vars-key\n",
        ".env.local": "RUNMILL_API_KEY=env-local-key\n",
        ".env": "RUNMILL_API_KEY=env-key\n",
      },
    });
    expect((await cli(dir, ["runs"])).stdout).toContain(" keyed ");

    const envOnly = runmillServer("envlocal", { key: "env-local-key" });
    const noDevVars = project({
      files: {
        "wrangler.jsonc": wranglerConfig(envOnly.port),
        ".env.local": "RUNMILL_API_KEY=env-local-key\n",
        ".env": "RUNMILL_API_KEY=env-key\n",
      },
    });
    expect((await cli(noDevVars, ["runs"])).stdout).toContain(" envlocal ");
  });

  it("reads .dev.vars.development in place of .dev.vars", async () => {
    const server = runmillServer("devmode", { key: "mode-key" });
    const dir = project({
      files: {
        "wrangler.jsonc": wranglerConfig(server.port),
        ".dev.vars.development": "RUNMILL_API_KEY=mode-key\n",
        ".dev.vars": "RUNMILL_API_KEY=plain-key\n",
      },
    });
    expect((await cli(dir, ["runs"])).stdout).toContain(" devmode ");
  });

  it("takes --key over the files", async () => {
    const server = runmillServer("flagkey", { key: "flag-key" });
    const dir = project({ files: { "wrangler.jsonc": wranglerConfig(server.port), ".dev.vars": "RUNMILL_API_KEY=other\n" } });
    expect((await cli(dir, ["runs", "--key", "flag-key"])).stdout).toContain(" flagkey ");
  });
});
