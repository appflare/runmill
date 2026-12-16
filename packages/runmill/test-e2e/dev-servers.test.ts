/**
 * End to end, under each local dev server a Runmill user runs: `cf dev` on
 * examples/cf and `wrangler dev` on examples/basic. Each starts on a port of
 * its own with fresh local state, and the run is driven only through the
 * Runmill CLI and the HTTP API, as a user would: trigger, watch the step
 * retry, see the run park on its token, complete the token, read the output,
 * and find the run in `runmill runs` and `runmill trace`.
 *
 * Run with `bun run test:e2e`. Not part of `test`: each server is a workerd
 * process and a few hundred megabytes, so the servers start one at a time and
 * every one is stopped, also when a case fails. The servers run without
 * Cloudflare credentials in their environment and with telemetry off; nothing
 * here talks to a Cloudflare account.
 *
 * A dev server is one entry in DEV_SERVERS: add one there to cover another
 * way of running the Worker.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type DevServer, startDevServer } from "./dev-server";

const REPO = resolve(import.meta.dir, "../../..");
const BIN = join(REPO, "packages/runmill/bin/runmill.mjs");
const MOUNT = "/admin/runmill";

interface DevServerSpec {
  /** The command a user types, as the test names it. */
  name: string;
  /** The project it runs in. */
  cwd: string;
  /** The port the server uses when told nothing, which the CLI finds unaided. */
  defaultPort: number;
  /**
   * The command line for a server on `port` that keeps its local state in
   * `state`, a fresh directory.
   */
  command(port: number, state: string): string[];
}

const bin = (name: string) => join(REPO, "node_modules/.bin", name);

const DEV_SERVERS: DevServerSpec[] = [
  {
    name: "cf dev",
    cwd: join(REPO, "examples/cf"),
    defaultPort: 5173,
    command(port, state) {
      // The Vite plugin keeps state under .cloudflare/state with no flag to
      // move it, so this Vite config, the example's own plus a state path,
      // stands in for vite.config.ts. It sits under node_modules so its
      // imports resolve from the example.
      const dir = join(REPO, "examples/cf/node_modules/.cache/runmill-e2e");
      mkdirSync(dir, { recursive: true });
      const config = join(dir, "vite.config.mjs");
      writeFileSync(
        config,
        `import { cloudflare } from "@cloudflare/vite-plugin";\n` +
          `export default { plugins: [cloudflare({ persistState: { path: ${JSON.stringify(state)} } })] };\n`
      );
      return [bin("cf"), "dev", "--port", String(port), "--strictPort", "--config", config];
    },
  },
  {
    name: "wrangler dev",
    cwd: join(REPO, "examples/basic"),
    defaultPort: 8787,
    command: (port, state) => [bin("wrangler"), "dev", "--port", String(port), "--persist-to", state],
  },
];

/** Whether something already listens on `port` on localhost, over either family. */
async function portTaken(port: number): Promise<boolean> {
  const tryListen = (host: string) =>
    new Promise<boolean>((done) => {
      const s = createServer()
        .once("error", (err: NodeJS.ErrnoException) => done(err.code === "EADDRINUSE"))
        .listen(port, host, () => s.close(() => done(false)));
    });
  return (await tryListen("127.0.0.1")) || (await tryListen("::1"));
}

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

/** The environment a child gets: no Cloudflare credentials, no Runmill URL or key, no telemetry. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("CLOUDFLARE_") || k.startsWith("RUNMILL_")) continue;
    env[k] = v;
  }
  return { ...env, CF_SEND_TELEMETRY: "0", WRANGLER_SEND_METRICS: "false", DO_NOT_TRACK: "1", CI: "1" };
}

async function cli(cwd: string, args: string[]) {
  const child = Bun.spawn(["node", BIN, ...args], { cwd, env: childEnv(), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

interface RunView {
  status: string;
  output?: string;
  steps: { id: string; kind: string; status: string; attempts: number; tokenId?: string }[];
}

async function readRun(url: string, runId: string): Promise<RunView> {
  const res = await fetch(`${url}/api/runs/${runId}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { run: RunView }).run;
}

/** Poll the run until `done` holds, or fail with the last state seen. */
async function waitForRun(url: string, runId: string, done: (run: RunView) => boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let run = await readRun(url, runId);
  while (!done(run)) {
    if (Date.now() > deadline) throw new Error(`run ${runId} never got there: ${JSON.stringify(run)}`);
    await Bun.sleep(250);
    run = await readRun(url, runId);
  }
  return run;
}

