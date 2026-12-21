#!/usr/bin/env bun
/**
 * The load simulation's command line (Layer 2 of docs/verification.md).
 *
 *   bun test/sim/cli.ts run     [--only a,b] [--out DIR] [--tree PATH] [--compression N] [--scale N] [--no-latency]
 *   bun test/sim/cli.ts compare [--base REF] [--base-dir PATH] [--keep] [--only a,b] [--out DIR]
 *                               [--compression N] [--scale N] [--no-latency] [--self] [--rounds N]
 *   bun test/sim/cli.ts diff    --from BASE.json --to CANDIDATE.json [--out DIR]
 *
 * Run from `packages/engine` (the package scripts do). Nothing here talks to
 * Cloudflare: every scenario runs in the local workerd the engine tests use,
 * one workerd process per scenario.
 *
 * Exit codes: 0 pass, 1 regression (or, for `run`, a limit broken), 2 could not
 * measure: no results, a scenario on one side only, or no check run. Never 0
 * for a comparison that compared nothing.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, harnessNotice, withBaseTree } from "../compare-tree";
import {
  DEFAULT_COMPRESSION,
  SIM_MARKER,
  defaultProfile,
  latencyFrom,
  type Calibration,
  type SimResult,
  type SimScenario,
} from "./profile";
import { absoluteChecks, compareResults, formatComparison, formatRun, medianRun } from "./report";

const ENGINE = fileURLToPath(new URL("../..", import.meta.url));
const ROOT = resolve(ENGINE, "../..");
const CALIBRATION = join(ENGINE, "bench/calibration/cloudflare.json");

/**
 * The simulation's own code, relative to the repository root. `compare`
 * copies these from this checkout into the base checkout, so both sides are
 * driven by the same scenarios, meter, tasks and verdicts; only the engine
 * differs. The engine's own test hooks (`setLatencyModel`,
 * `setTimeCompression`, `noteGauge`) cannot be copied, so the base must
 * already have them.
 */
export const HARNESS = [
  "packages/engine/vitest.sim.config.ts",
  "packages/engine/test/meter.ts",
  "packages/engine/test/meter-scenarios.ts",
  "packages/engine/test/ledger",
  "packages/engine/test/sim",
  "packages/engine/bench/calibration",
];

const HOOKS = ["setLatencyModel", "setTimeCompression", "setGauges", "noteGauge", "scaledMs"];

type Opts = Map<string, string | true>;

function args(argv: string[]): { cmd: string; opts: Opts } {
  const [cmd = "run", ...rest] = argv;
  const opts: Opts = new Map();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) opts.set(a.slice(2), true);
    else opts.set(a.slice(2), next), i++;
  }
  return { cmd, opts };
}

const str = (opts: Opts, k: string) => (typeof opts.get(k) === "string" ? (opts.get(k) as string) : undefined);
const num = (opts: Opts, k: string, d: number) => {
  const v = str(opts, k);
  if (v === undefined) return d;
  const n = Number(v);
  if (!(n > 0)) throw new Error(`--${k} must be a positive number`);
  return n;
};

function scenarios(opts: Opts): SimScenario[] {
  const cal = JSON.parse(readFileSync(CALIBRATION, "utf8")) as Calibration;
  const scale = num(opts, "scale", 1);
  const latency = opts.has("no-latency") ? undefined : latencyFrom(cal, scale, "bench/calibration/cloudflare.json");
  const bareLatency = opts.has("no-latency")
    ? undefined
    : latencyFrom(cal, scale, "bench/calibration/cloudflare.json", undefined, "doToDoWarm");
  const all = defaultProfile({
    latency,
    bareLatency,
    outputGateMs: cal.derived?.outputGateMeanMs,
    compression: num(opts, "compression", DEFAULT_COMPRESSION),
  });
  const only = str(opts, "only")?.split(",").map((s) => s.trim());
  const picked = only ? all.filter((s) => only.includes(s.name)) : all;
  if (picked.length === 0) throw new Error(`no scenario named ${only}: ${all.map((s) => s.name).join(", ")}`);
  return picked;
}

/**
 * A directory on tmpfs for workerd's storage, when the machine has one.
 * Local Durable Object SQLite lives under the OS temp directory; on a disk
 * every commit waits for fsync, which a busy queue shard does hundreds of
 * times a second, and the shard's timers then fire hundreds of milliseconds
 * late. Deployed, a write is durable in a few milliseconds (calibrated). On
 * this project's first machine, moving it to tmpfs took a shard from 105 to
 * 430 completions a second.
 */
