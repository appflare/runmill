/**
 * The local compares' plumbing (Layer 1 and Layer 2 of docs/verification.md),
 * under Bun: `bun test ./test/compare.bun.test.ts` from `packages/engine`
 * (part of `bun run test`). The workerd suite excludes `*.bun.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { harnessDiff, harnessNotice } from "./compare-tree";

describe("harness differs from base", () => {
  let dir: string;
  const put = (tree: string, file: string, text: string) => {
    mkdirSync(dirname(join(dir, tree, file)), { recursive: true });
    writeFileSync(join(dir, tree, file), text);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harness-diff-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const HARNESS = ["packages/engine/vitest.sim.config.ts", "packages/engine/test/sim"];

  test("identical harnesses differ in nothing", () => {
    for (const t of ["cand", "base"]) {
      put(t, "packages/engine/vitest.sim.config.ts", "config");
      put(t, "packages/engine/test/sim/report.ts", "thresholds 25");
    }
    expect(harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS)).toEqual([]);
    expect(harnessNotice([])).toMatch(/^harness identical/);
  });

  test("a loosened threshold, a new scenario file and a removed one are all listed", () => {
    put("cand", "packages/engine/vitest.sim.config.ts", "config");
    put("base", "packages/engine/vitest.sim.config.ts", "config");
    put("cand", "packages/engine/test/sim/report.ts", "thresholds 90");
    put("base", "packages/engine/test/sim/report.ts", "thresholds 25");
    put("cand", "packages/engine/test/sim/extra.ts", "new");
    put("base", "packages/engine/test/sim/profile.ts", "flat-slow");
    const d = harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS);
    expect(d).toEqual(["packages/engine/test/sim/extra.ts (new)", "packages/engine/test/sim/profile.ts (removed)", "packages/engine/test/sim/report.ts"]);
    expect(harnessNotice(d)).toMatch(/^harness differs from base: packages\/engine\/test\/sim\/extra\.ts \(new\), /);
  });

  test("a base without the harness at all lists every file as new", () => {
    put("cand", "packages/engine/test/sim/report.ts", "x");
    expect(harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS)).toEqual(["packages/engine/test/sim/report.ts (new)"]);
  });
});
