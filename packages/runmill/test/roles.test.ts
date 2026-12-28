/**
 * Roles (design §5): the route table pinned as a literal map, every route
 * called as each role and with each grant, the rules for minting public
 * tokens on both routes (§5.3), bulk actions over a filter, and the host
 * app's `authorize` (§4.1) in the order credentials are read in, the
 * bootstrap it closes, and its Effect form.
 *
 * Roles below admin come from `authorize` here: it is the only method in
 * this phase that yields them.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { authDOName, newRunId, type Role, type RunId } from "@runmill/engine";
import { matchRoute, ROUTES, type RouteId } from "../src/auth";
import { createRunmillHandler } from "../src/handler";
import { mintPublicToken } from "../src/public-tokens";
import { clearSessionCache, type AuthorizeResult } from "../src/sessions";
import { clearDataRoleCache } from "../src/data-roles";
import { Authorizer, authorizer, mount } from "../src/effect/http";
import { layerBindings } from "../src/effect/services";
import { rdDefault } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const KEY = "rm_test_key";
const ORIGIN = "https://app";
const BASE = `${ORIGIN}/admin/runmill`;
const ROLES: Role[] = ["viewer", "operator", "admin"];
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

/** The roles and ways in the tests ask `authorize` for, through headers only the test sets. */
let authorizeCalls = 0;
const testAuthorize = (req: Request): AuthorizeResult | null => {
  authorizeCalls++;
  if (req.headers.get("x-throw") !== null) throw new Error("the app's session store is down: SECRET-app-error");
  if (req.headers.get("x-malformed") !== null) return { id: "", role: "root" } as unknown as AuthorizeResult;
  if (req.headers.get("x-undefined") !== null) return undefined as unknown as AuthorizeResult;
  const role = req.headers.get("x-as");
  if (role === null) return null;
  return { id: `u-${role}`, name: `${role}@example.com`, role: role as Role, via: req.headers.get("x-via") === "cookie" ? "cookie" : "header" };
};
const handler = createRunmillHandler({
  auth: { authorize: testAuthorize, loginUrl: "https://app/login", logoutUrl: "https://app/logout" },
});

let envName = "";
beforeEach(() => {
  envName = `roles${crypto.randomUUID().slice(0, 8)}`;
  authorizeCalls = 0;
  clearSessionCache();
  clearDataRoleCache();
});

const vars = (over: Record<string, unknown> = {}) => ({
  RUNMILL: env.RUNMILL,
  RUNMILL_ENV: envName,
  RUNMILL_API_KEY: KEY,
  ...over,
});

interface CallOpts {
  method?: string;
  as?: Role;
  via?: "cookie" | "header";
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, unknown>;
  base?: string;
}

async function call(path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.as !== undefined) headers["x-as"] = opts.as;
  if (opts.via !== undefined) headers["x-via"] = opts.via;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  if (opts.via === "cookie" && method !== "GET") headers.Origin ??= ORIGIN;
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  return (await handler(new Request(`${opts.base ?? BASE}${path}`, init), opts.vars ?? vars()))!;
}

const admin = { headers: { Authorization: `Bearer ${KEY}` } };

/** What a route needs, as one string: its role, and the prefix of the grant that passes it. */
function needOf(route: (typeof ROUTES)[number]): string {
  const need = route.need as Record<string, unknown>;
  if ("public" in need) return "public";
  if ("ticket" in need) return "ticket";
  if ("login" in need) return "login";
  if ("any" in need) return "any";
  const grant = need.grant as ((m: RegExpExecArray, url: URL) => string | undefined) | undefined;
  const m = Object.assign(["", "ID", "ID", "ID"], { index: 0, input: "" }) as unknown as RegExpExecArray;
  const scope = grant?.(m, new URL("https://x/?tag=T&app=A"));
  return scope === undefined ? String(need.role) : `${need.role} | ${scope.slice(0, scope.indexOf(":") + 1)}`;
}

