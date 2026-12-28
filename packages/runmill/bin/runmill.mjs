#!/usr/bin/env node
/**
 * Dependency-free CLI for Node.js 18 and newer.
 *
 *   npx runmill init       configures Wrangler, or prints the cloudflare.config.ts
 *                          lines for cf or the lines an Alchemy stack needs, and
 *                          creates a starter task
 *   npx runmill init --engine   configures an engine-only Worker; tasks live in your app
 *   npx runmill trigger    starts a task through the HTTP API
 *   npx runmill runs       lists runs through the HTTP API
 *   npx runmill trace      prints one run's span tree
 *   npx runmill cancel     stops a run through the HTTP API
 *   npx runmill replay     starts the same task and payload again
 *   npx runmill queues     lists queues, and pauses or resumes one
 *   npx runmill preflight  counts runs in flight per task before a deploy
 *   npx runmill login      opens the dashboard signed in, and signs the CLI in
 *   npx runmill logout     ends the CLI's session
 *   npx runmill whoami     says who the CLI is signed in as
 *   npx runmill keys       creates, lists, expires and revokes keys
 *   npx runmill access setup  creates the Cloudflare Access application for a mount
 *
 * The package ships TypeScript source for the library, but this file is plain
 * ESM so `npx runmill` works without a TypeScript loader.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import {
  alchemyStack,
  isLoopbackUrl,
  localPort,
  MOUNT,
  projectDevServer,
  usesVitePlugin,
  withoutJsComments,
  wranglerFiles,
} from "./local-url.mjs";
import {
  chooseCredential,
  credentialsPath,
  forgetSession,
  normalizeMount,
  storedSession,
  storeSession,
} from "./credentials.mjs";
import { checkSignInLink, openInBrowser } from "./browser.mjs";
import {
  accountsOf,
  CLOUDFLARE_ID,
  CloudflareApiError,
  cloudflareApi,
  cloudflareCredential,
  DEFAULT_API_BASE,
  findWorker,
  loginNamespace,
  proveWithCloudflare,
} from "./cloudflare-login.mjs";
import {
  accessBlock,
  accessRoles,
  APPLICATION_ID,
  cloudflaredToken,
  INSTANCE_NAME,
  joinSharedAccess,
  parseEmails,
  postAccessCli,
  setupAccess,
  setupSharedAccess,
  sharedBlock,
} from "./access.mjs";
import { formatPreflight, mergePreflightPages, unknownTasks } from "./preflight-report.mjs";
import { formatTrace } from "./trace-tree.mjs";
import { runsQuery, runsTable } from "./runs-list.mjs";
import { DESTROY_USAGE, destroyBody } from "./environments-destroy.mjs";

const args = process.argv.slice(2);
const command = args[0];

// Argument parsing

function parseFlags(rest) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      const value = next !== undefined && !next.startsWith("--") ? (i++, next) : true;
      // A run accepts multiple --tag flags, and preflight multiple --task
      // flags. Other repeated flags use the last value.
      if ((key === "tag" || key === "task") && flags[key] !== undefined) {
        flags[key] = [].concat(flags[key], value);
      } else flags[key] = value;
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

// Environment and connection settings

/**
 * The files a local dev server reads variables from, in the order the
 * Worker sees them win: `.dev.vars` (or `.dev.vars.development`, which `cf
 * dev` reads in its place in development mode) over every `.env` file, then
 * `.env.development.local`, `.env.development`, `.env.local` and `.env`.
 * Wrangler reads the `.env` files only when there is no `.dev.vars`; the
 * Cloudflare Vite plugin reads both groups and lets `.dev.vars` win.
 */
const dotenvFiles = () => [
  existsSync(".dev.vars.development") ? ".dev.vars.development" : ".dev.vars",
  ".env.development.local",
  ".env.development",
  ".env.local",
  ".env",
];

/** Each variable with the file it came from, the first file to set it winning. */
function readDotEnv() {
  const vars = {};
  for (const file of dotenvFiles()) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m) vars[m[1]] ??= { value: m[2].replace(/^["']|["']$/g, ""), file };
    }
  }
  return vars;
}

/**
 * The URL and credential to call, and where the URL came from: `--url`, then
 * RUNMILL_URL in the environment, then in a dev server's variable files,
 * then the URL the project's own dev server serves at (see local-url.mjs).
 *
 * The credential is `--key`, else a key configured for this URL, else the
 * CLI session `runmill login` stored for it (see credentials.mjs). A key the
 * environment or the dev files hold for another URL is not sent: the command
 * stops and says how to pass one.
 */
function connection(flags, opts = {}) {
  const dotenv = readDotEnv();
  const dev = projectDevServer();
  const [rawUrl, reason, command] =
    flags.url !== undefined
      ? [flags.url, "--url"]
      : process.env.RUNMILL_URL !== undefined
        ? [process.env.RUNMILL_URL, "RUNMILL_URL in the environment"]
        : dotenv.RUNMILL_URL !== undefined
          ? [dotenv.RUNMILL_URL.value, `RUNMILL_URL in ${dotenv.RUNMILL_URL.file}`]
          : [dev.url, `no URL is set, and ${dev.reason}`, dev.command];
  const url = String(rawUrl).replace(/\/+$/, "");
  if (normalizeMount(url) === undefined) fail(`${url} (${reason}) is not a URL`);
  if (flags.key === true || flags.key === "") {
    fail("--key needs a value. Prefer RUNMILL_API_KEY=<key> in the environment, which keeps the key out of shell history.");
  }
  if (opts.credential === false) return { url, reason, command: command ?? "cf dev or wrangler dev" };
  const chosen = chooseCredential({
    url,
    flagKey: flags.key,
    env: { key: process.env.RUNMILL_API_KEY || undefined, url: process.env.RUNMILL_URL },
    dotenv: {
      key: dotenv.RUNMILL_API_KEY?.value || undefined,
      url: dotenv.RUNMILL_URL?.value,
      file: dotenv.RUNMILL_API_KEY?.file,
    },
    devServer: dev.url,
    stored: storedSession(url),
  });
  if (chosen.refused !== undefined) {
    // `runmill login` may still sign in with Cloudflare: the key is not sent.
    if (opts.refusedKey === "keep") return { url, reason, refused: chosen.refused, command: command ?? "cf dev or wrangler dev" };
    fail(chosen.refused);
  }
  return {
    url,
    key: chosen.key,
    keySource: chosen.source,
    session: chosen.session === true,
    reason,
    command: command ?? "cf dev or wrangler dev",
  };
}

async function api(conn, path, init) {
  const headers = { "Content-Type": "application/json" };
  if (conn.key) headers.Authorization = `Bearer ${conn.key}`;
  let res;
  try {
    res = await fetch(`${conn.url}${path}`, { ...init, headers });
  } catch (err) {
    fail(
      `could not reach ${conn.url} (${conn.reason}).\n` +
        `Start the Worker with ${conn.command}, or set --url or RUNMILL_URL.\n  ${err.message}`
    );
  }
  // Runmill's API answers every request with a JSON object. Anything else
  // is another server on that address, such as a different dev server on
  // the port the project implied.
  const body = await res.json().catch(() => undefined);
  if (body === null || typeof body !== "object") {
    fail(
      `${conn.url} answered, but not as Runmill (${conn.reason}): ${res.status} ` +
        `${res.headers.get("content-type") ?? "with no content type"} for ${path}.\n` +
        `Check that this is the Worker's Runmill mount, or set --url or RUNMILL_URL.`
    );
  }
  if (!res.ok) {
    if (res.status === 401 && conn.session) {
      fail(
        `the CLI session for ${conn.url} has ended (signed out, expired or revoked).\n` +
          `Sign in again with runmill login --url ${conn.url} --key <key>.`
      );
    }
    fail(`${res.status} from ${conn.url}${path}: ${body.error ?? JSON.stringify(body)}`);
  }
  return body;
}

function fail(message) {
  console.error(`runmill: ${message}`);
  process.exit(1);
}

// Project setup

/** Remove comments and trailing commas before parsing a Wrangler JSON config. */
function parseJsonc(text) {
  const noComments = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/([^:"])\/\/.*$/gm, "$1");
  return JSON.parse(noComments.replace(/,\s*([}\]])/g, "$1"));
}

