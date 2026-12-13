/**
 * The `runmill runs` query and table. Both are pure functions, so these
 * cases need no server.
 */
import { describe, expect, it } from "bun:test";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { runsQuery, runsTable } from "../bin/runs-list.mjs";

describe("runmill runs", () => {
  it("sends --drifted and --code-version as the list API's filters", () => {
    expect(runsQuery({})).toBe("");
    expect(runsQuery({ drifted: true })).toBe("?drifted=1");
    const qs = new URLSearchParams(runsQuery({ task: "sync", "code-version": "8d2c-ver", limit: "5" }));
    expect(Object.fromEntries(qs)).toEqual({ task: "sync", codeVersion: "8d2c-ver", limit: "5" });
  });

  it("uses the last value of a repeated --task or --tag", () => {
    // The flag parser collects these two into arrays for `preflight` and
    // `trigger`. The list filters on one of each.
    const qs = new URLSearchParams(runsQuery({ task: ["sync", "billing"], tag: ["a", "b"] }));
    expect(Object.fromEntries(qs)).toEqual({ task: "billing", tag: "b" });
  });

  it("refuses --code-version without an id", () => {
    expect(() => runsQuery({ "code-version": true })).toThrow("--code-version needs a version id");
  });

  it("shows the version by tag or short id, marks drifted runs, and when each run was listed and created", () => {
    const createdAt = Date.parse("2026-12-09T10:00:00.000Z");
    // Listed when it started, half a minute after it was triggered.
    const listedAt = createdAt + 30_000;
    const updatedAt = createdAt + 60_000;
    const { headers, rows } = runsTable([
      {
        runId: "run_01aaaaaa",
        taskId: "sync",
        status: "waiting",
        drifted: true,
        codeVersion: "0f5e9a7c-1b2d-4c3e-9f80-1234567890ab",
        codeTag: "v1.4.2",
        createdAt,
        listedAt,
        updatedAt,
      },
      {
        runId: "run_01bbbbbb",
        taskId: "sync",
        status: "failed",
        errorName: "StepError",
        codeVersion: "0f5e9a7c-1b2d-4c3e-9f80-1234567890ab",
        createdAt,
        listedAt,
        updatedAt,
      },
      { runId: "run_01cccccc", taskId: "sync", status: "completed", createdAt, listedAt, updatedAt },
    ]);
    expect(headers).toEqual(["run", "task", "status", "version", "error", "listed", "created"]);
    expect(rows.map((r: string[]) => r[5])).toEqual(Array(3).fill("2026-12-09T10:00:30.000Z"));
    expect(rows.map((r: string[]) => r[6])).toEqual(Array(3).fill("2026-12-09T10:00:00.000Z"));
    expect(rows.map((r: string[]) => r.slice(2, 5))).toEqual([
      ["waiting (drifted)", "v1.4.2", ""],
      ["failed", "0f5e9a7c", "StepError"],
      ["completed", "", ""],
    ]);
  });
});