describe("the route table", () => {
  it("pins every route's requirement", () => {
    expect(Object.fromEntries(ROUTES.map((r) => [r.id, needOf(r)]))).toEqual({
      "POST /api/tokens": "operator",
      "POST /api/tasks/:id/trigger": "operator | trigger:",
      "POST /api/tasks/:id/batch-trigger": "operator | trigger:",
      "GET /api/runs": "viewer | tag:",
      "GET /api/tags/:tag/stream": "viewer | tag:",
      "GET /api/runs/:id": "viewer | run:",
      "GET /api/runs/:id/stream": "viewer | run:",
      "GET /api/runs/:id/trace": "viewer | run:",
      "POST /api/runs/:id/cancel": "operator",
      "POST /api/runs/:id/replay": "operator",
      "GET /api/waitpoints": "viewer",
      "GET /api/waitpoints/:id": "viewer",
      "POST /api/waitpoints/:id/complete": "operator | waitpoint:",
      "GET /api/batches": "viewer",
      "GET /api/batches/:id/outcomes": "viewer",
      "POST /api/batches/:id/kick": "operator",
      "GET /api/batches/:id": "viewer",
      "POST /api/bulk": "operator",
      "GET /api/bulk": "viewer",
      "POST /api/bulk/:id/confirm": "admin",
      "POST /api/bulk/:id/abort|kick": "operator",
      "GET /api/bulk/:id": "viewer",
      "POST /api/alerts/test": "operator",
      "GET /api/alerts/activity": "viewer",
      "GET /api/alerts/groups": "viewer",
      "POST /api/alerts/groups/:key/ack|snooze": "operator",
      "GET /api/alerts/channels": "viewer",
      "GET /api/tasks": "viewer",
      "PUT /api/apps": "operator",
      "GET /api/apps": "viewer",
      "DELETE /api/apps/:name": "admin",
      "GET /api/connect": "operator | runner:",
      "GET /api/runs/:id/execute": "ticket",
      "GET /api/runners": "viewer",
      "POST /api/runs/:id/passes/:n/children|batches|starts": "ticket",
      "GET /api/runs/:id/passes/:n/wait/:key": "ticket",
      "GET /api/runs/:id/passes/:n/batches/:id/outcomes": "ticket",
      "GET /api/environment": "viewer",
      "GET /api/preflight": "viewer",
      "GET /api/queues": "viewer",
      "GET /api/metrics/runs": "viewer",
      "GET /api/metrics/queues": "viewer",
      "POST /api/queues/:name/pause|resume": "operator",
      "POST /api/environments/:name/destroy": "admin",
      "GET /api/environments/:name/destroy": "viewer",
      "GET /api/schedules": "viewer",
      "POST /api/schedules/:task/:id/pause|resume": "operator",
      "GET /api/schedules/:task/:id": "viewer",
      "DELETE /api/schedules/:task/:id": "admin",
      "PUT|PATCH /api/schedules/:task/:id": "admin",
      "POST /api/schedules/:id/kick": "operator",
      "GET /api/audit": "viewer",
      "GET /api/auth/methods": "public",
      "GET /api/auth/me": "any",
      "POST /api/auth/login": "login",
      "POST /api/auth/logout": "viewer",
      "GET /api/sessions": "viewer",
      "DELETE /api/sessions/:id": "viewer",
      "POST /api/auth/cloudflare/close": "admin",
      "GET /api/keys": "admin",
      "POST /api/keys": "admin",
      "PATCH /api/keys/:id": "admin",
      "DELETE /api/keys/:id": "admin",
      "GET /api/access/team": "admin",
      "PUT /api/access/team/:entry": "admin",
      "DELETE /api/access/team/:entry": "admin",
      "GET {mount}/auth/access": "login",
      "POST {mount}/auth/access/cli": "login",
      "GET {mount}/login": "public",
      "GET {mount}/*": "public",
    });
  });
});