function hasComments(text) {
  return /(^|[^:"])\/\/|\/\*/.test(text);
}

/** A Worker name made from the package name: lowercase letters, digits and dashes. */
function packageWorkerName() {
  const { name } = JSON.parse(readFileSync("package.json", "utf8"));
  const workerName = String(name ?? "")
    .replace(/^@[^/]*\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 54)
    .replace(/^-+|-+$/g, "");
  return workerName || "runmill-worker";
}

/**
 * The fields Wrangler requires before it will run a Worker, for a project that
 * has no config yet. `main` names the entry file the quickstart has you write.
 */
function newWranglerConfig() {
  return {
    name: packageWorkerName(),
    main: existsSync("src") ? "src/worker.ts" : "worker.ts",
    compatibility_date: new Date().toISOString().slice(0, 10),
  };
}

function initWranglerConfig() {
  const candidates = ["wrangler.jsonc", "wrangler.json"];
  const found = candidates.find((f) => existsSync(f));
  if (!found && existsSync("wrangler.toml")) {
    console.log("wrangler.toml detected. The CLI only edits JSON configs.\nAdd these settings:\n");
    console.log(
      [
        `compatibility_flags = ["nodejs_compat"]`,
        ``,
        `[[durable_objects.bindings]]`,
        `name = "RUNMILL"`,
        `class_name = "Runmill"`,
        ``,
        `[[migrations]]`,
        `tag = "runmill-v1"`,
        `new_sqlite_classes = ["Runmill"]`,
        ``,
        `# Lets each run record which deployed version of the Worker it ran on.`,
        `[version_metadata]`,
        `binding = "CF_VERSION_METADATA"`,
      ].join("\n")
    );
    return { changed: false };
  }

  const file = found ?? "wrangler.jsonc";
  const original = found ? readFileSync(file, "utf8") : undefined;
  let config;
  try {
    config = original !== undefined ? parseJsonc(original) : newWranglerConfig();
  } catch (err) {
    fail(`could not parse ${file}: ${err.message}`);
  }

  let changed = false;
  config.compatibility_flags ??= [];
  if (!config.compatibility_flags.includes("nodejs_compat")) {
    config.compatibility_flags.push("nodejs_compat");
    changed = true;
  }
  config.durable_objects ??= {};
  config.durable_objects.bindings ??= [];
  if (!config.durable_objects.bindings.some((b) => b.name === "RUNMILL")) {
    config.durable_objects.bindings.push({ name: "RUNMILL", class_name: "Runmill" });
    changed = true;
  }
  config.migrations ??= [];
  const migrated = config.migrations.some((m) =>
    [...(m.new_sqlite_classes ?? []), ...(m.new_classes ?? [])].includes("Runmill")
  );
  if (!migrated) {
    config.migrations.push({ tag: "runmill-v1", new_sqlite_classes: ["Runmill"] });
    changed = true;
  }
  // The version metadata binding is how a run records which deployed version
  // of the Worker each pass ran on. A Worker has at most one such binding, so
  // one that already exists under another name is left alone and reported:
  // renaming it could break code that reads it. Runmill can read it under
  // that name instead.
  if (config.version_metadata === undefined) {
    config.version_metadata = { binding: "CF_VERSION_METADATA" };
    changed = true;
  } else if (config.version_metadata.binding !== "CF_VERSION_METADATA") {
    const name = config.version_metadata.binding;
    console.log(
      `${file} binds version metadata as "${name}". Runmill reads CF_VERSION_METADATA by default, ` +
        `so pass versionBinding: "${name}" to createRunmill for runs to record the Worker version.`
    );
  }

  if (!changed) {
    console.log(`${file} already has the RUNMILL binding, migration, version metadata, and nodejs_compat`);
    return { changed: false };
  }

  const output = `${JSON.stringify(config, null, 2)}\n`;
  if (original !== undefined && hasComments(original)) {
    // Preserve comments by writing the merged result to a separate file.
    const suggested = "wrangler.runmill.jsonc";
    writeFileSync(suggested, output);
    console.log(`${file} contains comments that JSON serialization would remove.`);
    console.log(`Wrote the proposed config to ${suggested}. Review and apply the changes.`);
    return { changed: false };
  }
  writeFileSync(file, output);
  console.log(
    `${found ? "updated" : "created"} ${file} with the RUNMILL binding, migration, version metadata, and nodejs_compat`
  );
  return { changed: true };
}

const EXAMPLE_TASK = `import { task, wait } from "runmill";

export const helloRunmill = task({
  id: "hello-runmill",
  run: async (payload: { name: string }, { step }) => {
    const greeting = await step.do("compose", () => \`Hello, \${payload.name}!\`);
    await wait.for("5 seconds"); // The wake time persists while the Worker is inactive.
    return { greeting };
  },
});
`;

const RUNMILL_ENTRY = `/**
 * Export Runmill from your Worker entry so the RUNMILL Durable Object
 * binding can find it. Mount runmillHandler inside withRunmill().
 */
import { createRunmill, createRunmillHandler } from "runmill/worker";
import { helloRunmill } from "./example";

export const Runmill = createRunmill({
  tasks: [helloRunmill],
});

export const runmillHandler = createRunmillHandler();
`;

const ENGINE_ENTRY = `/**
 * The engine alone. Task code lives in your app, which serves it with
 * runmill/next or runmill/node; this Worker holds the engine, the HTTP API,
 * and the dashboard. Add tasks to the array to run some here as well.
 */
import { createRunmill, createRunmillHandler } from "runmill/worker";

export const Runmill = createRunmill({ tasks: [] });

export const runmillHandler = createRunmillHandler();
`;

/** Where init puts its files: `src/jobs` when there is a `src`, else `jobs`. */
function jobsDir() {
  return join(existsSync("src") ? "src" : ".", "jobs");
}

/** Write each file that does not exist yet. */
function writeNew(files) {
  for (const [path, content] of files) {
    if (existsSync(path)) {
      console.log(`${path} already exists. Left it unchanged.`);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    console.log(`scaffolded ${path}`);
  }
}

function scaffold(engineOnly) {
  const dir = jobsDir();
  writeNew(
    engineOnly
      ? [[join(dir, "runmill.ts"), ENGINE_ENTRY]]
      : [
          [join(dir, "example.ts"), EXAMPLE_TASK],
          [join(dir, "runmill.ts"), RUNMILL_ENTRY],
        ]
  );
  return dir;
}

// cf projects

const CF_CONFIG = "cloudflare.config.ts";
// The first compatibility date with ctx.exports on by default, through which
// Runmill reaches its class in a cf project.
const CTX_EXPORTS_DATE = "2025-11-17";

/**
 * The command that starts this cf project's dev server in development mode.
 * The Vite plugin defaults to that mode; on Wrangler's bundler the mode is
 * undefined unless it is passed, and the config's `environment` line keys on
 * it.
 */
function cfDevCommand() {
  return usesVitePlugin() ? "cf dev" : "cf dev --mode development";
}

// cf refuses a deploy while a declared secret has no value, and a Worker
// that does not exist yet cannot have one set in advance (read from cf's
// deploy code), so the first deploy brings its secrets in a file.
const CF_FIRST_DEPLOY =
  `cf refuses to deploy while a declared secret has no value. For the first deploy, put the secrets\n` +
  `in a file kept out of git and pass it along:\n\n` +
  `  echo '{"RUNMILL_API_KEY": "<a long random key>"}' > .secrets.json\n` +
  `  npx cf deploy --secrets-file .secrets.json\n\n` +
  `Add "RUNMILL_SIGNING_KEY" to the file if the config passes signingKey: true. Once the Worker\n` +
  `exists, npx cf workers secrets update <name> --worker <your Worker's name> changes one.`;

const CF_SNIPPET = `  import { defineConfig } from "cf/config";
  import { runmill } from "runmill/cf";

  export default defineConfig(({ mode }) => {
    // cf exposes only declared variables, also under cf dev, so the local
    // environment is named here: RUNMILL_ENV in .dev.vars is not read.
    // Unnamed, it is "production", locked until RUNMILL_API_KEY is set.
    const jobs = runmill({ environment: mode === "development" ? "development" : undefined });
    return {
      worker: {
        compatibilityFlags: ["nodejs_compat"],
        exports: { ...jobs.exports },
        env: { ...jobs.env },
        // name, entrypoint, compatibilityDate and your other settings stay as they are
      },
    };
  });`;

/**
 * Print what cloudflare.config.ts needs. It is TypeScript the project owns,
 * so init never edits it.
 */
function initCfConfig() {
  const wrangler = wranglerFiles();
  if (wrangler.length > 0) {
    console.log(
      `\n${CF_CONFIG} and ${wrangler.join(", ")} are both here. cf dev and cf deploy read ${CF_CONFIG} only;\n` +
        `wrangler dev and wrangler deploy read ${wrangler.join(" or ")} only. init updated the Wrangler\n` +
        `config above and leaves ${CF_CONFIG} to you.`
    );
  }
  // Read with comments removed, so a commented-out line counts for nothing.
  const text = withoutJsComments(readFileSync(CF_CONFIG, "utf8"));
  if (/["'`]runmill\/cf["'`]/.test(text)) {
    console.log(`${CF_CONFIG} already uses runmill/cf.`);
    if (!/["'`]nodejs_compat["'`]/.test(text)) {
      console.log(`Add the flag Runmill needs to its worker:\n\n  compatibilityFlags: ["nodejs_compat"],\n`);
    }
    if (!/\benvironment\s*:/.test(text)) {
      console.log(
        `Name the local environment, or it is "production" and the API stays locked without a key:\n\n` +
          `  runmill({ environment: mode === "development" ? "development" : undefined })\n`
      );
    }
  } else {
    console.log(`Add Runmill to ${CF_CONFIG}:\n`);
    console.log(CF_SNIPPET);
    console.log(
      `\njobs.exports declares the Runmill class with SQLite storage; Runmill reaches it through\n` +
        `ctx.exports, so env binds nothing to it. jobs.env declares CF_VERSION_METADATA, the\n` +
        `RUNMILL_API_KEY secret, and RUNMILL_ENV. runmill({ signingKey: true }) also declares\n` +
        `RUNMILL_SIGNING_KEY; without it, tokens are signed with the API key.`
    );
  }
  const date = /\bcompatibilityDate\s*:\s*["'`](\d{4}-\d{2}-\d{2})["'`]/.exec(text)?.[1];
  const flagged = /["'`]enable_ctx_exports["'`]/.test(text);
  if (!flagged && (date === undefined || date < CTX_EXPORTS_DATE)) {
    console.log(
      `\nRunmill needs ctx.exports: set compatibilityDate to ${CTX_EXPORTS_DATE} or later` +
        `${date ? ` (it reads ${date})` : " (init could not read it)"}, or add "enable_ctx_exports" to compatibilityFlags.`
    );
  }
}

// Alchemy projects

const EFFECT_TASK = `import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runmill from "runmill/effect";

export const helloRunmill = Runmill.task({
  id: "hello-runmill",
  payload: Schema.Struct({ name: Schema.String }),
  run: Effect.fn("hello-runmill")(function* ({ name }) {
    const greeting = yield* Runmill.step("compose", Effect.succeed(\`Hello, \${name}!\`));
    yield* Runmill.sleep("5 seconds"); // The wake time persists while the Worker is inactive.
    return { greeting };
  }),
});
`;

/**
 * Print what an Alchemy project needs, for both shapes of Worker. The stack
 * and the Worker are TypeScript the project owns, so init edits neither and
 * creates no Wrangler config: Alchemy writes the Worker's settings itself.
 */
function initAlchemy(stack, engineOnly) {
  const dir = jobsDir();
  if (!engineOnly) writeNew([[join(dir, "example.ts"), EFFECT_TASK]]);
  const jobs = `./${dir.replace(/^src\//, "")}`;
  const tasks = engineOnly ? "[]" : "provide([helloRunmill])";
  // The task's imports, from the engine module beside it or from the Worker's module.
  const imports = (from) =>
    engineOnly ? "" : `\n  import { provide } from "runmill/effect";\n  import { helloRunmill } from "${from}/example.ts";`;
  const dashboard = projectDevServer().url;
  console.log(`
Alchemy project: ${stack === basename(stack) ? "this directory" : dirname(stack)} (${basename(stack)}). Runmill runs in one of
the stack's Workers. Pick the lines for its shape.

An Effect-native Worker (a class extending Cloudflare.Worker), which hosts the engine
as an Effect Durable Object:

  // ${dir}/runmill.ts
  import * as RunmillAlchemy from "runmill/alchemy";${imports(".")}

  export const runmill = RunmillAlchemy.engine({ tasks: ${tasks} });

  // the Worker: its props, and its construction effect
  env: { ...(yield* runmill.env()) },

  yield* runmill.durableObject;
  return { fetch: http.pipe(runmill.mount) };   // http: your app's HttpEffect

An async Worker (main and env in ${stack}), whose module exports the class:

  // ${stack}
  import * as RunmillAlchemy from "runmill/alchemy";
  env: { ...(yield* RunmillAlchemy.env()) },

  // the Worker's main module
  import { createRunmill, createRunmillHandler, withRunmill } from "runmill/worker";${imports(jobs)}

  export const Runmill = createRunmill({ tasks: ${tasks} });
  const runmillHandler = createRunmillHandler();

  export default {
    async fetch(req, env, ctx) {
      return withRunmill(env, ctx, async () => (await runmillHandler(req, env)) ?? new Response("app routes here"));
    },
  };

Use a compatibility date the local runtime of your alchemy release accepts (2026-11-01 for
2.0.0-beta.87), and the nodejs_compat flag. Then:

  npx alchemy dev           # dashboard at ${dashboard}
  ${engineOnly ? "# tasks live in your app: serve them with runmill/next or runmill/node" : `npx runmill trigger hello-runmill --payload '{"name":"world"}'`}

Under alchemy dev the environment is "development" and the API is open without a key.
alchemy deploy leaves it "production" and binds RUNMILL_API_KEY, a key Alchemy generates
once and keeps in the stack's state as RunmillApiKey. env({ apiKey }) takes your own.
`);
}

function initCommand(rest = []) {
  if (!existsSync("package.json")) {
    fail("no package.json found. Run this command at your project root");
  }
  const engineOnly = rest.includes("--engine");
  const stack = alchemyStack();
  if (stack !== undefined) {
    initAlchemy(stack, engineOnly);
    return;
  }
  const cf = existsSync(CF_CONFIG);
  const wrangler = wranglerFiles().length > 0;
  // A Wrangler file is kept up to date whenever there is one, as after cf
  // migrate; only a project cf alone runs gets none created.
  if (wrangler || !cf) initWranglerConfig();
  if (cf) initCfConfig();
  const dir = scaffold(engineOnly);
  const port = cf ? localPort() : 8787;
  const dashboard = `http://localhost:${port}${MOUNT}`;
  const devCommand = cf ? cfDevCommand() : "wrangler dev";
  const module = `./${join(dir, "runmill").replace(/^src\//, "")}`;
  if (engineOnly) {
    console.log(`
Wire your Worker entry (${cf ? "worker.entrypoint in " + CF_CONFIG : "main in the Wrangler config"}):

  import { withRunmill } from "runmill";
  import { runmillHandler } from "${module}";
  export { Runmill } from "${module}";

  export default {
    async fetch(req, env, ctx) {
      return withRunmill(env, ctx, async () => (await runmillHandler(req, env)) ?? new Response("ok"));
    },
  };
${cf ? "" : `
Open its API locally without a key by naming the environment:

  echo "RUNMILL_ENV=dev" >> .dev.vars
`}
Then serve the tasks from the app that holds them (npm install runmill@next there):

  // a Next.js route, app/api/runmill/route.ts
  import { serve } from "runmill/next";
  export const { GET, POST, PUT } = serve({ tasks: jobs });

  // any Node.js or Bun process: connects out to the engine, no route needed
  import { connect } from "runmill/node";
  connect({ tasks: jobs, app: "my-app" });

Set RUNMILL_URL to this Worker's mount (${dashboard}
during ${devCommand}) in the app, and RUNMILL_API_KEY to the Worker's key once it has one.
`);
    return;
  }
  const steps = cf
    ? `  npx cf workers types     # adds Runmill's variables to Env in .cloudflare/types
  npx ${devCommand.padEnd(22)} # dashboard at ${dashboard}`
    : `  npx wrangler types        # adds RUNMILL: DurableObjectNamespace to Env
  echo "RUNMILL_ENV=dev" >> .dev.vars   # opens the API locally, without a key
  npx wrangler dev          # dashboard at ${dashboard}`;
  console.log(`
Wire your Worker entry:

  import { withRunmill } from "runmill";
  import { runmillHandler } from "${module}";
  export { Runmill } from "${module}";

  export default {
    async fetch(req, env, ctx) {
      return withRunmill(env, ctx, async () => {
        const handled = await runmillHandler(req, env);
        if (handled) return handled;
        return new Response("app routes here");
      });
    },
  };

Then:
${steps}
  npx runmill trigger hello-runmill --payload '{"name":"world"}'
${cf ? `\n${CF_FIRST_DEPLOY}\n` : ""}`);
}

// Trigger and run commands

async function triggerCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const taskId = positional[0];
  if (!taskId) fail(`usage: runmill trigger <task-id> [--payload '<json>'] [--url <url>] [--key <key>]`);
  let payload;
  if (flags.payload !== undefined) {
    try {
      payload = JSON.parse(flags.payload);
    } catch {
      fail(`--payload is not valid JSON: ${flags.payload}`);
    }
  }
  const conn = connection(flags);
  const body = await api(conn, `/api/tasks/${encodeURIComponent(taskId)}/trigger`, {
    method: "POST",
    body: JSON.stringify({
      payload,
      idempotencyKey: flags["idempotency-key"],
      delay: flags.delay,
      queue: flags.queue,
      concurrencyKey: flags["concurrency-key"],
      tags: flags.tag ? [].concat(flags.tag) : undefined,
    }),
  });
  console.log(`run ${body.runId}${body.deduplicated ? " (deduplicated)" : ""}`);
}

async function runsCommand(rest) {
  const { flags } = parseFlags(rest);
  const conn = connection(flags);
  let qs;
  try {
    qs = runsQuery(flags);
  } catch (err) {
    fail(err.message);
  }
  const { runs } = await api(conn, `/api/runs${qs}`);
  if (!runs.length) {
    console.log("no runs");
    return;
  }
  const { headers, rows } = runsTable(runs);
  printTable(headers, rows);
}

/** Print rows under headers, padding every column to its widest cell. */
function printTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(headers));
  for (const row of rows) console.log(line(row));
}

async function traceCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const runId = positional[0];
  if (!runId) fail(`usage: runmill trace <run-id> [--logs 100] [--url <url>] [--key <key>]`);
  const conn = connection(flags);
  const qs = flags.logs !== undefined ? `?logs=${encodeURIComponent(flags.logs)}` : "";
  const { trace } = await api(conn, `/api/runs/${encodeURIComponent(runId)}/trace${qs}`);
  console.log(formatTrace(trace));
}

async function queuesCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const action = positional[0];
  const conn = connection(flags);

  if (action === "pause" || action === "resume") {
    const name = positional[1];
    if (!name) fail(`usage: runmill queues ${action} <queue> [--url <url>] [--key <key>]`);
    const { queue } = await api(conn, `/api/queues/${encodeURIComponent(name)}/${action}`, {
      method: "POST",
    });
    console.log(`${queue.name} is ${queue.paused ? "paused" : "running"}`);
    return;
  }
  if (action !== undefined) fail(`unknown queues action "${action}". Use pause or resume`);

  const { queues } = await api(conn, "/api/queues");
  if (!queues.length) {
    console.log("no queues");
    return;
  }
  const rows = queues.map((q) => [
    q.name,
    String(q.pending),
    String(q.executing),
    String(q.parked),
    String(q.concurrency),
    q.rateLimit ? `${q.rateLimit.max}/${q.rateLimit.per}ms` : "",
    q.paused ? "paused" : "",
  ]);
  printTable(["queue", "pending", "executing", "parked", "concurrency", "rate", "state"], rows);
}

async function environmentsCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const [action, name] = positional;
  if ((action !== "destroy" && action !== "status") || !name) fail(DESTROY_USAGE);
  const path = `/api/environments/${encodeURIComponent(name)}/destroy`;
  if (action === "status") {
    const { destroy } = await api(connection(flags), path);
    console.log(JSON.stringify(destroy, null, 2));
    return;
  }
  let body;
  try {
    body = destroyBody(name, flags);
  } catch (err) {
    fail(`${err.message}\n${DESTROY_USAGE}`);
  }
  const handle = await api(connection(flags), path, { method: "POST", body: JSON.stringify(body) });
  console.log(
    `${handle.started ? "started" : "already running"}: ${handle.destroyId}` +
      (body.full ? " (every index object of the window)" : "")
  );
  console.log(`follow it with: runmill environments status ${name}`);
}

async function cancelCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const runId = positional[0];
  if (!runId) fail(`usage: runmill cancel <run-id> [--url <url>] [--key <key>]`);
  const conn = connection(flags);
  const body = await api(conn, `/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
  console.log(body.canceled ? `canceled ${runId}` : `${runId} already finished`);
}

async function replayCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const runId = positional[0];
  if (!runId) {
    fail(`usage: runmill replay <run-id> [--payload '<json>'] [--url <url>] [--key <key>]`);
  }
  // Without --payload the API reuses the stored payload. With it, the value
  // replaces the payload and the task's schema validates it.
  let body;
  if (flags.payload !== undefined) {
    let payload;
    try {
      payload = JSON.parse(flags.payload);
    } catch {
      fail(`--payload is not valid JSON: ${flags.payload}`);
    }
    body = JSON.stringify({ payload });
  }
  const conn = connection(flags);
  const result = await api(conn, `/api/runs/${encodeURIComponent(runId)}/replay`, {
    method: "POST",
    body,
  });
  console.log(`run ${result.runId} (replay of ${runId})`);
}

/**
 * Before a deploy: which tasks have runs in flight with recorded steps, the
 * runs a change to the task's body replays against. The check reads the queue
 * shards a page at a time and merges the pages, so the counts always cover
 * the whole environment. `--fail-on-runs` makes it a gate, exiting 2 when any
 * matching run is in flight. Any error, including a page that could not be
 * read, exits 1, so a gate never passes on a partial count. With nothing in
 * flight, a `--task` id that nothing deployed serves and no run holds exits
 * 3: a typo must not pass the gate unnoticed, and a script that names a task
 * its deploy is about to add can tell that case from a failure.
 */
async function preflightCommand(rest) {
  const { flags } = parseFlags(rest);
  const tasks = []
    .concat(flags.task ?? [])
    .filter((t) => t !== true)
    .flatMap((t) => String(t).split(","))
    .map((t) => t.trim())
    .filter((t) => t !== "");
  if (flags.task !== undefined && tasks.length === 0) {
    fail("usage: runmill preflight [--task <id>]... [--json] [--fail-on-runs]");
  }
  const conn = connection(flags);
  const pages = [];
  let cursor;
  do {
    const params = new URLSearchParams();
    for (const task of tasks) params.append("task", task);
    if (cursor !== undefined) params.set("cursor", cursor);
    const qs = params.size > 0 ? `?${params}` : "";
    const page = await api(conn, `/api/preflight${qs}`);
    if (page.next !== undefined && page.next === cursor) fail(`preflight paging did not advance past ${cursor}`);
    pages.push(page);
    cursor = page.next;
  } while (cursor !== undefined);
  const report = mergePreflightPages(pages);
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatPreflight(report, { tasks }));
  // A task id nothing serves and no run holds is a typo, or a task the next
  // deploy adds. A gate that passed silently on a typo checked nothing.
  const unknown = unknownTasks(report, tasks);
  for (const id of unknown) {
    console.error(
      `runmill: no deployed task or app serves "${id}", and it has no runs; ` +
        `check the task id, unless the deploy adds this task`
    );
  }
  if (!flags["fail-on-runs"]) return;
  // Set rather than exit, so output still buffered for a pipe is written
  // before the process ends.
  if (unknown.length > 0) process.exitCode = 3;
  if (report.totals.inFlight > 0) {
    if (!flags.json) {
      console.error(
        `runmill: ${report.totals.inFlight} run(s) in flight would replay against the new code`
      );
    }
    process.exitCode = 2;
  }
}

// Signing in

/** Whether a response is Runmill's own 401, not a proxy's in front of the mount. */
const runmillUnauthorized = (status, body) => status === 401 && body?.error === "unauthorized";

/** A value the server sent, with control and bidirectional-override characters removed, for a terminal. */
const printable = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");

/** End a CLI session on the server. Best effort: the answer is returned, a failure is undefined. */
async function endSession(url, token, body = {}) {
  try {
    const res = await fetch(`${url}/api/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, ok: res.ok, body: await res.json().catch(() => undefined) };
  } catch (err) {
    return { error: err };
  }
}

