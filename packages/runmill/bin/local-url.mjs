/**
 * The local URL a project's own dev server serves Runmill at, read from the
 * project's files, for when no URL is configured.
 *
 * `cf dev` picks its dev server by what package.json lists: the Cloudflare
 * Vite plugin runs Vite (port 5173), and otherwise Wrangler runs it (port
 * 8787), as `wrangler dev` does. This module applies the same rule, with
 * `server.port` from vite.config and `dev.port` from a Wrangler config in
 * place of the defaults, and says which file decided, so a wrong guess can
 * be seen in the error that follows it.
 *
 * The host stays `localhost`: Vite listens on `[::1]` only, so `127.0.0.1`
 * would be refused.
 *
 * Each source of a URL is one function returning `{ url, reason }` or
 * undefined; another dev server is another such function.
 */
import { existsSync, readFileSync } from "node:fs";

export const MOUNT = "/admin/runmill";
const VITE_PORT = 5173;
const WRANGLER_PORT = 8787;

const VITE_CONFIGS = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];
const WRANGLER_CONFIGS = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Source text without `//` line comments and block comments, for a pattern to read. */
export function withoutJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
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

/** Wrangler config files in the working directory. */
export function wranglerFiles() {
  return WRANGLER_CONFIGS.filter((f) => existsSync(f));
}

/** `server.port` from a Vite config, read with a pattern rather than by running it. */
function vitePort() {
  for (const file of VITE_CONFIGS) {
    const text = readText(file);
    const m = text && /\bserver\s*:\s*\{[^{}]*?\bport\s*:\s*(\d{2,5})\b/.exec(withoutJsComments(text));
    if (m) return { port: Number(m[1]), file: `${file} (server.port)` };
  }
  return undefined;
}

/** `dev.port` from a Wrangler config. */
function wranglerPort() {
  for (const file of wranglerFiles()) {
    const text = readText(file);
    if (text === undefined) continue;
    const m = file.endsWith(".toml")
      ? /^\[dev\][^[]*?^\s*port\s*=\s*(\d{2,5})\b/m.exec(text.replace(/#.*$/gm, ""))
      : /"dev"\s*:\s*\{[^{}]*?"port"\s*:\s*(\d{2,5})\b/.exec(withoutJsComments(text));
    if (m) return { port: Number(m[1]), file: `${file} (dev.port)` };
  }
  return undefined;
}

/** The dev server the project's files imply: Vite with the Cloudflare plugin, else Wrangler. */
export function projectDevServer() {
  if (usesVitePlugin()) {
    const set = vitePort();
    return {
      url: `http://localhost:${set?.port ?? VITE_PORT}${MOUNT}`,
      reason: set
        ? `the port in ${set.file}`
        : `package.json lists @cloudflare/vite-plugin, so cf dev runs Vite on ${VITE_PORT}`,
    };
  }
  const set = wranglerPort();
  return {
    url: `http://localhost:${set?.port ?? WRANGLER_PORT}${MOUNT}`,
    reason: set
      ? `the port in ${set.file}`
      : `package.json lists no @cloudflare/vite-plugin, so wrangler dev and cf dev serve on ${WRANGLER_PORT}`,
  };
}

/** The port {@link projectDevServer} names, for the URLs `init` prints. */
export function localPort() {
  return Number(new URL(projectDevServer().url).port);
}
