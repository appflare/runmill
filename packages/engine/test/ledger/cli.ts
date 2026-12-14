#!/usr/bin/env bun
/**
 * The cost ledger's command line. See README.md.
 *
 *   bun test/ledger/cli.ts run [--only a,b] [--out DIR] [--tree PATH]
 *   bun test/ledger/cli.ts budget
 *   bun test/ledger/cli.ts compare [--base REF] [--base-dir PATH] [--threshold PCT]
 *                                  [--allow KEY[,KEY...]] [--only a,b] [--out DIR] [--keep]
 *   bun test/ledger/cli.ts diff --from BASE.json --to CANDIDATE.json [--threshold PCT] [--allow ...]
 *
 * Run from `packages/engine` (the package scripts do). Nothing here talks to
 * Cloudflare: every measurement runs in the local workerd the engine tests use.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cheaper, compareLedgers, formatComparison, formatLedger, keyOf, LEDGER_MARKER, type Ledger } from "./report";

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

function sh(cmd: string, argv: string[], cwd: string, env: Record<string, string> = {}): string {
  const r = spawnSync(cmd, argv, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) {
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").slice(-60).join("\n");
    throw new Error(`${cmd} ${argv.join(" ")} (in ${cwd}) exited ${r.status}\n${out}`);
  }
  return r.stdout;
}

const git = (cwd: string, ...argv: string[]) => sh("git", argv, cwd).trim();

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

const comparison = (baseLedger: Ledger, candLedger: Ledger, opts: Map<string, string | true>) =>
  compareLedgers(baseLedger, candLedger, { thresholdPct: thresholdOf(opts), allow: allowOf(opts) });

/** Print and write the comparison of two ledgers; the exit code is 1 on a regression. */
function report(baseLedger: Ledger, candLedger: Ledger, opts: Map<string, string | true>, out: string): number {
  const result = comparison(baseLedger, candLedger, opts);
  const text = formatComparison(result, baseLedger, candLedger);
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
  return report(read(from), read(to), opts, outOf(opts));
}

const outOf = (opts: Map<string, string | true>) =>
  typeof opts.get("out") === "string" ? resolve(opts.get("out") as string) : defaultOut();

function compare(opts: Map<string, string | true>): number {
  thresholdOf(opts);
  const only = opts.get("only") as string | undefined;
  const ref = typeof opts.get("base") === "string" ? (opts.get("base") as string) : git(ROOT, "merge-base", "HEAD", "origin/main");
  const sha = git(ROOT, "rev-parse", ref);
  const given = typeof opts.get("base-dir") === "string" ? resolve(opts.get("base-dir") as string) : undefined;
  // Without --base-dir, a temporary worktree; with one that does not exist,
  // a worktree there; with one that does, that checkout as it is.
  const tempParent = given ? undefined : mkdtempSync(join(tmpdir(), "runmill-ledger-base-"));
  const base = given ?? join(tempParent!, "tree");
  const made = !existsSync(base);
  if (made) {
    process.stderr.write(`checking out ${ref} (${sha.slice(0, 10)}) into ${base}\n`);
    git(ROOT, "worktree", "add", "--detach", base, sha);
  } else if (git(base, "rev-parse", "HEAD") !== sha) {
    throw new Error(`${base} is at ${git(base, "rev-parse", "HEAD")}, not ${sha}: check out ${ref} there or omit --base-dir`);
  }
  // The base's own copies of the ledger code, put back afterwards in a checkout we did not make.
  const backup = mkdtempSync(join(tmpdir(), "runmill-ledger-harness-"));
  const replaced: string[] = [];
  try {
    if (!existsSync(join(base, "node_modules/.bin/vitest"))) {
      process.stderr.write(`installing dependencies in ${base}\n`);
      sh("bun", ["install", "--frozen-lockfile"], base);
    }
    // The candidate's ledger code replaces the base's, so both are measured alike.
    for (const path of HARNESS) {
      const to = join(base, path);
      if (existsSync(to)) {
        replaced.push(path);
        mkdirSync(dirname(join(backup, path)), { recursive: true });
        cpSync(to, join(backup, path), { recursive: true });
      }
      rmSync(to, { recursive: true, force: true });
      mkdirSync(dirname(to), { recursive: true });
      cpSync(join(ROOT, path), to, { recursive: true });
    }
    process.stderr.write(
      `measuring both with this checkout's ledger code: ${HARNESS.join(", ")}` +
        (replaced.length ? ` (in place of the base's ${replaced.map((p) => relative("packages/engine", p)).join(", ")})` : "") +
        "\n"
    );
    let baseLedger = measure(base, only, `base ${ref}`);
    let candLedger = measure(ROOT, only, "candidate (working tree)");
    // A timer that races the work it backs up can add a request to one
    // measurement and not the next, so a regression is measured again on
    // both sides and each side keeps its cheaper measurement (see `cheaper`).
    const suspects = [...new Set(comparison(baseLedger, candLedger, opts).regressions.map((r) => r.scenario))];
    if (suspects.length && !opts.has("no-confirm")) {
      process.stderr.write(`measuring again, on both sides: ${suspects.join("; ")}\n`);
      baseLedger = cheaper(baseLedger, measure(base, suspects.join(","), `base ${ref}`));
      candLedger = cheaper(candLedger, measure(ROOT, suspects.join(","), "candidate (working tree)"));
    }
    const out = outOf(opts);
    write(out, "base", baseLedger);
    write(out, "candidate", candLedger);
    process.stderr.write(`wrote base.json, base.md, candidate.json and candidate.md to ${out}\n`);
    return report(baseLedger, candLedger, opts, out);
  } finally {
    if (made && !opts.has("keep")) {
      git(ROOT, "worktree", "remove", "--force", base);
      if (tempParent) rmSync(tempParent, { recursive: true, force: true });
    } else {
      for (const path of HARNESS) rmSync(join(base, path), { recursive: true, force: true });
      for (const path of replaced) cpSync(join(backup, path), join(base, path), { recursive: true });
      if (made) process.stderr.write(`kept the base checkout at ${base}\n`);
    }
    rmSync(backup, { recursive: true, force: true });
  }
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