/** Whether `url` is plain http to another machine. */
const insecureRemote = (url) => new URL(url).protocol === "http:" && !isLoopbackUrl(url);

/** Who this is, for a login's display name: `--name`, else `user@host`. */
function loginName(flags) {
  if (typeof flags.name === "string") return flags.name;
  try {
    return `${userInfo().username}@${hostname()}`;
  } catch {
    return hostname();
  }
}

/**
 * The Cloudflare proof (see cloudflare-login.mjs): for a mount with no key
 * at hand, while its Cloudflare sign-in is open. Returns the login's body.
 */
async function cloudflareLogin(conn, flags, name, known) {
  // Cloudflare sign-in is for production, which is https: a verifier and a
  // session in the clear to another machine would be readable on the way.
  if (insecureRemote(conn.url)) {
    fail(`${conn.url} is plain http on another machine, so Cloudflare sign-in is refused there; use the mount's https URL`);
  }
  const methods = known ?? (await api({ ...conn, key: undefined, session: false }, "/api/auth/methods"));
  const noKey = `no key for ${conn.url}. Pass it with --key, or set RUNMILL_API_KEY with RUNMILL_URL=${conn.url}.`;
  if (methods.cloudflareLogin === "closed") {
    fail(
      `${noKey}\nCloudflare sign-in is closed for this deployment: an admin key was created, or an admin closed it. ` +
        `Sign in with an admin key.`
    );
  }
  if (methods.cloudflareLogin === "unavailable") fail(`${noKey}\n${conn.url} could not say whether Cloudflare sign-in is open; try again shortly.`);
  if (methods.cloudflareLogin !== "open") fail(`${noKey}\nThe key is RUNMILL_API_KEY as the Worker has it.`);
  for (const flag of ["account", "worker", "namespace-id", "cf-profile"]) {
    if (flags[flag] === true || flags[flag] === "") fail(`--${flag} needs a value`);
  }
  for (const flag of ["account", "namespace-id"]) {
    if (flags[flag] !== undefined && !CLOUDFLARE_ID.test(String(flags[flag]))) {
      fail(`--${flag} must be a Cloudflare id: 32 hexadecimal digits`);
    }
  }
  if (flags.worker !== undefined && flags["namespace-id"] !== undefined) {
    console.log("--namespace-id is given, so --worker is ignored: the CLI doesn't look the Worker up.");
  }

  const credential = cloudflareCredential({ cfProfile: flags["cf-profile"] });
  if (credential.error !== undefined) fail(credential.error);
  if (credential.ignoredAccountId && flags.account === undefined) {
    console.log(
      `CLOUDFLARE_ACCOUNT_ID is ignored with a cf profile (${credential.source}), as it goes with CLOUDFLARE_API_TOKEN or Wrangler's login; ` +
        "pass --account <id> to pick one."
    );
  }
  const cf = cloudflareApi({ token: credential.token, base: process.env.CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE });
  try {
    const accounts = await accountsOf(cf, { accountId: flags.account ?? credential.accountId });
    if (accounts.length === 0) fail(`your Cloudflare credentials (${credential.source}) reach no account`);
    let accountId;
    let namespaceId;
    let script;
    if (typeof flags["namespace-id"] === "string") {
      // A token that can write KV but can't read Workers settings: the
      // entry's audience alone stops a relay to another mount.
      if (accounts.length !== 1) fail("--namespace-id needs --account <id> when your credentials reach several accounts");
      accountId = accounts[0];
      namespaceId = flags["namespace-id"];
    } else {
      const found = await findWorker(cf, { url: conn.url, accounts, worker: flags.worker });
      if (found.error !== undefined) fail(found.error);
      ({ accountId, script } = found);
      const ns = await loginNamespace(cf, found);
      if (ns.error !== undefined) fail(ns.error);
      namespaceId = ns.namespaceId;
    }
    console.log(
      `Signing in with your Cloudflare login (${credential.source})` +
        (script === undefined ? "" : `, through the Worker ${script}`) +
        "."
    );
    const res = await proveWithCloudflare({
      api: cf,
      accountId,
      namespaceId,
      url: conn.url,
      log: (line) => console.log(line),
      signIn: async (verifier) => {
        let r;
        try {
          r = await fetch(`${conn.url}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cloudflare: { verifier, name }, want: ["link", "cli"] }),
          });
        } catch (err) {
          fail(`could not reach ${conn.url}: ${err.message}`);
        }
        return { status: r.status, ok: r.ok, body: await r.json().catch(() => undefined) };
      },
    });
    if (!res.ok) {
      fail(`${res.status} from ${conn.url}/api/auth/login: ${printable(res.body?.error ?? "not a Runmill answer")}`);
    }
    return res.body;
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      fail(
        `${err.message}.` +
          (err.status === 401 || err.status === 403
            ? "\nThe credential needs to read Workers settings and write Workers KV in the Worker's account " +
              "(a Wrangler or cf CLI login can; for an API token, start from the Edit Cloudflare Workers template). " +
              "A token that can only write KV can pass --namespace-id <id> instead."
            : "")
      );
    }
    fail(err.message);
  }
}

/**
 * `runmill login`: prove who you are with a key (`--key`, or one configured
 * for this URL), with the CLI session a previous login stored, or, on a
 * fresh deployment whose generated key nobody can read, with your Cloudflare
 * credentials. Get a sign-in link that opens the dashboard signed in, plus,
 * from a key or Cloudflare, a CLI session the later commands use.
 */
async function loginCommand(rest) {
  const { flags } = parseFlags(rest);
  // A key configured for another URL is never sent here; it only means the
  // CLI tries Cloudflare sign-in instead, when the mount offers it.
  const conn = connection(flags, { refusedKey: "keep" });
  if (flags.access === true) {
    await accessLogin(conn, flags);
    return;
  }
  // Without a key, the proofs left are Cloudflare's and Access's, which
  // never go over plain http to another machine: refused before anything is
  // sent.
  if (conn.key === undefined && insecureRemote(conn.url)) {
    fail(`${conn.url} is plain http on another machine, so Cloudflare sign-in is refused there, and so is Access; use the mount's https URL`);
  }
  let methods;
  if (conn.refused !== undefined || conn.key === undefined) {
    methods = await api({ ...conn, key: undefined, session: false }, "/api/auth/methods");
    // Proofs in order: a key, Cloudflare credentials while that sign-in is
    // open, then Cloudflare Access through cloudflared.
    if (methods.cloudflareLogin !== "open" && Array.isArray(methods.methods) && methods.methods.includes("access")) {
      await accessLogin(conn, flags, methods);
      return;
    }
    if (conn.refused !== undefined && methods.cloudflareLogin !== "open") fail(conn.refused);
  }
  // A key login over plain http to another machine works, as every other
  // command's request does there (a LAN or container dev server), but what
  // it sends and what comes back travel unencrypted.
  if (conn.key !== undefined && insecureRemote(conn.url)) {
    const sent = conn.session ? "the CLI's stored session" : "the key";
    console.error(`runmill: warning: ${conn.url} is plain http, so ${sent} and the sign-in it returns travel unencrypted.`);
  }
  const name = loginName(flags);
  const want = conn.session ? ["link"] : ["link", "cli"];
  const previous = conn.session ? undefined : storedSession(conn.url);
  const body =
    conn.key === undefined
      ? await cloudflareLogin(conn, flags, name, methods)
      : await api(conn, "/api/auth/login", { method: "POST", body: JSON.stringify({ want, name }) });
  // Checked before anything is stored, printed or opened.
  const link = checkSignInLink(body.link, conn.url);
  if (link.error !== undefined) {
    if (typeof body.cli?.token === "string") await endSession(conn.url, body.cli.token);
    fail(link.error);
  }
  if (body.cli !== undefined) {
    try {
      storeSession(conn.url, {
        token: body.cli.token,
        id: body.cli.id,
        expiresAt: body.cli.expiresAt,
        principal: body.principal,
      });
    } catch (err) {
      await endSession(conn.url, body.cli.token);
      fail(`could not store the CLI session: ${err.message}`);
    }
    // The session this one replaces would otherwise live on, unused, until it expired.
    if (previous !== undefined && previous.token !== body.cli.token) await endSession(conn.url, previous.token);
  }
  // The link signs in once, within two minutes, so it is printed only when
  // there is no browser to hand it to.
  if (flags["no-open"] !== true && (await openInBrowser(link.href))) {
    console.log(`Opening ${conn.url} signed in, in your browser.`);
  } else {
    console.log(`Open this link within two minutes to sign the dashboard in (it works once):\n  ${link.href}`);
  }
  if (body.cli !== undefined) {
    console.log(
      `The CLI is signed in to ${conn.url} until ${new Date(body.cli.expiresAt).toISOString()} ` +
        `(stored in ${credentialsPath()}).`
    );
  } else {
    console.log(`The CLI was already signed in to ${conn.url} (${conn.keySource}).`);
  }
  if (body.principal?.login === "cloudflare") {
    console.log(
      "Cloudflare sign-in stays open until an admin key exists. Create one for yourself with\n" +
        `  runmill keys create <name> --url ${conn.url}\n` +
        "which closes it for good and ends every Cloudflare session."
    );
  }
}

/**
 * `runmill login` through Cloudflare Access: the application's token from
 * `cloudflared`, posted to `{mount}/auth/access/cli` for a CLI session that
 * ends with the Access session, then a sign-in link from that session to open
 * the dashboard.
 */
async function accessLogin(conn, flags, known) {
  if (insecureRemote(conn.url)) fail(`${conn.url} is plain http on another machine; sign in with Access over the mount's https URL`);
  // The mount says whether it offers Access, and what is wrong with it if
  // its configuration is broken, before cloudflared opens a browser.
  const methods = known ?? (await api({ ...conn, key: undefined, session: false }, "/api/auth/methods"));
  if (typeof methods.access?.error === "string") fail(`Cloudflare Access is misconfigured on ${conn.url}: ${printable(methods.access.error)}`);
  if (!Array.isArray(methods.methods) || !methods.methods.includes("access")) {
    fail(`${conn.url} doesn't sign people in with Cloudflare Access; sign in with a key instead`);
  }
  const appUrl = `${conn.url}/auth/access`;
  console.log(`Signing in with Cloudflare Access through cloudflared (${appUrl}).`);
  const got = await cloudflaredToken(appUrl);
  if (got.error !== undefined) fail(got.error);
  const res = await postAccessCli(`${conn.url}/auth/access/cli`, got.token, {});
  if (res.error !== undefined) fail(`could not reach ${conn.url}/auth/access/cli: ${res.error.message}`);
  if (!res.ok || typeof res.body?.cli?.token !== "string") {
    fail(`${res.status} from ${conn.url}/auth/access/cli: ${printable(res.body?.error ?? res.body?.hint ?? "not a Runmill answer")}`);
  }
  // A link from the new session, checked before anything is stored or the
  // session it replaces is ended.
  const minted = await api({ ...conn, key: res.body.cli.token, session: true }, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ want: ["link"] }),
  });
  const link = checkSignInLink(minted.link, conn.url);
  if (link.error !== undefined) {
    await endSession(conn.url, res.body.cli.token);
    fail(link.error);
  }
  const previous = storedSession(conn.url);
  try {
    storeSession(conn.url, {
      token: res.body.cli.token,
      id: res.body.cli.id,
      expiresAt: res.body.cli.expiresAt,
      principal: res.body.principal,
    });
  } catch (err) {
    await endSession(conn.url, res.body.cli.token);
    fail(`could not store the CLI session: ${err.message}`);
  }
  if (previous !== undefined && previous.token !== res.body.cli.token) await endSession(conn.url, previous.token);
  if (flags["no-open"] !== true && (await openInBrowser(link.href))) {
    console.log(`Opening ${conn.url} signed in, in your browser.`);
  } else {
    console.log(`Open this link within two minutes to sign the dashboard in (it works once):\n  ${link.href}`);
  }
  console.log(
    `The CLI is signed in to ${conn.url} as ${printable(res.body.principal?.name ?? "your Access identity")} ` +
      `(${printable(res.body.principal?.role ?? "")}) until ${new Date(res.body.cli.expiresAt).toISOString()}, when the Access session ends ` +
      `(stored in ${credentialsPath()}).`
  );
}

/**
 * `runmill access setup --url <mount> --admins a@x.com [--operators ...] [--viewers ...]`:
 * create the Cloudflare Access application that covers only the mount's
 * login path, with the user's Cloudflare credential, and print the variables
 * the Worker reads.
 */
async function accessCommand(rest) {
  const [sub, ...more] = rest;
  if (sub !== "setup" && sub !== "join") {
    fail(
      "usage: runmill access setup --url <mount> --admins you@example.com [--operators ...] [--viewers ...]\n" +
        "       runmill access setup --shared --url <mount> --allow '*@example.com' [--super-admins you@example.com]\n" +
        "       runmill access join --application <id> --url <mount> [--instance <name>]"
    );
  }
  const { flags } = parseFlags(more);
  if (typeof flags.url !== "string") fail(`access ${sub} needs --url, the mount's public URL, such as https://jobs.example.com/admin/runmill`);
  const url = String(flags.url).replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail(`${url} is not a URL`);
  }
  if (parsed.protocol !== "https:") fail("Cloudflare Access protects https URLs: give the mount's https URL");
  if (sub === "join" || flags.shared !== undefined) return sharedAccessCommand(sub, flags, url);
  let roles;
  try {
    roles = accessRoles({
      admins: parseEmails(flags.admins, "--admins"),
      operators: parseEmails(flags.operators, "--operators"),
      viewers: parseEmails(flags.viewers, "--viewers"),
    });
  } catch (err) {
    fail(err.message);
  }
  if (Object.keys(roles).length === 0) fail("give at least one person a role: --admins you@example.com");
  for (const flag of ["account", "cf-profile", "name", "session-duration"]) {
    if (flags[flag] === true || flags[flag] === "") fail(`--${flag} needs a value`);
  }
  if (flags.account !== undefined && !CLOUDFLARE_ID.test(String(flags.account))) fail("--account must be a Cloudflare id: 32 hexadecimal digits");
  const credential = cloudflareCredential({ cfProfile: flags["cf-profile"] });
  if (credential.error !== undefined) fail(credential.error);
  const cf = cloudflareApi({ token: credential.token, base: process.env.CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE });
  try {
    const accounts = await accountsOf(cf, { accountId: flags.account ?? credential.accountId });
    if (accounts.length === 0) fail(`your Cloudflare credentials (${credential.source}) reach no account`);
    if (accounts.length > 1) fail("your Cloudflare credentials reach several accounts: pass --account <id>");
    const result = await setupAccess({
      api: cf,
      accountId: accounts[0],
      mountUrl: url,
      roles,
      name: flags.name,
      sessionDuration: flags["session-duration"],
    });
    console.log(
      result.created
        ? `Created the Access application for ${result.domain}, letting in everyone given a role below.`
        : `An Access application already covers ${result.domain}; it is left as it is (its policy decides who Access lets in).`
    );
    console.log("");
    console.log(accessBlock({ team: result.team, aud: result.aud, roles }));
    console.log("");
    console.log(`Then sign in at ${url}/auth/access, or with: npx runmill login --url ${url} --access`);
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      fail(
        `${err.message}.` +
          (err.status === 401 || err.status === 403
            ? "\nThe credential needs Access: Apps and Policies Edit on the account (a Wrangler login does not include it; " +
              "use an API token with CLOUDFLARE_API_TOKEN)."
            : "")
      );
    }
    fail(err.message);
  }
}

