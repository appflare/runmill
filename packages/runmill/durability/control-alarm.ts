/**
 * Control experiment. Two questions, both of which have to be answered before
 * any campaign A result can be read as an engine finding.
 *
 * 1. Does `killGroup` actually kill `workerd`? `wrangler dev` is a Node
 *    process that spawns `workerd` as a child; killing only Node leaves the
 *    runtime alive, still serving and still holding the SQLite files. A
 *    campaign that kills that way is not testing durability at all, and it
 *    passes every time. This asserts the runtime is gone.
 *
 * 2. Does a persisted Durable Object alarm fire after the process is killed
 *    and restarted, with nothing touching the object? If local `wrangler dev`
 *    silently drops overdue alarms, then every "the engine never rescheduled
 *    this" observation in campaign A is an artifact of the harness and must be
 *    reported as such rather than as an engine bug.
 *
 * It uses a plain Durable Object with no Runmill in it, so the answer is about
 * the platform and not about the engine.
 *
 *   bun packages/runmill/durability/control-alarm.ts
 */
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { SCRATCH, WRANGLER } from "./lib/paths";
import { killGroup, probe, startDev } from "./lib/proc";

const DIR = `${SCRATCH}/alarm-control`;
const PORT = 8871;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const WORKER = `import { DurableObject } from "cloudflare:workers";

export class Ticker extends DurableObject {
  table() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log (at INTEGER, what TEXT)");
  }
  async arm(delayMs) {
    this.table();
    const now = Date.now();
    this.ctx.storage.sql.exec("INSERT INTO log VALUES (?, ?)", now, "armed for " + (now + delayMs));
    await this.ctx.storage.setAlarm(now + delayMs);
  }
  async alarm() {
    this.table();
    this.ctx.storage.sql.exec("INSERT INTO log VALUES (?, ?)", Date.now(), "alarm-fired");
  }
  async read() {
    this.table();
    return this.ctx.storage.sql.exec("SELECT * FROM log ORDER BY at").toArray();
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // The health route must not touch the object: the experiment depends on
    // the object staying untouched across the restart.
    if (url.pathname === "/dur/health") return Response.json({ ok: true, bootId: globalThis.__boot ??= crypto.randomUUID() });
    const stub = env.TICKER.get(env.TICKER.idFromName("t1"));
    if (url.pathname === "/arm") { await stub.arm(Number(url.searchParams.get("ms"))); return Response.json({ armed: true }); }
    if (url.pathname === "/read") return Response.json({ log: await stub.read() });
    return new Response("no", { status: 404 });
  },
};
`;

const CONFIG = JSON.stringify(
  {
    name: "alarm-control",
    main: "worker.js",
    compatibility_date: "2025-08-01",
    durable_objects: { bindings: [{ name: "TICKER", class_name: "Ticker" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Ticker"] }],
  },
  null,
  2
);

function workerdProcesses(): string[] {
  try {
    const out = execSync("ps -eo pid,cmd", { encoding: "utf8" });
    return out
      .split("\n")
      .filter((l) => l.includes("workerd") && !l.includes("grep"))
      .map((l) => l.trim());
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(`${DIR}/state`, { recursive: true });
  writeFileSync(`${DIR}/worker.js`, WORKER);
  writeFileSync(`${DIR}/wrangler.json`, CONFIG);

  const before = workerdProcesses().length;
  console.log(`workerd processes before start: ${before}`);

  let server = await startDev({
    cwd: DIR,
    wrangler: WRANGLER,
    port: PORT,
    inspectorPort: PORT + 1000,
    persistTo: `${DIR}/state`,
    logPath: `${DIR}/w1.log`,
  });
  console.log(`started pid=${server.pid} boot=${server.bootId}`);
  const during = workerdProcesses();
  console.log(`workerd processes while running: ${during.length - before}`);

  const armMs = 25_000;
  const armed = await fetch(`http://127.0.0.1:${PORT}/arm?ms=${armMs}`).then((r) => r.json());
  const armedAt = Date.now();
  console.log(`armed: ${JSON.stringify(armed)} at ${armedAt}, due at ${armedAt + armMs}`);

  // Question 1: does the kill take the runtime with it?
  killGroup(server.pid);
  await sleep(3000);
  const after = workerdProcesses();
  const leaked = after.length - before;
  console.log(`workerd processes 3s after killGroup: ${leaked}`);
  if (leaked > 0) {
    console.log(`LEAKED: ${after.slice(0, 5).join(" | ")}`);
  }
  const stillAnswering = await probe(PORT, 1000);
  console.log(`port still answering after kill: ${stillAnswering !== undefined}`);
  const killVerdict = leaked === 0 && stillAnswering === undefined;
  console.log(`Q1 killGroup takes workerd with it: ${killVerdict ? "YES" : "NO"}`);

  // Question 2: stay dead past the alarm deadline, then restart and do not
  // touch the object for a while.
  const deadUntil = armedAt + armMs + 12_000;
  const waitMs = Math.max(0, deadUntil - Date.now());
  console.log(`staying dead ${Math.round(waitMs / 1000)}s, past the alarm deadline`);
  await sleep(waitMs);

  server = await startDev(
    {
      cwd: DIR,
      wrangler: WRANGLER,
      port: PORT,
      inspectorPort: PORT + 1000,
      persistTo: `${DIR}/state`,
      logPath: `${DIR}/w2.log`,
    },
    server.bootId
  );
  const restartedAt = Date.now();
  console.log(`restarted pid=${server.pid} boot=${server.bootId} at ${restartedAt}`);

  console.log(`waiting 20s post-restart without touching the object`);
  await sleep(20_000);

  const first = (await fetch(`http://127.0.0.1:${PORT}/read`).then((r) => r.json())) as {
    log: Array<{ at: number; what: string }>;
  };
  const firstTouchAt = Date.now();
  console.log(`first touch at ${firstTouchAt}: ${JSON.stringify(first.log)}`);

  const fired = first.log.find((e) => e.what === "alarm-fired");
  let verdict: string;
  if (!fired) {
    await sleep(8000);
    const second = (await fetch(`http://127.0.0.1:${PORT}/read`).then((r) => r.json())) as {
      log: Array<{ at: number; what: string }>;
    };
    console.log(`after a touch and 8s more: ${JSON.stringify(second.log)}`);
    verdict = second.log.some((e) => e.what === "alarm-fired")
      ? "fires only after the object is touched"
      : "never fires at all";
  } else if (fired.at < restartedAt) {
    verdict = `fired at ${fired.at}, BEFORE the restart at ${restartedAt}: the old runtime was still alive, the kill was not a kill`;
  } else {
    verdict = `fired at ${fired.at}, ${fired.at - restartedAt}ms after restart and with no request touching the object: overdue alarms are re-driven on boot`;
  }
  console.log(`Q2 overdue alarm after restart: ${verdict}`);

  killGroup(server.pid);
  await sleep(2000);
  console.log(`workerd left behind at exit: ${workerdProcesses().length - before}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
