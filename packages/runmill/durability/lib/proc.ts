/**
 * Starting and ungracefully killing a `wrangler dev` process.
 *
 * The one thing worth reading carefully here is the kill. `wrangler dev` is a
 * Node process that spawns `workerd` as a child, and killing only the Node
 * process leaves `workerd` running, still holding the port and still holding
 * the SQLite files. A campaign that kills that way is not testing durability,
 * it is testing whether an orphaned runtime keeps working, and it will report
 * a clean pass every time.
 *
 * So every process is started in its own process group (`detached`), and the
 * kill signals the whole group. The group is also the only thing killed:
 * nothing here searches for processes by name, so a stray `wrangler` belonging
 * to someone else is never touched.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync } from "node:fs";

export interface DevServer {
  /** Process group leader. The kill signals `-pid`. */
  pid: number;
  port: number;
  logPath: string;
  /** Boot id the first successful health probe reported. */
  bootId: string;
  child: ChildProcess;
  startedAt: number;
}

export interface StartOptions {
  /** Directory holding wrangler.jsonc, and the cwd of the spawned process. */
  cwd: string;
  /** Wrangler binary. The old worktree has its own. */
  wrangler: string;
  port: number;
  inspectorPort: number;
  /** `--persist-to`. Always under the scratch directory (see `paths.ts`), never inside the repo. */
  persistTo: string;
  /** `--config`, when the entry point is not the default wrangler.jsonc. */
  config?: string;
  logPath: string;
  /** Seconds to wait for the health probe before giving up. */
  bootTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One health probe. Resolves the boot id, or undefined when nothing answers. */
export async function probe(port: number, timeoutMs = 1500): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/dur/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { bootId?: string };
    return body.bootId;
  } catch {
    return undefined;
  }
}

/**
 * Start `wrangler dev` and wait until it answers the health probe.
 *
 * `notBootId` guards the restart case: after a kill the port may still be
 * answered for a moment by a socket the dying process has not released, and
 * accepting that answer would time a restart as instant and then run the
 * invariant sweep against a process that is about to vanish. Passing the old
 * boot id makes the wait insist on a genuinely new isolate.
 */
export async function startDev(
  opts: StartOptions,
  notBootId?: string
): Promise<DevServer> {
  const fd = openSync(opts.logPath, "a");
  const args = ["dev", "--port", String(opts.port), "--inspector-port", String(opts.inspectorPort), "--persist-to", opts.persistTo];
  if (opts.config) args.push("--config", opts.config);
  const child = spawn(opts.wrangler, args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
  closeSync(fd);
  const pid = child.pid;
  if (pid === undefined) throw new Error("wrangler dev did not start: no pid");
  child.unref();

  const startedAt = Date.now();
  const deadline = startedAt + (opts.bootTimeoutMs ?? 90_000);
  let bootId: string | undefined;
  while (Date.now() < deadline) {
    const seen = await probe(opts.port);
    if (seen !== undefined && seen !== notBootId) {
      bootId = seen;
      break;
    }
    await sleep(250);
  }
  if (bootId === undefined) {
    killGroup(pid);
    throw new Error(
      `wrangler dev on port ${opts.port} never became healthy; see ${opts.logPath}`
    );
  }
  return { pid, port: opts.port, logPath: opts.logPath, bootId, child, startedAt };
}

/** SIGKILL the whole process group. Never throws on an already-dead group. */
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone, or never had a group. Fall through to the direct kill.
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Kill a server and wait until nothing answers its port. Returns how long the
 * port took to go quiet, which is worth recording: a long tail here means the
 * runtime outlived the signal and the next start would race it.
 */
export async function killAndWait(server: DevServer, timeoutMs = 20_000): Promise<number> {
  const at = Date.now();
  killGroup(server.pid);
  const deadline = at + timeoutMs;
  while (Date.now() < deadline) {
    if ((await probe(server.port, 500)) === undefined) return Date.now() - at;
    await sleep(100);
  }
  throw new Error(`port ${server.port} still answering ${timeoutMs}ms after SIGKILL`);
}