/**
 * `runmill access setup --shared` and `runmill access join` (issue #93): one
 * Access application for every instance on the account, whose policy says
 * only who is on the team, with roles decided per instance. `setup --shared`
 * creates it and the account's role table; `join` adds another instance's
 * login path to its destinations and touches nothing else.
 */
async function sharedAccessCommand(sub, flags, url) {
  for (const flag of ["account", "cf-profile", "name", "session-duration", "application", "instance", "allow", "super-admins"]) {
    if (flags[flag] === true || flags[flag] === "") fail(`--${flag} needs a value`);
  }
  if (flags.account !== undefined && !CLOUDFLARE_ID.test(String(flags.account))) fail("--account must be a Cloudflare id: 32 hexadecimal digits");
  let instance;
  if (flags.instance !== undefined) {
    instance = String(flags.instance).trim().toLowerCase();
    if (instance === "*" || !INSTANCE_NAME.test(instance)) {
      fail('--instance must be an instance name: lower case letters, digits, ".", "_" and "-", starting with a letter or digit, at most 63');
    }
  }
  let allow = [];
  let superAdmins = [];
  if (sub === "setup") {
    if (flags.shared !== true) fail("--shared takes no value");
    if (flags.admins !== undefined || flags.operators !== undefined || flags.viewers !== undefined) {
      fail("--shared decides roles per instance, not in the application: give --allow (who is on the team) and --super-admins instead of --admins, --operators or --viewers");
    }
    try {
      allow = parseEmails(flags.allow, "--allow");
      superAdmins = parseEmails(flags["super-admins"], "--super-admins");
    } catch (err) {
      fail(err.message);
    }
    if (allow.length === 0) fail("--shared needs --allow: who is on the team, such as --allow '*@example.com'");
    if (superAdmins.some((e) => e.startsWith("*@"))) fail("--super-admins lists emails, not *@domain");
  } else {
    if (typeof flags.application !== "string") fail("access join needs --application, the shared Access application's id (runmill access setup --shared prints it)");
    if (!APPLICATION_ID.test(flags.application)) fail("--application must be the Access application's id, a UUID");
  }
  const credential = cloudflareCredential({ cfProfile: flags["cf-profile"] });
  if (credential.error !== undefined) fail(credential.error);
  const cf = cloudflareApi({ token: credential.token, base: process.env.CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE });
  try {
    const accounts = await accountsOf(cf, { accountId: flags.account ?? credential.accountId });
    if (accounts.length === 0) fail(`your Cloudflare credentials (${credential.source}) reach no account`);
    if (accounts.length > 1) fail("your Cloudflare credentials reach several accounts: pass --account <id>");
    if (sub === "setup") {
      const result = await setupSharedAccess({
        api: cf,
        accountId: accounts[0],
        mountUrl: url,
        allow,
        superAdmins,
        name: flags.name,
        sessionDuration: flags["session-duration"],
      });
      console.log(
        result.app.created
          ? `Created the shared Access application ${result.app.id} for ${result.domain}, letting in: ${allow.join(", ")}.`
          : `An Access application (${result.app.id}) already covers ${result.domain}; it is left as it is (its policy decides who Access lets in).`
      );
      console.log(
        `${result.namespace.created ? "Created" : "Found"} the account's role table, the KV namespace ${result.namespace.title} (${result.namespace.id}).`
      );
      if (superAdmins.length > 0) console.log(`Gave *:admin in it to: ${superAdmins.join(", ")}.`);
      console.log("");
      console.log(
        sharedBlock({ team: result.team, aud: result.app.aud, applicationId: result.app.id, instance, namespaceId: result.namespace.id })
      );
      console.log("");
      console.log("To read roles from identity-provider groups (runmill:<instance>:<role>) too, also set RUNMILL_ACCESS_ROLE_CLAIMS=true.");
      console.log(`For each further instance: npx runmill access join --application ${result.app.id} --url <its mount> --instance <its name>`);
      console.log(`Then sign in at ${url}/auth/access, or with: npx runmill login --url ${url} --access`);
    } else {
      const result = await joinSharedAccess({ api: cf, accountId: accounts[0], applicationId: flags.application, mountUrl: url });
      console.log(
        result.added
          ? `Added ${result.uri} to the shared Access application ${result.id}'s destinations; its policies are unchanged (${result.policies.join(", ") || "none"}).`
          : `${result.uri} is already a destination of the shared Access application ${result.id}; nothing changed.`
      );
      console.log("");
      console.log(sharedBlock({ team: result.team, aud: result.aud, applicationId: result.id, instance }));
      console.log("");
      console.log(
        "Bind the account's role table (the KV namespace runmill-access-roles) as RUNMILL_ACCESS_ROLES_KV to read roles from it, " +
          "and set RUNMILL_ACCESS_ROLE_CLAIMS=true to read them from identity-provider groups."
      );
      console.log(`Then sign in at ${url}/auth/access, or with: npx runmill login --url ${url} --access`);
    }
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      fail(
        `${err.message}.` +
          (err.status === 401 || err.status === 403
            ? "\nThe credential needs Access: Apps and Policies Edit" +
              (sub === "setup" ? " and Workers KV Storage Edit" : "") +
              " on the account (a Wrangler login does not include it; use an API token with CLOUDFLARE_API_TOKEN)."
            : "")
      );
    }
    fail(err.message);
  }
}

