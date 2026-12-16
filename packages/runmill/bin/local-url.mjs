/**
 * Finding the project's own dev server when no URL is configured.
 *
 * Two dev servers host a Runmill Worker locally: `cf dev` or Vite with the
 * Cloudflare Vite plugin (port 5173), and `wrangler dev`, which `cf dev` also
 * runs for a project without the Vite plugin (port 8787). The CLI asks each
 * candidate once, in the order the project's files suggest, and takes the
 * first that answers as Runmill. Every candidate is asked at once, so a
 * missing server costs at most one short timeout.
 *
 * Hosts stay `localhost`: Vite listens on `[::1]` only, so `127.0.0.1`
 * would be refused.
 */
import { existsSync, readFileSync } from "node:fs";

export const MOUNT = "/admin/runmill";
const VITE_PORT = 5173;
const WRANGLER_PORT = 8787;
const PROBE_TIMEOUT_MS = 2_000;

const VITE_CONFIGS = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];
const WRANGLER_CONFIGS = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Whether the project in the working directory lists the Cloudflare Vite plugin. */
export function usesVitePlugin() {
  const text = readText("package.json");
  if (text === undefined) return false;
  try {
    const pkg = JSON.parse(text);
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).includes("@cloudflare/vite-plugin");
  } catch {
    return false;
  }
}

/** `server.port` from a Vite config, read with a pattern rather than by running it. */
function vitePort() {
  for (const file of VITE_CONFIGS) {
    const text = readText(file);
    const m = text && /\bserver\s*:\s*\{[^{}]*?\bport\s*:\s*(\d{2,5})\b/.exec(text);
    if (m) return Number(m[1]);
  }
  return VITE_PORT;
}

/** `dev.port` from a Wrangler config. */
function wranglerPort() {
  for (const file of WRANGLER_CONFIGS) {
    const text = readText(file);
    if (text === undefined) continue;
    const m = file.endsWith(".toml")
      ? /^\[dev\][^[]*?^\s*port\s*=\s*(\d{2,5})\b/m.exec(text)
      : /"dev"\s*:\s*\{[^{}]*?"port"\s*:\s*(\d{2,5})\b/.exec(text);
    return m ? Number(m[1]) : WRANGLER_PORT;
  }
  return WRANGLER_PORT;
}

/**
 * The local URLs to try, the one the project most likely serves first: the
 * Vite port when the Cloudflare Vite plugin is a dependency, Wrangler's
 * otherwise.
 */
export function localCandidates() {
  const ports = usesVitePlugin() ? [vitePort(), wranglerPort()] : [wranglerPort(), vitePort()];
  return [...new Set(ports)].map((port) => `http://localhost:${port}${MOUNT}`);
}

/** The port `localCandidates()` tries first, for the URLs `init` prints. */
export function localPort() {
  return Number(new URL(localCandidates()[0]).port);
}

/**
 * Whether a response to `GET <mount>/api/environment` came from Runmill's
 * handler. That route answers JSON on every path through the handler: the
 * environment (with its storage format) to an admin, and otherwise one of
 * the handler's own errors. A dev server hosting something else answers HTML
 * or a 404 there.
 */
export function isRunmillAnswer(status, body) {
  if (typeof body !== "object" || body === null) return false;
  if (status === 200) return typeof body.name === "string" && typeof body.storageFormat === "number";
  const error = typeof body.error === "string" ? body.error : "";
  if (status === 401) return error === "unauthorized";
  if (status === 403) return error.startsWith("RUNMILL_API_KEY is not set");
  if (status === 500) return error.startsWith("missing DO binding");
  return false;
}

async function probe(url, key) {
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  try {
    const res = await fetch(`${url}/api/environment`, {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => undefined);
    return isRunmillAnswer(res.status, body);
  } catch {
    return false;
  }
}

/**
 * The first candidate, in order, that answers as Runmill, or undefined. All
 * are asked at once; a later one that answers first still waits for the ones
 * before it to settle.
 */
export async function findLocalServer(candidates, key) {
  const answers = candidates.map((url) => probe(url, key));
  for (let i = 0; i < candidates.length; i++) {
    if (await answers[i]) return candidates[i];
  }
  return undefined;
}

/** Wrangler config files in the working directory. */
export function wranglerFiles() {
  return WRANGLER_CONFIGS.filter((f) => existsSync(f));
}
