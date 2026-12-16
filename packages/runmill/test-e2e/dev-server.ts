/**
 * Start a local dev server, wait until Runmill answers through it, and stop
 * it with everything it started.
 *
 * Stopping takes the whole process tree, not the child alone: `cf dev`
 * starts Vite in a session of its own, and Vite and Wrangler each start
 * workerd. A server is stopped when the test asks, and also when the test
 * process exits or is interrupted, so a failed run leaves no workerd behind.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";

export interface DevServer {
  /** The URL it answered at: `readyUrl`, or what it printed. */
  readonly readyUrl: string;
  /** The last lines the server printed, for a failure message. */
  log(): string;
  stop(): Promise<void>;
}

export interface DevServerOptions {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * `<mount>/api/environment`, polled until Runmill's handler answers it. A
   * function reads it from what the server has printed so far, for a server
   * that picks its own port; `undefined` means not yet.
   */
  readyUrl: string | ((output: string) => string | undefined);
  timeoutMs?: number;
}

/** The pid and every descendant of it, deepest first. */
function processTree(root: number): number[] {
  let table: string;
  try {
    table = execFileSync("ps", ["-e", "-o", "pid=,ppid="], { encoding: "utf8" });
  } catch {
    return [root];
  }
  const children = new Map<number, number[]>();
  for (const line of table.trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number) as [number, number];
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const out: number[] = [];
  const walk = (pid: number) => {
    for (const child of children.get(pid) ?? []) walk(child);
    out.push(pid);
  };
  walk(root);
  return out;
}

function signal(pids: number[], sig: NodeJS.Signals): number[] {
  const alive: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
      alive.push(pid);
    } catch {
      // Already gone.
    }
  }
  return alive;
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const running = new Set<() => void>();
const stopAllNow = () => {
  for (const stop of running) stop();
};
process.once("exit", stopAllNow);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    stopAllNow();
    process.exit(130);
  });
}

export async function startDevServer(opts: DevServerOptions): Promise<DevServer> {
  const [command, ...args] = opts.argv as [string, ...string[]];
  const child: ChildProcess = spawn(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const keep = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-20_000);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  let exited: string | undefined;
  child.once("exit", (code, sig) => {
    exited = `exited with ${sig ?? code}`;
  });
  child.once("error", (err) => {
    exited = `could not start: ${err.message}`;
  });

  const pid = child.pid!;
  // Synchronous, for the exit hook: signal the tree and leave it.
  const stopNow = () => signal(processTree(pid), "SIGKILL");
  running.add(stopNow);

  const stop = async () => {
    running.delete(stopNow);
    // The tree is read before the first signal, while every parent link
    // still holds.
    const tree = processTree(pid);
    signal(tree, "SIGTERM");
    const deadline = Date.now() + 10_000;
    while (tree.some(isAlive) && Date.now() < deadline) await Bun.sleep(100);
    signal(tree.filter(isAlive), "SIGKILL");
  };
  const log = () => output.split("\n").slice(-40).join("\n");

  const deadline = Date.now() + (opts.timeoutMs ?? 150_000);
  while (true) {
    if (exited !== undefined) {
      await stop();
      throw new Error(`${opts.argv.join(" ")} ${exited} before it served Runmill:\n${log()}`);
    }
    const readyUrl = typeof opts.readyUrl === "string" ? opts.readyUrl : opts.readyUrl(output);
    try {
      if (readyUrl !== undefined) {
        const res = await fetch(readyUrl, { signal: AbortSignal.timeout(5_000) });
        // Runmill's handler answers with the environment's name: a 200, or a
        // 401 or 403 carrying a JSON error. Anything else is not Runmill yet.
        const body = (await res.json().catch(() => undefined)) as { name?: unknown; error?: unknown } | undefined;
        if (body && (typeof body.name === "string" || typeof body.error === "string")) return { readyUrl, log, stop };
      }
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`${opts.argv.join(" ")} did not serve Runmill at ${readyUrl ?? "a URL it printed"}:\n${log()}`);
    }
    await Bun.sleep(500);
  }
}
