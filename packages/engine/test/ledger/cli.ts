#!/usr/bin/env bun
/**
 * The cost ledger's command line. See README.md.
 *
 *   bun test/ledger/cli.ts run [--only a,b] [--out DIR] [--tree PATH]
 *   bun test/ledger/cli.ts budget
 *   bun test/ledger/cli.ts compare [--base REF] [--base-dir PATH] [--threshold PCT] [--rounds N]
 *                                  [--allow KEY[,KEY...]] [--only a,b] [--out DIR] [--keep] [--self]
 *   bun test/ledger/cli.ts diff --from BASE.json --to CANDIDATE.json [--threshold PCT] [--allow ...]
 *
 * Run from `packages/engine` (the package scripts do). Nothing here talks to
 * Cloudflare: every measurement runs in the local workerd the engine tests use.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, harnessNotice, sh, withBaseTree } from "../compare-tree";
import { cheaper, compareLedgerRuns, formatComparison, formatLedger, keyOf, LEDGER_MARKER, type Ledger } from "./report";

/** This checkout's engine package. */
const ENGINE = fileURLToPath(new URL("../..", import.meta.url));
const ROOT = resolve(ENGINE, "../..");

/**
 * The ledger's own code, relative to the repository root. `compare` copies
 * these from this checkout into the base checkout before measuring it, so
 * both sides are measured by the same scenarios, meter and tasks; only the
 * engine under them differs.
 */
export const HARNESS = [
  "packages/engine/vitest.ledger.config.ts",
  "packages/engine/test/meter.ts",
  "packages/engine/test/meter-scenarios.ts",
  "packages/engine/test/ledger",
];

function args(argv: string[]): { cmd: string; opts: Map<string, string | true> } {
  const [cmd = "run", ...rest] = argv;
  const opts = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) opts.set(a.slice(2), true);
    else opts.set(a.slice(2), next), i++;
  }
  return { cmd, opts };
}

/** Measure the engine of the checkout at `root` with the ledger code that checkout holds. */
function measure(root: string, only: string | undefined, label: string): Ledger {
  const engine = join(root, "packages/engine");
  const vitest = join(root, "node_modules/.bin/vitest");
  if (!existsSync(vitest)) throw new Error(`no node_modules in ${root}: run \`bun install\` there first`);
  process.stderr.write(`measuring ${label} (${root})...\n`);
  const started = Date.now();
  const out = sh(vitest, ["run", "--config", "vitest.ledger.config.ts"], engine, { LEDGER_ONLY: only ?? "" });
  const line = out.split("\n").find((l) => l.startsWith(LEDGER_MARKER));
  if (!line) throw new Error(`the ledger run in ${root} printed no ledger`);
  const ledger = JSON.parse(line.slice(LEDGER_MARKER.length)) as Ledger;
  ledger.engine = git(root, "describe", "--always", "--dirty");
  process.stderr.write(`measured ${label} in ${Math.round((Date.now() - started) / 1000)}s\n`);
  return ledger;
}