function storageDir(): { dir: string; tmpfs: boolean } {
  if (process.platform === "linux" && existsSync("/dev/shm")) {
    return { dir: mkdtempSync("/dev/shm/runmill-sim-"), tmpfs: true };
  }
  process.stderr.write("no /dev/shm: workerd storage stays on disk, where fsync slows every write; read timings as pessimistic\n");
  return { dir: mkdtempSync(join(tmpdir(), "runmill-sim-")), tmpfs: false };
}

/** Run one scenario on the checkout at `root`, in its own workerd. */
function measureOne(root: string, sc: SimScenario, label: string): SimResult {
  const engine = join(root, "packages/engine");
  const vitest = join(root, "node_modules/.bin/vitest");
  if (!existsSync(vitest)) throw new Error(`no node_modules in ${root}: run \`bun install\` there first`);
  const storage = storageDir();
  const started = Date.now();
  process.stderr.write(`  ${label}: ${sc.name}... `);
  try {
    const r = spawnSync(vitest, ["run", "--config", "vitest.sim.config.ts"], {
      cwd: engine,
      env: { ...process.env, SIM_SCENARIO: JSON.stringify(sc), TMPDIR: storage.dir },
      encoding: "utf8",
      maxBuffer: 1 << 30,
      timeout: 900_000,
    });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    const line = out.split("\n").find((l) => l.startsWith(SIM_MARKER));
    if (!line) throw new Error(`the simulation in ${root} printed no result (exit ${r.status})\n${out.split("\n").slice(-40).join("\n")}`);
    const result = JSON.parse(line.slice(SIM_MARKER.length)) as SimResult;
    result.engine = git(root, "describe", "--always", "--dirty");
    process.stderr.write(`${Math.round((Date.now() - started) / 1000)}s\n`);
    return result;
  } finally {
    rmSync(storage.dir, { recursive: true, force: true });
  }
}

function measure(root: string, list: SimScenario[], label: string): SimResult[] {
  process.stderr.write(`measuring ${label} (${root})\n`);
  return list.map((sc) => measureOne(root, sc, label));
}

const outOf = (opts: Opts) => resolve(str(opts, "out") ?? join(tmpdir(), "runmill-sim"));

function write(dir: string, name: string, data: unknown, md: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  writeFileSync(join(dir, `${name}.md`), `${md}\n`);
}

function run(opts: Opts): number {
  const tree = str(opts, "tree") ? resolve(str(opts, "tree")!) : ROOT;
  const results = measure(tree, scenarios(opts), "engine");
  const checks = results.flatMap((r) => absoluteChecks(r));
  const md = formatRun(results, checks);
  const out = outOf(opts);
  write(out, "sim", { results, checks }, md);
  console.log(md);
  process.stderr.write(`wrote ${join(out, "sim.json")} and ${join(out, "sim.md")}\n`);
  return checks.some((c) => c.verdict === "fail") ? 1 : 0;
}

function report(
  base: SimResult[],
  cand: SimResult[],
  out: string,
  harnessDiffers?: string[],
  again?: { note: string; base: SimResult[]; candidate: SimResult[] }
): number {
  const result = compareResults(base, cand);
  const notice = harnessDiffers === undefined ? [] : [`**${harnessNotice(harnessDiffers)}**`, ""];
  const confirmed = again ? [again.note, ""] : [];
  const md = [...notice, ...confirmed, formatComparison(result, base, cand)].join("\n");
  const runs = again ? { allBase: again.base, allCandidate: again.candidate } : {};
  write(out, "compare", { base, candidate: cand, checks: result.checks, regressions: result.regressions, harnessDiffers, ...runs }, md);
  console.log(md);
  process.stderr.write(`wrote ${join(out, "compare.json")} and ${join(out, "compare.md")}\n`);
  // Could-not-measure wins over a regression found in what was measured: the
  // comparison is not whole either way, and 2 says so.
  if (result.couldNotMeasure.length > 0) {
    process.stderr.write(`could not measure: ${result.couldNotMeasure.join("; ")}\n`);
    return 2;
  }
  return result.regressions.length > 0 ? 1 : 0;
}

