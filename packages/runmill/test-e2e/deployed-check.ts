/**
 * The same walk as dev-servers.test.ts, against a Worker that is deployed.
 * It deploys nothing and deletes nothing: deploy one of the examples yourself
 * (examples/cf, examples/cf-wrangler, examples/alchemy, examples/alchemy-async),
 * run this, and delete the Worker afterwards. It costs one run and a few dozen
 * requests on that Worker.
 *
 *   RUNMILL_URL=https://<host>/admin/runmill RUNMILL_API_KEY=<key> \
 *     bun test-e2e/deployed-check.ts
 *
 * It checks that the API refuses every call without the key, then triggers
 * approve-order through the CLI, watches the step retry and the sleep wake
 * by a real alarm, reads the run over the live-update WebSocket, completes the
 * token, and finds the run in `runmill runs` and `runmill trace`.
 *
 * Not collected by `bun run test:e2e`, and not for CI: it needs a deployed
 * Worker, and AGENTS.md says who may deploy one. The output names neither the
 * URL nor the key. A Worker deployed a moment ago can answer 404 or 500 from
 * Cloudflare for up to a minute; wait and run it again.
 */
import { join, resolve } from "node:path";

const BIN = join(resolve(import.meta.dir, ".."), "bin/runmill.mjs");
const url = (process.env.RUNMILL_URL ?? "").replace(/\/$/, "");
const key = process.env.RUNMILL_API_KEY ?? "";
if (url === "" || key === "") {
  console.error("Set RUNMILL_URL to the deployed Worker's Runmill mount and RUNMILL_API_KEY to its key.");
  process.exit(2);
}
const mount = new URL(url).pathname;
const scrub = (s: string) => s.split(new URL(url).host).join("<host>").split(key).join("<key>");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `  ${scrub(detail)}`}`);
}

const auth = { authorization: `Bearer ${key}` };
const json = { "content-type": "application/json" };
const refused = (status: number) => status === 401 || status === 403;
const orderId = `deployed-${crypto.randomUUID().slice(0, 8)}`;

/** The CLI, with or without the key, and with no other Runmill or Cloudflare variable. */
async function cli(args: string[], withKey: boolean) {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(RUNMILL_|CLOUDFLARE_|CF_)/.test(name)) env[name] = value;
  }
  env.RUNMILL_URL = url;
  if (withKey) env.RUNMILL_API_KEY = key;
  const child = Bun.spawn(["node", BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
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

let runId = "";
async function readRun(): Promise<RunView> {
  const res = await fetch(`${url}/api/runs/${runId}`, { headers: auth });
  return ((await res.json()) as { run: RunView }).run;
}
async function waitForRun(done: (run: RunView) => boolean, timeoutMs = 60_000): Promise<RunView> {
  const deadline = Date.now() + timeoutMs;
  let run = await readRun();
  while (!done(run) && Date.now() < deadline) {
    await Bun.sleep(500);
    run = await readRun();
  }
  return run;
}

/** What the run's stream answers: its first message, or that it refused. */
function stream(headers: Record<string, string> | undefined, query = ""): Promise<string> {
  return new Promise((done) => {
    const target = `${url.replace(/^http/, "ws")}/api/runs/${runId}/stream${query}`;
    const ws = headers === undefined ? new WebSocket(target) : new WebSocket(target, { headers });
    const timer = setTimeout(() => {
      ws.close();
      done("no message in 15 seconds");
    }, 15_000);
    const end = (answer: string) => {
      clearTimeout(timer);
      done(answer);
    };
    ws.onmessage = (e) => {
      const message = JSON.parse(String(e.data)) as { type?: string; run?: { status?: string } };
      ws.close();
      end(`${message.type} ${message.run?.status}`);
    };
    ws.onerror = () => end("refused");
    ws.onclose = () => end("refused");
  });
}

// Locked without the key.
check("environment without a key is refused", refused((await fetch(`${url}/api/environment`)).status));
check("runs without a key are refused", refused((await fetch(`${url}/api/runs`)).status));
check(
  "runs with a wrong key are refused",
  refused((await fetch(`${url}/api/runs`, { headers: { authorization: "Bearer not-the-key" } })).status)
);
check(
  "a trigger without a key is refused",
  refused(
    (
      await fetch(`${url}/api/tasks/approve-order/trigger`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ payload: { orderId } }),
      })
    ).status
  )
);
{
  const res = await fetch(`${url}/api/environment`, { headers: auth });
  check("environment with the key", res.status === 200, `status ${res.status}`);
  const page = await fetch(url);
  check(
    "the dashboard at the mount path",
    page.status === 200 && (await page.text()).includes(`<meta name="runmill-base" content="${mount}/">`),
    `status ${page.status}`
  );
  const keyless = await cli(["runs"], false);
  check("the CLI without a key fails and says why", keyless.code !== 0, keyless.stderr.trim().split("\n")[0]);
}

// One run, start to finish.
{
  const trigger = await cli(["trigger", "approve-order", "--payload", JSON.stringify({ orderId })], true);
  runId = /^run (run_\w+)/m.exec(trigger.stdout)?.[1] ?? "";
  check("the CLI triggers approve-order", trigger.code === 0 && runId !== "", trigger.stderr.slice(0, 300));
}
if (runId !== "") {
  const parked = await waitForRun(
    (r) => r.status === "waiting" && r.steps.some((s) => s.kind === "token" && s.status !== "completed")
  );
  const stock = parked.steps.find((s) => s.id === "reserve-stock");
  check(
    "the step retried, the sleep woke, and the run parked on its token",
    parked.status === "waiting" &&
      stock?.status === "completed" &&
      stock.attempts === 2 &&
      parked.steps.find((s) => s.kind === "sleep")?.status === "completed" &&
      parked.steps.find((s) => s.kind === "token")?.tokenId === `approve-${orderId}`,
    JSON.stringify(parked.steps.map((s) => [s.id, s.status, s.attempts]))
  );

  const live = await stream(auth);
  check("the live-update WebSocket with the key in a header", live === "snapshot waiting", live);
  check("the WebSocket without a key is refused", (await stream(undefined)) === "refused");
  check(
    "the WebSocket with the key in the query string is refused",
    (await stream(undefined, `?token=${encodeURIComponent(key)}`)) === "refused"
  );

  const complete = (headers: Record<string, string>) =>
    fetch(`${url}/api/waitpoints/approve-${orderId}/complete`, {
      method: "POST",
      headers: { ...json, ...headers },
      body: JSON.stringify({ approved: true }),
    });
  check("completing the token without a key is refused", refused((await complete({})).status));
  const completed = await complete(auth);
  check("completing the token with the key", completed.status === 200, `status ${completed.status}`);

  const ended = await waitForRun((r) => r.status === "completed" || r.status === "failed");
  const output: unknown = ended.output === undefined ? undefined : JSON.parse(ended.output).json;
  check(
    "the run completed with the right output",
    ended.status === "completed" && JSON.stringify(output) === JSON.stringify({ orderId, attempts: 2, approved: true }),
    `${ended.status} ${JSON.stringify(output)}`
  );

  const runs = await cli(["runs", "--task", "approve-order"], true);
  check("runmill runs lists it", runs.code === 0 && /approve-order\s+completed/.test(runs.stdout), runs.stderr);
  const trace = await cli(["trace", runId], true);
  check(
    "runmill trace shows both attempts and the wait",
    trace.code === 0 &&
      /step reserve-stock\s+\S+\s+failed/.test(trace.stdout) &&
      /step reserve-stock\s+\S+\s+completed/.test(trace.stdout) &&
      trace.stdout.includes(`wait $token:approve-${orderId}`),
    trace.stderr
  );
}

console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