/**
 * A request for every route that needs a role, built so a caller who passes
 * acts on nothing that exists (an unknown id, a body that fails
 * validation): the matrix below calls each of them as every role.
 */
const SAMPLES: Record<string, { method: string; path: string; body?: unknown }> = {
  "POST /api/tokens": { method: "POST", path: "/api/tokens", body: { scope: "tag:matrix" } },
  "POST /api/tasks/:id/trigger": { method: "POST", path: "/api/tasks/no-such-task/trigger", body: {} },
  "POST /api/tasks/:id/batch-trigger": { method: "POST", path: "/api/tasks/no-such-task/batch-trigger", body: {} },
  "GET /api/runs": { method: "GET", path: "/api/runs" },
  "GET /api/tags/:tag/stream": { method: "GET", path: "/api/tags/matrix/stream" },
  "GET /api/runs/:id": { method: "GET", path: `/api/runs/${newRunId()}` },
  "GET /api/runs/:id/stream": { method: "GET", path: `/api/runs/${newRunId()}/stream` },
  "GET /api/runs/:id/trace": { method: "GET", path: `/api/runs/${newRunId()}/trace` },
  "POST /api/runs/:id/cancel": { method: "POST", path: `/api/runs/${newRunId()}/cancel`, body: {} },
  "POST /api/runs/:id/replay": { method: "POST", path: `/api/runs/${newRunId()}/replay`, body: {} },
  "GET /api/waitpoints": { method: "GET", path: "/api/waitpoints" },
  "GET /api/waitpoints/:id": { method: "GET", path: "/api/waitpoints/wp-matrix" },
  "POST /api/waitpoints/:id/complete": { method: "POST", path: "/api/waitpoints/wp-matrix/complete", body: {} },
  "GET /api/batches": { method: "GET", path: "/api/batches" },
  "GET /api/batches/:id/outcomes": { method: "GET", path: "/api/batches/x/outcomes" },
  "POST /api/batches/:id/kick": { method: "POST", path: "/api/batches/x/kick", body: {} },
  "GET /api/batches/:id": { method: "GET", path: "/api/batches/x" },
  "POST /api/bulk": { method: "POST", path: "/api/bulk", body: {} },
  "GET /api/bulk": { method: "GET", path: "/api/bulk" },
  "POST /api/bulk/:id/confirm": { method: "POST", path: "/api/bulk/x/confirm", body: {} },
  "POST /api/bulk/:id/abort|kick": { method: "POST", path: "/api/bulk/x/abort", body: {} },
  "GET /api/bulk/:id": { method: "GET", path: "/api/bulk/x" },
  "POST /api/alerts/test": { method: "POST", path: "/api/alerts/test", body: {} },
  "GET /api/alerts/activity": { method: "GET", path: "/api/alerts/activity" },
  "GET /api/alerts/groups": { method: "GET", path: "/api/alerts/groups" },
  "POST /api/alerts/groups/:key/ack|snooze": { method: "POST", path: "/api/alerts/groups/none/ack", body: {} },
  "GET /api/alerts/channels": { method: "GET", path: "/api/alerts/channels" },
  "GET /api/tasks": { method: "GET", path: "/api/tasks" },
  "PUT /api/apps": { method: "PUT", path: "/api/apps", body: {} },
  "GET /api/apps": { method: "GET", path: "/api/apps" },
  "DELETE /api/apps/:name": { method: "DELETE", path: "/api/apps/no-such-app" },
  "GET /api/connect": { method: "GET", path: "/api/connect?app=matrix" },
  "GET /api/runners": { method: "GET", path: "/api/runners" },
  "GET /api/environment": { method: "GET", path: "/api/environment" },
  "GET /api/preflight": { method: "GET", path: "/api/preflight" },
  "GET /api/queues": { method: "GET", path: "/api/queues" },
  "GET /api/metrics/runs": { method: "GET", path: "/api/metrics/runs" },
  "GET /api/metrics/queues": { method: "GET", path: "/api/metrics/queues" },
  "POST /api/queues/:name/pause|resume": { method: "POST", path: "/api/queues/no-such-queue/pause", body: {} },
  "POST /api/environments/:name/destroy": { method: "POST", path: "/api/environments/elsewhere/destroy", body: {} },
  "GET /api/environments/:name/destroy": { method: "GET", path: "/api/environments/elsewhere/destroy" },
  "GET /api/schedules": { method: "GET", path: "/api/schedules" },
  "POST /api/schedules/:task/:id/pause|resume": { method: "POST", path: "/api/schedules/rd-default/none/pause", body: {} },
  "GET /api/schedules/:task/:id": { method: "GET", path: "/api/schedules/rd-default/none" },
  "DELETE /api/schedules/:task/:id": { method: "DELETE", path: "/api/schedules/rd-default/none" },
  "PUT|PATCH /api/schedules/:task/:id": { method: "PUT", path: "/api/schedules/no-such-task/none", body: {} },
  "POST /api/schedules/:id/kick": { method: "POST", path: "/api/schedules/no-such-schedule/kick", body: {} },
  "POST /api/auth/logout": { method: "POST", path: "/api/auth/logout", body: {} },
  // A viewer reads one run's entries; the whole log is an operator's (see
  // test/audit.test.ts).
  "GET /api/audit": { method: "GET", path: `/api/audit?target=run:${newRunId()}` },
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

const roleRoutes = ROUTES.filter((r) => "role" in r.need);

describe("every route, as each role", () => {
  it("has a sample for every route that needs a role, and each sample is that route", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(roleRoutes.map((r) => r.id).sort());
    for (const [id, sample] of Object.entries(SAMPLES)) {
      expect(matchRoute(sample.method, sample.path.split("?")[0]!)?.route.id, id).toBe(id);
    }
  });

  for (const role of ROLES) {
    it(`answers ${role} with 403 { role, need } on exactly the routes above it`, async () => {
      for (const route of roleRoutes) {
        const need = (route.need as { role: Role }).role;
        const sample = SAMPLES[route.id]!;
        const res = await call(sample.path, { method: sample.method, as: role, body: sample.body });
        const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
        if (RANK[role] < RANK[need]) {
          expect({ id: route.id, status: res.status, body }).toEqual({
            id: route.id,
            status: 403,
            body: { error: "forbidden", role, need },
          });
        } else {
          // A route that checks an app grant itself refuses a role that
          // holds none (`why: "app"`), which is not the role table's 403.
          expect(
            { id: route.id, status: res.status, forbidden: body?.error === "forbidden" && body?.why !== "app" },
            JSON.stringify(body)
          ).not.toEqual(expect.objectContaining({ forbidden: true }));
          expect(res.status, route.id).not.toBe(401);
        }
      }
    });
  }

  it("passes a grant on its own resource's routes only, and answers any other 401", async () => {
    const runId = newRunId();
    const sign = (scope: Parameters<typeof mintPublicToken>[0]) => mintPublicToken(scope, { secret: KEY, env: envName });
    const cases: Array<{ path: string; method?: string; body?: unknown; token: string; other: string }> = [
      { path: "/api/tasks/rd-default/trigger", method: "POST", body: { payload: { marker: "g" } }, token: await sign({ trigger: "rd-default" }), other: await sign({ trigger: "rd-open" }) },
      { path: "/api/tasks/rd-default/batch-trigger", method: "POST", body: { payloads: [] }, token: await sign({ trigger: "rd-default" }), other: await sign({ run: runId }) },
      { path: "/api/runs?tag=g1", token: await sign({ tag: "g1" }), other: await sign({ tag: "g2" }) },
      { path: "/api/tags/g1/stream", token: await sign({ tag: "g1" }), other: await sign({ tag: "g2" }) },
      { path: `/api/runs/${runId}`, token: await sign({ run: runId }), other: await sign({ run: newRunId() }) },
      { path: `/api/runs/${runId}/trace`, token: await sign({ run: runId }), other: await sign({ run: newRunId() }) },
      { path: "/api/waitpoints/wp-g/complete", method: "POST", body: {}, token: await sign({ waitpoint: "wp-g" }), other: await sign({ waitpoint: "wp-h" }) },
      { path: "/api/connect?app=g", token: await sign({ runner: "g" }), other: await sign({ runner: "h" }) },
    ];
    for (const c of cases) {
      const ok = await call(c.path, { method: c.method, body: c.body, headers: { Authorization: `Bearer ${c.token}` } });
      expect([401, 403], c.path).not.toContain(ok.status);
      const wrong = await call(c.path, { method: c.method, body: c.body, headers: { Authorization: `Bearer ${c.other}` } });
      expect(wrong.status, c.path).toBe(401);
    }
    // A grant never passes a route that only a role does.
    const token = await sign({ run: runId });
    expect((await call(`/api/runs/${runId}/cancel`, { method: "POST", body: {}, headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await call("/api/tasks", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  it("keeps an action over a filter, and its confirmation, for admins", async () => {
    const filter = { kind: "cancel", filter: { taskId: "no-such-task" } };
    const refused = await call("/api/bulk", { as: "operator", body: filter });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "forbidden", role: "operator", need: "admin" });
    // A selection is an operator's.
    const selection = await call("/api/bulk", { as: "operator", body: { kind: "cancel", runIds: [newRunId()] } });
    expect(selection.status).toBe(200);
    expect((await call("/api/bulk", { as: "admin", body: filter })).status).toBe(200);
  });

  it("refuses force below admin", async () => {
    const res = await call("/api/tasks/rd-default/trigger", { as: "operator", body: { payload: { marker: "f" }, force: true } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("force requires an admin");
  });
});

/** Start a run of `taskId` as the env key, and wait for it to settle. */
async function settled(taskId: string, payload: Record<string, unknown>): Promise<RunId> {
  const res = await call(`/api/tasks/${taskId}/trigger`, { ...admin, body: { payload } });
  expect(res.status).toBe(200);
  const { runId } = (await res.json()) as { runId: RunId };
  for (let i = 0; i < 200; i++) {
    const got = await call(`/api/runs/${runId}`, admin);
    if (got.status === 200) {
      const { run } = (await got.json()) as { run: { status: string } };
      if (["completed", "failed", "canceled"].includes(run.status)) return runId;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${runId} did not settle`);
}

describe("minting public tokens below admin", () => {
  it("needs the run's effective dataRole for run:, and 404s a run with no object", async () => {
    const secret = await settled("rd-secret", { marker: "m1" });
    const plain = await settled("rd-default", { marker: "m2" });
    const mint = (scope: string, as: Role = "operator", expiresIn?: string) =>
      call("/api/tokens", { as, body: { scope, ...(expiresIn === undefined ? {} : { expiresIn }) } });
    const refused = await mint(`run:${secret}`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "forbidden", role: "operator", need: "admin", why: "dataRole" });
    expect((await mint(`run:${plain}`)).status).toBe(200);
    expect((await mint(`run:${newRunId()}`)).status).toBe(404);
    // An admin mints as before, for any run.
    expect((await mint(`run:${secret}`, "admin")).status).toBe(200);
    expect((await mint(`run:${newRunId()}`, "admin")).status).toBe(200);
  });

  it("needs the task's dataRole for trigger:, and 404s a task nobody serves", async () => {
    const mint = (scope: string) => call("/api/tokens", { as: "operator", body: { scope } });
    expect((await mint("trigger:rd-secret")).status).toBe(403);
    expect((await mint("trigger:rd-default")).status).toBe(200);
    expect((await mint("trigger:no-such-task")).status).toBe(404);
    expect((await mint("tag:any")).status).toBe(200);
    expect((await mint("waitpoint:any")).status).toBe(200);
    // A runner token needs the app's grant, which only an admin holds so far.
    expect((await mint("runner:bots")).status).toBe(403);
  });

  it("caps a token at 24 hours below admin, on both routes, before anything starts", async () => {
    const mint = (as: Role, expiresIn: string) => call("/api/tokens", { as, body: { scope: "tag:cap", expiresIn } });
    expect((await mint("operator", "24h")).status).toBe(200);
    const over = await mint("operator", "25h");
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toContain("at most 24h");
    expect((await mint("admin", "30d")).status).toBe(200);
    const trigger = await call("/api/tasks/rd-default/trigger", {
      as: "operator",
      body: { payload: { marker: "cap" }, publicTokenExpiresIn: "2d" },
    });
    expect(trigger.status).toBe(400);
    expect((await call("/api/runs?task=rd-default", admin)).status).toBe(200);
    const listed = (await (await call("/api/runs?task=rd-default", admin)).json()) as { runs: unknown[] };
    expect(listed.runs).toEqual([]);
  });

  it("refuses an ambient principal, and refuses its cross-site writes", async () => {
    const mint = await call("/api/tokens", { as: "operator", via: "cookie", body: { scope: "tag:a" } });
    expect(mint.status).toBe(403);
    const foreign = await call("/api/runs/x/cancel", {
      as: "operator",
      via: "cookie",
      method: "POST",
      body: {},
      headers: { Origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: string }).error).toBe("cross-site request refused");
    // An answer that says it read a header is explicit: no cross-site check.
    const explicit = await call(`/api/runs/${newRunId()}/cancel`, {
      as: "operator",
      method: "POST",
      body: {},
      headers: { Origin: "https://evil.example" },
    });
    expect(explicit.status).toBe(200);
  });
});

describe("the trigger's token", () => {
  const trigger = (taskId: string, opts: CallOpts & { payload?: unknown; idempotencyKey?: string } = {}) =>
    call(`/api/tasks/${taskId}/trigger`, {
      ...opts,
      body: { payload: opts.payload ?? { marker: "t" }, ...(opts.idempotencyKey === undefined ? {} : { idempotencyKey: opts.idempotencyKey }) },
    });
  const tokenOf = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { token?: string; deduplicated: boolean }).token;
  };

  it("goes below admin only with the task's dataRole, never for a deduplicated run, and never to a cookie", async () => {
    expect(await tokenOf(await trigger("rd-default", { as: "operator" }))).toBeTypeOf("string");
    expect(await tokenOf(await trigger("rd-secret", { as: "operator" }))).toBeUndefined();
    const key = `idem-${crypto.randomUUID()}`;
    expect(await tokenOf(await trigger("rd-default", { as: "operator", idempotencyKey: key }))).toBeTypeOf("string");
    expect(await tokenOf(await trigger("rd-default", { as: "operator", idempotencyKey: key }))).toBeUndefined();
    expect(await tokenOf(await trigger("rd-default", { as: "operator", via: "cookie" }))).toBeUndefined();
    // An admin gets one for any task, and for a deduplicated run.
    expect(await tokenOf(await trigger("rd-secret", { as: "admin" }))).toBeTypeOf("string");
    expect(await tokenOf(await trigger("rd-default", { as: "admin", idempotencyKey: key }))).toBeTypeOf("string");
  });

  it("is left out, and the run still starts, when there is no signing secret", async () => {
    // `authorize` lifts the lock with no key at all, so nothing signs tokens.
    const res = await trigger("rd-default", { as: "admin", vars: vars({ RUNMILL_API_KEY: undefined }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; token?: string };
    expect(body.runId).toMatch(/^run_/);
    expect(body.token).toBeUndefined();
    const below = await trigger("rd-default", { as: "operator", vars: vars({ RUNMILL_API_KEY: undefined }) });
    expect(((await below.json()) as { token?: string }).token).toBeUndefined();
  });

  it("the task's handle in this Worker carries the dataRole the run is stamped with", () => {
    expect(rdDefault.def.dataRole).toBeUndefined();
  });
});

describe("authorize", () => {
  it("lets nobody in for null, and answers 500 without the app's error for a throw or a malformed answer", async () => {
    expect((await call("/api/tasks")).status).toBe(401);
    const threw = await call("/api/tasks", { headers: { "x-throw": "1" } });
    expect(threw.status).toBe(500);
    expect(await threw.text()).not.toContain("SECRET-app-error");
    expect((await call("/api/tasks", { headers: { "x-malformed": "1" } })).status).toBe(500);
    // Only `null` is "nobody": a missing return is refused like any other non-answer.
    expect((await call("/api/tasks", { headers: { "x-undefined": "1" } })).status).toBe(500);
  });

  it("counts beside an unknown Bearer only when it says it read a header", async () => {
    const unknown = { Authorization: "Bearer the-apps-own-token" };
    expect((await call("/api/tasks", { as: "viewer", headers: unknown })).status).toBe(200);
    expect((await call("/api/tasks", { as: "viewer", via: "cookie", headers: unknown })).status).toBe(401);
    // A Bearer that is Runmill's own is decided by Runmill alone.
    authorizeCalls = 0;
    expect((await call("/api/tasks", { as: "admin", headers: { Authorization: `Bearer rmk_${"a".repeat(36)}` } })).status).toBe(401);
    expect((await call("/api/tasks", { as: "admin", headers: { Authorization: `Bearer ${KEY}` } })).status).toBe(200);
    expect(authorizeCalls).toBe(0);
  });

  it("gets a copy of the request without its body, and the route still reads it", async () => {
    let seen: { method: string; url: string; body: string; role: string | null } | undefined;
    const copying = createRunmillHandler({
      auth: {
        authorize: async (req) => {
          seen = { method: req.method, url: req.url, body: await req.text(), role: req.headers.get("x-as") };
          return { id: "c", role: "operator", via: "header" };
        },
      },
    });
    const res = await copying(
      new Request(`${BASE}/api/tasks/rd-default/trigger`, {
        method: "POST",
        headers: { "x-as": "operator" },
        body: JSON.stringify({ payload: { marker: "copy" } }),
      }),
      vars()
    );
    expect(res!.status).toBe(200);
    expect(seen).toEqual({ method: "POST", url: `${BASE}/api/tasks/rd-default/trigger`, body: "", role: "operator" });
  });

  it("says who a request is, and how to sign in to the app", async () => {
    const me = await call("/api/auth/me", { as: "viewer", via: "cookie" });
    expect(await me.json()).toEqual({
      principal: { id: "authorize:u-viewer", name: "viewer@example.com", role: "viewer", source: "authorize", via: "cookie" },
    });
    const methods = (await (await call("/api/auth/methods")).json()) as Record<string, unknown>;
    expect(methods.methods).toContain("authorize");
    // An admin `authorize` signs in may create keys, so keys are a way in.
    expect(methods.methods).toContain("key");
    expect(methods.loginUrl).toBe("https://app/login");
    expect(methods.logoutUrl).toBe("https://app/logout");
  });

  it("ends open mode, and lifts the production lock", async () => {
    const local = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "development" };
    const open = createRunmillHandler();
    expect((await open(new Request("http://localhost:8787/admin/runmill/api/tasks"), local))!.status).toBe(200);
    expect((await call("/api/tasks", { base: "http://localhost:8787/admin/runmill", vars: local })).status).toBe(401);
    expect((await call("/api/tasks", { as: "viewer", base: "http://localhost:8787/admin/runmill", vars: local })).status).toBe(200);
    const production = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production" };
    expect((await open(new Request(`${BASE}/api/tasks`), production))!.status).toBe(403);
    expect((await call("/api/tasks", { as: "viewer", vars: production })).status).toBe(200);
  });

  it("closes the Cloudflare-login bootstrap at the first admin it signs in, and not for a lower role", async () => {
    // Production's objects, under a prefix of this test's own, since
    // Cloudflare login exists only in the production environment.
    const prefix = `${envName}-`;
    const ns = new Proxy(env.RUNMILL, {
      get(target, prop) {
        if (prop === "idFromName") return (name: string) => target.idFromName(`${prefix}${name}`);
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const kv = { get: async () => null, delete: async () => {} };
    const prod = { RUNMILL: ns, RUNMILL_ENV: "production", RUNMILL_LOGIN_KV: kv };
    const state = async () => {
      clearSessionCache();
      return ((await (await call("/api/auth/methods", { vars: prod })).json()) as { cloudflareLogin: string }).cloudflareLogin;
    };
    expect(await state()).toBe("open");
    expect((await call("/api/tasks", { as: "operator", vars: prod })).status).toBe(200);
    expect(await state()).toBe("open");
    // A cross-site request from a cookie admin is refused before it can close anything.
    const foreign = await call("/api/runs/x/cancel", {
      as: "admin",
      via: "cookie",
      method: "POST",
      body: {},
      headers: { Origin: "https://evil.example" },
      vars: prod,
    });
    expect(foreign.status).toBe(403);
    expect(await state()).toBe("open");
    expect((await call("/api/tasks", { as: "admin", vars: prod })).status).toBe(200);
    expect(await state()).toBe("closed");
    // Recorded as every closure is: who, as the principal's id and name.
    const bootstrap = await (
      ns.get(ns.idFromName(authDOName("production"))) as unknown as { authBootstrap(a: { env: string }): Promise<{ closedBy?: string; reason?: string }> }
    ).authBootstrap({ env: "production" });
    expect(bootstrap.reason).toBe("authorize");
    expect(JSON.parse(bootstrap.closedBy!)).toEqual({ id: "authorize:u-admin", name: "admin@example.com" });
  });

  it("refuses a handler's own dataRole, which would change nothing it stamps", () => {
    expect(() => createRunmillHandler({ auth: { dataRole: "admin" } as never })).toThrow(/createRunmill/);
  });
});

describe("the Effect Authorizer", () => {
  const run = async (url: string, vars: Record<string, unknown>, layer?: Layer.Layer<Authorizer>) => {
    const app = Effect.succeed(HttpServerResponse.text("app"));
    let program = mount(createRunmillHandler())(app).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(url))),
      Effect.provide(layerBindings(vars))
    );
    if (layer !== undefined) program = program.pipe(Effect.provide(layer));
    return (await Effect.runPromise(program as Effect.Effect<HttpServerResponse.HttpServerResponse>)).status;
  };
  const local = () => ({ RUNMILL: env.RUNMILL, RUNMILL_ENV: "development" });
  const url = "http://localhost:8787/admin/runmill/api/tasks";

  it("leaves open mode alone without one, and ends it with one", async () => {
    expect(await run(url, local())).toBe(200);
    expect(await run(url, local(), authorizer(() => Effect.succeed(null)))).toBe(401);
    expect(await run(url, local(), authorizer(() => Effect.succeed({ id: "e", role: "viewer" as const, via: "header" as const })))).toBe(200);
  });

  it("answers 500 for a failure, typed or not, and uses the services it was built with", async () => {
    expect(await run(url, local(), authorizer(() => Effect.fail("session store down")))).toBe(500);
    expect(await run(url, local(), authorizer(() => Effect.die(new Error("boom"))))).toBe(500);
    class Users extends Context.Service<Users, { readonly role: Role }>()("test/Users") {}
    const layer = authorizer(() =>
      Effect.map(Users, (users) => ({ id: "svc", role: users.role, via: "header" as const }))
    ).pipe(Layer.provide(Layer.succeed(Users, { role: "operator" })));
    expect(await run(url, local(), layer)).toBe(200);
  });
});

afterEach(() => {
  clearDataRoleCache();
});

// Keep the type of a route id referenced, so the table's ids stay checked.
export type { RouteId };