/** When a key expires, as `keys list` shows it: the time, and whether it has passed. */
function keyExpiry(k) {
  if (k.expiresAt === undefined) return k.revocable === false ? "" : "never";
  return `${new Date(k.expiresAt).toISOString()}${k.expired ? " (expired)" : ""}`;
}

/** A key's app grants as the list shows them. */
const keyApps = (k) => (k.apps === undefined ? "" : k.apps === "*" ? "*" : k.apps.map(printable).join(","));

/**
 * `--apps billing,reports` or `--apps '*'` as the request sends it. Refused
 * here when it names nothing, so a typo is caught before the key exists.
 */
function appsFlag(value) {
  if (value === undefined) return undefined;
  if (value === true) fail("--apps needs a value: app names separated by commas, or '*' for every app");
  if (value === "*") return "*";
  const apps = String(value)
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "");
  if (apps.length === 0) fail("--apps needs a value: app names separated by commas, or '*' for every app");
  return apps;
}

/** `runmill keys create <name> | list | update <id> | revoke <id>`: keys. */
async function keysCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const [sub, arg] = positional;
  const conn = connection(flags);
  if (sub === "list") {
    const { keys } = await api(conn, "/api/keys");
    printTable(
      ["ID", "NAME", "ROLE", "APPS", "EXPIRES", "LAST USED", "CREATED", "BY"],
      keys.map((k) => [
        printable(k.id),
        printable(k.name),
        printable(k.role ?? ""),
        keyApps(k),
        keyExpiry(k),
        k.lastUsedAt === undefined ? "" : new Date(k.lastUsedAt).toISOString(),
        k.createdAt === undefined ? "" : new Date(k.createdAt).toISOString(),
        k.revocable === false ? "(the Worker's RUNMILL_API_KEY)" : printable(k.createdBy?.name ?? k.createdBy?.id ?? ""),
      ])
    );
    return;
  }
  if (sub === "update") {
    if (arg === undefined || (flags.expires === undefined && flags.name === undefined)) {
      fail("usage: runmill keys update <id> [--expires <duration>|never] [--name <name>]   (the k_… id from runmill keys list)");
    }
    if (flags.expires === true || flags.name === true) fail("--expires and --name each need a value");
    const body = {
      ...(flags.name === undefined ? {} : { name: String(flags.name) }),
      ...(flags.expires === undefined ? {} : { expiresIn: flags.expires === "never" ? null : String(flags.expires) }),
    };
    const key = await api(conn, `/api/keys/${encodeURIComponent(arg)}`, { method: "PATCH", body: JSON.stringify(body) });
    console.log(
      `Updated ${printable(key.id)} ("${printable(key.name)}"): it expires ${keyExpiry(key)}. ` +
        "Other isolates see the change within a minute."
    );
    return;
  }
  if (sub === "revoke") {
    if (arg === undefined) fail("usage: runmill keys revoke <id> [--yes]   (the k_… id from runmill keys list)");
    // With Cloudflare sign-in closed, the last admin key may be the only way
    // in for an owner who can't read the Worker's RUNMILL_API_KEY.
    const [{ keys }, methods] = await Promise.all([
      api(conn, "/api/keys"),
      api({ ...conn, key: undefined, session: false }, "/api/auth/methods"),
    ]);
    const live = keys.filter((k) => k.revocable !== false && k.role === "admin" && !k.expired);
    if (methods.cloudflareLogin === "closed" && live.length === 1 && live[0].id === arg && flags.yes !== true) {
      fail(
        `${arg} is the last admin key, and Cloudflare sign-in is closed for good. Revoking it leaves only the ` +
          "Worker's RUNMILL_API_KEY, which you may not be able to read; recovering then means setting a key of " +
          "your own and deploying. Create another key first, or pass --yes to revoke it anyway."
      );
    }
    const body = await api(conn, `/api/keys/${encodeURIComponent(arg)}`, { method: "DELETE" });
    console.log(`Revoked ${arg}; ${Number(body.ended ?? 0)} session(s) it began have ended. Other isolates stop accepting it within a minute.`);
    return;
  }
  if (sub !== "create" || arg === undefined) {
    fail(
      "usage: runmill keys create <name> [--role viewer|operator|admin] [--apps a,b|'*'] [--expires 90d]\n" +
        "       runmill keys list | runmill keys update <id> [--expires <duration>|never] [--name <name>] | runmill keys revoke <id>"
    );
  }
  if (flags.role === true || flags.expires === true) fail("--role and --expires each need a value");
  const role = flags.role === undefined ? "admin" : String(flags.role);
  if (!["viewer", "operator", "admin"].includes(role)) fail("--role must be viewer, operator or admin");
  const apps = appsFlag(flags.apps);
  if (apps !== undefined && role !== "operator") {
    fail(
      role === "admin"
        ? "an admin key holds every app grant already; pass --role operator to give a key only some apps"
        : "a key with app grants needs at least --role operator"
    );
  }
  const stored = conn.session ? storedSession(conn.url) : undefined;
  // Said before the key exists, since creating it is what closes sign-in.
  const methods = await api({ ...conn, key: undefined, session: false }, "/api/auth/methods");
  if (methods.cloudflareLogin === "open" && role === "admin") {
    console.log(
      "Cloudflare sign-in is open, so this first admin key closes it for good, and ends every session it began" +
        (stored?.principal?.login === "cloudflare" ? ", this CLI's included (it signs in again with the new key)." : ".")
    );
  }
  // The new key comes back in the response body, which plain http to
  // another machine carries unencrypted.
  if (insecureRemote(conn.url)) {
    console.error(`runmill: warning: ${conn.url} is plain http, so the new key travels back unencrypted.`);
  }
  const request = {
    name: arg,
    role,
    ...(apps === undefined ? {} : { apps }),
    ...(flags.expires === undefined ? {} : { expiresIn: String(flags.expires) }),
  };
  const created = await api(conn, "/api/keys", { method: "POST", body: JSON.stringify(request) });
  if (typeof created.key !== "string" || !/^rmk_[0-9A-Za-z]{36}$/.test(created.key)) {
    fail(`${conn.url} answered with something that is not a key; nothing is printed`);
  }
  const grants = created.apps === undefined || created.role === "admin" ? "" : `, granted ${created.apps === "*" ? "every app" : created.apps.map(printable).join(", ")}`;
  const until = created.expiresAt === undefined ? "" : `, expiring ${new Date(created.expiresAt).toISOString()}`;
  console.log(
    `Created the ${printable(created.role ?? role)} key "${printable(created.name)}" (${printable(created.id)}${grants}${until}). ` +
      "It is shown this once:\n"
  );
  console.log(`  ${created.key}\n`);
  console.log("Keep it in a password manager or a secret store; Runmill keeps only its hash.");
  if (created.closedCloudflareLogin) {
    console.log("Cloudflare sign-in is now closed for good, and every session it began has ended.");
  }
  // The CLI's own Cloudflare session ended with the bootstrap: replace it
  // with one from the new key, so the next command still works.
  if (stored !== undefined && stored.principal?.login === "cloudflare" && created.role === "admin") {
    const res = await fetch(`${conn.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.key}` },
      body: JSON.stringify({ want: ["cli"], name: loginName(flags) }),
    }).catch(() => undefined);
    const body = await res?.json().catch(() => undefined);
    if (res?.ok && typeof body?.cli?.token === "string") {
      storeSession(conn.url, { token: body.cli.token, id: body.cli.id, expiresAt: body.cli.expiresAt, principal: body.principal });
      console.log(`The CLI is now signed in to ${conn.url} with the new key.`);
    } else {
      forgetSession(conn.url);
      console.log(`Sign the CLI in again with: runmill login --url ${conn.url} --key <the key above>`);
    }
  }
}

