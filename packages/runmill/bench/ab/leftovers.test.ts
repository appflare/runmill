import { describe, expect, test } from "bun:test";
import { orphanNamespaces, planSweep, sweepRemote } from "./leftovers";
import { deleteWorker, type Wrangler } from "./cloudflare";

// Names a production account could plausibly hold, including near misses.
const NEIGHBOURS = [
  "runmill-bench",
  "runmill-ab",
  "runmill-ab-",
  "runmill-abc-abcd1234-base",
  "runmill-ab-abcd1234",
  "runmill-ab-abcd1234-prod",
  "runmill-ab-abcd1234-base-2",
  "x-runmill-ab-abcd1234-base",
  "runmill-ab-ABCD1234-base",
  "runmill-ab-abcd123-base",
  "runmill-ab-abcd12345-base",
  "runmill-ab-abcd1234-cand ",
  "my-production-api",
];
const OURS = ["runmill-ab-abcd1234-base", "runmill-ab-abcd1234-cand", "runmill-ab-zz99zz99-probe"];

describe("sweep name filter", () => {
  test("selects exactly the tool's names and leaves every neighbour", () => {
    const plan = planSweep([...NEIGHBOURS, ...OURS]);
    expect(plan.delete).toEqual([...OURS].sort());
    expect(plan.untouched).toBe(NEIGHBOURS.length);
  });

  test("orphan namespaces are only those owned by one of our names", () => {
    const ns = [
      { id: "1", script: "runmill-ab-abcd1234-base" },
      { id: "2", script: "runmill-bench" },
      { id: "3" },
    ];
    expect(orphanNamespaces(ns).map((n) => n.id)).toEqual(["1"]);
  });

  test("sweep deletes only matching names, and dry run deletes nothing", async () => {
    const calls: string[] = [];
    const deps = {
      listScripts: async () => [...NEIGHBOURS, ...OURS],
      listNamespaces: async () => [],
      deleteWorker: async (name: string) => {
        calls.push(name);
        return true;
      },
      log: () => {},
    };
    await sweepRemote(deps, true);
    expect(calls).toEqual([]);
    const r = await sweepRemote(deps, false);
    expect(calls.sort()).toEqual([...OURS].sort());
    expect(r.deleted.sort()).toEqual([...OURS].sort());
  });

  test("the wrangler delete wrapper refuses any other name before running wrangler", async () => {
    const ran: string[][] = [];
    const w: Wrangler = async (args) => {
      ran.push(args);
      return { code: 0, out: "" };
    };
    for (const name of NEIGHBOURS) await expect(deleteWorker(w, name)).rejects.toThrow(/not a runmill-ab resource/);
    expect(ran).toEqual([]);
    await deleteWorker(w, OURS[0]!);
    expect(ran).toEqual([["delete", "--name", OURS[0]!, "--force"]]);
  });
});
