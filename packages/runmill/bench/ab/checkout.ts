/**
 * Two checkouts, two configs, two bundles, and proof that each bundle came
 * from its own tree.
 *
 * The packages export TypeScript source, so wrangler bundles a checkout
 * directly from a config whose `main` points into it: the base is a temporary
 * detached worktree outside the repository, the candidate is the working tree
 * this tool runs from. The fixture is copied from the candidate into the base
 * checkout so both sides run the same fixture against their own engine.
 *
 * The configs are generated outside the repository, next to the run's
 * artifacts. Bundles are built locally with `--dry-run` first and checked:
 * every engine module in a bundle must resolve inside its own checkout, and
 * when the engine source differs between the two refs the bundles must
 * differ too. A side that silently bundled the other side's engine would turn
 * the A/B into an A/A and report "within noise" with a straight face.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { METER_DATASET } from "./app/meter";

export const FIXTURE_DIR = "packages/runmill/bench/ab/app";
export const PROBE_DIR = "packages/runmill/bench/ab/probe-app";
/** The source a bundle's engine comes from; a difference here must show in the bundles. */
export const ENGINE_SOURCES = ["packages/engine/src", "packages/runmill/src"];

async function sh(cmd: string[], cwd: string): Promise<{ code: number; out: string }> {
  // Local commands never need the token, so they never get it.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CLOUDFLARE_API_TOKEN;
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env });
  const [o, e, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: `${o}${e}`.trim() };
}

