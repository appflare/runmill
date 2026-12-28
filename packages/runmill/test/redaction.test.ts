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
import { appsDOName, newRunId, redactBatchDetail, redactQueueInfo, runDOName, type Role, type RunId } from "@runmill/engine";
import type { BatchDetail } from "../src/batches";
import type { QueueInfo } from "../src/queues";
import { createRunmillHandler } from "../src/handler";
import { clearSessionCache, type AuthorizeResult } from "../src/sessions";
import { clearDataRoleCache } from "../src/data-roles";
import { rdDefault, rdOpen } from "./fixtures/worker";
import { matchRoute, ROUTES } from "../src/routes";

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

  it("treats a run of a task nothing serves as admin-only: it is stamped admin until a pass reads a manifest", async () => {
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
    expect(JSON.parse(text).run.dataRole).toBe("admin");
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

describe("every route in the table", () => {
  /**
   * Every route that needs a role, called as an operator against data only
   * admins may see: runs of an admin-only task (completed, and failed with an
   * error message), a batch of them, a bulk action over one, an alert group
   * its failure opened, a dynamic schedule, a run waiting on a waitpoint, and
   * a registered app. No response, writes included, may carry the marker the
   * data holds, and each answers the status its sample is built for, so a
   * sample that stops reaching its route's work (an empty list, a 404) is
   * caught. A route added to the table without a sample here fails the
   * coverage check, so a new route that returns run data is judged before it
   * ships.
   */
  it("returns an operator no admin-only run data, on any route", async () => {
    const m = marker("table");
    const completed = await settledRun("rd-secret", { marker: m });
    const failed = await settledRun("rd-secret", { marker: m, fail: true });
    // A run parked on a waitpoint, which the waitpoint routes read and complete.
    // Identifiers are shown to every role, so the token's id holds no marker.
    const tokenId = `wp-${crypto.randomUUID().slice(0, 8)}`;
    const waitingRes = await call("/api/tasks/rd-secret/trigger", { body: { payload: { marker: m, token: tokenId } } });
    expect(waitingRes.status).toBe(200);
    await until(async () => {
      const list = (await (await call("/api/waitpoints")).json()) as { waitpoints: Array<{ tokenId: string }> };
      return list.waitpoints.some((w) => w.tokenId === tokenId) ? true : undefined;
    }, "the waitpoint");
    // A registered app, which the app routes list.
    const appRes = await call("/api/apps", {
      method: "PUT",
      body: {
        manifest: {
          version: 1,
          app: "rd-walk",
          url: "https://rd-walk.test/api/runmill",
          tasks: [{ id: "rd-walk-task", kind: "task", queue: "rd-walk-task", hasSchema: false, dataRole: "admin" }],
          queues: {},
        },
      },
    });
    expect(appRes.status).toBe(200);
    const batchRes = await call("/api/tasks/rd-secret/batch-trigger", { body: { payloads: [{ marker: m }] } });
    const { batchId } = (await batchRes.json()) as { batchId: string };
    await until(async () => {
      const page = (await (await call(`/api/batches/${batchId}/outcomes`)).json()) as { outcomes: unknown[] };
      return page.outcomes.length === 1 ? true : undefined;
    }, "the batch");
    const bulkRes = await call("/api/bulk", { body: { kind: "cancel", runIds: [failed] } });
    const { bulkId } = (await bulkRes.json()) as { bulkId: string };
    expect((await call("/api/schedules/rd-secret/s-table", { method: "PUT", body: { every: "1h", payload: { marker: m } } })).status).toBe(200);
    const groupKey = await until(async () => {
      const list = (await (await call("/api/alerts/groups")).json()) as { groups: Array<{ key: string }> };
      return list.groups.find((g) => g.key.endsWith("rd-secret:AbortRunError"))?.key;
    }, "the alert group");
    const group = encodeURIComponent(groupKey);

    const samples: Record<string, { method: string; path: string; body?: unknown }> = {
      "POST /api/tokens": { method: "POST", path: "/api/tokens", body: { scope: `run:${completed}` } },
      "POST /api/tasks/:id/trigger": { method: "POST", path: "/api/tasks/rd-secret/trigger", body: { payload: { marker: "t" } } },
      "POST /api/tasks/:id/batch-trigger": { method: "POST", path: "/api/tasks/rd-secret/batch-trigger", body: { payloads: [] } },
      "GET /api/runs": { method: "GET", path: "/api/runs?task=rd-secret" },
      "GET /api/tags/:tag/stream": { method: "GET", path: "/api/tags/none/stream" },
      "GET /api/runs/:id": { method: "GET", path: `/api/runs/${completed}?logs=1` },
      "GET /api/runs/:id/stream": { method: "GET", path: `/api/runs/${completed}/stream` },
      "GET /api/runs/:id/trace": { method: "GET", path: `/api/runs/${failed}/trace` },
      "POST /api/runs/:id/cancel": { method: "POST", path: `/api/runs/${completed}/cancel`, body: {} },
      "POST /api/runs/:id/replay": { method: "POST", path: `/api/runs/${completed}/replay`, body: {} },
      "GET /api/waitpoints": { method: "GET", path: "/api/waitpoints" },
      "GET /api/waitpoints/:id": { method: "GET", path: `/api/waitpoints/${tokenId}` },
      "POST /api/waitpoints/:id/complete": { method: "POST", path: `/api/waitpoints/${tokenId}/complete`, body: { payload: { ok: true } } },
      "GET /api/batches": { method: "GET", path: "/api/batches" },
      "GET /api/batches/:id/outcomes": { method: "GET", path: `/api/batches/${batchId}/outcomes` },
      "POST /api/batches/:id/kick": { method: "POST", path: `/api/batches/${batchId}/kick`, body: {} },
      "GET /api/batches/:id": { method: "GET", path: `/api/batches/${batchId}` },
      "POST /api/bulk": { method: "POST", path: "/api/bulk", body: { kind: "cancel", runIds: [completed] } },
      "GET /api/bulk": { method: "GET", path: "/api/bulk" },
      "POST /api/bulk/:id/confirm": { method: "POST", path: `/api/bulk/${bulkId}/confirm`, body: {} },
      "POST /api/bulk/:id/abort|kick": { method: "POST", path: `/api/bulk/${bulkId}/kick`, body: {} },
      "GET /api/bulk/:id": { method: "GET", path: `/api/bulk/${bulkId}` },
      "POST /api/alerts/test": { method: "POST", path: "/api/alerts/test", body: { channel: "ops" } },
      "GET /api/alerts/activity": { method: "GET", path: "/api/alerts/activity" },
      "GET /api/alerts/groups": { method: "GET", path: "/api/alerts/groups" },
      "POST /api/alerts/groups/:key/ack|snooze": { method: "POST", path: `/api/alerts/groups/${group}/ack`, body: {} },
      "GET /api/alerts/channels": { method: "GET", path: "/api/alerts/channels" },
      "GET /api/tasks": { method: "GET", path: "/api/tasks" },
      "PUT /api/apps": { method: "PUT", path: "/api/apps", body: {} },
      "GET /api/apps": { method: "GET", path: "/api/apps" },
      "DELETE /api/apps/:name": { method: "DELETE", path: "/api/apps/none" },
      "GET /api/connect": { method: "GET", path: "/api/connect?app=none" },
      "GET /api/runners": { method: "GET", path: "/api/runners" },
      "GET /api/environment": { method: "GET", path: "/api/environment" },
      "GET /api/preflight": { method: "GET", path: "/api/preflight" },
      "GET /api/queues": { method: "GET", path: "/api/queues" },
      "GET /api/metrics/runs": { method: "GET", path: "/api/metrics/runs" },
      "GET /api/metrics/queues": { method: "GET", path: "/api/metrics/queues" },
      "POST /api/queues/:name/pause|resume": { method: "POST", path: "/api/queues/rd-secret/resume", body: {} },
      "POST /api/environments/:name/destroy": { method: "POST", path: `/api/environments/${envName}/destroy`, body: {} },
      "GET /api/environments/:name/destroy": { method: "GET", path: `/api/environments/${envName}/destroy` },
      "GET /api/schedules": { method: "GET", path: "/api/schedules?task=rd-secret" },
      "POST /api/schedules/:task/:id/pause|resume": { method: "POST", path: "/api/schedules/rd-secret/s-table/resume", body: {} },
      "GET /api/schedules/:task/:id": { method: "GET", path: "/api/schedules/rd-secret/s-table" },
      "DELETE /api/schedules/:task/:id": { method: "DELETE", path: "/api/schedules/rd-secret/none" },
      "PUT|PATCH /api/schedules/:task/:id": { method: "PATCH", path: "/api/schedules/rd-secret/s-table", body: {} },
      "POST /api/schedules/:id/kick": { method: "POST", path: `/api/schedules/${encodeURIComponent("rd-secret::s-table")}/kick`, body: {} },
      "POST /api/auth/logout": { method: "POST", path: "/api/auth/logout", body: {} },
      "GET /api/audit": { method: "GET", path: `/api/audit?target=run:${completed}` },
      "GET /api/sessions": { method: "GET", path: "/api/sessions" },
      "DELETE /api/sessions/:id": { method: "DELETE", path: "/api/sessions/s_none" },
      "POST /api/auth/cloudflare/close": { method: "POST", path: "/api/auth/cloudflare/close", body: {} },
      "GET /api/keys": { method: "GET", path: "/api/keys" },
      "POST /api/keys": { method: "POST", path: "/api/keys", body: {} },
      "PATCH /api/keys/:id": { method: "PATCH", path: "/api/keys/k_none", body: {} },
      "DELETE /api/keys/:id": { method: "DELETE", path: "/api/keys/k_none" },
      "GET /api/access/team": { method: "GET", path: "/api/access/team" },
      "PUT /api/access/team/:entry": { method: "PUT", path: "/api/access/team/ada%40example.com", body: {} },
      "DELETE /api/access/team/:entry": { method: "DELETE", path: "/api/access/team/ada%40example.com" },
    };
    // What each sample answers an operator: its work done, or the reason it
    // is refused. A list a sample reads is not empty where it can be seeded.
    const expected: Record<string, number> = {
      "POST /api/tokens": 403,
      "POST /api/tasks/:id/trigger": 200,
      "POST /api/tasks/:id/batch-trigger": 200,
      "GET /api/runs": 200,
      "GET /api/tags/:tag/stream": 101,
      "GET /api/runs/:id": 200,
      "GET /api/runs/:id/stream": 101,
      "GET /api/runs/:id/trace": 200,
      "POST /api/runs/:id/cancel": 200,
      "POST /api/runs/:id/replay": 200,
      "GET /api/waitpoints": 200,
      "GET /api/waitpoints/:id": 200,
      "POST /api/waitpoints/:id/complete": 200,
      "GET /api/batches": 200,
      "GET /api/batches/:id/outcomes": 200,
      "POST /api/batches/:id/kick": 200,
      "GET /api/batches/:id": 200,
      "POST /api/bulk": 200,
      "GET /api/bulk": 200,
      "POST /api/bulk/:id/confirm": 403,
      "POST /api/bulk/:id/abort|kick": 200,
      "GET /api/bulk/:id": 200,
      "POST /api/alerts/test": 200,
      "GET /api/alerts/activity": 200,
      "GET /api/alerts/groups": 200,
      "POST /api/alerts/groups/:key/ack|snooze": 200,
      "GET /api/alerts/channels": 200,
      "GET /api/tasks": 200,
      "PUT /api/apps": 400,
      "GET /api/apps": 200,
      "DELETE /api/apps/:name": 403,
      "GET /api/connect": 403,
      "GET /api/runners": 200,
      "GET /api/environment": 200,
      "GET /api/preflight": 200,
      "GET /api/queues": 200,
      "GET /api/metrics/runs": 200,
      "GET /api/metrics/queues": 200,
      "POST /api/queues/:name/pause|resume": 200,
      "POST /api/environments/:name/destroy": 403,
      "GET /api/environments/:name/destroy": 404,
      "GET /api/schedules": 200,
      "POST /api/schedules/:task/:id/pause|resume": 200,
      "GET /api/schedules/:task/:id": 200,
      "DELETE /api/schedules/:task/:id": 403,
      "PUT|PATCH /api/schedules/:task/:id": 403,
      "POST /api/schedules/:id/kick": 200,
      "POST /api/auth/logout": 400,
      "GET /api/audit": 200,
      "GET /api/sessions": 200,
      "DELETE /api/sessions/:id": 404,
      "POST /api/auth/cloudflare/close": 403,
      "GET /api/keys": 403,
      "POST /api/keys": 403,
      "PATCH /api/keys/:id": 403,
      "DELETE /api/keys/:id": 403,
      "GET /api/access/team": 403,
      "PUT /api/access/team/:entry": 403,
      "DELETE /api/access/team/:entry": 403,
    };
    // Lists the samples read that the seeding above fills.
    const nonEmpty: Record<string, (body: Record<string, unknown>) => unknown[]> = {
      "GET /api/runs": (b) => b.runs as unknown[],
      "GET /api/waitpoints": (b) => b.waitpoints as unknown[],
      "GET /api/batches": (b) => b.batches as unknown[],
      "GET /api/batches/:id/outcomes": (b) => b.outcomes as unknown[],
      "GET /api/bulk": (b) => b.actions as unknown[],
      "GET /api/alerts/groups": (b) => b.groups as unknown[],
      "GET /api/apps": (b) => b.apps as unknown[],
      "GET /api/schedules": (b) => b.schedules as unknown[],
      "GET /api/tasks": (b) => b.tasks as unknown[],
    };
    const statuses: Record<string, number> = {};
    // The marker is there to find: an admin reads it.
    expect(await (await call(`/api/runs/${completed}`)).text()).toContain(m);
    const gated = ROUTES.filter((r) => "role" in r.need).map((r) => r.id);
    expect(Object.keys(samples).sort()).toEqual([...gated].sort());

    for (const [id, sample] of Object.entries(samples)) {
      expect(matchRoute(sample.method, sample.path.split("?")[0]!)?.route.id, id).toBe(id);
      const ws = id.endsWith("/stream");
      const res = await call(sample.path, {
        as: "operator",
        method: sample.method,
        body: sample.body,
        headers: ws ? { Upgrade: "websocket" } : undefined,
      });
      let text: string;
      if (res.status === 101) {
        const socket = res.webSocket!;
        socket.accept();
        const frames: string[] = [];
        socket.addEventListener("message", (evt) => frames.push(String((evt as MessageEvent).data)));
        await until(async () => (frames.length > 0 ? true : undefined), `${id}'s first frame`, 5_000);
        socket.close();
        text = frames.join("\n");
      } else {
        text = await res.text();
      }
      statuses[id] = res.status;
      expect(text, `${id} (${res.status})`).not.toContain(m);
      const list = nonEmpty[id];
      if (list !== undefined && res.status === 200) {
        expect(list(JSON.parse(text) as Record<string, unknown>)?.length ?? 0, `${id} lists what was seeded`).toBeGreaterThan(0);
      }
    }
    expect(statuses).toEqual(expected);
  });
});

describe("an app task's dataRole", () => {
  const register = (dataRole: Role) =>
    call("/api/apps", {
      method: "PUT",
      body: {
        manifest: {
          version: 1,
          app: "rd-app",
          url: "https://rd-app.test/api/runmill",
          tasks: [{ id: "rd-app-task", kind: "task", queue: "rd-app-task", hasSchema: false, dataRole }],
          queues: {},
        },
      },
    });
  const mint = (as: Role, v = vars()) =>
    handler(
      new Request(`${BASE}/api/tokens`, {
        method: "POST",
        headers: { "x-as": as },
        body: JSON.stringify({ scope: "trigger:rd-app-task" }),
      }),
      v
    ).then((r) => r!.status);

  it("is read from the manifest, and a raised one counts at once in the isolate that registered it", async () => {
    expect((await register("viewer")).status).toBe(200);
    expect(await mint("operator")).toBe(200);
    // Raised: the registration drops this isolate's cached roles.
    expect((await register("admin")).status).toBe(200);
    expect(await mint("operator")).toBe(403);
  });

  it("stamps a run admin until its first pass reads the manifest", async () => {
    expect((await register("viewer")).status).toBe(200);
    const m = marker("app");
    // A pass is stamped from the manifest as it opens, whatever the app then
    // answers, so the run must never get one: the app is removed before the
    // run's delay ends, and the run parks with no pass, as it was created.
    const res = await call("/api/tasks/rd-app-task/trigger", { body: { payload: { marker: m }, delay: "1s" } });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: RunId };
    expect((await call("/api/apps/rd-app", { method: "DELETE" })).status).toBe(200);
    const run = await until(async () => {
      const got = await call(`/api/runs/${runId}`);
      if (got.status !== 200) return undefined;
      const read = ((await got.json()) as { run: { dataRole?: Role; status: string; session?: unknown } }).run;
      return read.status === "pending-version" ? read : undefined;
    }, "the app run");
    expect(run.session).toBeUndefined();
    expect(run.dataRole).toBe("admin");
    expect(await (await call(`/api/runs/${runId}`, { as: "operator" })).text()).not.toContain(m);
  });

  it("counts as admin when the apps hub can't be read", async () => {
    expect((await register("viewer")).status).toBe(200);
    clearDataRoleCache();
    const hubId = env.RUNMILL.idFromName(appsDOName(envName)).toString();
    const broken = new Proxy(env.RUNMILL, {
      get(target, prop) {
        if (prop === "get") {
          return (id: DurableObjectId) => {
            const stub = target.get(id);
            if (id.toString() !== hubId) return stub;
            return new Proxy(stub, { get: () => () => Promise.reject(new Error("Network connection lost.")) });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await mint("operator", { ...vars(), RUNMILL: broken })).toBe(403);
  });
});

describe("the SDK's shapes with no run data", () => {
  // Typed with every field, so a field added to `QueueInfo` or `BatchDetail`
  // fails to typecheck here until the sample names it, and then this test
  // until the allowlist keeps it or decides to leave it out.
  const queue = {
    name: "q", pending: 1, executing: 1, parked: 0, lanes: 1, paused: false, concurrency: 2,
    rateLimit: { max: 1, per: 1 }, shards: 1,
  } satisfies Required<QueueInfo>;
  const batch = {
    batch: {
      batchId: "batch_b", parentRunId: "run_p", status: "settled", total: 1, created: 1, settled: 1, succeeded: 1,
      failed: 0, canceled: 0, tasks: ["t"], moreTasks: false, createdAt: 1, updatedAt: 2, settledAt: 3,
    },
    runs: [],
    progress: {
      batchId: "batch_b", parentRunId: "run_p", sealed: true, appended: 1, total: 1, created: 1, settled: 1,
      succeeded: 1, failed: 0, canceled: 0, done: true, notified: true, notifyAttempts: 1, canceling: false,
      createdAt: 1, updatedAt: 2, settledAt: 3, tasks: ["t"], moreTasks: false,
    },
    source: "object",
  } satisfies Required<BatchDetail>;
  const fieldsOf = (v: unknown): string[] =>
    v === null || typeof v !== "object" ? [] : Object.entries(v).flatMap(([k, x]) => [k, ...fieldsOf(x).map((f) => `${k}.${f}`)]);
  const later = <T>(v: T): T =>
    v === null || typeof v !== "object" || Array.isArray(v)
      ? v
      : (Object.fromEntries([["addedLater", "SECRET-new"], ...Object.entries(v).map(([k, x]) => [k, later(x)])]) as T);

  it("keeps every field of a queue and a batch detail today, and none added later", () => {
    for (const [name, project, sample] of [
      ["queue", redactQueueInfo, queue],
      ["batch detail", redactBatchDetail, batch],
    ] as const) {
      expect(project(sample as unknown as Record<string, unknown>), name).toEqual(sample);
      const projected = project(later(sample) as unknown as Record<string, unknown>);
      expect(JSON.stringify(projected), name).not.toContain("SECRET");
      expect(fieldsOf(projected).sort(), name).toEqual(fieldsOf(sample).sort());
    }
  });

  it("keeps a batch detail's source only when it is one it knows", () => {
    expect(redactBatchDetail({ ...batch, source: "SECRET-elsewhere" }).source).toBeUndefined();
    for (const source of ["object", "directory", "index"]) expect(redactBatchDetail({ ...batch, source }).source).toBe(source);
  });
});
