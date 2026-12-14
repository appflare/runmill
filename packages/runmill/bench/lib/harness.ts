/**
 * Shared setup for every bench driver: where the Worker is, how to
 * authenticate, where artifacts land, and how progress is printed.
 *
 * The API key is read from a file outside the repository and is never printed,
 * never written into an artifact, and never placed in a URL. Artifacts go to
 * /tmp for the same reason the durability harness put state there: a
 * benchmark's output is not source, and a driver that writes into the tree it
 * is measuring eventually commits something it should not.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchApi } from "./api";

/**
 * The checkout these drivers belong to, found from this file's own location
 * rather than a fixed path, so a run from any clone or worktree measures and
 * records that tree.
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const KEY_PATH = process.env.RUNMILL_BENCH_KEY_FILE ?? "/tmp/runmill-bench-key.txt";
export const ARTIFACTS = process.env.RUNMILL_BENCH_OUT ?? "/tmp/runmill-bench";

/** The commit the drivers were run from, so an artifact names the code it measured. */
function commitOf(root: string): string {
  try {
    const head = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }).trim();
    return dirty.length > 0 ? `${head}+dirty` : head;
  } catch {
    return "unknown";
  }
}

/**
 * The origin as it may be printed: a workers.dev host keeps the Worker's name
 * and hides the account's subdomain, which identifies the account.
 */
export function maskOrigin(origin: string): string {
  return origin.replace(/^(https?:\/\/[^./]+)\.[^./]+\.workers\.dev/, "$1.<subdomain>.workers.dev");
}

export interface Harness {
  api: BenchApi;
  origin: string;
  /** `origin` with the workers.dev subdomain hidden; the form to log. */
  originLabel: string;
  out: string;
  log: (msg: string) => void;
  save: (name: string, value: unknown) => void;
}

export function harness(scenario: string): Harness {
  const origin = process.env.RUNMILL_BENCH_URL?.replace(/\/+$/, "");
  if (origin === undefined || origin.length === 0) {
    throw new Error("set RUNMILL_BENCH_URL to the deployed bench Worker's origin, such as https://runmill-bench.<subdomain>.workers.dev");
  }
  const originLabel = maskOrigin(origin);
  const keyPath = KEY_PATH;
  let apiKey: string;
  try {
    apiKey = readFileSync(keyPath, "utf8").trim();
  } catch {
    throw new Error(
      `no API key at ${keyPath}. Generate one and set it with \`wrangler secret put RUNMILL_API_KEY\`.`
    );
  }
  if (apiKey.length === 0) throw new Error(`API key file ${keyPath} is empty`);

  const out = `${ARTIFACTS}/${scenario}`;
  mkdirSync(out, { recursive: true });
  const logPath = `${out}/driver.log`;
  writeFileSync(
    logPath,
    `# ${scenario} ${new Date().toISOString()} ${originLabel} ${REPO_ROOT} at ${commitOf(REPO_ROOT)}\n`
  );

  const log = (msg: string): void => {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${msg}`;
    console.log(line);
    appendFileSync(logPath, `${line}\n`);
  };

  const save = (name: string, value: unknown): void => {
    writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2));
  };

  return { api: new BenchApi(origin, apiKey), origin, originLabel, out, log, save };
}

/** Every error the client classified, sorted by how often it happened. */
export function errorTally(api: BenchApi): Array<{ kind: string; count: number }> {
  return [...api.errors.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count);
}