export async function resolveRef(repoRoot: string, ref: string): Promise<string> {
  const r = await sh(["git", "-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
  if (r.code !== 0) throw new Error(`cannot resolve base ref ${JSON.stringify(ref)}: ${r.out}`);
  return r.out;
}

export async function addBaseCheckout(repoRoot: string, sha: string, path: string, log: (m: string) => void): Promise<void> {
  const add = await sh(["git", "-C", repoRoot, "worktree", "add", "--detach", path, sha], repoRoot);
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.out}`);
  log(`base checkout at ${path} (${sha.slice(0, 10)}), installing`);
  const install = await sh(["bun", "install"], path);
  if (install.code !== 0) throw new Error(`bun install in the base checkout failed: ${install.out.slice(-800)}`);
}

export async function removeBaseCheckout(repoRoot: string, path: string): Promise<void> {
  const r = await sh(["git", "-C", repoRoot, "worktree", "remove", "--force", path], repoRoot);
  if (r.code !== 0) {
    rmSync(path, { recursive: true, force: true });
    await sh(["git", "-C", repoRoot, "worktree", "prune"], repoRoot);
  }
}

/** Every worktree of this repository that a run of this tool left behind. */
export async function leftoverCheckouts(repoRoot: string): Promise<string[]> {
  const r = await sh(["git", "-C", repoRoot, "worktree", "list", "--porcelain"], repoRoot);
  return r.out
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .filter((p) => /[\\/]runmill-ab[\\/][a-z0-9]{8}[\\/]base-checkout$/.test(p));
}

/** True when the engine source differs between the base commit and the working tree. */
export async function engineSourceDiffers(repoRoot: string, baseSha: string): Promise<boolean> {
  const r = await sh(["git", "-C", repoRoot, "diff", "--quiet", baseSha, "--", ...ENGINE_SOURCES], repoRoot);
  return r.code !== 0;
}

export function installFixture(fromRoot: string, toRoot: string): string {
  const dest = join(toRoot, FIXTURE_DIR);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(join(fromRoot, FIXTURE_DIR), dest, { recursive: true });
  return join(dest, "worker.ts");
}

const common = {
  compatibility_date: "2025-08-01",
  compatibility_flags: ["nodejs_compat"],
  workers_dev: true,
  preview_urls: false,
  send_metrics: false,
};

export function fixtureConfig(o: { name: string; main: string; expiresAt: number }): Record<string, unknown> {
  return {
    name: o.name,
    main: o.main,
    ...common,
    vars: { RUNMILL_ENV: "production", RUNMILL_AB_EXPIRES_AT: String(o.expiresAt), RUNMILL_AB_METER_TAG: o.name },
    // The cost meter (`app/meter.ts`): account-level, so it outlives the Worker.
    analytics_engine_datasets: [{ binding: "AB_METER", dataset: METER_DATASET }],
    durable_objects: { bindings: [{ name: "RUNMILL", class_name: "Runmill" }] },
    migrations: [{ tag: "runmill-v1", new_sqlite_classes: ["Runmill"] }],
  };
}

export function probeConfig(o: { name: string; main: string; expiresAt: number }): Record<string, unknown> {
  return {
    name: o.name,
    main: o.main,
    ...common,
    vars: { RUNMILL_AB_EXPIRES_AT: String(o.expiresAt) },
    durable_objects: { bindings: [{ name: "PROBE", class_name: "Probe" }] },
    migrations: [{ tag: "probe-v1", new_sqlite_classes: ["Probe"] }],
  };
}

export function writeConfig(path: string, config: Record<string, unknown>): void {
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Module paths from esbuild's `// path` comments, resolved against the directory wrangler ran in. */
export function bundleModulePaths(bundle: string, cwd: string): string[] {
  const paths = new Set<string>();
  for (const m of bundle.matchAll(/^\/\/ (\S+\.(?:ts|tsx|mts|js|mjs|cjs))$/gm)) paths.add(resolve(cwd, m[1]!));
  return [...paths];
}

export const isEngineModule = (p: string): boolean =>
  ENGINE_SOURCES.some((s) => p.includes(`${sep}${s.split("/").join(sep)}${sep}`));

/** Problems with one side's bundle; empty when every engine module is from `root`. */
export function bundleProblems(bundle: string, cwd: string, root: string): string[] {
  const engine = bundleModulePaths(bundle, cwd).filter(isEngineModule);
  if (engine.length === 0) return ["no engine modules found in the bundle"];
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const foreign = engine.filter((p) => !p.startsWith(prefix));
  return foreign.length === 0
    ? []
    : [`${foreign.length} engine module(s) bundled from outside ${root}, such as ${foreign[0]}`];
}

/** Hash of the bundle with its path comments removed, so two trees' identical code hashes the same. */
export function bundleHash(bundle: string): string {
  return createHash("sha256").update(bundle.replace(/^\/\/ \S+$/gm, "")).digest("hex");
}

export interface BundleCheck {
  problems: string[];
  warnings: string[];
}

export function checkBundles(o: {
  base: { bundle: string; cwd: string; root: string };
  cand: { bundle: string; cwd: string; root: string };
  sourceDiffers: boolean;
  /** Optional string that must appear in the candidate's bundle and not the base's. */
  expect?: string;
}): BundleCheck {
  const problems = [
    ...bundleProblems(o.base.bundle, o.base.cwd, o.base.root).map((p) => `base: ${p}`),
    ...bundleProblems(o.cand.bundle, o.cand.cwd, o.cand.root).map((p) => `candidate: ${p}`),
  ];
  const warnings: string[] = [];
  const same = bundleHash(o.base.bundle) === bundleHash(o.cand.bundle);
  if (o.sourceDiffers && same) problems.push("engine source differs between the refs but the two bundles are identical");
  if (!o.sourceDiffers) warnings.push("engine source is identical between base and candidate: this is an A/A run, useful only as a noise check");
  if (o.expect !== undefined) {
    if (!o.cand.bundle.includes(o.expect)) problems.push(`candidate bundle lacks the expected marker ${JSON.stringify(o.expect)}`);
    if (o.base.bundle.includes(o.expect)) problems.push(`base bundle already contains the marker ${JSON.stringify(o.expect)}`);
  }
  return { problems, warnings };
}
