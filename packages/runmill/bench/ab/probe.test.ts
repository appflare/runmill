import { describe, expect, test } from "bun:test";
import { buildCalibration, quantiles } from "./probe";

const range = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);

describe("probe calibration", () => {
  test("nearest-rank quantiles", () => {
    expect(quantiles(range(1, 100))).toEqual({ n: 100, p50: 50, p90: 90, p99: 99, mean: 50.5, min: 1, max: 100 });
    expect(quantiles([])).toMatchObject({ n: 0, p50: 0, mean: 0 });
  });

  test("the calibration JSON carries every measurement, the colos, and the derived gate cost", () => {
    const c = buildCalibration(
      { "worker-do": range(1, 300), "do-do-warm": Array(300).fill(2), "do-do-fresh": Array(300).fill(10), "write-rpc": Array(300).fill(5) },
      { workerColo: "AMS", doColo: "AMS" },
      new Date("2026-12-14T10:00:00Z")
    );
    expect(c.schema).toBe("runmill-cloud-calibration/1");
    expect(c.measuredAt).toBe("2026-12-14T10:00:00.000Z");
    expect(c.workerColo).toBe("AMS");
    expect(Object.keys(c.measurements).sort()).toEqual(["doToDoFresh", "doToDoWarm", "sqlWriteThenRpc", "workerToDo"]);
    for (const q of Object.values(c.measurements)) expect(Object.keys(q).sort()).toEqual(["max", "mean", "min", "n", "p50", "p90", "p99"]);
    expect(c.derived).toEqual({ outputGateMeanMs: 3, outputGateP50Ms: 3, freshObjectMeanMs: 8 });
  });
});
