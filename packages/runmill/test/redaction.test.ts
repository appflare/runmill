/**
 * Payload redaction (design §6) through the handler: every route that
 * carries run data, called as each role against runs of tasks with each
 * `dataRole`, writes included. Each run's data holds a marker, so a
 * response below the run's `dataRole` must not contain it anywhere, and one
 * at or above it must. A redacted response says what it withheld.
 *
 * Also here: the live tail's view, which the handler decides and the run
 * object applies; batch outcomes judged by their own stamps; a run of a task
 * no longer deployed and never stamped; a `dataRole` raised and lowered
 * since a run was created; a replay of a run stamped above its task's
 * current setting; schedules; alert groups and activity; bulk records.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import superjson from "superjson";
import { newRunId, runDOName, type Role, type RunId } from "@runmill/engine";
import { createRunmillHandler } from "../src/handler";
import { clearSessionCache, type AuthorizeResult } from "../src/sessions";
import { clearDataRoleCache } from "../src/data-roles";
import { rdDefault, rdOpen } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const KEY = "rm_test_key";
const BASE = "https://app/admin/runmill";
const ROLES: Role[] = ["viewer", "operator", "admin"];
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
const sees = (role: Role, dataRole: Role) => RANK[role] >= RANK[dataRole];

const handler = createRunmillHandler({
  auth: {
    authorize: (req): AuthorizeResult | null => {
      const role = req.headers.get("x-as");
      return role === null ? null : { id: `u-${role}`, role: role as Role, via: "header" };
    },
  },
});

let envName = "";
beforeEach(() => {
  envName = `redact${crypto.randomUUID().slice(0, 8)}`;
  clearSessionCache();
  clearDataRoleCache();
});
afterEach(() => {
  rdDefault.def.dataRole = undefined;
  rdOpen.def.dataRole = "viewer";
  clearDataRoleCache();
});

const vars = () => ({ RUNMILL: env.RUNMILL, RUNMILL_ENV: envName, RUNMILL_API_KEY: KEY });

async function call(
  path: string,
  opts: { as?: Role; method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.as === undefined) headers.Authorization = `Bearer ${KEY}`;
  else headers["x-as"] = opts.as;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  return (await handler(new Request(`${BASE}${path}`, init), vars()))!;
}

const marker = (label: string) => `MARK${label}${crypto.randomUUID().slice(0, 6)}`;

/** Wait until `fn` answers something, polling. */
async function until<T>(fn: () => Promise<T | undefined>, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** Start a run as the env key and wait for it to settle. */
async function settledRun(taskId: string, payload: Record<string, unknown>): Promise<RunId> {
  const res = await call(`/api/tasks/${taskId}/trigger`, { body: { payload } });
  expect(res.status).toBe(200);
  const { runId } = (await res.json()) as { runId: RunId };
  await until(async () => {
    const got = await call(`/api/runs/${runId}`);
    if (got.status !== 200) return undefined;
    const { run } = (await got.json()) as { run: { status: string } };
    return ["completed", "failed", "canceled"].includes(run.status) ? true : undefined;
  }, `run ${runId}`);
  return runId;
}

const TASKS: Array<{ taskId: string; dataRole: Role }> = [
  { taskId: "rd-secret", dataRole: "admin" },
  { taskId: "rd-default", dataRole: "operator" },
  { taskId: "rd-open", dataRole: "viewer" },
];

describe("a run's data, by role and dataRole", () => {
  it("is withheld below the run's dataRole from the run, its logs and its trace, and shown at or above it", async () => {
    for (const { taskId, dataRole } of TASKS) {
      const m = marker(taskId);
      const failing = marker(`${taskId}f`);
      const runs = [
        { runId: await settledRun(taskId, { marker: m }), m },
        { runId: await settledRun(taskId, { marker: failing, fail: true }), m: failing },
      ];
      for (const { runId, m: mark } of runs) {
        for (const role of ROLES) {
          const label = `${taskId} as ${role}`;
          const run = await call(`/api/runs/${runId}?logs=1`, { as: role });
          const trace = await call(`/api/runs/${runId}/trace`, { as: role });
          expect(run.status, label).toBe(200);
          expect(trace.status, label).toBe(200);
          const runText = await run.text();
          const traceText = await trace.text();
          if (sees(role, dataRole)) {
            expect(runText, label).toContain(mark);
            expect(traceText, label).toContain(mark);
            expect(JSON.parse(runText).run.redacted, label).toBeUndefined();
          } else {
            expect(runText, label).not.toContain(mark);
            expect(traceText, label).not.toContain(mark);
            const body = JSON.parse(runText) as { run: Record<string, unknown>; logCount: number; logs?: unknown };
            expect(body.run.redacted, label).toEqual(expect.arrayContaining(["payload", "output", "error.message", "metadata", "logs"]));
            expect(body.run.payloadJson, label).toBeUndefined();
            expect(body.run.metadataKeys, label).toEqual(["k"]);
            expect(body.run.dataRole, label).toBe(dataRole);
            expect(body.logs, label).toBeUndefined();
            expect(body.logCount, label).toBeGreaterThan(0);
            const t = JSON.parse(traceText) as { trace: { redacted: string[]; logCount: number } };
            expect(t.trace.redacted, label).toContain("logs");
          }
        }
      }
    }
  });

  it("is shown whole to the run's own token, whatever its dataRole", async () => {
    const m = marker("tok");
    const runId = await settledRun("rd-secret", { marker: m });
    const minted = await call("/api/tokens", { as: "admin", body: { scope: `run:${runId}` } });
    const { token } = (await minted.json()) as { token: string };
    const res = await handler(new Request(`${BASE}/api/runs/${runId}?token=${token}`), vars());
    expect(await res!.text()).toContain(m);
  });

  it("goes by the stricter of the stamp and the task's current setting, raised or lowered", async () => {
    const m = marker("raise");
    const runId = await settledRun("rd-open", { marker: m });
    // Lowered from viewer is impossible; raise it to admin instead.
    rdOpen.def.dataRole = "admin";
    clearDataRoleCache();
    expect(await (await call(`/api/runs/${runId}`, { as: "operator" })).text()).not.toContain(m);
    rdOpen.def.dataRole = "viewer";
    // A run stamped operator stays operator when its task is lowered.
    const d = marker("lower");
    const lowered = await settledRun("rd-default", { marker: d });
    rdDefault.def.dataRole = "viewer";
    expect(await (await call(`/api/runs/${lowered}`, { as: "viewer" })).text()).not.toContain(d);
    expect(await (await call(`/api/runs/${lowered}`, { as: "operator" })).text()).toContain(d);
    // Runs created after a lowering are stamped with the new setting when it
    // is deployed; the engine's suite covers the stamp itself.
  });

  it("keeps a replay of a run stamped above its task's current setting at that stamp, single and bulk", async () => {
    const m = marker("replay");
    const source = await settledRun("rd-default", { marker: m });
    rdDefault.def.dataRole = "viewer";
    const replayed = await call(`/api/runs/${source}/replay`, { as: "operator", body: {} });
    expect(replayed.status).toBe(200);
    const { runId } = (await replayed.json()) as { runId: RunId };
    const run = await until(async () => {
      const got = await call(`/api/runs/${runId}`);
      return got.status === 200 ? ((await got.json()) as { run: { dataRole?: Role; status: string } }).run : undefined;
    }, "the replay");
    expect(run.dataRole).toBe("operator");
    expect(await (await call(`/api/runs/${runId}`, { as: "viewer" })).text()).not.toContain(m);
    // In bulk, the same.
    const bulk = await call("/api/bulk", { as: "operator", body: { kind: "replay", runIds: [source] } });
    expect(bulk.status).toBe(200);
    const { bulkId } = (await bulk.json()) as { bulkId: string };
    const created = await until(async () => {
      const got = await call(`/api/bulk/${bulkId}`);
      const detail = (await got.json()) as { members: Array<{ createdRunId?: RunId }> };
      return detail.members[0]?.createdRunId;
    }, "the bulk replay");
    const bulkRun = await until(async () => {
      const got = await call(`/api/runs/${created}`);
      return got.status === 200 ? ((await got.json()) as { run: { dataRole?: Role } }).run : undefined;
    }, "the bulk replay's run");
    expect(bulkRun.dataRole).toBe("operator");
  });

  it("treats a run of a task no longer deployed, and never stamped, as admin-only", async () => {
    const m = marker("gone");
    const runId = newRunId();
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(envName, runId))) as unknown as {
      start(args: { env: string; runId: RunId; taskId: string; payload: string }): Promise<unknown>;
    };
    // A task neither this Worker nor any app serves: the run parks, unstamped.
    await stub.start({ env: envName, runId, taskId: "task-removed-long-ago", payload: superjson.stringify({ m }) });
    const res = await call(`/api/runs/${runId}`, { as: "operator" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(m);
    expect(JSON.parse(text).run.dataRole).toBeUndefined();
    expect(await (await call(`/api/runs/${runId}`, { as: "admin" })).text()).toContain(m);
  });
});

describe("a live tail's view", () => {
  async function tail(path: string, as: Role) {
    const res = await call(path, { as, headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const raw: string[] = [];
    ws.addEventListener("message", (evt) => raw.push(String((evt as MessageEvent).data)));
    return { ws, raw };
  }

  it("sends a socket below the run's dataRole the redacted snapshot and status frames only", async () => {
    const m = marker("tail");
    const token = `tok-${crypto.randomUUID().slice(0, 8)}`;
    const res = await call("/api/tasks/rd-default/trigger", { body: { payload: { marker: m, token } } });
    const { runId } = (await res.json()) as { runId: RunId };
    await until(async () => {
      const got = await call(`/api/runs/${runId}`);
      return got.status === 200 && ((await got.json()) as { run: { status: string } }).run.status === "waiting" ? true : undefined;
    }, "the run to park");
    const viewer = await tail(`/api/runs/${runId}/stream`, "viewer");
    const operator = await tail(`/api/runs/${runId}/stream`, "operator");
    const complete = await call(`/api/waitpoints/${token}/complete`, { body: { ok: true } });
    expect(complete.status).toBe(200);
    const done = (raw: string[]) => async () => (raw.some((f) => f.includes('"status":"completed"')) ? true : undefined);
    await until(done(viewer.raw), "the viewer's completion");
    await until(done(operator.raw), "the operator's completion");
    expect(viewer.raw.join("\n")).not.toContain(m);
    expect(new Set(viewer.raw.map((f) => JSON.parse(f).type))).toEqual(new Set(["snapshot", "status"]));
    expect(operator.raw.join("\n")).toContain(`${m}-output`);
    viewer.ws.close();
    operator.ws.close();
  });
});

describe("rows of several tasks", () => {
  it("judges each batch outcome by its member's own stamp", async () => {
    const m = marker("batch");
    const started = await call("/api/tasks/rd-secret/batch-trigger", { body: { payloads: [{ marker: m }, { marker: m, fail: true }] } });
    expect(started.status).toBe(200);
    const { batchId } = (await started.json()) as { batchId: string };
    await until(async () => {
      const got = await call(`/api/batches/${batchId}/outcomes`);
      const page = (await got.json()) as { outcomes: unknown[] };
      return page.outcomes.length === 2 ? true : undefined;
    }, "the batch's outcomes");
    for (const role of ROLES) {
      const text = await (await call(`/api/batches/${batchId}/outcomes`, { as: role })).text();
      const { outcomes } = JSON.parse(text) as { outcomes: Array<Record<string, unknown>> };
      expect(outcomes.every((o) => o.dataRole === "admin"), role).toBe(true);
      if (role === "admin") {
        expect(text).toContain(m);
      } else {
        expect(text, role).not.toContain(m);
        expect(outcomes.every((o) => Array.isArray(o.redacted)), role).toBe(true);
      }
    }
  });

  it("withholds an alert group's error message below its task's dataRole, on the list and on ack and snooze", async () => {
    const m = marker("alert");
    await settledRun("rd-secret", { marker: m, fail: true });
    const groups = async (as?: Role) => (await call("/api/alerts/groups", as === undefined ? {} : { as })).text();
    const key = await until(async () => {
      const list = JSON.parse(await groups()) as { groups: Array<{ key: string }> };
      return list.groups.find((g) => g.key.endsWith("rd-secret:AbortRunError"))?.key;
    }, "the alert group");
    expect(await groups()).toContain(m);
    for (const role of ["viewer", "operator"] as const) expect(await groups(role), role).not.toContain(m);
    const encoded = encodeURIComponent(key);
    const ack = await call(`/api/alerts/groups/${encoded}/ack`, { as: "operator", body: {} });
    expect(ack.status).toBe(200);
    expect(await ack.text()).not.toContain(m);
    const snooze = await call(`/api/alerts/groups/${encoded}/snooze`, { as: "operator", body: { for: "1h" } });
    expect(snooze.status).toBe(200);
    expect(await snooze.text()).not.toContain(m);
    // Activity loses each delivery's `detail` below admin.
    const activity = JSON.parse(await (await call("/api/alerts/activity", { as: "operator" })).text()) as {
      activity: Array<Record<string, unknown>>;
    };
    expect(activity.activity.every((row) => !("detail" in row))).toBe(true);
  });

  it("reduces a bulk record and its members to what a viewer may see", async () => {
    const runId = await settledRun("rd-secret", { marker: marker("bulk") });
    const started = await call("/api/bulk", { as: "operator", body: { kind: "cancel", runIds: [runId] } });
    const { bulkId } = (await started.json()) as { bulkId: string };
    const allowed = new Set([
      "bulkId", "kind", "name", "displayName", "source", "filter", "status", "matched", "done", "skipped",
      "failed", "pending", "resolvedSince", "resolvedUntil", "createdAt", "updatedAt", "finishedAt", "retrying", "redacted",
    ]);
    for (const action of ["kick", "abort"]) {
      const res = await call(`/api/bulk/${bulkId}/${action}`, { as: "operator", body: {} });
      expect(res.status, action).toBe(200);
      const { bulk } = (await res.json()) as { bulk: Record<string, unknown> };
      expect(Object.keys(bulk).filter((k) => !allowed.has(k)), action).toEqual([]);
    }
    const detail = (await (await call(`/api/bulk/${bulkId}`, { as: "viewer" })).json()) as {
      members: Array<Record<string, unknown>>;
    };
    // The member's task is admin-only, so its row is the redacted one.
    expect(detail.members[0]?.redacted).toEqual(["error.message"]);
  });

  it("withholds a dynamic schedule's payload below its task's dataRole", async () => {
    const m = marker("sched");
    const put = await call("/api/schedules/rd-secret/s1", { method: "PUT", body: { every: "1h", payload: { marker: m } } });
    expect(put.status).toBe(200);
    for (const role of ROLES) {
      const got = await call("/api/schedules/rd-secret/s1", { as: role });
      const text = await got.text();
      if (role === "admin") expect(text).toContain(m);
      else {
        expect(text, role).not.toContain(m);
        expect(JSON.parse(text).schedule.redacted).toEqual(["payload", "payloadSuperjson"]);
      }
    }
    for (const action of ["pause", "resume"]) {
      const res = await call(`/api/schedules/rd-secret/s1/${action}`, { as: "operator", body: {} });
      expect(res.status, action).toBe(200);
      expect(await res.text(), action).not.toContain(m);
    }
    expect((await call("/api/schedules/rd-secret/s1", { method: "DELETE" })).status).toBe(200);
  });
});