function write(dir: string, name: string, ledger: Ledger): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(ledger, null, 2)}\n`);
  writeFileSync(join(dir, `${name}.md`), `${formatLedger(ledger)}\n`);
}

const defaultOut = () => join(tmpdir(), "runmill-ledger");

function run(opts: Map<string, string | true>): void {
  const tree = typeof opts.get("tree") === "string" ? resolve(opts.get("tree") as string) : ROOT;
  const only = opts.get("only") as string | undefined;
  const ledger = measure(tree, only, "ledger");
  const out = outOf(opts);
  write(out, "ledger", ledger);
  console.log(formatLedger(ledger));
  process.stderr.write(`wrote ${join(out, "ledger.json")} and ${join(out, "ledger.md")}\n`);
}

/**
 * Write `budget.json` from this checkout: the rows written and requests the
 * engine suite holds each scenario to (see `write-budget.test.ts`). Measured
 * twice, keeping each scenario's cheaper measurement, so a timer race does
 * not loosen a budget (see `cheaper`).
 */
function budget(): void {
  const ledger = cheaper(measure(ROOT, undefined, "budget"), measure(ROOT, undefined, "budget, again"));
  const file = join(ENGINE, "test/ledger/budget.json");
  const budgets: Record<string, Record<string, number>> = {};
  for (const s of ledger.scenarios) {
    // Up to the next hundredth: a mean over many runs (the flood) may land a
    // queue alarm more or less, a few thousandths of a request a run.
    const up = (n: number) => Math.ceil(n * 100 - 1e-9) / 100;
    budgets[keyOf(s)] = { rowsWritten: up(s.total.rowsWritten), requests: up(s.total.requests) };
  }
  writeFileSync(file, `${JSON.stringify({ measured: ledger.engine, budgets }, null, 2)}\n`);
  console.log(formatLedger(ledger));
  process.stderr.write(`wrote ${file}\n`);
}

const thresholdOf = (opts: Map<string, string | true>) => {
  const threshold = Number(opts.get("threshold") ?? 2);
  if (!(threshold >= 0)) throw new Error(`--threshold must be a percentage of at least 0`);
  return threshold;
};
const allowOf = (opts: Map<string, string | true>) =>
  typeof opts.get("allow") === "string" ? (opts.get("allow") as string).split(",").map((s) => s.trim()) : [];

/** Times `compare` measures a suspect scenario again on each side (`--rounds`). */
const ROUNDS = 4;
const roundsOf = (opts: Map<string, string | true>) => {
  if (opts.has("no-confirm")) return 0;
  const rounds = Number(opts.get("rounds") ?? ROUNDS);
  if (!Number.isInteger(rounds) || rounds < 0) throw new Error(`--rounds must be a whole number of at least 0`);
  return rounds;
};

const comparison = (base: Ledger[], cand: Ledger[], opts: Map<string, string | true>) =>
  compareLedgerRuns(base, cand, { thresholdPct: thresholdOf(opts), allow: allowOf(opts) });

/** Print and write the comparison of each side's ledgers; the exit code is 1 on a regression. */
function report(base: Ledger[], cand: Ledger[], opts: Map<string, string | true>, out: string, harnessDiffers?: string[]): number {
  const result = comparison(base, cand, opts);
  const notice = harnessDiffers === undefined ? [] : [`**${harnessNotice(harnessDiffers)}**`, ""];
  // The dollar and by-role tables show one ledger a side: each scenario's
  // cheapest measurement, the same ledgers written to base.json and candidate.json.
  const text = [...notice, formatComparison(result, base.reduce(cheaper), cand.reduce(cheaper))].join("\n");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "compare.md"), `${text}\n`);
  console.log(text);
  process.stderr.write(`wrote ${join(out, "compare.md")}\n`);
  return result.regressions.length > 0 ? 1 : 0;
}

/** Compare two ledgers already written, by `run` or `compare`. */
function diff(opts: Map<string, string | true>): number {
  const from = opts.get("from");
  const to = opts.get("to");
  if (typeof from !== "string" || typeof to !== "string") throw new Error("diff needs --from BASE.json --to CANDIDATE.json");
  const read = (f: string) => JSON.parse(readFileSync(resolve(f), "utf8")) as Ledger;
  return report([read(from)], [read(to)], opts, outOf(opts));
}

const outOf = (opts: Map<string, string | true>) =>
  typeof opts.get("out") === "string" ? resolve(opts.get("out") as string) : defaultOut();

function compare(opts: Map<string, string | true>): number {
  thresholdOf(opts);
  const rounds = roundsOf(opts);
  const only = opts.get("only") as string | undefined;
  const sides = (base: string, ref: string, differs: string[]) => {
    const bases = [measure(base, only, `base ${ref}`)];
    const cands = [measure(ROOT, only, "candidate (working tree)")];
    // Some scenarios cost a little more or less from one run to the next (a
    // timer racing the work it backs up, children finishing in another order,
    // a child's id landing on its parent's index shard or not). So a
    // scenario that rose is measured again on both sides, `rounds` times,
    // alternating, and judged on every measurement (see `compareLedgerRuns`).
    const suspects = [...new Set(comparison(bases, cands, opts).regressions.map((r) => r.scenario))];
    if (suspects.length && rounds > 0) {
      process.stderr.write(`measuring again, ${rounds} times on both sides: ${suspects.join("; ")}\n`);
      for (let i = 1; i <= rounds; i++) {
        bases.push(measure(base, suspects.join(","), `base ${ref}, again (${i}/${rounds})`));
        cands.push(measure(ROOT, suspects.join(","), `candidate, again (${i}/${rounds})`));
      }
    }
    const out = outOf(opts);
    write(out, "base", bases.reduce(cheaper));
    write(out, "candidate", cands.reduce(cheaper));
    process.stderr.write(`wrote base.json, base.md, candidate.json and candidate.md to ${out} (each scenario's cheapest measurement)\n`);
    return report(bases, cands, opts, out, differs);
  };
  // This tree against itself: the check that the comparison is stable. It
  // must pass; when it does not, a scenario varies by more than the rule
  // absorbs, and no comparison against another tree can be trusted on it.
  if (opts.has("self")) {
    if (opts.has("base") || opts.has("base-dir")) throw new Error("--self compares this tree with itself; it takes no --base or --base-dir");
    return sides(ROOT, `${git(ROOT, "describe", "--always", "--dirty")} (itself, --self)`, []);
  }
  return withBaseTree(
    {
      root: ROOT,
      ref: typeof opts.get("base") === "string" ? (opts.get("base") as string) : undefined,
      baseDir: typeof opts.get("base-dir") === "string" ? resolve(opts.get("base-dir") as string) : undefined,
      keep: opts.has("keep"),
      harness: HARNESS,
      tag: "runmill-ledger",
    },
    sides
  );
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { cmd, opts } = args(process.argv.slice(2));
  try {
    if (cmd === "run") run(opts);
    else if (cmd === "budget") budget();
    else if (cmd === "compare") process.exitCode = compare(opts);
    else if (cmd === "diff") process.exitCode = diff(opts);
    else throw new Error(`unknown command: ${cmd} (run, budget, compare or diff)`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  }
}

