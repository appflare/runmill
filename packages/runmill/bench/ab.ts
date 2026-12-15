/**
 * Deployed A/B: the one number about engine performance worth trusting.
 *
 *   bun packages/runmill/bench/ab.ts estimate --profile=quick|full|probe
 *   bun packages/runmill/bench/ab.ts run --profile=quick|full [--base=origin/main] [--out-dir=<dir>] [--dry-run]
 *   bun packages/runmill/bench/ab.ts probe --out=<calibration.json> [--dry-run]
 *   bun packages/runmill/bench/ab.ts sweep [--dry-run]
 *
 * A local benchmark once showed a change +50-100% faster; deployed side by
 * side on Cloudflare it was 2-10x slower at completing runs under load and
 * ~17% more expensive per run. This tool automates the deployed comparison:
 * two Workers built from two checkouts, driven in alternating order, costed
 * from Cloudflare's analytics, then deleted.
 *
 * `run` and `probe` spend money on a shared account. They refuse to start
 * without a human-granted allowance, deduct their estimate from it before
 * deploying (and never credit it back once anything reached Cloudflare),
 * hold a global lock, stop driving at a hard wall-time ceiling,
 * and tear down on every exit path. `estimate`, `--dry-run`, and the unit
 * tests never touch Cloudflare. See README.md, "Deployed A/B".
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchApi } from "./lib/api";
import { maskOrigin, REPO_ROOT } from "./lib/harness";
import { sleep } from "./lib/stats";
import {
  acquireLock,
  AllowanceError,
  defaultPaths,
  LockError,
  markSpent,
  readAllowance,
  release,
  reserve,
  type Lock,
} from "./ab/allowance";
import {
  addBaseCheckout,
  checkBundles,
  engineSourceDiffers,
  FIXTURE_DIR,
  fixtureConfig,
  installFixture,
  leftoverCheckouts,
  PROBE_DIR,
  probeConfig,
  removeBaseCheckout,
  resolveRef,
  writeConfig,
} from "./ab/checkout";
import {
  bundleWorker,
  CloudflareApi,
  credsFromEnv,
  deleteWorker,
  deployWorker,
  maskText,
  putSecret,
  wranglerRunner,
  type CfCreds,
  type Wrangler,
} from "./ab/cloudflare";
import { ANALYTICS_TEARDOWN_MARGIN_MS, collectCosts, fetchUsage, sleepUnlessStopped, type Costs, type SideUsage } from "./ab/cost";
import { driveSegment, missingSegment } from "./ab/drive";
import { deleteAndVerify, sweepRemote } from "./ab/leftovers";
import type { SegmentMetrics } from "./ab/metrics";
import {
  checkCeilings,
  describeEstimate,
  estimateProbe,
  estimateProfile,
  EXPIRY_MARGIN_MS,
  isProfile,
  MAX_RUNS_PER_INVOCATION,
  MAX_WALL_MS,
  newRunId,
  PROBE_MAX_WALL_MS,
  PROFILES,
  workerName,
  type Estimate,
  type Profile,
  type Side,
} from "./ab/plan";
import { probeReady, runProbe } from "./ab/probe";
import { Session } from "./ab/session";
import { callText, computeVerdicts, failingCall, renderReport } from "./ab/verdict";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const SIDES: Side[] = ["base", "cand"];

type Flags = Record<string, string | true>;

function parseArgs(argv: string[]): { command: string | undefined; flags: Flags } {
  const flags: Flags = {};
  let command: string | undefined;
  for (const a of argv) {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq === -1) flags[a.slice(2)] = true;
      else flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (command === undefined) command = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return { command, flags };
}

const str = (flags: Flags, name: string): string | undefined => {
  const v = flags[name];
  if (v === true) throw new Error(`--${name} needs a value`);
  return v;
};

function allowFlags(flags: Flags, allowed: string[]): void {
  for (const k of Object.keys(flags)) if (!allowed.includes(k)) throw new Error(`unknown flag --${k}`);
}

const inside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Artifacts, generated configs, the key file and the base checkout live here, never in the repository. */
function makeRunDir(out: string | undefined, runId: string): string {
  const dir = join(resolve(out ?? tmpdir()), "runmill-ab", runId);
  if (inside(dir, REPO_ROOT)) throw new Error(`--out-dir must be outside the repository (${REPO_ROOT}): the run directory holds the API key`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function makeLogger(file: string): (m: string) => void {
  return (m) => {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${maskText(m)}`;
    console.log(line);
    appendFileSync(file, `${line}\n`);
  };
}

async function commitLabel(): Promise<string> {
  const run = async (args: string[]): Promise<string> => {
    const p = Bun.spawn(["git", "-C", REPO_ROOT, ...args], { stdout: "pipe", stderr: "ignore" });
    return (await new Response(p.stdout).text()).trim();
  };
  const head = await run(["rev-parse", "--short", "HEAD"]);
  const dirty = (await run(["status", "--porcelain"])).length > 0;
  return `${head}${dirty ? "+dirty" : ""}`;
}

const wranglerBin = (): string => join(REPO_ROOT, "node_modules", ".bin", "wrangler");

function firstJs(dir: string): string {
  const js = readdirSync(dir).find((f) => f.endsWith(".js"));
  if (js === undefined) throw new Error(`no bundle in ${dir}`);
  return readFileSync(join(dir, js), "utf8");
}

// ---------------------------------------------------------------- estimate

function cmdEstimate(flags: Flags): void {
  allowFlags(flags, ["profile"]);
  const profile = str(flags, "profile") ?? "quick";
  let est: Estimate;
  if (profile === "probe") est = estimateProbe();
  else if (isProfile(profile)) est = estimateProfile(profile);
  else throw new Error(`--profile must be quick, full or probe, not ${profile}`);
  console.log(describeEstimate(est));
  if (profile !== "probe") {
    for (const step of PROFILES[profile as Profile]) {
      const s = step.segment;
      const what = s.kind === "flood" ? `flood ${s.runsPerLevel}/level at c=${s.levels.join(",")}, both tasks` : `${s.task} on ${s.queue}, ${s.runs} runs at c=${s.concurrency}`;
      console.log(`  ${step.name}: ${what}, ${step.order.join(" then ")}`);
    }
  }
  console.log(`hard ceilings: ${MAX_RUNS_PER_INVOCATION} runs per invocation, ${MAX_WALL_MS / 60_000} min wall time`);
  try {
    checkCeilings(est);
  } catch (err) {
    console.log(`REFUSED: ${(err as Error).message}`);
  }
  const paths = defaultPaths();
  try {
    const a = readAllowance(paths);
    console.log(`allowance: $${a.remainingUsd.toFixed(2)} remaining, ${est.totalUsd <= a.remainingUsd ? "enough" : "NOT enough"} for this estimate`);
  } catch (err) {
    console.log(err instanceof AllowanceError ? `allowance: none at ${paths.allowance} (only a human creates it)` : String(err));
  }
}

// ---------------------------------------------------------------- shared guard rails

interface Guarded {
  runId: string;
  runDir: string;
  log: (m: string) => void;
  session: Session;
  lock?: Lock;
  reservedUsd: number;
  /** Set the moment anything is sent to Cloudflare; until then a failure refunds in full, after it the estimate stays spent. */
  cloudTouched: boolean;
}

/**
 * Lock, then reserve, then install teardown handlers: in that order, so a
 * refusal leaves nothing behind and nothing is deployed before the money is
 * accounted for.
 */
function guard(command: string, est: Estimate, flags: Flags, dryRun: boolean): Guarded {
  checkCeilings(est);
  const runId = newRunId();
  const runDir = makeRunDir(str(flags, "out-dir"), runId);
  const log = makeLogger(join(runDir, "ab.log"));
  const session = new Session(log);
  const g: Guarded = { runId, runDir, log, session, reservedUsd: 0, cloudTouched: false };
  log(`${command} ${runId}; artifacts in ${runDir}`);
  log(describeEstimate(est));
  if (dryRun) {
    log("dry run: local only, no lock, no allowance, no Cloudflare");
    session.installHandlers();
    return g;
  }
  const paths = defaultPaths();
  // Before the lock, so a missing allowance is reported as that.
  readAllowance(paths);
  g.lock = acquireLock(paths, { runId, command });
  try {
    const left = reserve(paths, runId, command, est.totalUsd);
    g.reservedUsd = est.totalUsd;
    log(`reserved $${est.totalUsd.toFixed(2)}; $${left.toFixed(2)} of the allowance left`);
  } catch (err) {
    g.lock.release();
    throw err;
  }
  session.finalizer = (interrupted) => {
    try {
      if (!g.cloudTouched) {
        const left = release(paths, runId, command, g.reservedUsd, interrupted ?? "nothing was deployed");
        log(`nothing reached Cloudflare: reservation released, $${left.toFixed(2)} left`);
      } else {
        const left = markSpent(paths, runId, command, g.reservedUsd, interrupted ? `interrupted (${interrupted})` : "finished");
        log(`estimate $${g.reservedUsd.toFixed(2)} stays spent (the allowance is never credited back from analytics); $${left.toFixed(2)} left`);
      }
    } finally {
      g.lock?.release();
    }
  };
  session.installHandlers();
  return g;
}

function writeKey(runDir: string, session: Session): { key: string; keyFile: string } {
  const key = randomBytes(32).toString("base64url");
  const keyFile = join(runDir, "api-key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  session.onTeardown("remove key file", () => rmSync(keyFile, { force: true }));
  return { key, keyFile };
}

/** Registers the delete before deploying, so a deploy that half-succeeds is still torn down. */
async function deploy(o: { g: Guarded; wrangler: Wrangler; api: CloudflareApi; name: string; config: string; key: string }): Promise<void> {
  const { g, name } = o;
  g.session.onTeardown(`delete ${name}`, async () => {
    const r = await deleteAndVerify(
      { deleteWorker: (n) => deleteWorker(o.wrangler, n), listScripts: () => o.api.listScripts(), namespacesOf: (n) => o.api.namespacesOf(n), sleep },
      name
    );
    if (r.problem !== undefined) g.session.leftover(r.problem);
    else g.log(r.deleted ? `deleted ${name}; the account lists neither it nor its Durable Object namespace` : `${name} was never deployed; nothing to delete`);
  });
  if (g.session.tearingDown || g.session.stopped !== undefined) {
    throw new Error(`not deploying ${name}: teardown has begun (${g.session.stopped ?? "teardown"})`);
  }
  g.cloudTouched = true;
  g.log(`deploying ${name}`);
  await deployWorker(o.wrangler, o.config, name);
  await putSecret(o.wrangler, o.config, name, "RUNMILL_API_KEY", o.key);
}

async function waitReady(origin: string, key: string, g: Guarded): Promise<void> {
  const api = new BenchApi(origin, key);
  const until = Date.now() + 180_000;
  let streak = 0;
  while (Date.now() < until && g.session.stopped === undefined) {
    const h = await api.health();
    const q = h.ok ? await api.queues() : undefined;
    streak = h.ok && q?.ok ? streak + 1 : 0;
    if (streak >= 3) {
      g.log(`${maskOrigin(origin)} ready`);
      return;
    }
    await sleep(2000);
  }
  throw new Error(`${maskOrigin(origin)} did not become ready`);
}

async function namespaceIds(api: CloudflareApi, name: string): Promise<string[]> {
  for (let i = 0; i < 10; i += 1) {
    const ids = await api.namespacesOf(name);
    if (ids.length > 0) return ids;
    await sleep(3000);
  }
  return [];
}

// ---------------------------------------------------------------- run

interface RunState {
  runId: string;
  command: string;
  profile: Profile;
  reservedUsd: number;
  baseSha: string;
  names: Record<Side, string>;
  namespaceIds: Partial<Record<Side, string[]>>;
  windowStartMs?: number;
  windowEndMs?: number;
  accepted: Record<Side, number>;
}

async function cmdRun(flags: Flags): Promise<void> {
  allowFlags(flags, ["profile", "base", "out-dir", "dry-run", "analytics-wait", "expect"]);
  const profile = str(flags, "profile");
  if (profile === undefined || !isProfile(profile)) throw new Error("--profile=quick|full is required");
  const dryRun = flags["dry-run"] === true;
  const baseRef = str(flags, "base") ?? "origin/main";
  const expect = str(flags, "expect");
  const waitMin = Number(str(flags, "analytics-wait") ?? "10");
  if (!Number.isFinite(waitMin) || waitMin < 0 || waitMin > 60) throw new Error("--analytics-wait is minutes, 0 to 60");
  const analyticsWaitMs = waitMin * 60_000;
  // The allowance is checked first, so its refusal is the one an agent sees.
  if (!dryRun) readAllowance(defaultPaths());
  const creds: CfCreds | undefined = dryRun ? undefined : credsFromEnv();
  const startedAt = Date.now();
  const est = estimateProfile(profile);
  const g = guard("run", est, flags, dryRun);
  const { log, session, runDir, runId } = g;
  const wrangler = wranglerRunner({ bin: wranglerBin(), cwd: runDir, creds, log, children: session.children });
  const expiresAt = startedAt + MAX_WALL_MS + EXPIRY_MARGIN_MS;
  const names: Record<Side, string> = { base: workerName(runId, "base"), cand: workerName(runId, "cand") };
  const configs: Record<Side, string> = { base: join(runDir, "wrangler-base.json"), cand: join(runDir, "wrangler-cand.json") };
  const state: RunState = { runId, command: "run", profile, reservedUsd: g.reservedUsd, baseSha: "", names, namespaceIds: {}, accepted: { base: 0, cand: 0 } };
  const saveState = (): void => writeFileSync(join(runDir, "state.json"), JSON.stringify(state, null, 2));
  const metrics: SegmentMetrics[] = [];
  let api: CloudflareApi | undefined;
  let costs: Costs | undefined;
  const candCommit = await commitLabel();

  try {
    // Local: checkouts, configs, bundles, and the check that each bundle is its own tree's.
    state.baseSha = await resolveRef(REPO_ROOT, baseRef);
    const baseRoot = join(runDir, "base-checkout");
    session.onTeardown("remove base checkout", () => removeBaseCheckout(REPO_ROOT, baseRoot));
    await addBaseCheckout(REPO_ROOT, state.baseSha, baseRoot, log);
    const mains: Record<Side, string> = { base: installFixture(REPO_ROOT, baseRoot), cand: join(REPO_ROOT, FIXTURE_DIR, "worker.ts") };
    for (const side of SIDES) writeConfig(configs[side], fixtureConfig({ name: names[side], main: mains[side], expiresAt }));
    for (const side of SIDES) await bundleWorker(wrangler, configs[side], join(runDir, `bundle-${side}`));
    const check = checkBundles({
      base: { bundle: firstJs(join(runDir, "bundle-base")), cwd: runDir, root: baseRoot },
      cand: { bundle: firstJs(join(runDir, "bundle-cand")), cwd: runDir, root: REPO_ROOT },
      sourceDiffers: await engineSourceDiffers(REPO_ROOT, state.baseSha),
      ...(expect === undefined ? {} : { expect }),
    });
    for (const w of check.warnings) log(`WARNING: ${w}`);
    if (check.problems.length > 0) throw new Error(`bundle check failed:\n  ${check.problems.join("\n  ")}`);
    log(`bundles verified: base from ${state.baseSha.slice(0, 10)}, candidate from the working tree at ${candCommit}`);
    saveState();
    if (dryRun) {
      log("dry run complete: both bundles built and verified; nothing deployed");
      return;
    }

    // Cloudflare from here on.
    session.armDeadline(startedAt + MAX_WALL_MS - Date.now());
    api = new CloudflareApi(creds!);
    const subdomain = await api.subdomain();
    const { key, keyFile } = writeKey(runDir, session);
    state.windowStartMs = Date.now();
    saveState();
    for (const side of SIDES) await deploy({ g, wrangler, api, name: names[side], config: configs[side], key });
    const origins: Record<Side, string> = {
      base: `https://${names.base}.${subdomain}.workers.dev`,
      cand: `https://${names.cand}.${subdomain}.workers.dev`,
    };
    for (const side of SIDES) state.namespaceIds[side] = await namespaceIds(api, names[side]);
    saveState();
    for (const side of SIDES) await waitReady(origins[side], key, g);

    const steps = PROFILES[profile];
    for (const [i, step] of steps.entries()) {
      for (const side of step.order) {
        if (session.stopped !== undefined) {
          metrics.push(missingSegment(step, side, `skipped: ${session.stopped}`));
          continue;
        }
        const got = await driveSegment({
          step,
          side,
          benchDir: BENCH_DIR,
          origin: origins[side],
          keyFile,
          outDir: join(runDir, "segments", `${i + 1}-${step.name}-${side}`),
          deadline: startedAt + MAX_WALL_MS,
          children: session.children,
          log,
        });
        metrics.push(...got);
        state.accepted[side] += got.reduce((a, m) => a + m.accepted, 0);
        saveState();
      }
    }
    state.windowEndMs = Date.now();
    saveState();

    // Analytics are read before teardown: Cloudflare drops a deleted
    // namespace's Durable Object rows, so a read after the delete is always
    // empty. Nothing drives the Workers now, and they refuse every request
    // after RUNMILL_AB_EXPIRES_AT, so waiting here adds no load. The wait is
    // cut short by the wall-time ceiling and by a stop.
    const cf = api;
    const windowStartMs = state.windowStartMs;
    const windowEndMs = state.windowEndMs;
    // A side without namespace ids can never settle: read once, don't hold the Workers.
    const allIds = SIDES.every((side) => (state.namespaceIds[side]?.length ?? 0) > 0);
    const waitMs = Math.max(0, allIds ? Math.min(analyticsWaitMs, startedAt + MAX_WALL_MS - ANALYTICS_TEARDOWN_MARGIN_MS - Date.now()) : 0);
    if (session.stopped !== undefined) log(`not reading analytics: ${session.stopped}`);
    else {
      log(
        waitMs > 0
          ? `reading analytics before teardown (up to ${Math.round(waitMs / 6_000) / 10} min, until two reads 5 min or more after the window agree)`
          : `reading analytics once before teardown (${allIds ? "no time left before the wall-time ceiling" : "a side has no namespace ids"})`
      );
      costs = await collectCosts(
        {
          read: async () => {
            const out: SideUsage = {};
            for (const side of SIDES) {
              const ns = state.namespaceIds[side];
              if (ns !== undefined && ns.length > 0) out[side] = await fetchUsage(cf, ns, windowStartMs, windowEndMs);
            }
            return out;
          },
          now: Date.now,
          sleep: (ms) => sleepUnlessStopped(ms, () => session.stopped !== undefined),
          stopped: () => session.stopped !== undefined,
          log,
        },
        { windowEndMs, waitMs, accepted: state.accepted, sides: SIDES }
      );
      log(`analytics ${costs.note}`);
    }
  } catch (err) {
    await session.teardown();
    session.finalize(`error: ${String(err).slice(0, 120)}`);
    throw err;
  } finally {
    await session.teardown();
    state.windowEndMs ??= Date.now();
    saveState();
    if (session.problems.length > 0) process.exitCode = 3;
  }

  // Analytics only feed the report: the estimate stays spent whatever they say.
  session.finalize(undefined);

  const verdicts = computeVerdicts(metrics, costs);
  const report = renderReport({
    header: [
      `# Deployed A/B, profile ${profile}`,
      "",
      `- run ${runId}, ${new Date(startedAt).toISOString()}, ${Math.round((Date.now() - startedAt) / 60_000)} min wall`,
      `- base ${baseRef} at ${state.baseSha.slice(0, 10)}; candidate working tree at ${candCommit}`,
      `- reserved and spent $${g.reservedUsd.toFixed(2)} (the pre-flight estimate; never credited back from analytics)${costs?.base && costs.cand ? `; analytics say $${(costs.base.usd.total + costs.cand.usd.total).toFixed(4)}${costs.settled ? "" : " (possibly incomplete)"}` : ""}`,
      ...(session.stopped ? [`- **stopped early: ${session.stopped}**`] : []),
    ],
    metrics,
    costs,
    verdicts,
  });
  writeFileSync(join(runDir, "report.md"), report);
  writeFileSync(join(runDir, "results.json"), JSON.stringify({ state, metrics, costs, verdicts }, null, 2));
  console.log(`\n${report}`);
  log(`report: ${join(runDir, "report.md")}`);
  const failing = verdicts.filter((v) => failingCall(v.call));
  if (failing.length > 0) {
    log(`FAIL: ${failing.map((v) => `${v.metric} ${callText(v.call)}`).join("; ")}`);
    if (process.exitCode !== 3) process.exitCode = 1;
  }
  if (session.problems.length > 0) log(`exit 3: teardown left something behind or could not confirm it gone; run \`ab.ts sweep\``);
}

// ---------------------------------------------------------------- probe

async function cmdProbe(flags: Flags): Promise<void> {
  allowFlags(flags, ["out", "out-dir", "dry-run"]);
  const out = str(flags, "out");
  if (out === undefined) throw new Error("--out=<path for the calibration JSON> is required");
  const dryRun = flags["dry-run"] === true;
  if (!dryRun) readAllowance(defaultPaths());
  const creds = dryRun ? undefined : credsFromEnv();
  const startedAt = Date.now();
  const g = guard("probe", estimateProbe(), flags, dryRun);
  const { log, session, runDir, runId } = g;
  const wrangler = wranglerRunner({ bin: wranglerBin(), cwd: runDir, creds, log, children: session.children });
  const name = workerName(runId, "probe");
  const config = join(runDir, "wrangler-probe.json");
  let calibration: unknown;
  try {
    writeConfig(config, probeConfig({ name, main: join(REPO_ROOT, PROBE_DIR, "worker.ts"), expiresAt: startedAt + PROBE_MAX_WALL_MS + EXPIRY_MARGIN_MS }));
    await bundleWorker(wrangler, config, join(runDir, "bundle-probe"));
    if (dryRun) {
      log("dry run complete: probe bundle built; nothing deployed");
      return;
    }
    session.armDeadline(startedAt + PROBE_MAX_WALL_MS - Date.now());
    const api = new CloudflareApi(creds!);
    const subdomain = await api.subdomain();
    const { key } = writeKey(runDir, session);
    await deploy({ g, wrangler, api, name, config, key });
    const origin = `https://${name}.${subdomain}.workers.dev`;
    if (!(await probeReady(origin, key, 180_000, () => session.stopped !== undefined))) throw new Error(`${maskOrigin(origin)} did not become ready`);
    log(`probing ${maskOrigin(origin)}`);
    calibration = await runProbe(origin, key, runId, log, () => session.stopped !== undefined);
  } catch (err) {
    await session.teardown();
    session.finalize(`error: ${String(err).slice(0, 120)}`);
    throw err;
  } finally {
    await session.teardown();
    if (session.problems.length > 0) process.exitCode = 3;
  }
  session.finalize(undefined);
  if (calibration !== undefined) {
    const text = `${JSON.stringify(calibration, null, 2)}\n`;
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), text);
    writeFileSync(join(runDir, "calibration.json"), text);
    log(`calibration written to ${resolve(out)}`);
  }
}

