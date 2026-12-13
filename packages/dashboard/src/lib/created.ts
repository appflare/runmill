/**
 * The runs list's window on when runs were listed, resolved from three URL keys.
 *
 * `range` is a relative window ending now, written as `<n><unit>` with `m`,
 * `h`, or `d` (`"15m"`, `"7d"`). `from` and `to` are absolute instants as ISO
 * strings, and either one may stand alone: `from` alone means "after this",
 * `to` alone means "before this". Whenever either absolute bound is set the
 * relative range is ignored, so clearing both is what puts the window back on
 * the relative dial.
 */

export const RANGE_UNITS = ["m", "h", "d"] as const;
export type RangeUnit = (typeof RANGE_UNITS)[number];

export const UNIT_MS: Record<RangeUnit, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export const UNIT_LABEL: Record<RangeUnit, [string, string]> = {
  m: ["min", "mins"],
  h: ["hr", "hrs"],
  d: ["day", "days"],
};

/** Preset relative windows, mirroring the quick grid in the filter. */
export const RANGE_PRESETS = [
  "1m",
  "5m",
  "30m",
  "1h",
  "6h",
  "12h",
  "1d",
  "3d",
  "5d",
  "7d",
  "14d",
  "30d",
] as const;

const RANGE_RE = /^(\d+)([mhd])$/;

/**
 * How far back an open-started absolute window reaches. A `to` with no `from`
 * has to start somewhere, because the index is walked bucket by bucket and
 * "since forever" would walk buckets that predate the deployment.
 */
export const OPEN_START_MS = 30 * 86_400_000;

/** `"7d"` → `{ value: 7, unit: "d" }`, or undefined for anything malformed. */
export function parseRange(range: string): { value: number; unit: RangeUnit } | undefined {
  const m = RANGE_RE.exec(range);
  if (m === null) return undefined;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return { value, unit: m[2] as RangeUnit };
}

/** Milliseconds a relative range covers, or undefined for a malformed one. */
export function rangeMs(range: string): number | undefined {
  const parsed = parseRange(range);
  return parsed === undefined ? undefined : parsed.value * UNIT_MS[parsed.unit];
}

/** `"7d"` → `"7 days"`, `"1h"` → `"1 hr"`. Malformed input echoes back. */
export function rangeLabel(range: string): string {
  const parsed = parseRange(range);
  if (parsed === undefined) return range;
  return `${parsed.value} ${UNIT_LABEL[parsed.unit][parsed.value === 1 ? 0 : 1]}`;
}

/** Epoch ms of an ISO bound, or undefined when unset or unreadable. */
function boundMs(iso: string): number | undefined {
  if (iso === "") return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

export interface CreatedWindow {
  /** True when `from` or `to` holds a usable instant, which mutes `range`. */
  absolute: boolean;
  /** Value for the API's `since`, a duration or an ISO instant. */
  since: string;
  /** Value for the API's `until`. Undefined leaves the end open. */
  until?: string;
  /** The same bounds as epochs, for the bulk filter body. */
  sinceMs: number;
  untilMs?: number;
  /** Short text for the filter button, such as `7 days` or `after Sep 1`. */
  label: string;
}

const stamp = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** Resolve the three URL keys into one window, as of `now`. */
export function resolveCreated(
  range: string,
  from: string,
  to: string,
  now: number = Date.now()
): CreatedWindow {
  const fromMs = boundMs(from);
  const toMs = boundMs(to);

  if (fromMs !== undefined || toMs !== undefined) {
    const sinceMs = fromMs ?? (toMs as number) - OPEN_START_MS;
    const label =
      fromMs !== undefined && toMs !== undefined
        ? `${stamp(fromMs)} – ${stamp(toMs)}`
        : fromMs !== undefined
          ? `after ${stamp(fromMs)}`
          : `before ${stamp(toMs as number)}`;
    return {
      absolute: true,
      since: new Date(sinceMs).toISOString(),
      until: toMs === undefined ? undefined : new Date(toMs).toISOString(),
      sinceMs,
      untilMs: toMs,
      label,
    };
  }

  const ms = rangeMs(range) ?? UNIT_MS.h * 24;
  const normalized = rangeMs(range) === undefined ? "24h" : range;
  return {
    absolute: false,
    since: normalized,
    sinceMs: now - ms,
    label: rangeLabel(normalized),
  };
}

/** Epoch ms → the value a `datetime-local` input renders, in local time. */
export function toDatetimeLocal(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

/** A `datetime-local` value → ISO string, or "" when empty or unreadable. */
export function fromDatetimeLocal(value: string): string {
  if (value === "") return "";
  const ms = Date.parse(value); // Local time, by the datetime-local contract.
  return Number.isNaN(ms) ? "" : new Date(ms).toISOString();
}
