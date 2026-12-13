/**
 * `runmill preflight` under Bun. The formatter and the page merge are pure
 * functions; the command itself runs as a child process against a small
 * server that records what it was asked and answers with canned pages, so the
 * paging and the exit codes a deploy pipeline gates on are checked for real.
 * The child is spawned without blocking, because the server answers from this
 * same process.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { formatPreflight, formatWait, mergePreflightPages, unknownTasks } from "../bin/preflight-report.mjs";
// Bun runs the engine's TypeScript directly; the module imports nothing that
// needs a Worker.
import { mergePreflightReports, type PreflightReport } from "../../engine/src/read/preflight";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
const checkedAt = Date.parse("2026-12-01T10:00:00.000Z");

const parked = {
  env: "production",
  checkedAt,
  tasks: [
    {
      taskId: "send-receipt",
      inFlight: 12,
      running: 0,
      waiting: 11,
      pendingVersion: 1,
      drifted: 2,
      versions: [
        { codeVersion: "8f2a1c0e-4b7d-4c1e-9a3b-2d6f1e0c5a7b", codeTag: "v41", runs: 7, drifted: 2 },
        { codeVersion: "3c9d2b1a-0e4f-4a5b-8c6d-7e8f9a0b1c2d", runs: 3, drifted: 0 },
        { runs: 2, drifted: 0 },
      ],
      lastResumeAt: checkedAt + (3 * 24 + 4) * 3_600_000,
      openWaits: 1,
      oldestOpenWaitAt: checkedAt - 2 * 86_400_000,
      notStarted: 4,
    },
    {
      taskId: "import-csv",
      inFlight: 0,
      running: 0,
      waiting: 0,
      pendingVersion: 0,
      drifted: 0,
      versions: [],
      openWaits: 0,
      notStarted: 3,
    },
  ],
  totals: { inFlight: 12, drifted: 2, notStarted: 7 },
  shards: 6,
};

const empty = {
  env: "production",
  checkedAt,
  tasks: [],
  totals: { inFlight: 0, drifted: 0, notStarted: 0 },
  shards: 0,
};

describe("formatWait", () => {
  it("reads as days, hours, and minutes", () => {
    expect(formatWait(0)).toBe("due now");
    expect(formatWait(-5)).toBe("due now");
    expect(formatWait(30_000)).toBe("1m");
    expect(formatWait(40 * 60_000)).toBe("40m");
    expect(formatWait(5 * 3_600_000 + 12 * 60_000)).toBe("5h12m");
    expect(formatWait(2 * 3_600_000)).toBe("2h");
    expect(formatWait((3 * 24 + 4) * 3_600_000)).toBe("3d4h");
  });
});

describe("formatPreflight", () => {
  it("prints runs in flight per task, then the versions they last ran on, then what has not started", () => {
    const lines = formatPreflight(parked).split("\n");
    expect(lines[0]).toMatch(/^task\s+in flight\s+waiting\s+running\s+pending-version\s+drifted\s+longest wait$/);
    expect(lines[1]).toMatch(/^send-receipt\s+12\s+11\s+0\s+1\s+2\s+3d4h \(\+1 untimed, oldest 2d in\)$/);
    // A task with nothing in flight is not a row: its runs never started.
    expect(lines.some((l) => l.startsWith("import-csv "))).toBe(false);
    const versions = lines.indexOf("") + 1;
    expect(lines[versions]).toMatch(/^task\s+last ran on\s+runs\s+drifted$/);
    // A version reads the way `runmill runs` shows it: the tag, else a short
    // id. `--json` carries the full id.
    expect(lines[versions + 1]).toMatch(/^send-receipt\s+v41\s+7\s+2$/);
    expect(lines[versions + 2]).toMatch(/^send-receipt\s+3c9d2b1a\s+3\s+0$/);
    expect(lines[versions + 3]).toMatch(/^send-receipt\s+\(not reported\)\s+2\s+0$/);
    expect(lines.join("\n")).toContain("not started (nothing recorded yet; they run on whatever is deployed when they start): send-receipt 4, import-csv 3");
    expect(lines.at(-1)).toBe("checked 6 queue shards in production");
  });

  it("says when nothing is in flight, and names the filter", () => {
    expect(formatPreflight(empty, { tasks: ["send-receipt"] }).split("\n")[0]).toBe(
      "no runs in flight for send-receipt"
    );
  });

  it("names the storage format the deployed engine is at, when the server reports it", () => {
    expect(formatPreflight({ ...empty, storageFormat: 1 })).toContain(
      "deployed engine storage format: v1"
    );
    expect(formatPreflight(empty)).not.toContain("storage format");
    expect(mergePreflightPages([{ ...empty, storageFormat: 1 }]).storageFormat).toBe(1);
  });

  it("says when a report is only one page", () => {
    expect(formatPreflight({ ...empty, next: "orders#3" })).toContain(
      "more queue shards remain after orders#3; this is not the whole environment"
    );
  });
});

describe("mergePreflightPages", () => {
  it("adds counts, keeps the extremes, and merges versions, whatever the paging", () => {
    const task = (over: Record<string, unknown>) => ({
      taskId: "t",
      inFlight: 0,
      running: 0,
      waiting: 0,
      pendingVersion: 0,
      drifted: 0,
      versions: [],
      openWaits: 0,
      notStarted: 0,
      ...over,
    });
    const a = {
      env: "e",
      checkedAt: 10,
      shards: 2,
      next: "q#1",
      totals: { inFlight: 3, drifted: 1, notStarted: 1 },
      tasks: [
        task({
          inFlight: 3,
          waiting: 2,
          running: 1,
          drifted: 1,
          notStarted: 1,
          versions: [{ codeVersion: "v1", runs: 3, drifted: 1 }],
          lastResumeAt: 100,
          openWaits: 1,
          oldestOpenWaitAt: 5,
        }),
      ],
    };
    const b = {
      env: "e",
      checkedAt: 12,
      shards: 1,
      totals: { inFlight: 2, drifted: 0, notStarted: 0 },
      tasks: [
        task({
          inFlight: 2,
          pendingVersion: 2,
          versions: [
            { codeVersion: "v2", runs: 1, drifted: 0 },
            { codeVersion: "v1", runs: 1, drifted: 0 },
          ],
          lastResumeAt: 50,
          openWaits: 0,
        }),
        task({ taskId: "u", notStarted: 4 }),
      ],
    };
    const merged = mergePreflightPages([a, b]);
    const reversed = mergePreflightPages([b, { ...a, next: undefined }]);
    expect(reversed.tasks).toEqual(merged.tasks);
    expect(reversed.totals).toEqual(merged.totals);
    expect(merged.shards).toBe(3);
    expect(merged.checkedAt).toBe(10);
    expect(merged.next).toBeUndefined();
    expect(merged.totals).toEqual({ inFlight: 5, drifted: 1, notStarted: 5 });
    expect(merged.tasks[0]).toEqual({
      taskId: "t",
      inFlight: 5,
      running: 1,
      waiting: 2,
      pendingVersion: 2,
      drifted: 1,
      versions: [
        { codeVersion: "v1", runs: 4, drifted: 1 },
        { codeVersion: "v2", runs: 1, drifted: 0 },
      ],
      lastResumeAt: 100,
      openWaits: 1,
      oldestOpenWaitAt: 5,
      notStarted: 1,
    });
    expect(merged.tasks[1]).toMatchObject({ taskId: "u", notStarted: 4, inFlight: 0 });
  });

  // The CLI is plain ESM with no dependencies, so it cannot import the
  // engine's TypeScript merge and carries its own. This pins the two to the
  // same answer on the same pages, in every order, so neither can change
  // alone.
  it("agrees with the engine's mergePreflightReports on every ordering of shared pages", () => {
    const task = (taskId: string, over: Record<string, unknown>) => ({
      taskId,
      inFlight: 0,
      running: 0,
      waiting: 0,
      pendingVersion: 0,
      drifted: 0,
      versions: [],
      openWaits: 0,
      notStarted: 0,
      ...over,
    });
    const report = (checkedAt: number, shards: number, tasks: unknown[], next?: string, knownTasks?: string[]) => ({
      env: "production",
      checkedAt,
      shards,
      tasks,
      totals: { inFlight: 0, drifted: 0, notStarted: 0 },
      ...(next === undefined ? {} : { next }),
      ...(knownTasks === undefined ? {} : { knownTasks }),
    });
    const pages = [
      report(30, 40, [
        task("send-receipt", {
          inFlight: 4,
          waiting: 3,
          pendingVersion: 1,
          drifted: 1,
          versions: [
            { codeVersion: "v1", codeTag: "r1", runs: 3, drifted: 1 },
            { runs: 1, drifted: 0 },
          ],
          lastResumeAt: 500,
          openWaits: 2,
          oldestOpenWaitAt: 20,
          notStarted: 2,
        }),
        task("import-csv", { notStarted: 7 }),
      ], "orders#3", ["send-receipt", "import-csv"]),
      report(10, 40, [
        task("send-receipt", {
          inFlight: 2,
          running: 2,
          versions: [
            { codeVersion: "v1", runs: 1, drifted: 0 },
            { codeVersion: "v1", codeTag: "r1", runs: 1, drifted: 0 },
          ],
          lastResumeAt: 900,
        }),
        task("nightly", { inFlight: 4, waiting: 4, versions: [{ codeVersion: "v2", runs: 4, drifted: 0 }], openWaits: 1, oldestOpenWaitAt: 3 }),
      ], "orders#7", ["import-csv", "send-receipt"]),
      report(20, 5, [
        task("import-csv", { inFlight: 1, pendingVersion: 1, versions: [{ runs: 1, drifted: 0 }] }),
        // Ties import-csv on runs in flight, so the order falls to the runs
        // not started and then to the id.
        task("digest", { inFlight: 1, waiting: 1, versions: [{ codeVersion: "v2", runs: 1, drifted: 0 }], notStarted: 3 }),
      ]),
      report(25, 0, []),
    ];
    const orders = [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [1, 3, 0, 2],
      [2, 0, 3, 1],
    ];
    for (const order of orders) {
      const ordered = order.map((i) => structuredClone(pages[i]!));
      const cli = mergePreflightPages(structuredClone(ordered));
      const engine = mergePreflightReports(structuredClone(ordered) as PreflightReport[]);
      expect(cli).toEqual(engine);
    }
  });
});

describe("unknownTasks", () => {
  const known = (knownTasks: string[] | undefined, tasks = parked.tasks) => ({
    ...parked,
    tasks,
    ...(knownTasks === undefined ? {} : { knownTasks }),
  });
  it("names a requested id nothing serves and no run holds", () => {
    expect(unknownTasks(known(["send-receipt"]), ["send-receipt", "send-reciept"])).toEqual(["send-reciept"]);
  });
  it("leaves out a removed task whose runs are draining", () => {
    expect(unknownTasks(known([]), ["send-receipt", "import-csv"])).toEqual([]);
  });
  it("says nothing when the server did not report what it knows", () => {
    expect(unknownTasks(known(undefined), ["send-reciept"])).toEqual([]);
  });
});

describe("runmill preflight", () => {
  let server: ReturnType<typeof Bun.serve>;
  /** Pages by the cursor that asks for them; "" is the first. */
  let pages: Record<string, unknown> = { "": empty };
  let failCursor: string | undefined;
  const seen: string[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "runmill-preflight-"));

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${url.pathname}${url.search}`);
        if (req.headers.get("authorization") !== "Bearer k") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const cursor = url.searchParams.get("cursor") ?? "";
        if (cursor === failCursor) return Response.json({ error: "queue shard unreachable" }, { status: 500 });
        return Response.json(pages[cursor]);
      },
    });
  });
  afterAll(() => server.stop(true));

  async function cli(...args: string[]) {
    const child = Bun.spawn(["node", BIN, "preflight", "--url", `http://localhost:${server.port}`, ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }
  const authed = (...args: string[]) => cli("--key", "k", ...args);
  const answer = (report: unknown) => {
    pages = { "": report };
    failCursor = undefined;
  };

  it("sends each task filter, repeated or comma-separated", async () => {
    answer(empty);
    seen.length = 0;
    expect((await authed("--task", "send-receipt", "--task", "import-csv,charge")).code).toBe(0);
    expect(seen).toEqual(["/api/preflight?task=send-receipt&task=import-csv&task=charge"]);
  });

  it("reads every page and reports them as one", async () => {
    const half = (over: Record<string, unknown>) => ({ ...parked, ...over });
    pages = {
      "": half({ next: "billing#2", shards: 40 }),
      "billing#2": half({ next: "orders", shards: 40 }),
      orders: half({ shards: 3 }),
    };
    failCursor = undefined;
    seen.length = 0;
    const out = await authed("--task", "send-receipt", "--json");
    expect(out.code).toBe(0);
    expect(seen).toEqual([
      "/api/preflight?task=send-receipt",
      "/api/preflight?task=send-receipt&cursor=billing%232",
      "/api/preflight?task=send-receipt&cursor=orders",
    ]);
    const report = JSON.parse(out.stdout);
    expect(report.shards).toBe(83);
    expect(report.totals).toEqual({ inFlight: 36, drifted: 6, notStarted: 21 });
    expect(report.next).toBeUndefined();
  });

  it("exits 1, printing no report, when a later page fails", async () => {
    pages = { "": { ...parked, next: "orders" } };
    failCursor = "orders";
    const out = await authed("--fail-on-runs", "--json");
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("500");
  });

  it("exits 0 without --fail-on-runs whatever it finds", async () => {
    answer(parked);
    const out = await authed();
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("send-receipt");
  });

  it("gates a deploy: exit 2 when runs are in flight, 0 when none are", async () => {
    answer(parked);
    const blocked = await authed("--fail-on-runs");
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("12 run(s) in flight");
    // Runs that have not started have nothing to break.
    answer({ ...parked, tasks: [parked.tasks[1]], totals: { inFlight: 0, drifted: 0, notStarted: 3 } });
    expect((await authed("--fail-on-runs")).code).toBe(0);
    answer(empty);
    expect((await authed("--fail-on-runs")).code).toBe(0);
  });

  it("warns about a task id nothing serves, and stops the gate on it with a code of its own", async () => {
    answer({ ...empty, knownTasks: [] });
    const warned = await authed("--task", "send-reciept");
    expect(warned.code).toBe(0);
    expect(warned.stdout).toContain("no runs in flight for send-reciept");
    expect(warned.stderr).toContain('no deployed task or app serves "send-reciept"');
    // Not 1: a script that names a task its deploy adds has to be able to
    // tell this from a check that failed.
    const gated = await authed("--task", "send-reciept", "--fail-on-runs");
    expect(gated.code).toBe(3);
    // Runs in flight outrank it.
    answer({ ...parked, knownTasks: ["send-receipt"] });
    const both = await authed("--task", "send-receipt,send-reciept", "--fail-on-runs");
    expect(both.code).toBe(2);
    expect(both.stderr).toContain('no deployed task or app serves "send-reciept"');
    // A known task with no runs passes, as before.
    answer({ ...empty, knownTasks: ["send-receipt"] });
    const fine = await authed("--task", "send-receipt", "--fail-on-runs");
    expect(fine.code).toBe(0);
    expect(fine.stderr).toBe("");
  });

  it("treats a removed task that still has runs as draining, not as a typo", async () => {
    answer({ ...parked, knownTasks: [] });
    const out = await authed("--task", "send-receipt", "--fail-on-runs");
    expect(out.code).toBe(2);
    expect(out.stderr).not.toContain("no deployed task");
  });

  it("prints the whole report as JSON with --json, and still gates", async () => {
    // Large enough that a process that exited straight after writing would
    // cut a pipe short.
    const many = Array.from({ length: 4_000 }, (_, i) => ({ ...parked.tasks[0], taskId: `task-${i}` }));
    answer({ ...parked, tasks: many, totals: { inFlight: 12 * 4_000, drifted: 8_000, notStarted: 16_000 } });
    const out = await authed("--json", "--fail-on-runs");
    expect(out.code).toBe(2);
    const report = JSON.parse(out.stdout);
    expect(report.tasks).toHaveLength(4_000);
    expect(report.totals.inFlight).toBe(48_000);
  });

  it("exits 1 on an API error", async () => {
    const out = await cli("--key", "wrong", "--fail-on-runs");
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("401");
  });
});
