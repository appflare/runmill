/**
 * Every recovery and pacing interval goes through `scaledMs`, so a load test
 * that compresses time (`setTimeCompression`) moves all of them together.
 *
 * Reads the engine's source: each named `*_MS` constant declared in `src`
 * must either be used only inside a `scaledMs(...)` call, or be on the
 * exemption list below with the reason it is not a recovery or pacing
 * interval. A use on a line that ends in `// scaled where used` is let
 * through: an option resolved once when the engine is defined, whose value is
 * scaled where the engine reads it.
 *
 * What it cannot see: a duration written as a bare number at its use (`now +
 * 200`) or held in a constant whose name does not end in `_MS`. Name timing
 * constants `*_MS` so this test can hold them to the rule.
 */
import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

/** Durations that are not recovery or pacing intervals, and why. */
const EXEMPT: Record<string, string> = {
  DEFAULT_IDEMPOTENCY_TTL_MS: "data lifetime (30 days)",
  DEFAULT_CANCEL_RECORD_TTL_MS: "data lifetime",
  TOKEN_BUFFER_TTL_MS: "data lifetime (30 days)",
  PRUNE_RETRY_MIN_MS: "retention, hours to days",
  PRUNE_RETRY_MAX_MS: "retention, hours to days",
  ARCHIVE_UNCONFIGURED_GRACE_MS: "retention grace, days",
  MIN_TASK_RETENTION_MS: "validation floor on a task's retention, a data lifetime checked once at startup",
  ALERT_RETRY_BASE_MS: "alert delivery windows are user-facing",
  ALERT_RETRY_MAX_MS: "alert delivery windows are user-facing",
  ALERT_CONTROL_WINDOW_MS: "alert delivery windows are user-facing",
  ALERT_SEEN_MS: "alert deduplication window, user-facing",
  ALERT_SEEN_MAX_MS: "alert deduplication window, user-facing",
  AUTH_TOUCH_MS:
    "a write throttle on a session's last-seen time, compared with the handler's clock, which compression does not move",
  AUDIT_FOLD_MS: "a clock-hour bucket of the handler's clock for folding audit entries, which compression does not move",
  AUDIT_DEFAULT_RETENTION_MS:
    "data lifetime of an audit entry (90 days), compared with the handler's clock, which compression does not move",
  KEY_TOUCH_MS:
    "a write throttle on a key's last-used time, compared with the handler's clock, which compression does not move",
  SCHEDULE_LEASE_MS: "schedules follow wall-clock cron, which compression does not compress",
  SCHEDULE_LEASE_JITTER_MS: "schedules follow wall-clock cron",
  SCHEDULE_GRACE_MS: "schedules follow wall-clock cron",
  SCHEDULE_SWEEP_MS: "schedules follow wall-clock cron",
  SCHEDULE_DIR_GONE_MS: "data lifetime of a removed schedule's directory row",
  QUEUE_DEPTH_SAMPLE_MS: "metric bucket width, read back by the SDK",
  DEFAULT_INDEX_BUCKET_MS: "index layout (bucket width)",
  INDEX_LEGACY_MARGIN_MS: "a bound on when an older engine created index objects, compared with stored times; nothing waits on it",
  MIN_METRICS_BUCKET_MS: "metric bucket width",
  LIST_LOOKAHEAD_MS: "listing read window",
  MAX_LIST_SPAN_MS: "listing read window",
  BULK_DEFAULT_WINDOW_MS: "bulk selection window, user-facing",
  BULK_CLOCK_SLACK_MS: "bulk selection window slack, user-facing",
  SIGNATURE_TOLERANCE_MS: "clock tolerance of a signed request",
  TOKEN_CLOCK_SKEW_MS: "clock skew tolerance",
  SEQ_PER_MS: "not a duration: sequence numbers per millisecond",
  OUTCOME_HOLD_MS: "app-host cap on a pass's own finalizers, bounded by the host's wall-clock invocation deadline",
};

/** Drop comments and import/export lists, keeping offsets of everything else meaningful. */
function code(text: string): string {
  return text
    .split("\n")
    .map((line) => (/\/\/ scaled where used\s*$/.test(line) ? "" : line))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1")
    .replace(/\b(import|export)\s+(type\s+)?\{[^}]*\}/g, " ");
}

/** Whether offset `at` of `text` lies inside the argument list of a `scaledMs(` call. */
function insideScaled(text: string, at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= 0 && i > at - 600; i--) {
    const c = text[i];
    if (c === ";" && depth === 0) return false;
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth > 0) depth--;
      else if (text.slice(Math.max(0, i - 8), i) === "scaledMs") return true;
    }
  }
  return false;
}

describe("timing constants", () => {
  const declared = new Map<string, string>();
  const bodies = Object.entries(sources).map(([file, text]) => ({ file, text: code(text) }));
  for (const { file, text } of bodies) {
    for (const m of text.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]*_MS(?:_[A-Z_]+)?)\s*=/g)) {
      declared.set(m[1]!, file);
    }
  }

  it("finds the engine's timing constants", () => {
    expect(declared.size).toBeGreaterThan(40);
    expect(declared.has("DEFAULT_LEASE_TIMEOUT_MS")).toBe(true);
  });

  it("routes every recovery and pacing interval through scaledMs", () => {
    const bypass: string[] = [];
    for (const name of declared.keys()) {
      if (name in EXEMPT) continue;
      const re = new RegExp(`\\b${name}\\b`, "g");
      for (const { file, text } of bodies) {
        for (const m of text.matchAll(re)) {
          const at = m.index!;
          // The declaration itself, and a constant defined from another.
          const before = text.slice(Math.max(0, at - 40), at);
          if (/const\s+$/.test(before)) continue;
          if (/const\s+[A-Z0-9_]+\s*=\s*$/.test(before)) continue;
          if (insideScaled(text, at)) continue;
          const line = text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at));
          bypass.push(`${name} in ${file.replace("../", "")}: ${line.trim()}`);
        }
      }
    }
    expect(bypass, "wrap these in scaledMs(...) or exempt them with a reason").toEqual([]);
  });

  it("keeps no stale exemption", () => {
    expect(Object.keys(EXEMPT).filter((name) => !declared.has(name))).toEqual([]);
  });
});
