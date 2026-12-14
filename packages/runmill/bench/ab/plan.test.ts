import { describe, expect, test } from "bun:test";
import {
  calibratedUsdPerMillion,
  checkCeilings,
  estimateProbe,
  estimateProfile,
  isToolName,
  MAX_RUNS_PER_INVOCATION,
  newRunId,
  PROFILES,
  runsPerSide,
  workerName,
} from "./plan";

describe("estimate", () => {
  test("quick: 11k runs a side at $15/M, x1.5, plus overhead", () => {
    expect(runsPerSide(PROFILES.quick)).toBe(11_000);
    const e = estimateProfile("quick");
    expect(e.runs).toBe(22_000);
    // 22,000 x $15/M = $0.33; x 1.5 = $0.495; + $0.10 = $0.595, rounded up to the cent.
    expect(e.variableUsd).toBeCloseTo(0.33, 10);
    expect(e.totalUsd).toBe(0.6);
  });

  test("full: the hand-run matrix, 164k runs", () => {
    expect(runsPerSide(PROFILES.full)).toBe(82_000);
    const e = estimateProfile("full");
    expect(e.runs).toBe(164_000);
    // 164,000 x $15/M = $2.46; x 1.5 = $3.69; + $0.10.
    expect(e.totalUsd).toBe(3.79);
  });

  test("a higher calibrated price raises the estimate proportionally", () => {
    expect(estimateProfile("quick", 30).totalUsd).toBe(1.09);
  });

  test("probe is a fixed few cents", () => {
    expect(estimateProbe().totalUsd).toBe(0.05);
    expect(estimateProbe().runs).toBe(0);
  });

  test("both profiles alternate the order, so each ordering is present", () => {
    for (const steps of Object.values(PROFILES)) {
      const firsts = new Set(steps.map((s) => s.order[0]));
      expect(firsts).toEqual(new Set(["base", "cand"]));
      for (const s of steps) expect(new Set(s.order).size).toBe(2);
    }
  });
});

describe("ceilings", () => {
  test("every shipped profile fits under the run ceiling", () => {
    expect(() => checkCeilings(estimateProfile("full"))).not.toThrow();
  });

  test("a plan over the run ceiling is refused", () => {
    const e = { ...estimateProfile("full"), runs: MAX_RUNS_PER_INVOCATION + 1 };
    expect(() => checkCeilings(e)).toThrow(/hard ceiling/);
  });
});

describe("calibration", () => {
  test("starts at $15/M with no history", () => {
    expect(calibratedUsdPerMillion([])).toBe(15);
  });

  test("never drops below $15/M even when runs came in cheaper", () => {
    expect(calibratedUsdPerMillion([{ runs: 100_000, actualUsd: 0.5 }])).toBe(15);
  });

  test("rises to 1.2x an observed run that cost more", () => {
    // $2.00 for 100k runs is $20/M; x 1.2 = $24/M.
    expect(calibratedUsdPerMillion([{ runs: 100_000, actualUsd: 2 }])).toBe(24);
  });

  test("only the last five reconciled runs count", () => {
    const old = { runs: 100_000, actualUsd: 10 };
    const cheap = { runs: 100_000, actualUsd: 1 };
    expect(calibratedUsdPerMillion([old, cheap, cheap, cheap, cheap, cheap])).toBe(15);
  });
});

describe("names", () => {
  test("run ids and worker names match the tool's pattern", () => {
    const id = newRunId();
    expect(id).toMatch(/^[a-z0-9]{8}$/);
    for (const role of ["base", "cand", "probe"] as const) expect(isToolName(workerName(id, role))).toBe(true);
  });

  test("a malformed run id cannot produce a name", () => {
    expect(() => workerName("UPPER123", "base")).toThrow();
    expect(() => workerName("short", "base")).toThrow();
  });
});
