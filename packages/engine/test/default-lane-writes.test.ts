/**
 * Every write in `runmill.ts` that can move a queue item into or out of
 * `executing` goes through `#moving`, which keeps the shard's in-memory count
 * of the default lane's executing items (see `#defaultExecuting`). A write
 * that went around it would leave the count wrong until the next recount,
 * and no test that drives the engine would see that unless it happened to
 * hit the lane at its limit in that window. So this reads the source: every
 * statement that inserts or deletes a `queue_item` row, or writes its
 * `state`, sits inside a `this.#moving(...)` call, or in a method on the
 * short list below, each with the reason it cannot move the count.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const source = (
  import.meta.glob("../src/do/runmill.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>
)["../src/do/runmill.ts"]!;

/** Writes of `state` that cannot move an item into or out of `executing`, by the method they are in. */
const NOT_MOVING: Record<string, string> = {
  "#requeuePendingVersion": "moves `parked` items to `pending`; none is executing before or after",
  "#setPending": "moves an item that is not executing (its WHERE says so) to `pending`",
};

/** The source with comments blanked to spaces, so positions stay and prose is not a hit. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    .replace(/^(\s*)\/\/.*$/gm, (line, lead: string) => lead + " ".repeat(line.length - lead.length));
}

/** The spans of the arguments of every `this.#moving(` call. */
function movingSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const m of text.matchAll(/this\.#moving\(/g)) {
    const start = m.index! + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    spans.push([start, i]);
  }
  return spans;
}

/** Each statement that adds or removes a `queue_item` row or writes its `state`, with where it is. */
function itemWrites(text: string): Array<{ at: number; sql: string }> {
  const found: Array<{ at: number; sql: string }> = [];
  for (const m of text.matchAll(/\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+queue_item\b|\bDELETE\s+FROM\s+queue_item\b/gi)) {
    found.push({ at: m.index!, sql: m[0] });
  }
  for (const m of text.matchAll(/\bUPDATE\s+(?:OR\s+\w+\s+)?queue_item\s+SET\b([\s\S]*?)(?:\bWHERE\b|`)/gi)) {
    if (/(?:^|[\s,])state\s*=/i.test(m[1]!)) found.push({ at: m.index!, sql: m[0].replace(/\s+/g, " ").slice(0, 80) });
  }
  return found;
}

/** The class method a position is in: the nearest member declaration above it. */
function methodAt(text: string, at: number): string {
  const before = text.slice(0, at);
  const decls = [...before.matchAll(/^ {4}(?:async\s+|static\s+|get\s+)*(#?\w+)\s*(?:<[^>\n]*>)?\(/gm)];
  return decls.at(-1)?.[1] ?? "(top level)";
}

describe("the default lane's executing count", () => {
  it("is moved by every write in runmill.ts that can move an item into or out of executing", () => {
    const text = code(source);
    const spans = movingSpans(text);
    const writes = itemWrites(text);
    const inside = writes.filter((w) => spans.some(([s, e]) => w.at >= s && w.at < e));
    const outside = writes
      .filter((w) => !inside.includes(w))
      .map((w) => ({ method: methodAt(text, w.at), sql: w.sql }));
    // The insert, the grant in `acquire`, the park, admission's start and
    // the delete in `finish`: if the scan stops seeing them it reads nothing.
    expect(inside.length).toBeGreaterThanOrEqual(5);
    expect(outside.filter((w) => !(w.method in NOT_MOVING))).toEqual([]);
    // A method that no longer writes state comes off the list.
    expect([...new Set(outside.map((w) => w.method))].sort()).toEqual(Object.keys(NOT_MOVING).sort());
  });
});

describe("the lanes admission remembers as held", () => {
  /** The body of each method, by name, as `methodAt` finds them. */
  function bodyOf(text: string, method: string): string {
    const start = text.search(new RegExp(`^ {4}(?:async\\s+)?${method.replace("#", "\\#")}\\s*\\(`, "m"));
    const next = text.slice(start + 1).search(/^ {4}(?:async\s+|static\s+|get\s+)*#?\w+\s*(?:<[^>\n]*>)?\(/m);
    return text.slice(start, next < 0 ? undefined : start + 1 + next);
  }

  it("are forgotten by every write in runmill.ts that puts an item in line", () => {
    // `HeldLanes` (admission.ts) remembers lanes whose due items a breaker
    // all holds, and admission skips them. A write that puts an item of a
    // task no breaker holds in line without forgetting its lane would leave
    // that item waiting until the next probe of the lane's apps. So every
    // statement that writes `state = 'pending'`, or inserts an item, is in a
    // method that forgets the lane (`#lineJoined`, which drops it or adds a
    // held task's app, or `#heldLanes.clear`).
    const text = code(source);
    const writes: Array<{ at: number }> = [];
    for (const m of text.matchAll(/\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+queue_item\b/gi)) writes.push({ at: m.index! });
    for (const m of text.matchAll(/\bUPDATE\s+(?:OR\s+\w+\s+)?queue_item\s+SET\b([\s\S]*?)(?:\bWHERE\b|`)/gi)) {
      if (/(?:^|[\s,])state\s*=\s*'pending'/i.test(m[1]!)) writes.push({ at: m.index! });
    }
    const methods = [...new Set(writes.map((w) => methodAt(text, w.at)))].sort();
    // The enqueue, a run put back in line, and `pending-version` items put back.
    expect(methods).toEqual(["#admit", "#requeuePendingVersion", "#setPending"]);
    for (const method of methods) {
      expect(bodyOf(text, method), method).toMatch(/this\.#lineJoined\(|this\.#heldLanes\.(?:drop|clear)\(/);
    }
    expect(bodyOf(text, "#lineJoined")).toMatch(/this\.#heldLanes\.drop\(/);
  });

  it("are forgotten by every delete in runmill.ts that takes a waiting item out of line", () => {
    // A held lane's read stops `BREAKER_SKIP_ROWS` held items in. Deleting
    // held items (canceled runs) can bring a live one within that reach, so
    // every `DELETE FROM queue_item` forgets the lanes of the waiting items
    // it removed (`#lineLeft`, from its `RETURNING state, concurrency_key`).
    const text = code(source);
    const deletes = [...text.matchAll(/\bDELETE\s+FROM\s+queue_item\b([^`]*)`/gi)];
    expect(deletes.length).toBeGreaterThanOrEqual(3);
    for (const m of deletes) {
      const method = methodAt(text, m.index!);
      expect(m[1], method).toMatch(/RETURNING\s+state,\s*concurrency_key/i);
      expect(bodyOf(text, method), method).toMatch(/this\.#lineLeft\(/);
    }
    expect(bodyOf(text, "#lineLeft")).toMatch(/this\.#heldLanes\.drop\(/);
  });
});