// ---------------------------------------------------------------- sweep

async function cmdSweep(flags: Flags): Promise<void> {
  allowFlags(flags, ["dry-run"]);
  const dryRun = flags["dry-run"] === true;
  const creds = credsFromEnv();
  const paths = defaultPaths();
  const dir = join(tmpdir(), "runmill-ab", "sweep");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = makeLogger(join(dir, "sweep.log"));
  // The lock keeps a sweep from deleting the Workers of a run in progress.
  const lock = acquireLock(paths, { runId: "sweep", command: "sweep" });
  try {
    const api = new CloudflareApi(creds);
    const wrangler = wranglerRunner({ bin: wranglerBin(), cwd: dir, creds, log });
    const r = await sweepRemote(
      {
        listScripts: () => api.listScripts(),
        listNamespaces: () => api.listNamespaces(),
        deleteWorker: (name) => deleteWorker(wrangler, name),
        log,
      },
      dryRun
    );
    for (const path of await leftoverCheckouts(REPO_ROOT)) {
      if (dryRun) log(`  would remove checkout ${path}`);
      else {
        await removeBaseCheckout(REPO_ROOT, path);
        log(`  removed checkout ${path}`);
      }
    }
    if (r.failed.length > 0 || (!dryRun && r.orphans.length > 0)) process.exitCode = 1;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------- main

const USAGE = `usage: bun packages/runmill/bench/ab.ts <command>

  estimate --profile=quick|full|probe   print the pre-flight estimate; touches nothing
  run --profile=quick|full [--base=origin/main] [--out-dir=<dir>] [--expect=<marker>] [--analytics-wait=<min>] [--dry-run]
  probe --out=<calibration.json> [--out-dir=<dir>] [--dry-run]
  sweep [--dry-run]                     delete leftover runmill-ab-* Workers, and nothing else

run and probe spend money. Agents: never run them without the user's explicit
approval in the conversation (AGENTS.md). --dry-run builds and verifies the
bundles locally and never contacts Cloudflare.

run exits 0 only when no verdict is worse or incomplete and teardown was
confirmed from the account's lists; 1 when a verdict is worse or a segment
incomplete; 3 when a delete failed or something was left behind (then run
ab.ts sweep).`;

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "estimate":
      return cmdEstimate(flags);
    case "run":
      return cmdRun(flags);
    case "probe":
      return cmdProbe(flags);
    case "sweep":
      return cmdSweep(flags);
    default:
      console.log(USAGE);
      if (command !== undefined && command !== "help") process.exitCode = 2;
  }
}

try {
  await main();
} catch (err) {
  const msg = err instanceof AllowanceError || err instanceof LockError ? (err as Error).message : String(err);
  console.error(maskText(msg));
  // 3 (something left deployed) outranks the error that ended the run.
  if (process.exitCode !== 3) process.exitCode = 1;
}