function checkHooks(base: string): void {
  const hooks = join(base, "packages/engine/src/test-hooks.ts");
  const text = existsSync(hooks) ? readFileSync(hooks, "utf8") : "";
  const lacking = HOOKS.filter((h) => !new RegExp(`export function ${h}\\b`).test(text));
  if (lacking.length) {
    throw new Error(
      `the base engine lacks the Layer 2 test hooks (${lacking.join(", ")}), so it cannot be simulated alike. ` +
        "Pass --base with a commit that has them: the commit this branch forked from, if the change is yours, or the first commit with them."
    );
  }
}

/** Times `compare` runs a failing scenario again on each side (`--rounds`). */
const ROUNDS = 2;

function compare(opts: Opts): number {
  const list = scenarios(opts);
  const rounds = opts.has("rounds") ? Number(str(opts, "rounds")) : ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 0) throw new Error("--rounds must be a whole number of at least 0");
  const sides = (base: string, ref: string, differs: string[]) => {
    // One side after the other, never together: both share the machine's
    // cores, and a side measured while the other runs is measured slower.
    const baseResults = measure(base, list, `base ${ref}`);
    const candResults = measure(ROOT, list, "candidate (working tree)");
    // A run can fall into a slow mode now and then on the same tree: in one
    // of sixteen shard8 runs the one workerd thread stalled for seconds
    // twice, slots outlived the lost-dispatch interval and drain took 7.5 s
    // against 3. So a scenario that failed is run again on both sides,
    // alternating, and each side is judged by its run with the median drain
    // time: one stray run on a side no longer decides, a change that is slow
    // every time still fails.
    const failed = list.filter((sc) => compareResults(baseResults, candResults).regressions.some((c) => c.scenario === sc.name));
    if (failed.length === 0 || rounds === 0) return report(baseResults, candResults, outOf(opts), differs);
    process.stderr.write(`running again, ${rounds} times on both sides: ${failed.map((sc) => sc.name).join(", ")}\n`);
    const allBase = [...baseResults];
    const allCand = [...candResults];
    for (let i = 1; i <= rounds; i++) {
      allBase.push(...measure(base, failed, `base ${ref}, again (${i}/${rounds})`));
      allCand.push(...measure(ROOT, failed, `candidate, again (${i}/${rounds})`));
    }
    const pick = (all: SimResult[]) => list.map((sc) => medianRun(all.filter((r) => r.scenario.name === sc.name)));
    const note =
      `Run again on both sides: ${failed.map((sc) => sc.name).join(", ")} (${rounds + 1} runs a side). ` +
      "Each side is judged by its run with the median drain time; every run is in compare.json (`allBase`, `allCandidate`).";
    return report(pick(allBase), pick(allCand), outOf(opts), differs, { note, base: allBase, candidate: allCand });
  };
  // This tree against itself: the check that the verdicts are stable. A
  // failure here is noise the thresholds do not absorb.
  if (opts.has("self")) {
    if (opts.has("base") || opts.has("base-dir")) throw new Error("--self compares this tree with itself; it takes no --base or --base-dir");
    return sides(ROOT, `${git(ROOT, "describe", "--always", "--dirty")} (itself, --self)`, []);
  }
  return withBaseTree(
    {
      root: ROOT,
      ref: str(opts, "base"),
      baseDir: str(opts, "base-dir") ? resolve(str(opts, "base-dir")!) : undefined,
      keep: opts.has("keep"),
      harness: HARNESS,
      tag: "runmill-sim",
      check: checkHooks,
    },
    sides
  );
}

function diff(opts: Opts): number {
  const from = str(opts, "from");
  const to = str(opts, "to");
  if (!from || !to) throw new Error("diff needs --from BASE.json --to CANDIDATE.json");
  const read = (f: string): SimResult[] => {
    const j = JSON.parse(readFileSync(resolve(f), "utf8")) as { results?: unknown; candidate?: unknown };
    const list = j?.results ?? j?.candidate;
    if (!Array.isArray(list) || !list.every((r) => typeof (r as SimResult)?.scenario?.name === "string")) {
      throw new Error(`${f} is not a sim.json (results) or compare.json (candidate) of simulation results`);
    }
    return list as SimResult[];
  };
  return report(read(from), read(to), outOf(opts));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { cmd, opts } = args(process.argv.slice(2));
  try {
    if (cmd === "run") process.exitCode = run(opts);
    else if (cmd === "compare") process.exitCode = compare(opts);
    else if (cmd === "diff") process.exitCode = diff(opts);
    else throw new Error(`unknown command: ${cmd} (run, compare or diff)`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  }
}
