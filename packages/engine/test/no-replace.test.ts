/**
 * Nothing in the engine writes `queue_item` with REPLACE conflict resolution.
 *
 * The lane records (`queue_lane`) are kept in step with
 * `queue_item` by triggers. When REPLACE resolves a conflict SQLite deletes
 * the row it replaces without firing the delete trigger (recursive triggers
 * are off), so the replaced item's lane would keep counting an item that is
 * gone. No test that drives the engine would notice until a lane stalled, so
 * this reads the source instead: every statement that names `queue_item` as
 * the target of a REPLACE, and the table's own definition.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

/** The source with comment lines and block comments dropped, so prose about REPLACE is not a hit. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

/** Each REPLACE write aimed at `queue_item`, as the text that matched. */
function replaceWrites(text: string): string[] {
  const patterns = [
    // INSERT OR REPLACE INTO queue_item, REPLACE INTO queue_item
    /\b(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+queue_item\b/gi,
    // UPDATE OR REPLACE queue_item
    /\bUPDATE\s+OR\s+REPLACE\s+queue_item\b/gi,
  ];
  return patterns.flatMap((p) => [...text.matchAll(p)].map((m) => m[0]));
}

/** A REPLACE conflict clause inside a `CREATE TABLE queue_item` definition. */
function replaceClauses(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?queue_item\s*\(([\s\S]*?)\)\s*[`;]/gi)) {
    for (const c of m[1]!.matchAll(/ON\s+CONFLICT\s+REPLACE/gi)) hits.push(c[0]);
  }
  return hits;
}

describe("queue_item writes", () => {
  it("reads the engine's source", () => {
    const files = Object.keys(sources);
    expect(files.some((f) => f.endsWith("/src/do/runmill.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("/src/do/schema.ts"))).toBe(true);
    expect(Object.values(sources).every((t) => typeof t === "string" && t.length > 0)).toBe(true);
    // The table is defined where the scan below looks for it.
    expect(Object.values(sources).some((t) => /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?queue_item\s*\(/i.test(code(t)))).toBe(true);
  });

  it("finds the shapes it guards against", () => {
    expect(replaceWrites("sql.exec(`INSERT OR REPLACE INTO queue_item (run_id) VALUES (?)`)")).toHaveLength(1);
    expect(replaceWrites("sql.exec(`replace into queue_item VALUES (?)`)")).toHaveLength(1);
    expect(replaceWrites("`UPDATE OR REPLACE queue_item SET state = ?`")).toHaveLength(1);
    expect(replaceWrites("`INSERT OR REPLACE INTO queue_lane (lane) VALUES (?)`")).toEqual([]);
    expect(replaceWrites("`INSERT INTO queue_item (run_id) VALUES (?) ON CONFLICT (run_id) DO UPDATE SET x = 1`")).toEqual([]);
    expect(replaceClauses("`CREATE TABLE queue_item (run_id TEXT PRIMARY KEY ON CONFLICT REPLACE, state TEXT)`")).toHaveLength(1);
    expect(code("// INSERT OR REPLACE INTO queue_item\nx")).toBe("x");
  });

  it("never uses REPLACE conflict resolution on queue_item", () => {
    const hits: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      const body = code(text);
      for (const hit of [...replaceWrites(body), ...replaceClauses(body)]) hits.push(`${file}: ${hit}`);
    }
    expect(hits).toEqual([]);
  });
});
