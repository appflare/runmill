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
 * `%APPDATA%\runmill` on Windows), mode 0600, keyed by mount URL.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/** Every stored CLI session, by mount URL. A file that can't be read is empty. */
export function readCredentials(path = credentialsPath()) {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCredentials(all, path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created; an older file keeps its own.
  chmodSync(path, 0o600);
}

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

/** The stored CLI session for a mount, unless it has expired. */
export function storedSession(mount, now = Date.now(), path = credentialsPath()) {
  const entry = readCredentials(path)[normalizeMount(mount)];
  if (entry === undefined || typeof entry.token !== "string") return undefined;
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