/** `runmill logout [--all]`: end the stored CLI session, or every session of the same principal. */
async function logoutCommand(rest) {
  const { flags } = parseFlags(rest);
  const conn = connection(flags, { credential: false });
  const session = storedSession(conn.url);
  if (session === undefined) {
    console.log(`The CLI has no session for ${conn.url}.`);
    return;
  }
  const res = await endSession(conn.url, session.token, flags.all === true ? { all: true } : {});
  if (res.error !== undefined) {
    fail(`could not reach ${conn.url} to end the session; it is still stored.\n  ${res.error.message}`);
  }
  // A session Runmill no longer knows has ended already. A 401 from a proxy
  // in front of the mount says nothing about it, so it stays stored.
  if (!res.ok && !runmillUnauthorized(res.status, res.body)) {
    fail(
      `${res.status} from ${conn.url}/api/auth/logout: ${printable(res.body?.error ?? "not a Runmill answer")}; ` +
        `the session is still stored.`
    );
  }
  try {
    forgetSession(conn.url);
  } catch (err) {
    fail(`the session has ended, but could not be removed from the credentials file: ${err.message}`);
  }
  if (flags.all === true && res.ok) console.log(`Ended ${Number(res.body?.ended ?? 0)} session(s) for ${conn.url}.`);
  else console.log(`Signed out of ${conn.url}.`);
}

