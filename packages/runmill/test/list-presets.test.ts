/**
 * The dashboard's created-time presets and its open start must all be windows
 * a run listing accepts. A listing pages through any window under the read
 * budget, so every preset is offered on every layout, 14 and 30 days included;
 * only a window past `MAX_LIST_SPAN_MS` is read shorter than asked.
 */
import { MAX_LIST_SPAN_MS } from "@runmill/engine";
import { describe, expect, it } from "vitest";
import { OPEN_START_MS, RANGE_PRESETS, rangeMs } from "../../dashboard/src/lib/created";

describe("dashboard list presets", () => {
  it("offers 14 and 30 days, and every preset is a window the listing reads whole", () => {
    expect(RANGE_PRESETS).toContain("14d");
    expect(RANGE_PRESETS).toContain("30d");
    for (const preset of RANGE_PRESETS) {
      expect(rangeMs(preset)!, preset).toBeLessThanOrEqual(MAX_LIST_SPAN_MS);
    }
  });

  it("an absolute window with only an end reaches back 30 days", () => {
    expect(OPEN_START_MS).toBe(30 * 86_400_000);
    expect(OPEN_START_MS).toBeLessThanOrEqual(MAX_LIST_SPAN_MS);
  });
});
