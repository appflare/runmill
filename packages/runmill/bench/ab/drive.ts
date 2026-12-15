/**
 * Driving one side of one segment: `flood.ts` or `sustained.ts`, unchanged,
 * in a subprocess pointed at that side's Worker, killed if it outlives the
 * wall ceiling. Results come back through the JSON files those drivers
 * already write.
 */
import type { Subprocess } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { floodMetrics, sustainedMetrics, type SegmentMetrics } from "./metrics";
import type { Side, Step } from "./plan";

export function driverArgs(step: Step): { script: string; args: string[]; result: string } {
  const s = step.segment;
  if (s.kind === "flood") {
    return { script: "flood.ts", args: [`--runs=${s.runsPerLevel}`, `--levels=${s.levels.join(",")}`], result: "flood/levels.json" };
  }
  return {
    script: "sustained.ts",
    args: [`--runs=${s.runs}`, `--concurrency=${s.concurrency}`, `--task=${s.task}`, `--queue=${s.queue}`],
    result: "sustained/summary.json",
  };
}

export function readSegment(step: Step, side: Side, outDir: string): SegmentMetrics[] {
  const { result } = driverArgs(step);
  const file = join(outDir, result);
  if (!existsSync(file)) throw new Error(`no ${result} written`);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const firstSide = step.order[0];
  return step.segment.kind === "flood" ? floodMetrics(parsed, side, firstSide) : [sustainedMetrics(parsed, step.name, side, firstSide)];
}

/** A row standing in for a segment that produced nothing, so the report shows the gap. */
export function missingSegment(step: Step, side: Side, reason: string): SegmentMetrics {
  const requested = step.segment.kind === "flood" ? 0 : step.segment.runs;
  return {
    label: step.name,
    side,
    firstSide: step.order[0],
    requested,
    accepted: 0,
    acceptPerSec: Number.NaN,
    peakPending: 0,
    errors: [],
    stuck: 0,
    missing: 0,
    incomplete: reason,
  };
}

export async function driveSegment(o: {
  step: Step;
  side: Side;
  benchDir: string;
  origin: string;
  keyFile: string;
  outDir: string;
  deadline: number;
  children: Set<Subprocess>;
  log: (m: string) => void;
}): Promise<SegmentMetrics[]> {
  const remaining = o.deadline - Date.now();
  if (remaining <= 0) return [missingSegment(o.step, o.side, "skipped: wall ceiling reached")];
  const { script, args } = driverArgs(o.step);
  const env: Record<string, string | undefined> = {
    ...process.env,
    RUNMILL_BENCH_URL: o.origin,
    RUNMILL_BENCH_KEY_FILE: o.keyFile,
    RUNMILL_BENCH_OUT: o.outDir,
  };
  // The drivers talk to the fixture over HTTPS and never to the account.
  delete env.CLOUDFLARE_API_TOKEN;
  o.log(`${o.step.name} ${o.side}: ${script} ${args.join(" ")}`);
  const proc = Bun.spawn(["bun", join(o.benchDir, script), ...args], { env, stdout: "inherit", stderr: "inherit" });
  o.children.add(proc);
  let killedForTime = false;
  const timer = setTimeout(() => {
    killedForTime = true;
    proc.kill("SIGTERM");
    setTimeout(() => proc.kill("SIGKILL"), 10_000).unref();
  }, remaining);
  const code = await proc.exited;
  clearTimeout(timer);
  o.children.delete(proc);
  if (killedForTime) return [missingSegment(o.step, o.side, "stopped at the wall ceiling")];
  if (code !== 0) return [missingSegment(o.step, o.side, `driver exited ${code}`)];
  try {
    return readSegment(o.step, o.side, o.outDir);
  } catch (err) {
    return [missingSegment(o.step, o.side, `unreadable result: ${String(err).slice(0, 80)}`)];
  }
}