/** `runmill whoami`: who the CLI is to the mount, and with what. */
async function whoamiCommand(rest) {
  const { flags } = parseFlags(rest);
  const conn = connection(flags);
  const body = await api(conn, "/api/auth/me");
  const p = body.principal;
  if (p === undefined) {
    console.log(`${conn.url}: a public token for ${printable(body.grant?.scope ?? "one resource")}`);
    return;
  }
  const how =
    p.source === "open"
      ? "open mode (no API key)"
      : p.source === "key"
        ? `the ${printable(p.role)} key ${printable(p.id.replace(/^key:/, ""))}${p.apps !== undefined && p.role !== "admin" ? ` (apps: ${p.apps === "*" ? "*" : p.apps.map(printable).join(", ")})` : ""}`
        : p.source === "cli-session"
          ? `a CLI session${p.login === "cloudflare" ? " from a Cloudflare login" : p.login === "access" ? " from Cloudflare Access" : ""}${body.session ? ` until ${new Date(body.session.expiresAt).toISOString()}` : ""}`
          : (conn.keySource ?? printable(p.source));
  console.log(`${conn.url}: ${printable(p.name ?? p.id)} (${printable(p.role)}), with ${how}`);
}

// Command dispatch

const HELP = `runmill runs background jobs, schedules, and durable workflows on Cloudflare Workers

Usage:
  runmill init [--engine]                   update the Wrangler config, print the lines a
                                            cloudflare.config.ts or an Alchemy stack needs, and
                                            create a starter task, or an engine-only Worker whose
                                            tasks live in an app
  runmill trigger <task-id> [--payload '<json>'] [--idempotency-key k] [--delay 5m] [--tag t]...
                            [--queue q] [--concurrency-key k]
  runmill runs [--task id] [--status failed] [--since 24h] [--tag t] [--drifted]
               [--code-version <id>] [--limit 50]
  runmill trace <run-id> [--logs 100]       print the run's span tree with log and child counts
  runmill cancel <run-id>                   stop a queued, running, or waiting run
  runmill replay <run-id> [--payload '<json>']
                                            start the same task again, with the stored payload
                                            unless --payload replaces it
  runmill queues                            list queues with depth, limits, and paused state
  runmill queues pause <queue>              stop admitting new runs on a queue
  runmill queues resume <queue>             admit work again
  runmill environments destroy <name> --confirm <name> [--since 90d] [--full]
                               [--i-know-this-is-production]
                                            start wiping an environment; --full visits every
                                            index object of the window: slower, and certain (see
                                            the environments guide for when you need it)
  runmill environments status <name>        how far the destroy of that environment has got
  runmill preflight [--task id]... [--json] [--fail-on-runs]
                                            count runs in flight per task, by the code version
                                            they last ran on, before a deploy changes a task;
                                            --fail-on-runs exits 2 when any are found
  runmill login [--url <mount>] [--key <key>] [--name n] [--no-open]
                [--account <id>] [--worker <name>] [--namespace-id <id>] [--cf-profile <name>]
                                            open the dashboard signed in, and keep a CLI session
                                            (7 days unused, 30 at most) for the commands here;
                                            with no key, on a fresh deployment whose key nobody
                                            can read, prove access with your Cloudflare login
                                            (CLOUDFLARE_API_TOKEN, a cf CLI profile, or wrangler
                                            login) until the first admin key exists
  runmill login --access [--url <mount>]    sign in with Cloudflare Access, through cloudflared
                                            (cloudflared access token, and access login when it
                                            has none); the CLI session ends with the Access
                                            session. Chosen by itself when the mount offers Access
                                            and there is no key and no open Cloudflare sign-in
  runmill access setup --url <mount> --admins a@example.com[,b@example.com]
                       [--operators ...] [--viewers '*@example.com'] [--account <id>]
                       [--name <name>] [--session-duration 24h] [--cf-profile <name>]
                                            create the Cloudflare Access application that covers
                                            only <mount>/auth/access, with your Cloudflare
                                            credential, and print the RUNMILL_ACCESS_* variables
  runmill access setup --shared --url <mount> --allow '*@example.com'[,a@example.org]
                       [--super-admins a@example.com] [--instance <name>] [--account <id>]
                       [--name <name>] [--session-duration 24h] [--cf-profile <name>]
                                            one Access application for every instance on the
                                            account, letting in --allow; also the account's role
                                            table (KV namespace runmill-access-roles), giving
                                            --super-admins *:admin, edited under Settings → Team
  runmill access join --application <id> --url <mount> [--instance <name>]
                      [--account <id>] [--cf-profile <name>]
                                            add another instance's login path to the shared
                                            application's destinations (never its policy), and
                                            print that instance's variables
  runmill logout [--all]                    end the CLI session; --all ends every session that
                                            began the same way, in every browser and CLI
  runmill whoami                            say who the CLI is signed in as
  runmill keys create <name> [--role viewer|operator|admin] [--apps a,b|'*'] [--expires 90d]
                                            create a key, shown once; the role defaults to admin,
                                            --apps grants an operator key those apps (registering
                                            them, their runners, their runs whole), and the first
                                            admin key closes Cloudflare sign-in for good
  runmill keys list                         list the keys, with role, apps, expiry and last use
  runmill keys update <id> [--expires <duration>|never] [--name <name>]
                                            rename a key, or set when it expires, from now: a
                                            rotation expires the old key once the new one works
  runmill keys revoke <id> [--yes]          revoke a key and end its sessions, everywhere within
                                            a minute; --yes for the last admin key once Cloudflare
                                            sign-in is closed

Every command except init reads --url and --key first, then RUNMILL_URL and
RUNMILL_API_KEY from the process environment, then from the files a local dev
server reads: .dev.vars (or .dev.vars.development), .env.development.local,
.env.development, .env.local and .env, the first that sets one winning.

A key from the environment is sent only to the environment's RUNMILL_URL, and
one from the dev files only to their RUNMILL_URL or the project's dev server;
either goes to a URL on this machine. Anywhere else, pass --key, or sign in
once with runmill login, whose CLI session the commands then use. The order is
--key, the environment's key, the CLI session, the dev files' key.

With no URL set, the CLI calls the dev server the project's files imply, at
/admin/runmill: with an alchemy.run.ts, the URL alchemy dev recorded in
.alchemy/state for the Worker that binds the Runmill class (1337 before it
has run); else port 5173 when package.json lists @cloudflare/vite-plugin
(cf dev runs Vite), else 8787 (wrangler dev, or cf dev on Wrangler's bundler),
or the port in vite.config's server.port or Wrangler's dev.port.
`;

switch (command) {
  case "init":
    initCommand(args.slice(1));
    break;
  case "trigger":
    await triggerCommand(args.slice(1));
    break;
  case "runs":
    await runsCommand(args.slice(1));
    break;
  case "trace":
    await traceCommand(args.slice(1));
    break;
  case "cancel":
    await cancelCommand(args.slice(1));
    break;
  case "replay":
    await replayCommand(args.slice(1));
    break;
  case "queues":
    await queuesCommand(args.slice(1));
    break;
  case "preflight":
    await preflightCommand(args.slice(1));
    break;
  case "environments":
    await environmentsCommand(args.slice(1));
    break;
  case "login":
    await loginCommand(args.slice(1));
    break;
  case "logout":
    await logoutCommand(args.slice(1));
    break;
  case "whoami":
    await whoamiCommand(args.slice(1));
    break;
  case "keys":
    await keysCommand(args.slice(1));
    break;
  case "access":
    await accessCommand(args.slice(1));
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;
  default:
    fail(`unknown command "${command}"\n\n${HELP}`);
}
