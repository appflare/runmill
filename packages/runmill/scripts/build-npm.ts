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
  // Eager, so the compiler also emits declarations for the engine sources it
  // reaches through the workspace link.
  dts: { tsc: { eager: true } },
  deps: {
    alwaysBundle: [/^@runmill\/engine/],
    // Effect and Alchemy are optional peers: `runmill/effect` imports
    // Effect, `runmill/alchemy` imports both, and nothing else imports either.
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
    url: "git+https://github.com/runmill/runmill.git",
    directory: "packages/runmill",
  },
  author: pkg.author,
  type: pkg.type,
  engines: { node: ">=18" },
  bin: pkg.bin,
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

console.log(`\nBuilt ${pkg.name}@${pkg.version} in ${DIST}`);
