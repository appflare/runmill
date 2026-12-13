/**
 * Rows written per run, broken down by object, phase and table, for the
 * scenarios in `meter-scenarios.ts`, and what the same writes would cost
 * under leaner schema layouts.
 *
 * This test prints; it asserts only that the meter saw every scenario and
 * that replaying a run's writes under its own schema reproduces the count
 * the cursors gave (which is what makes the layout prices trustworthy). The
 * budget that fails a build lives in `write-budget.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KV_KINDS } from "./meter";
import { setRunRowCheck } from "../src/index";
import {
  busyScenarios,
  depthRows,
  dropIndexes,
  formatMeasurement,
  formatSummary,
  indexNames,
  onlyTables,
  pricePerRun,
  pruneScenario,
  replay,
  scenarios,
  schemaOf,
  tablesByRole,
  total,
  withoutRowid,
  type Measurement,
} from "./meter-scenarios";

// The run record check (see `setup-checks.ts`) reads the record again on every use,
// and this file counts reads as a deployment makes them.
beforeAll(() => setRunRowCheck(false));
afterAll(() => setRunRowCheck(true));

describe("write costs", () => {
  it("prints the rows written by every scenario, and leaner layouts priced by replay", async () => {
    const all: Measurement[] = [];
    for (const run of Object.values(scenarios)) all.push(...(await run()));
    all.push(...(await pruneScenario()));
    const lines = ["", "## Summary (rows written)", "", formatSummary(all), "", "## Breakdown", ""];
    for (const m of all) lines.push(formatMeasurement(m), "");
    for (const m of all) expect(total(m.rows).written, `${m.scenario} ${m.temp}`).toBeGreaterThan(0);

    // Layouts, priced on the warm 5-step run.
    const tables = tablesByRole(all);
    lines.push("## Tables each role uses outside schema creation (all scenarios)", "");
    for (const [role, set] of tables) lines.push(`${role}: ${[...set].sort().join(", ")}`);
    lines.push("", "## Schema layouts priced by replaying the warm 5-step run's writes", "");
    const warm = all.find((m) => m.scenario === "5 steps" && m.temp === "warm")!;
    const cold = all.find((m) => m.scenario === "5 steps" && m.temp === "cold")!;
    for (const role of ["run", "queue", "index"]) {
      const obj = warm.rows.find((r) => r.role === role)!.obj;
      const coldObj = cold.rows.find((r) => r.role === role)!.obj;
      const created = total(cold.rows, (r) => r.obj === coldObj && r.schema).written;
      // Only SQL replays; key-value writes are counted beside it.
      const sqlOnly = (r: (typeof warm.rows)[number]) => r.obj === obj && !r.schema && !KV_KINDS.has(r.kind);
      const measured = total(warm.rows, (r) => sqlOnly(r) && r.kind !== "setAlarm").written;
      const kv = total(warm.rows, (r) => r.obj === obj && KV_KINDS.has(r.kind)).written;
      const full = await schemaOf(obj);
      const lean = onlyTables(full, tables.get(role)!);
      // A run object is new in every run; a queue or index shard is replayed
      // on top of the cold run's writes, so its keys already exist.
      const before = role === "run" ? [] : warm.before;
      const price = (schema: typeof full) => replay(schema, obj, warm.rows, before);
      const base = await price(full);
      lines.push(
        `${role}: ${created} rows of schema (new object), ` +
          `writes ${measured} in this run (cursor), key-value ${kv} (not replayed)`
      );
      expect(base.errors, `${role} replay`).toEqual([]);
      expect(base.dml, `${role} replay reproduces the cursor count`).toBe(measured);
      const variants: Array<[string, typeof full]> = [
        ["current schema, created directly", full],
        ["only the tables the role uses", lean],
        ["  + WITHOUT ROWID, no AUTOINCREMENT", withoutRowid(lean)],
        ["  + no non-unique secondary index", dropIndexes(withoutRowid(lean), "*")],
      ];
      lines.push(`  layout                                   schema  writes   db bytes`);
      for (const [name, schema] of variants) {
        const r = schema === full ? base : await price(schema);
        expect(r.errors, `${role} ${name}`).toEqual([]);
        lines.push(`  ${name.padEnd(40)} ${String(r.ddl).padStart(6)}  ${String(r.dml).padStart(6)}  ${String(r.size).padStart(9)}`);
        lines.push(`      ${r.byTable.map(([k, n]) => `${k} ${n}`).join(", ")}`);
      }
      const leanBase = await price(lean);
      const deltas: string[] = [];
      // A unique index an ON CONFLICT names cannot go, so it is not priced.
      const unique = new Set(lean.filter((e) => /CREATE UNIQUE/i.test(e.sql)).map((e) => e.name));
      for (const name of indexNames(lean).filter((n) => !unique.has(n))) {
        const r = await price(dropIndexes(lean, [name]));
        if (leanBase.dml - r.dml !== 0) deltas.push(`${name} ${leanBase.dml - r.dml}`);
      }
      lines.push(`  rows written for each secondary index in this run: ${deltas.join(", ") || "none"}`);
      lines.push("");
    }
    console.log(lines.join("\n"));
  });

  it("prints what a run costs on a busy queue, by role", { timeout: 300_000 }, async () => {
    const lines = [
      "",
      "## Busy queues: rows written per priced run, by role",
      "",
      "Alarms not counted (Cloudflare bills none); in brackets, each alarm set counted as a row.",
      "",
    ];
    const breakdowns: string[] = [];
    for (const run of Object.values(busyScenarios)) {
      const m = await run();
      expect(m.priced?.length, m.scenario).toBeGreaterThan(0);
      const counted = pricePerRun(m, true);
      const roles = [...pricePerRun(m)].map(([role, n]) => `${role} ${n} (${counted.get(role) ?? n})`).join(", ");
      lines.push(`${m.scenario.padEnd(14)} ${roles}; ${m.priced!.length} runs priced, ${depthRows(m)} depth rows`);
      breakdowns.push(formatMeasurement(m), "");
    }
    console.log([...lines, "", ...breakdowns].join("\n"));
  });
});
