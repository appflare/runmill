/**
 * End to end, under each local dev server a Runmill user runs: `cf dev` with
 * the Vite plugin on examples/cf, `cf dev --mode development` with Wrangler's
 * bundler on examples/cf-wrangler, `wrangler dev` on examples/basic, and
 * `alchemy dev` on examples/alchemy (an Effect-native Worker, where Runmill
 * runs inside an Effect Durable Object) and examples/alchemy-async (an async
 * Worker that exports the class). Each starts on its default port when that
 * port is free (another free port when it is not) with fresh local state, and
 * the run is driven only through the Runmill CLI and the HTTP API, as a user
 * would: trigger, watch the step retry, see the run park on its token, watch
 * it over the live-update WebSocket, complete the token, read the output, and
 * find the run in `runmill runs` and `runmill trace`. The Alchemy examples'
 * task also triggers a child run and waits for it, and their server is
 * restarted with a run asleep, whose wake must survive the restart.
 *
 * Run with `bun run test:e2e`. Not part of `test`: each server is a workerd
 * process and a few hundred megabytes, so the servers start one at a time and
 * every one is stopped, also when a case fails. The servers run without
 * Cloudflare credentials (no CLOUDFLARE_* or CF_* variable) in their
 * environment, with a temporary HOME so no stored login is found, and with
 * telemetry off; nothing here talks to a Cloudflare account.
 *
 * A dev server is one entry in DEV_SERVERS: add one there to cover another
 * way of running the Worker.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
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
  /** The port the server uses when told nothing, which the CLI derives from the project's files. */
  defaultPort: number;
  /**
   * The command line for a server on `port` that keeps its local state in
   * `state`, a fresh directory, where the server lets it. `fresh` is false
   * when the server restarts on the state it left.
   */
  command(port: number, state: string, fresh: boolean): string[];
  /** For a server that picks its own port: its Runmill mount, read from what it printed. */
  printedMount?: (output: string) => string | undefined;
  /** The child task `approve-order` triggers and waits for, where the example's task has one. */
  child?: string;
  /** Restart the server with a run asleep, and see the run wake after it. */
  restart?: boolean;
  /** Run a task served by an app connected as a runner (`connect` from runmill/node). */
  runner?: boolean;
  /** A code-defined schedule the Worker arms with no code of its own (runmill/alchemy's mount). */
  armsSchedule?: string;
}

/** The stage the Alchemy examples run under, apart from any a contributor deployed. */
const STAGE = "e2e";

/**
 * Remove one stage's state, bundles and local data from an `.alchemy`
 * directory, and nothing else: another stage's state may be the only record
 * of resources a contributor deployed, and of their key.
 */
function removeStage(dotAlchemy: string, stage: string) {
  const ofStage = (name: string) => name.toLowerCase().includes(`-${stage}-`);
  const remove = (path: string) => rmSync(path, { recursive: true, force: true });
  const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
  for (const stack of list(join(dotAlchemy, "state"))) remove(join(dotAlchemy, "state", stack, stage));
  for (const dir of ["bundles", "local", "local/cache"]) {
    for (const name of list(join(dotAlchemy, dir))) if (ofStage(name)) remove(join(dotAlchemy, dir, name));
  }
}

/** `alchemy dev` on an example: the URL it prints, and its stage's state removed for a fresh start. */
function alchemyDev(name: string, example: string, worker: string): DevServerSpec {
  const cwd = join(REPO, "examples", example);
  return {
    name,
    cwd,
    defaultPort: 1337,
    // alchemy dev takes no port: each Worker gets 1337, or the next free
    // port when it is taken, and says which. Its state is the project's
    // .alchemy directory, with no flag to move it.
    command(_port, _state, fresh) {
      if (fresh) removeStage(join(cwd, ".alchemy"), STAGE);
      return [bin("alchemy"), "dev", "--stage", STAGE];
    },
    printedMount: (output) => {
      const url = new RegExp(`\\[${worker}\\] ready at (http://localhost:\\d+)`).exec(output)?.[1];
      return url && `${url}${MOUNT}`;
    },
    child: "notify-warehouse",
    restart: true,
  };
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
    // The layout `cf migrate` leaves: no Vite plugin, so cf runs Wrangler,
    // which sets no mode unless asked; the example's config names the local
    // environment only in mode "development".
    name: "cf dev --mode development",
    cwd: join(REPO, "examples/cf-wrangler"),
    defaultPort: 8787,
    // cf dev refuses --persist-to, so the project's own local state is
    // removed instead, for a fresh start like the other servers'.
    command(port) {
      rmSync(join(REPO, "examples/cf-wrangler/.cloudflare/state"), { recursive: true, force: true });
      return [bin("cf"), "dev", "--mode", "development", "--port", String(port)];
    },
  },
  {
    name: "wrangler dev",
    cwd: join(REPO, "examples/basic"),
    defaultPort: 8787,
    command: (port, state) => [bin("wrangler"), "dev", "--port", String(port), "--persist-to", state],
  },
  { ...alchemyDev("alchemy dev, Effect-native Worker", "alchemy", "Api"), runner: true, armsSchedule: "stock-check" },
  alchemyDev("alchemy dev, async Worker", "alchemy-async", "Jobs"),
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