for (const spec of DEV_SERVERS) {
  describe(spec.name, () => {
    let server: DevServer | undefined;
    let url = "";
    let onDefaultPort = false;
    const state = mkdtempSync(join(tmpdir(), "runmill-e2e-state-"));
    const orderId = `e2e-${crypto.randomUUID().slice(0, 8)}`;
    let runId = "";

    beforeAll(async () => {
      onDefaultPort = !(await portTaken(spec.defaultPort));
      const port = onDefaultPort ? spec.defaultPort : await freePort();
      url = `http://localhost:${port}${MOUNT}`;
      server = await startDevServer({
        argv: spec.command(port, state),
        cwd: spec.cwd,
        env: childEnv(),
        readyUrl: `${url}/api/environment`,
      });
    }, 180_000);

    afterAll(async () => {
      await server?.stop();
      rmSync(state, { recursive: true, force: true });
    }, 30_000);

    it("triggers the task through the CLI", async () => {
      const { code, stdout, stderr } = await cli(spec.cwd, [
        "trigger",
        "approve-order",
        "--payload",
        JSON.stringify({ orderId }),
        "--url",
        url,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      runId = /^run (run_\w+)/.exec(stdout)?.[1] ?? "";
      expect(runId).not.toBe("");
    });

    it("retries the failed step and parks the run on its token", async () => {
      const run = await waitForRun(url, runId, (r) =>
        r.steps.some((s) => s.kind === "token" && s.status !== "completed")
      );
      expect(run.status).toBe("waiting");
      const stock = run.steps.find((s) => s.id === "reserve-stock");
      expect(stock).toMatchObject({ status: "completed", attempts: 2 });
      expect(run.steps.find((s) => s.kind === "sleep")?.status).toBe("completed");
      expect(run.steps.find((s) => s.kind === "token")?.tokenId).toBe(`approve-${orderId}`);
    });

    it("completes once the token is completed over the API, with the right output", async () => {
      const res = await fetch(`${url}/api/waitpoints/approve-${orderId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      expect(await res.json()).toEqual({ completed: true });
      const run = await waitForRun(url, runId, (r) => r.status === "completed" || r.status === "failed");
      expect(run.status).toBe("completed");
      expect(JSON.parse(run.output ?? "null").json).toEqual({ orderId, attempts: 2, approved: true });
    });

    it("shows the run in runmill runs and runmill trace", async () => {
      const runs = await cli(spec.cwd, ["runs", "--task", "approve-order", "--url", url]);
      expect(runs.code).toBe(0);
      expect(runs.stdout).toMatch(new RegExp(`${runId.slice(0, 8)}\\s+approve-order\\s+completed`));

      const trace = await cli(spec.cwd, ["trace", runId, "--url", url]);
      expect(trace.code).toBe(0);
      expect(trace.stdout).toContain(`run ${runId}  approve-order  completed`);
      expect(trace.stdout).toMatch(/step reserve-stock\s+\S+\s+failed/);
      expect(trace.stdout).toMatch(/step reserve-stock\s+\S+\s+completed/);
      expect(trace.stdout).toContain(`wait $token:approve-${orderId}`);
    });

    it("serves the dashboard at the mount path", async () => {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain(`<base href="${MOUNT}/">`);
    });

    it("is found by the CLI with no URL configured, on its default port", async () => {
      if (!onDefaultPort) {
        console.warn(`skipped: port ${spec.defaultPort} was busy, so ${spec.name} ran elsewhere`);
        return;
      }
      const { code, stdout, stderr } = await cli(spec.cwd, ["runs", "--task", "approve-order"]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).toContain(runId.slice(0, 8));
    });
  });
}
