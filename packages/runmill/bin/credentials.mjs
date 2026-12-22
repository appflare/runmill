/**
 * Which credential the CLI sends, and where it keeps its CLI sessions.
 *
 * A key the CLI did not get from `--key` goes only to the URL it was
 * configured beside, so a look-alike `--url` in a pasted command can't
 * collect it:
 *
 * - `RUNMILL_API_KEY` in the process environment goes to the environment's
 *   `RUNMILL_URL`, or to a URL on this machine;
 * - `RUNMILL_API_KEY` in a dev server's variable files goes to those files'
 *   `RUNMILL_URL`, the dev server the project implies, or a URL on this
 *   machine.
 *
 * Precedence: `--key`, the environment's key, a CLI session stored for the
 * mount by `runmill login`, the dev files' key. URLs are compared as origin
 * and path: the scheme and host in lower case, no default port, no trailing
 * slash.
 *
 * CLI sessions are kept in `credentials.json` under the user's config
 * directory (`$XDG_CONFIG_HOME/runmill`, else `~/.config/runmill`, or
 * `%APPDATA%\runmill` on Windows), keyed by mount URL. The directory is mode
 * 0700 and the file 0600; on Windows, where modes mean little, the file
 * relies on the ACLs of the user's `%APPDATA%`. A write goes to a new file
 * created exclusively at 0600 and is renamed over the old one, so a crash
 * mid-write or a concurrent login can't leave a truncated file. The new file
 * is flushed to disk before the rename, and the directory after it, so a
 * power loss can't leave an empty file in place of the old one either.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { isLoopbackUrl } from "./local-url.mjs";

/** A mount URL as origin and path, or undefined when it is not a URL. */
export function normalizeMount(value) {
  try {
    const url = new URL(String(value));
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

const sameMount = (a, b) => a !== undefined && b !== undefined && normalizeMount(a) === normalizeMount(b);

/** Where CLI sessions are stored. */
export function credentialsPath(env = process.env, platform = process.platform) {
  if (platform === "win32" && env.APPDATA) return join(env.APPDATA, "runmill", "credentials.json");
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "runmill", "credentials.json");
}

/**
 * Every stored CLI session, by mount URL; `{}` when there is no file. A file
 * that is not a JSON object throws, rather than read as empty and have the
 * next write drop every other mount's session.
 */
export function readCredentials(path = credentialsPath()) {
  if (!existsSync(path)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err.message}); fix it, or delete it and run runmill login again`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object; fix it, or delete it and run runmill login again`);
  }
  return parsed;
}

function writeCredentials(all, path, platform = process.platform) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `mode` applies only to a directory mkdir creates; an older one keeps its own.
  if (platform !== "win32") chmodSync(dir, 0o700);
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(all, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  syncDirectory(dir, platform);
}

/** Flush a rename in `dir` to disk. Windows can't open a directory for this, and NTFS journals the rename. */
function syncDirectory(dir, platform) {
  if (platform === "win32") return;
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some file systems refuse to sync a directory; the file itself is on disk.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Credentials files already reported unreadable, so a command says so once. */
const reported = new Set();

/** Store the CLI session for a mount, replacing any it had. */
export function storeSession(mount, entry, path = credentialsPath()) {
  const all = readCredentials(path);
  all[normalizeMount(mount)] = entry;
  writeCredentials(all, path);
}

/** Forget the CLI session for a mount. */
export function forgetSession(mount, path = credentialsPath()) {
  const all = readCredentials(path);
  const key = normalizeMount(mount);
  if (!(key in all)) return false;
  delete all[key];
  writeCredentials(all, path);
  return true;
}

/**
 * The stored CLI session for a mount, unless it has expired. A credentials
 * file that can't be read is reported, once per command, and treated as
 * holding none, so a command with a key still runs; writing to it stays an
 * error. An entry that isn't an object with a token is treated as missing.
 */
export function storedSession(mount, now = Date.now(), path = credentialsPath()) {
  let all;
  try {
    all = readCredentials(path);
  } catch (err) {
    if (!reported.has(path)) {
      reported.add(path);
      console.error(`runmill: ignoring the stored CLI sessions: ${err.message}`);
    }
    return undefined;
  }
  const entry = all[normalizeMount(mount)];
  // `null`, or anything else that isn't an entry, holds no session.
  if (entry === null || typeof entry !== "object" || typeof entry.token !== "string") return undefined;
  if (typeof entry.expiresAt === "number" && entry.expiresAt <= now) return undefined;
  return entry;
}

/**
 * The credential to send to `url`, and where it came from:
 * `{ key, source }`, `{}` for none, or `{ refused }` with what to do when a
 * key is configured but not for this URL.
 *
 * `env` is the process environment's `{ key, url }`, `dotenv` the dev files'
 * `{ key, url, file }`, `devServer` the URL the project implies, and `stored`
 * the CLI session stored for `url`.
 */
export function chooseCredential({ url, flagKey, env = {}, dotenv = {}, devServer, stored }) {
  if (flagKey !== undefined && flagKey !== true) return { key: String(flagKey), source: "--key" };
  const local = isLoopbackUrl(url);
  if (env.key !== undefined && (local || sameMount(env.url, url))) {
    return { key: env.key, source: "RUNMILL_API_KEY in the environment" };
  }
  if (stored !== undefined) return { key: stored.token, source: "the CLI session from runmill login", session: true };
  const devFile = dotenv.file ?? "the dev server's variable files";
  if (dotenv.key !== undefined && (local || sameMount(dotenv.url, url) || sameMount(devServer, url))) {
    return { key: dotenv.key, source: `RUNMILL_API_KEY in ${devFile}` };
  }
  const unbound =
    env.key !== undefined
      ? `RUNMILL_API_KEY in the environment is for ${env.url ? normalizeMount(env.url) ?? env.url : "the URL in RUNMILL_URL, which is not set"}`
      : dotenv.key !== undefined
        ? `RUNMILL_API_KEY in ${devFile} is for ${dotenv.url ? normalizeMount(dotenv.url) ?? dotenv.url : "the local dev server"}`
        : undefined;
  if (unbound === undefined) return {};
  return {
    refused:
      `${unbound}, not ${normalizeMount(url) ?? url}, so it is not sent there.\n` +
      `Pass the key with --key, set RUNMILL_URL to this URL, or sign in once with\n` +
      `  runmill login --url ${normalizeMount(url) ?? url} --key <key>`,
  };
}
