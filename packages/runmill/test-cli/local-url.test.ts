/**
 * With no URL configured, the CLI looks for the project's dev server on the
 * ports `cf dev` (Vite, 5173) and `wrangler dev` (8787) use. These cases put
 * small servers on free ports and point the project's config at them through
 * `server.port` in vite.config.ts and `dev.port` in wrangler.jsonc, so the
 * real defaults, which another dev server on this machine may hold, are never
 * asked. One server listens on `[::1]` only, as Vite does.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { isRunmillAnswer } from "../bin/local-url.mjs";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** A stand-in for Runmill's handler that names itself in the runs it lists. */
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
      if (url.pathname === "/admin/runmill/api/environment") {
        return Response.json({ name: "development", isProduction: false, storageFormat: 1 });
      }
      if (url.pathname === "/admin/runmill/api/runs") {
        const at = Date.parse("2026-12-01T10:00:00.000Z");
        return Response.json({
          runs: [{ runId: `run_${label}`, taskId: label, status: "completed", createdAt: at, listedAt: at, updatedAt: at }],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  servers.push(server);
  return { port: server.port, hits };
}

/** A dev server hosting something else: HTML on every path. */
function otherServer() {
  const server = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) });
  servers.push(server);
  return server.port;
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

function project(opts: { vite?: number; wrangler?: number; vitePlugin?: boolean; files?: Record<string, string> }) {
  const dir = mkdtempSync(join(tmpdir(), "runmill-local-"));
  const devDependencies = opts.vitePlugin ? { "@cloudflare/vite-plugin": "^2.0.0", cf: "^1.1.0" } : {};
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "scratch", devDependencies }));
  if (opts.vite !== undefined) {
    writeFileSync(join(dir, "vite.config.ts"), `export default { plugins: [], server: { port: ${opts.vite} } };\n`);
  }
  if (opts.wrangler !== undefined) {
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify({ name: "w", dev: { port: opts.wrangler } }));
  }
  for (const [file, content] of Object.entries(opts.files ?? {})) writeFileSync(join(dir, file), content);
  return dir;
}

async function cli(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  delete env.RUNMILL_URL;
  delete env.RUNMILL_API_KEY;
  const child = Bun.spawn(["node", BIN, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("finding a local dev server", () => {
  it("uses the Wrangler port in a project without the Vite plugin", async () => {
    const wrangler = runmillServer("wrangler");
    const dir = project({ vite: await closedPort(), wrangler: wrangler.port });
    const { code, stdout } = await cli(dir, "runs");
    expect(code).toBe(0);
    expect(stdout).toContain(" wrangler ");
  });

  it("prefers the Vite port, on [::1] only, when the project uses the Vite plugin", async () => {
    const vite = runmillServer("vite", { hostname: "::1" });
    const wrangler = runmillServer("wrangler");
    const dir = project({ vite: vite.port, wrangler: wrangler.port, vitePlugin: true });
    expect((await cli(dir, "runs")).stdout).toContain(" vite ");

    // The same two servers, without the plugin: Wrangler's port comes first.
    const plain = project({ vite: vite.port, wrangler: wrangler.port });
    expect((await cli(plain, "runs")).stdout).toContain(" wrangler ");
  });

  it("passes over a server that is not Runmill", async () => {
    const wrangler = runmillServer("wrangler");
    const dir = project({ vite: otherServer(), wrangler: wrangler.port, vitePlugin: true });
    expect((await cli(dir, "runs")).stdout).toContain(" wrangler ");
  });

  it("sends the key from .dev.vars while looking", async () => {
    const wrangler = runmillServer("keyed", { key: "local-key" });
    const dir = project({ vite: await closedPort(), wrangler: wrangler.port, files: { ".dev.vars": "RUNMILL_API_KEY=local-key\n" } });
    const { code, stdout } = await cli(dir, "runs");
    expect(code).toBe(0);
    expect(stdout).toContain(" keyed ");
  });

  it("names cf dev, wrangler dev and every URL it tried when nothing answers", async () => {
    const [vite, wrangler] = [await closedPort(), await closedPort()];
    const dir = project({ vite, wrangler, vitePlugin: true });
    const started = Date.now();
    const { code, stderr } = await cli(dir, "runs");
    expect(code).toBe(1);
    expect(stderr).toContain(
      `no Runmill dev server answered at http://localhost:${vite}/admin/runmill or http://localhost:${wrangler}/admin/runmill`
    );
    expect(stderr).toContain("cf dev");
    expect(stderr).toContain("wrangler dev");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("does not look when .env.local sets RUNMILL_URL", async () => {
    const configured = runmillServer("configured");
    const probed = runmillServer("probed");
    const dir = project({
      wrangler: probed.port,
      files: { ".env.local": `RUNMILL_URL=http://localhost:${configured.port}/admin/runmill\n` },
    });
    expect((await cli(dir, "runs")).stdout).toContain(" configured ");
    expect(probed.hits).toEqual([]);
  });

  it("counts only answers Runmill's handler gives as Runmill", () => {
    expect(isRunmillAnswer(200, { name: "development", isProduction: false, storageFormat: 1 })).toBe(true);
    expect(isRunmillAnswer(401, { error: "unauthorized" })).toBe(true);
    expect(isRunmillAnswer(403, { error: "RUNMILL_API_KEY is not set. The API is locked in production." })).toBe(true);
    expect(isRunmillAnswer(500, { error: 'missing DO binding "RUNMILL"' })).toBe(true);
    expect(isRunmillAnswer(200, { name: "x" })).toBe(false);
    expect(isRunmillAnswer(404, { error: "not found" })).toBe(false);
    expect(isRunmillAnswer(200, undefined)).toBe(false);
  });
});
