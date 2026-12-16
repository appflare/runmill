/**
 * The local URL a project's own dev server serves Runmill at, read from the
 * project's files, for when no URL is configured.
 *
 * A project with an `alchemy.run.ts` is run by `alchemy dev`, which records
 * each Worker's local URL in its state, `.alchemy/state/<stack>/<stage>/<id>.json`
 * (`attr.url`): the URL is that of the Worker whose state binds the Runmill
 * class, the most recently written when there are several (one per stage).
 * Before `alchemy dev` has run there is no state, and the URL is Alchemy's
 * default port, 1337.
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
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const MOUNT = "/admin/runmill";
const VITE_PORT = 5173;
const WRANGLER_PORT = 8787;
const ALCHEMY_PORT = 1337;

const VITE_CONFIGS = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];
const WRANGLER_CONFIGS = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];
const ALCHEMY_STACKS = ["alchemy.run.ts", "alchemy.run.mts", "alchemy.run.js", "alchemy.run.mjs"];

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

/** The Alchemy stack file in the working directory, if there is one. */
export function alchemyStack() {
  return ALCHEMY_STACKS.find((f) => existsSync(f));
}

/** Files directly inside `dir`, or none when it cannot be read. */
function entries(dir) {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Whether a state row is a Worker `alchemy dev` runs that binds the Runmill class. */
function hostsRunmill(row) {
  if (row?.resourceType !== "Cloudflare.Worker" || row.providerMode !== "local") return false;
  if (typeof row.attr?.url !== "string") return false;
  return (row.bindings ?? []).some((b) =>
    (b?.data?.bindings ?? []).some((d) => d?.type === "durable_object_namespace" && d.className === "Runmill" && !d.scriptName)
  );
}

/** The URL `alchemy dev` last recorded for the Worker that hosts Runmill, and the file it is in. */
function alchemyState() {
  let found;
  for (const stack of entries(join(".alchemy", "state"))) {
    for (const stage of entries(stack)) {
      for (const file of entries(stage)) {
        if (!file.endsWith(".json")) continue;
        let row;
        try {
          row = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          continue;
        }
        if (!hostsRunmill(row)) continue;
        const written = statSync(file).mtimeMs;
        if (found === undefined || written > found.written) found = { url: row.attr.url, file, written };
      }
    }
  }
  return found;
}

/** The dev server `alchemy dev` runs for a project with an `alchemy.run.ts`. */
function alchemyDevServer(stack) {
  const state = alchemyState();
  if (state !== undefined) {
    return {
      url: `${state.url.replace(/\/+$/, "")}${MOUNT}`,
      reason: `the URL alchemy dev recorded in ${state.file}`,
      command: "alchemy dev",
    };
  }
  return {
    url: `http://localhost:${ALCHEMY_PORT}${MOUNT}`,
    reason: `${stack} is here, so alchemy dev serves on ${ALCHEMY_PORT} (no .alchemy state records a Worker that binds the Runmill class yet)`,
    command: "alchemy dev",
  };
}

/**
 * The dev server the project's files imply: `alchemy dev` with an
 * `alchemy.run.ts`, else Vite with the Cloudflare plugin, else Wrangler.
 * `command` is what starts it.
 */
export function projectDevServer() {
  const stack = alchemyStack();
  if (stack !== undefined) return alchemyDevServer(stack);
  if (usesVitePlugin()) {
    const set = vitePort();
    return {
      url: `http://localhost:${set?.port ?? VITE_PORT}${MOUNT}`,
      reason: set
        ? `the port in ${set.file}`
        : `package.json lists @cloudflare/vite-plugin, so cf dev runs Vite on ${VITE_PORT}`,
      command: "cf dev",
    };
  }
  const set = wranglerPort();
  return {
    url: `http://localhost:${set?.port ?? WRANGLER_PORT}${MOUNT}`,
    reason: set
      ? `the port in ${set.file}`
      : `package.json lists no @cloudflare/vite-plugin, so wrangler dev and cf dev serve on ${WRANGLER_PORT}`,
    command: "cf dev or wrangler dev",
  };
}

/** The port {@link projectDevServer} names, for the URLs `init` prints. */
export function localPort() {
  return Number(new URL(projectDevServer().url).port);
}
