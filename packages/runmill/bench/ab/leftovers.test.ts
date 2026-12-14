import { describe, expect, test } from "bun:test";
import { deleteAndVerify, orphanNamespaces, planSweep, sweepRemote } from "./leftovers";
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

describe("deleting one of this run's Workers", () => {
  const deps = (o: { ok?: boolean; scripts?: string[][]; namespaces?: string[][]; fail?: boolean }) => {
    let i = 0;
    let j = 0;
    const calls: string[] = [];
    return {
      calls,
      d: {
        deleteWorker: async (n: string) => (calls.push(`delete ${n}`), o.ok ?? true),
        listScripts: async () => {
          if (o.fail) throw new Error("Cloudflare API /workers/scripts: 503");
          return o.scripts?.[Math.min(i++, o.scripts.length - 1)] ?? [];
        },
        namespacesOf: async () => o.namespaces?.[Math.min(j++, o.namespaces.length - 1)] ?? [],
        sleep: async () => void calls.push("sleep"),
      },
    };
  };
  const name = "runmill-ab-abcd1234-cand";

  test("clean when the account lists neither the script nor its namespace", async () => {
    expect(await deleteAndVerify(deps({ scripts: [["other-prod-worker"]] }).d, name)).toEqual({ deleted: true });
  });

  test("a failed delete of a Worker that never landed leaves nothing, and is not a problem", async () => {
    expect(await deleteAndVerify(deps({ ok: false }).d, name)).toEqual({ deleted: false });
  });

  test("a namespace still listed after the retries is a problem, whatever wrangler said", async () => {
    const { d, calls } = deps({ ok: true, namespaces: [["ns-1"]] });
    const r = await deleteAndVerify(d, name);
    expect(r.problem).toMatch(/incomplete \(wrangler delete succeeded\): namespace ns-1 still in the account/);
    expect(calls.filter((c) => c === "sleep")).toHaveLength(3);
  });

  test("a listing that lags the delete is checked again before it counts", async () => {
    expect(await deleteAndVerify(deps({ scripts: [[name], []] }).d, name)).toEqual({ deleted: true });
  });

  test("a listing that cannot be read is a problem, never a clean result", async () => {
    expect((await deleteAndVerify(deps({ fail: true }).d, name)).problem).toMatch(/could not confirm .* is gone.*503/);
  });

  test("refuses a name outside the prefix before deleting anything", async () => {
    const { d, calls } = deps({});
    await expect(deleteAndVerify(d, "my-prod-api")).rejects.toThrow(/not a runmill-ab resource/);
    expect(calls).toEqual([]);
  });
});
