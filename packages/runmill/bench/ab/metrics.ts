/**
 * The A/B reuses `flood.ts` and `sustained.ts` unchanged, one subprocess per
 * side per segment, and reads back the JSON they already write. This file
 * turns those files into one row shape the comparison can line up.
 */
import type { Side } from "./plan";

export interface SegmentMetrics {
  /** Stable across the two sides, so rows pair up: "flat-5k", "flood bench-noop c=64". */
  label: string;
  side: Side;
  /** The side that ran first in this pair. */
  firstSide: Side;
  requested: number;
  accepted: number;
  acceptPerSec: number;
  completedPerSec?: number;
  peakPending: number;
  e2e?: { p50: number; p95: number; p99: number };
  errors: Array<{ kind: string; count: number }>;
  /** Accepted runs that never reached `completed`, including runs missing from the index. */
  stuck: number;
  missing: number;
  /** Set when the segment did not finish: the wall ceiling, a crash, unreadable output. */
  incomplete?: string;
}

interface FloodLevel {
  taskId: string;
  concurrency: number;
  requested: number;
  accepted: number;
  acceptPerSec: number;
  completedPerSec: number;
  peakPending: number;
  e2e?: { p50: number; p95: number; p99: number };
  nonTerminal: number;
  errors: Array<{ kind: string; count: number }>;
}

export function floodMetrics(levels: FloodLevel[], side: Side, firstSide: Side): SegmentMetrics[] {
  return levels.map((l) => ({
    label: `flood ${l.taskId} c=${l.concurrency}`,
    side,
    firstSide,
    requested: l.requested,
    accepted: l.accepted,
    acceptPerSec: l.acceptPerSec,
    completedPerSec: l.completedPerSec,
    peakPending: l.peakPending,
    ...(l.e2e ? { e2e: { p50: l.e2e.p50, p95: l.e2e.p95, p99: l.e2e.p99 } } : {}),
    errors: l.errors,
    stuck: l.nonTerminal,
    missing: 0,
  }));
}

interface SustainedSummary {
  requested: number;
  accepted: number;
  acceptPerSec: number;
  completedPerSec?: number;
  drainMs?: number;
  peakPending: number;
  e2e: { n: number; p50: number; p95: number; p99: number };
  statuses: Record<string, number>;
  missingFromIndex: number;
  errors: Array<{ kind: string; count: number }>;
}

export function sustainedMetrics(s: SustainedSummary, label: string, side: Side, firstSide: Side): SegmentMetrics {
  return {
    label,
    side,
    firstSide,
    requested: s.requested,
    accepted: s.accepted,
    acceptPerSec: s.acceptPerSec,
    ...(s.completedPerSec === undefined ? {} : { completedPerSec: s.completedPerSec }),
    peakPending: s.peakPending,
    ...(s.e2e.n > 0 ? { e2e: { p50: s.e2e.p50, p95: s.e2e.p95, p99: s.e2e.p99 } } : {}),
    errors: s.errors,
    stuck: s.accepted - (s.statuses.completed ?? 0),
    missing: s.missingFromIndex,
    ...(s.drainMs === undefined ? { incomplete: "drain not observed" } : {}),
  };
}

export const errorTotal = (m: SegmentMetrics): number => m.errors.reduce((a, e) => a + e.count, 0);
