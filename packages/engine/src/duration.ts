import { EngineError } from "./errors";

export type DurationInput = string | number;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i;

/**
 * A point in time given either as a duration back from now (`"24h"`, or raw
 * milliseconds) or as the instant itself (a `Date`, or a datetime string such
 * as `"2026-09-01T12:00:00Z"`).
 */
export type SinceInput = DurationInput | Date;

/** Parse `"5s"`, `"10m"`, `"2 days"`, `"1h"`, or a raw millisecond number. */
export function parseDuration(input: DurationInput): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new EngineError(`invalid duration: ${input}`);
    }
    return Math.round(input);
  }
  const m = DURATION_RE.exec(input);
  const unit = m ? UNIT_MS[m[2]!.toLowerCase()] : undefined;
  if (!m || unit === undefined) {
    throw new EngineError(
      `invalid duration: "${input}" (expected e.g. "30s", "10m", "2 days", or milliseconds)`
    );
  }
  return Math.round(parseFloat(m[1]!) * unit);
}

/**
 * A whole number of milliseconds as the duration string that `parseDuration`
 * reads back to the same number: the largest of days, hours, minutes and
 * seconds that divides it, or milliseconds. `3_600_000` is `"1h"`, `90_000`
 * is `"90s"`, `1_500` is `"1500ms"`.
 */
export function formatDuration(ms: number): string {
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]] as const) {
    if (ms > 0 && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
}

/**
 * Resolve a `since` value to epoch milliseconds. A duration counts back from
 * `now`; a `Date` or a datetime string is the instant itself. A string is
 * tried as a duration first, so `"24h"` is always a window, never a time, and
 * a datetime without a timezone designator follows `Date.parse`, which reads
 * date-only strings as UTC and date-time strings as local time (UTC on
 * Workers).
 */
export function parseSince(input: SinceInput, now: number = Date.now()): number {
  if (input instanceof Date) {
    const ms = input.getTime();
    if (Number.isNaN(ms)) throw new EngineError("invalid since: the Date is invalid");
    return ms;
  }
  if (typeof input === "number") return now - parseDuration(input);
  try {
    return now - parseDuration(input);
  } catch {
    const ms = Date.parse(input);
    if (Number.isNaN(ms)) {
      throw new EngineError(
        `invalid since: "${input}" (expected a duration like "24h" or a datetime like "2026-09-01T12:00:00Z")`
      );
    }
    return ms;
  }
}