const HOME = mkdtempSync(join(tmpdir(), "runmill-e2e-home-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

/**
 * The environment a child gets: no Cloudflare credentials, a home directory
 * holding no stored login, no Runmill URL or key, no telemetry.
 */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("CLOUDFLARE_") || k.startsWith("RUNMILL_")) continue;
    if (k.startsWith("CF_")) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME,
    XDG_CONFIG_HOME: join(HOME, ".config"),
    CF_SEND_TELEMETRY: "0",
    WRANGLER_SEND_METRICS: "false",
    DO_NOT_TRACK: "1",
    ALCHEMY_TELEMETRY_DISABLED: "1",
    CI: "1",
  };
}

/** Whether a CLI's stderr reports a failure; dev tooling may print notices there. */
const reportsError = (stderr: string) => /error|could not reach|failed/i.test(stderr);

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

    let port = 0;
    const start = async (fresh: boolean) => {
      server = await startDevServer({
        argv: spec.command(port, state, fresh),
        cwd: spec.cwd,
        env: childEnv(),
        readyUrl: spec.printedMount
          ? (output) => {
              const mount = spec.printedMount!(output);
              return mount && `${mount}/api/environment`;
            }
          : `http://localhost:${port}${MOUNT}/api/environment`,
      });
      url = server.readyUrl.slice(0, -"/api/environment".length);
    };

    beforeAll(async () => {
      onDefaultPort = !(await portTaken(spec.defaultPort));
      port = onDefaultPort ? spec.defaultPort : await freePort();
      await start(true);
      // The CLI reads the URL alchemy dev recorded in .alchemy, whatever port it took.
      if (spec.printedMount) onDefaultPort = true;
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
      expect(reportsError(stderr)).toBe(false);
      expect(code).toBe(0);
      runId = /^run (run_\w+)/.exec(stdout)?.[1] ?? "";
      expect(runId).not.toBe("");
    });

    it("retries the failed step and parks the run on its token", async () => {
      const run = await waitForRun(url, runId, (r) =>
        r.status === "waiting" && r.steps.some((s) => s.kind === "token" && s.status !== "completed")
      );
      expect(run.status).toBe("waiting");
      const stock = run.steps.find((s) => s.id === "reserve-stock");
      expect(stock).toMatchObject({ status: "completed", attempts: 2 });
      expect(run.steps.find((s) => s.kind === "sleep")?.status).toBe("completed");
      expect(run.steps.find((s) => s.kind === "token")?.tokenId).toBe(`approve-${orderId}`);
    });

    it("streams the waiting run over the live-update WebSocket", async () => {
      const ws = new WebSocket(`${url.replace(/^http/, "ws")}/api/runs/${runId}/stream`);
      const first = await new Promise<{ type?: string; run?: { id?: string; status?: string } }>((done, fail) => {
        const timer = setTimeout(() => fail(new Error("no message on the run's stream within 15 seconds")), 15_000);
        ws.onmessage = (e) => {
          clearTimeout(timer);
          done(JSON.parse(String(e.data)));
        };
        ws.onerror = () => {
          clearTimeout(timer);
          fail(new Error("the run's stream refused the WebSocket"));
        };
      });
      ws.close();
      expect(first).toMatchObject({ type: "snapshot", run: { id: runId, status: "waiting" } });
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
      if (spec.child) {
        const listed = await fetch(`${url}/api/runs?task=${spec.child}`);
        const page = (await listed.json()) as { runs: { status: string }[] };
        expect(page.runs.map((r) => r.status)).toEqual(["completed"]);
      }
    });

    it("shows the run in runmill runs and runmill trace", async () => {
      // The table shortens run ids to a prefix that runs created close
      // together share, so the run is matched by its full id over the API.
      const listed = await fetch(`${url}/api/runs?task=approve-order&since=1h`);
      const page = (await listed.json()) as { runs: { runId: string; status: string }[] };
      expect(page.runs.find((r) => r.runId === runId)?.status).toBe("completed");
      const runs = await cli(spec.cwd, ["runs", "--task", "approve-order", "--url", url]);
      expect(runs.code).toBe(0);
      expect(runs.stdout).toMatch(/approve-order\s+completed/);

      const trace = await cli(spec.cwd, ["trace", runId, "--url", url]);
      expect(trace.code).toBe(0);
      expect(trace.stdout).toContain(`run ${runId}  approve-order  completed`);
      expect(trace.stdout).toMatch(/step reserve-stock\s+\S+\s+failed/);
      expect(trace.stdout).toMatch(/step reserve-stock\s+\S+\s+completed/);
      expect(trace.stdout).toContain(`wait $token:approve-${orderId}`);
    });

    it("arms its code-defined schedule with no code of its own", async () => {
      if (!spec.armsSchedule) return;
      const deadline = Date.now() + 30_000;
      for (;;) {
        const res = await fetch(`${url}/api/schedules?kind=code`);
        const { schedules } = (await res.json()) as { schedules: { id: string; active: boolean }[] };
        const row = schedules.find((s) => s.id === spec.armsSchedule);
        if (row?.active) break;
        if (Date.now() > deadline) throw new Error(`schedule never armed: ${JSON.stringify(row)}`);
        await Bun.sleep(250);
      }
    });

    it("serves the dashboard at the mount path", async () => {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain(`<meta name="runmill-base" content="${MOUNT}/">`);
    });

    it("is reached by the CLI with no URL configured, at the URL it derives from the project", async () => {
      if (!onDefaultPort) {
        console.warn(`skipped: port ${spec.defaultPort} was busy, so ${spec.name} ran elsewhere`);
        return;
      }
      // trace takes the full run id and prints it back.
      const { code, stdout, stderr } = await cli(spec.cwd, ["trace", runId]);
      expect(reportsError(stderr)).toBe(false);
      expect(code).toBe(0);
      expect(stdout).toContain(`run ${runId}  approve-order  completed`);
    });

    it("refuses the keyless API to a request for another host, which the dev proxy passes through", async () => {
      const { port } = new URL(url);
      const status = (host: string) =>
        new Promise<number>((done, fail) => {
          const req = request(
            { host: "localhost", port, path: `${MOUNT}/api/tasks`, headers: { host } },
            (res) => {
              res.resume();
              done(res.statusCode ?? 0);
            }
          );
          req.on("error", fail);
          req.end();
        });
      expect(await status(`localhost:${port}`)).toBe(200);
      expect(await status("jobs.example.com")).toBe(403);
    });

    it("refuses a keyless trigger from a page on another site, and takes the dashboard's own", async () => {
      // An unknown task: a request past the origin check answers 404 and starts nothing.
      const trigger = (origin: string) =>
        fetch(`${url}/api/tasks/no-such-task/trigger`, {
          method: "POST",
          headers: { "Content-Type": "text/plain", Origin: origin },
          body: "{}",
        });
      expect((await trigger("https://elsewhere.example")).status).toBe(403);
      expect((await trigger(new URL(url).origin)).status).toBe(404);
    });

    it("runs a task served by an app connected as a runner", async () => {
      if (!spec.runner) return;
      const app = Bun.spawn(["bun", join(import.meta.dir, "runner-app.ts")], {
        env: { ...childEnv(), RUNMILL_URL: url },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        // The task exists once the runner has registered its app.
        const deadline = Date.now() + 30_000;
        let triggered = await cli(spec.cwd, ["trigger", "e2e-runner-shout", "--payload", '{"text":"hi"}', "--url", url]);
        while (triggered.code !== 0 && Date.now() < deadline) {
          await Bun.sleep(500);
          triggered = await cli(spec.cwd, ["trigger", "e2e-runner-shout", "--payload", '{"text":"hi"}', "--url", url]);
        }
        expect(triggered.stderr).toBe("");
        const id = /^run (run_\w+)/.exec(triggered.stdout)?.[1] ?? "";
        const run = await waitForRun(url, id, (r) => r.status === "completed" || r.status === "failed");
        expect(run.status).toBe("completed");
        expect(JSON.parse(run.output ?? "null").json).toMatchObject({ loud: "HI", pid: app.pid });
      } finally {
        app.kill();
        await app.exited;
      }
    }, 60_000);

    it("keeps the runs and a sleeping run's wake across a restart", async () => {
      if (!spec.restart) return;
      const sleeper = `${orderId}-restart`;
      const triggered = await cli(spec.cwd, ["trigger", "approve-order", "--payload", JSON.stringify({ orderId: sleeper }), "--url", url]);
      const sleeperId = /^run (run_\w+)/.exec(triggered.stdout)?.[1] ?? "";
      expect(sleeperId).not.toBe("");
      // Asleep for its two seconds once the step is done: stop the server then.
      await waitForRun(url, sleeperId, (r) => r.steps.some((s) => s.id === "reserve-stock" && s.status === "completed"));
      await server!.stop();
      await start(false);
      expect((await readRun(url, runId)).status).toBe("completed");
      const woke = await waitForRun(url, sleeperId, (r) => r.steps.some((s) => s.kind === "token"));
      expect(woke.steps.find((s) => s.kind === "sleep")?.status).toBe("completed");
      expect(woke.status).toBe("waiting");
    }, 180_000);
  });
}
