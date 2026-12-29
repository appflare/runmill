/**
 * Build the publishable package into `dist/`:
 *
 *   bun run build:npm && npm publish ./dist --tag next
 *
 * Pass `--tag next` for a prerelease: npm 10 publishes it as `latest` otherwise.
 *
 * The workspace resolves `runmill` to TypeScript source, so this package's own
 * manifest stays private and `dist/package.json` is generated from it. The
 * engine is not published on its own: it is bundled into the output, and its
 * dependencies become dependencies of `runmill`.
 */
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "tsdown";
import { SDK_VERSION } from "../src/serve/index";

const ROOT = resolve(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const pkg = readJson(join(ROOT, "package.json"));
const engine = readJson(join(ROOT, "../engine/package.json"));

if (SDK_VERSION !== `runmill@${pkg.version}`) {
  throw new Error(`SDK_VERSION is ${SDK_VERSION}, but package.json is at ${pkg.version}. Update src/serve/index.ts.`);
}

// "./worker" -> { name: "worker", source: "./src/worker.ts" }
const entries = Object.entries(pkg.exports as Record<string, string>).map(([subpath, source]) => ({
  subpath,
  name: subpath === "." ? "index" : subpath.slice(2),
  source,
}));

rmSync(DIST, { recursive: true, force: true });
// One build with shared chunks, not one per entry: the ambient context and the
// task registry are module state, and every entry must see the same copy.
await build({
  cwd: ROOT,
  config: false,
  entry: Object.fromEntries(entries.map((e) => [e.name, e.source])),
  outDir: DIST,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  // The compiler skips declarations for files it reaches through node_modules,
  // which is how the workspace link reaches the engine. Eager mode makes every
  // file the tsconfig lists a root of one program, so the engine sources must be
  // listed: for a file outside that list the plugin builds a whole new program,
  // one per engine module, which ran this build out of memory.
  // tsconfig.build.json lists src and ../engine/src only.
  tsconfig: join(ROOT, "tsconfig.build.json"),
  dts: { tsc: { eager: true } },
  deps: {
    alwaysBundle: [/^@runmill\/engine/],
    // Effect and Alchemy are optional peers: `runmill/effect` and
    // `runmill/effect/test` import Effect, `runmill/alchemy` imports both, and
    // nothing else imports either.
    neverBundle: [
      /^cloudflare:/,
      /^node:/,
      /^effect(\/|$)/,
      /^alchemy(\/|$)/,
      /^@alchemy\.run\//,
      ...Object.keys(engine.dependencies),
    ],
  },
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
});

const { "@runmill/engine": _bundled, ...ownDependencies } = pkg.dependencies;
const manifest = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  keywords: [
    "background-jobs",
    "queue",
    "schedules",
    "durable-execution",
    "workflows",
    "cloudflare",
    "cloudflare-workers",
    "durable-objects",
  ],
  license: pkg.license,
  homepage: pkg.homepage,
  repository: {
    type: "git",
    url: "git+https://github.com/appflare/runmill.git",
    directory: "packages/runmill",
  },
  author: pkg.author,
  type: pkg.type,
  engines: { node: ">=18" },
  // npm 10 rewrites a bin path that starts with "./" when it publishes, and
  // warns that it "auto-corrected" the manifest. Write the form it keeps.
  bin: Object.fromEntries(
    Object.entries(pkg.bin as Record<string, string>).map(([name, path]) => [name, path.replace(/^\.\//, "")])
  ),
  exports: {
    ...Object.fromEntries(
      entries.map((e) => [e.subpath, { types: `./${e.name}.d.ts`, default: `./${e.name}.js` }])
    ),
    "./package.json": "./package.json",
  },
  dependencies: { ...engine.dependencies, ...ownDependencies },
  peerDependencies: pkg.peerDependencies,
  peerDependenciesMeta: pkg.peerDependenciesMeta,
  publishConfig: { access: "public" },
};
writeFileSync(join(DIST, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(join(ROOT, "bin"), join(DIST, "bin"), { recursive: true });
cpSync(join(ROOT, "README.md"), join(DIST, "README.md"));
cpSync(join(ROOT, "../../LICENSE"), join(DIST, "LICENSE"));

// Everything but these loads outside workerd: an Alchemy host imports
// runmill/alchemy and the engine's settings at plan time, under Bun or Node
// (#96). Shared chunks decide what each entry pulls in, so check the output.
const WORKERD_ONLY = new Set(["./worker", "./test", "./effect/test"]);
for (const { subpath } of entries.filter((e) => !WORKERD_ONLY.has(e.subpath))) {
  const specifier = `${pkg.name}${subpath.slice(1)}`;
  const check = Bun.spawnSync(["node", "--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`], {
    cwd: DIST,
    stderr: "pipe",
  });
  if (check.exitCode !== 0) {
    throw new Error(`${specifier} does not load under Node:\n${check.stderr.toString()}`);
  }
}

console.log(`\nBuilt ${pkg.name}@${pkg.version} in ${DIST}`);
