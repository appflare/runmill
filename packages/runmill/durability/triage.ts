/**
 * Triage a campaign's results.json into the buckets the report uses.
 *
 * Campaign A's first full run was driven by an earlier revision of the checker
 * that filed every non-terminal `running` run as one HARD violation,
 * `run-stuck-running`. Disk evidence then showed those split into two
 * genuinely different things, and the checker was corrected. Rather than spend
 * another half hour re-running the campaign to relabel data it already
 * captured, this reclassifies from the dumps, which carry the step's
 * `resumeAt` and `overdueMs` and so contain everything the new rule needs.
 *
 * The split:
 *
 * - a `running` run with a pending step whose retry came due in the past is
 *   suspended on a retry backoff. It has already released its queue slot, so
 *   its queue item is `parked`, where neither the stale-lease sweep (which
 *   scans `executing`) nor admission (which scans `pending`) can see it. Its
 *   only wake is a per-run alarm, which this harness cannot deliver. Platform.
 * - a `running` run with no overdue timer is still holding its lease and
 *   genuinely was not re-kicked. Engine.
 *
 * Deduplicated by run id, because the sweep re-checks every modeled run every
 * cycle and the same stuck run is reported once per cycle.
 *
 *   bun packages/runmill/durability/triage.ts /tmp/runmill-dur/campaign-a/results.json
 */
import { readFileSync } from "node:fs";
import { SCRATCH } from "./lib/paths";

interface Violation {
  invariant: string;
  message: string;
  detail?: {
    record?: { runId?: string; taskId?: string; phase?: string; cycle?: number };
    run?: {
      status?: string;
      steps?: Array<{ id?: string; kind?: string; status?: string; overdueMs?: number }>;
    };
  };
}

const path = process.argv[2] ?? `${SCRATCH}/campaign-a/results.json`;
const data = JSON.parse(readFileSync(path, "utf8")) as {
  results?: Array<{
    cycle: number;
    phase: string;
    killAfterMs: number;
    portQuietMs: number;
    restartMs: number;
    convergedMs: number;
    converged: boolean;
    hard: number;
    platform?: number;
    softCounts: Record<string, number>;
    platformCounts?: Record<string, number>;
    stats: Record<string, number>;
    idempotencyRecheck: string;
    scheduleTicksBefore: number;
    scheduleTicksAfter: number;
    hardDetail?: Violation[];
    levers?: Record<string, number>;
  }>;
  final?: { hard?: Violation[]; softCounts?: Record<string, number>; stats?: Record<string, number> };
  lost?: unknown[];
};

const engineBucket = new Map<string, Violation>();
const platformBucket = new Map<string, Violation>();
const otherEngine: Violation[] = [];

function classify(v: Violation): void {
  const runId = v.detail?.record?.runId ?? `${v.invariant}:${v.message.slice(0, 40)}`;
  if (v.invariant !== "run-stuck-running") {
    otherEngine.push(v);
    return;
  }
  const overdue = v.detail?.run?.steps?.find(
    (s) => s.status === "pending" && typeof s.overdueMs === "number" && s.overdueMs > 0
  );
  if (overdue) platformBucket.set(runId, v);
  else engineBucket.set(runId, v);
}

for (const cycle of data.results ?? []) for (const v of cycle.hardDetail ?? []) classify(v);
for (const v of data.final?.hard ?? []) classify(v);

console.log("=== per-cycle timings ===");
console.log(
  [
    "cycle".padEnd(6),
    "phase".padEnd(18),
    "killAfter".padEnd(10),
    "portQuiet".padEnd(10),
    "restart".padEnd(9),
    "converge".padEnd(10),
    "ok".padEnd(6),
    "hard".padEnd(6),
    "plat",
  ].join("")
);
for (const c of data.results ?? []) {
  console.log(
    [
      String(c.cycle).padEnd(6),
      c.phase.padEnd(18),
      `${c.killAfterMs}ms`.padEnd(10),
      `${c.portQuietMs}ms`.padEnd(10),
      `${c.restartMs}ms`.padEnd(9),
      `${Math.round(c.convergedMs / 1000)}s`.padEnd(10),
      String(c.converged).padEnd(6),
      String(c.hard).padEnd(6),
      String(c.platform ?? 0),
    ].join("")
  );
}

console.log("\n=== per-cycle checks ===");
for (const c of data.results ?? []) {
  console.log(
    `cycle ${c.cycle} (${c.phase}): idempotency "${c.idempotencyRecheck}"; ticks ${c.scheduleTicksBefore} -> ${c.scheduleTicksAfter}; lostRuns=${c.stats.lostRuns} heldByPausedQueue=${c.stats.heldByPausedQueue} lostRequests=${c.stats.lostRequests}`
  );
}

console.log("\n=== reclassified ===");
console.log(`engine-bucket stuck runs (lease never re-kicked, no overdue timer): ${engineBucket.size}`);
for (const [id, v] of [...engineBucket].slice(0, 10)) console.log(`  ${id}: ${v.message.slice(0, 160)}`);
console.log(`platform-bucket stuck runs (parked on a lost retry timer): ${platformBucket.size}`);
for (const [id, v] of [...platformBucket].slice(0, 5)) {
  const step = v.detail?.run?.steps?.find((s) => s.status === "pending");
  console.log(`  ${id} (${v.detail?.record?.taskId}) step "${step?.id}" overdue ${Math.round((step?.overdueMs ?? 0) / 1000)}s`);
}
console.log(`other engine violations: ${otherEngine.length}`);
const byInvariant: Record<string, number> = {};
for (const v of otherEngine) byInvariant[v.invariant] = (byInvariant[v.invariant] ?? 0) + 1;
console.log(`  ${JSON.stringify(byInvariant)}`);
for (const v of otherEngine.slice(0, 12)) console.log(`  [${v.invariant}] ${v.message.slice(0, 220)}`);

console.log("\n=== final stats ===");
console.log(JSON.stringify(data.final?.stats ?? {}, null, 2));
console.log(`soft: ${JSON.stringify(data.final?.softCounts ?? {})}`);
console.log(`lost (never-answered) requests: ${(data.lost ?? []).length}`);
