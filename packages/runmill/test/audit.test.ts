/**
 * The audit trail through the handler (design §8): one entry per audited
 * route, walked as a table against the route table's own `audit` lists;
 * machine triggers kept off the log and on the run; `initiator`,
 * `canceledBy` and `completedBy` for each way a run starts, is canceled and
 * is completed; permissions on `GET /api/audit`; the log refusing entries
 * at its cap while the actions go on working; `audit.ip`; and the destroy
 * walk, with a deployment destroying its own environment keeping the entry
 * that records it.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { auditDOName, authDOName, newRunId, type AuditEntry, type Role, type RunId, type RunSnapshot } from "@runmill/engine";
import { matchRoute, ROUTES, type RouteId } from "../src/auth";
import { createRunmillHandler } from "../src/handler";
import { configureSdk, sdkConfig } from "../src/config";
import { clearJwksCache, setJwksFetch } from "../src/jwt";
import { cloudflareAccess } from "../src/cloudflare-access";
import { clearSessionCache, type AuthorizeResult } from "../src/sessions";
import { clearDataRoleCache } from "../src/data-roles";
import { rdOpen } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const KEY = "rm_test_key";
const ORIGIN = "https://app";
const BASE = `${ORIGIN}/admin/runmill`;

/** A person through the host app's `authorize`, by the role the test asks for. */
const testAuthorize = (req: Request): AuthorizeResult | null => {
  const role = req.headers.get("x-as");
  if (role === null) return null;
  return { id: `u-${role}`, name: `${role}@example.com`, role: role as Role, via: "header" };
};
const handler = createRunmillHandler({ auth: { authorize: testAuthorize } });

let envName = "";
beforeEach(() => {
  envName = `audit${crypto.randomUUID().slice(0, 8)}`;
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
  key?: boolean;
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, unknown>;
  handler?: ReturnType<typeof createRunmillHandler>;
}

/** The route the latest write went to, read from the route table, never typed by hand. */
let lastWrite: RouteId | undefined;

async function call(path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.as !== undefined) headers["x-as"] = opts.as;
  if (opts.key === true) headers.Authorization = `Bearer ${KEY}`;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  if (method !== "GET") lastWrite = matchRoute(method, path.split("?")[0]!)?.route.id;
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  return (await (opts.handler ?? handler)(new Request(`${BASE}${path}`, init), opts.vars ?? vars()))!;
}

const ok = async (res: Response, what: string) => {
  const text = await res.clone().text();
  expect(res.status, `${what}: ${text}`).toBeLessThan(400);
  return res;
};

/** The environment's log, newest first, read with the env key. */
async function log(query = "", v = vars()): Promise<AuditEntry[]> {
  const res = await call(`/api/audit${query}`, { key: true, vars: v });
  expect(res.status).toBe(200);
  return ((await res.json()) as { entries: AuditEntry[] }).entries;
}

async function runOf(runId: string, pred: (r: RunSnapshot) => boolean = () => true): Promise<RunSnapshot> {
  const until = Date.now() + 20_000;
  for (;;) {
    const res = await call(`/api/runs/${runId}`, { key: true });
    if (res.status === 200) {
      const { run } = (await res.json()) as { run: RunSnapshot };
      if (pred(run)) return run;
    }
    if (Date.now() > until) throw new Error(`run ${runId} never matched`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

const trigger = async (task: string, payload: unknown, opts: CallOpts = {}) => {
  const res = await ok(await call(`/api/tasks/${task}/trigger`, { ...opts, body: { payload } }), `trigger ${task}`);
  return ((await res.json()) as { runId: RunId }).runId;
};

/**
 * The namespace, with one object's method failing as an unreachable object
 * does. Every other call goes to the real stub, by name, never through a
 * proxy of the stub itself, which workerd can't serialize.
 */
function failing(base: DurableObjectNamespace, name: string, method: string): DurableObjectNamespace {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "get") {
        return (id: DurableObjectId) => {
          const real = target.get(id) as unknown as Record<string, (...args: unknown[]) => unknown>;
          if (id.toString() !== target.idFromName(name).toString()) return real;
          return new Proxy({} as Record<string, unknown>, {
            get(_t, p) {
              if (p === "then") return undefined;
              if (p === method) return async () => Promise.reject(new Error("Network connection lost."));
              return (...args: unknown[]) => real[p as string]!(...args);
            },
          });
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("one entry per audited route", () => {
  it("records each action the route table lists, as who did it, with no secret in it", async () => {
    /** Each route and action exercised, to compare with the table at the end. */
    const covered = new Set<string>();
    // The route is the one the latest write reached, so a case that calls
    // a route other than the one it means is caught.
    const expectEntry = async (action: string, target?: string) => {
      const route = lastWrite;
      const entries = await log(`?action=${encodeURIComponent(action)}`);
      const found = entries.find((e) => target === undefined || `${e.target.kind}:${e.target.id}` === target);
      expect(found, `${route} records ${action}${target === undefined ? "" : ` on ${target}`}`).toBeDefined();
      covered.add(`${route} ${action}`);
      return found!;
    };
    const operator = { as: "operator" as const };

    // Runs: a person's trigger, cancel, replay and completion.
    const parked = await trigger("rd-open", { marker: "a", token: `wp-${envName}` }, operator);
    const triggered = await expectEntry("run.trigger", `run:${parked}`);
    expect(triggered.actor).toMatchObject({ id: "authorize:u-operator", name: "operator@example.com", source: "authorize", role: "operator" });
    expect(triggered.detail).toMatchObject({ task: "rd-open" });
    await runOf(parked, (r) => r.status === "waiting");
    await ok(await call(`/api/waitpoints/wp-${envName}/complete`, { ...operator, body: { ok: true } }), "complete");
    await expectEntry("waitpoint.complete", `waitpoint:wp-${envName}`);
    const toCancel = await trigger("rd-open", { marker: "b", token: `hold-${envName}` }, operator);
    await runOf(toCancel, (r) => r.status === "waiting");
    await ok(await call(`/api/runs/${toCancel}/cancel`, { ...operator, body: {} }), "cancel");
    await expectEntry("run.cancel", `run:${toCancel}`);
    await ok(await call(`/api/runs/${parked}/replay`, { ...operator, body: {} }), "replay");
    const replayed = await expectEntry("run.replay", `run:${parked}`);
    expect(replayed.detail).toMatchObject({ payload: "stored" });

    // A token over an hour, from either route: the scope, never the token.
    const minted = await ok(await call("/api/tokens", { key: true, body: { scope: `run:${parked}`, expiresIn: "2h" } }), "mint");
    const tokenValue = ((await minted.json()) as { token: string }).token;
    // The env key is a machine: its mints name the scope's kind, never the
    // run, and fold into one entry an hour.
    const mint = await expectEntry("token.mint", "token:run:");
    expect(mint.detail).toMatchObject({ route: "tokens", expiresInMs: 7_200_000, scope: "run" });
    const viaTrigger = await ok(
      await call("/api/tasks/rd-open/trigger", { key: true, body: { payload: { marker: "c" }, publicTokenExpiresIn: "3h" } }),
      "trigger with a token"
    );
    const viaTriggerRun = ((await viaTrigger.json()) as { runId: string }).runId;
    const folded = await expectEntry("token.mint", "token:run:");
    expect(folded).toMatchObject({ seq: mint.seq, count: 2, detail: { route: "trigger" } });
    expect(JSON.stringify(folded)).not.toContain(viaTriggerRun);

    // Batches.
    const batch = (await (
      await ok(await call("/api/tasks/rd-open/batch-trigger", { ...operator, body: { payloads: [{ marker: "d" }, { marker: "e" }] } }), "batch")
    ).json()) as { batchId: string };
    const batched = await expectEntry("batch.trigger", `batch:${batch.batchId}`);
    expect(batched.detail).toMatchObject({ task: "rd-open", total: 2 });
    await ok(await call(`/api/batches/${batch.batchId}/kick`, { ...operator, body: {} }), "batch kick");
    await expectEntry("batch.kick", `batch:${batch.batchId}`);

    // Bulk actions: a selection, kicked and aborted, and a filter, confirmed.
    const selection = (await (
      await ok(await call("/api/bulk", { ...operator, body: { kind: "cancel", runIds: [viaTriggerRun] } }), "bulk")
    ).json()) as { bulkId: string };
    const created = await expectEntry("bulk.create", `bulk:${selection.bulkId}`);
    expect(created.detail).toMatchObject({ kind: "cancel", select: "runIds", runs: 1 });
    await ok(await call(`/api/bulk/${selection.bulkId}/kick`, { ...operator, body: {} }), "bulk kick");
    await expectEntry("bulk.kick", `bulk:${selection.bulkId}`);
    await ok(await call(`/api/bulk/${selection.bulkId}/abort`, { ...operator, body: {} }), "bulk abort");
    await expectEntry("bulk.abort", `bulk:${selection.bulkId}`);
    const filtered = (await (
      await ok(await call("/api/bulk", { key: true, body: { kind: "cancel", filter: { taskId: "no-such-task", since: Date.now() - 3_600_000 } } }), "bulk filter")
    ).json()) as { bulkId: string };
    // A filter action resolves before it waits for confirmation.
    for (let i = 0; i < 100; i++) {
      const res = await call(`/api/bulk/${filtered.bulkId}/confirm`, { key: true, body: {} });
      if (res.status < 400) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await expectEntry("bulk.confirm", `bulk:${filtered.bulkId}`);

    // Alerts.
    await ok(await call("/api/alerts/test", { ...operator, body: { channel: "ops" } }), "alert test");
    await expectEntry("alert.test", "alert-channel:ops");
    await ok(await call(`/api/alerts/groups/${encodeURIComponent("0:audit-group")}/ack`, { ...operator, body: {} }), "ack");
    await expectEntry("alert.ack", "alert-group:0:audit-group");
    await ok(await call(`/api/alerts/groups/${encodeURIComponent("0:audit-group")}/snooze`, { ...operator, body: { for: "1h" } }), "snooze");
    await expectEntry("alert.snooze", "alert-group:0:audit-group");

    // Apps: a manifest change, an unchanged repeat (no entry), and a removal.
    const app = `audit-app-${envName}`;
    const manifest = {
      version: 1,
      app,
      url: `https://${app}.example.com/api/runmill`,
      tasks: [{ id: `${app}-task`, kind: "task", queue: `${app}-task`, hasSchema: false }],
      queues: {},
    };
    await ok(await call("/api/apps", { key: true, method: "PUT", body: { manifest } }), "register");
    await expectEntry("app.register", `app:${app}`);
    await ok(await call("/api/apps", { key: true, method: "PUT", body: { manifest } }), "register again");
    expect((await log(`?target=${encodeURIComponent(`app:${app}`)}`)).filter((e) => e.action === "app.register")).toHaveLength(1);
    await ok(await call(`/api/apps/${app}`, { key: true, method: "DELETE" }), "remove");
    await expectEntry("app.remove", `app:${app}`);

    // Queues.
    await ok(await call("/api/queues/rd-open/pause", { ...operator, body: {} }), "pause");
    await expectEntry("queue.pause", "queue:rd-open");
    await ok(await call("/api/queues/rd-open/resume", { ...operator, body: {} }), "resume");
    await expectEntry("queue.resume", "queue:rd-open");

    // Dynamic schedules.
    const sched = `nightly-${envName}`;
    await ok(await call(`/api/schedules/sched-echo/${sched}`, { key: true, method: "PUT", body: { every: "2h", payload: { userId: "u" } } }), "schedule put");
    await expectEntry("schedule.update", `schedule:sched-echo/${sched}`);
    await ok(await call(`/api/schedules/sched-echo/${sched}/pause`, { ...operator, body: {} }), "schedule pause");
    await expectEntry("schedule.pause", `schedule:sched-echo/${sched}`);
    await ok(await call(`/api/schedules/sched-echo/${sched}/resume`, { ...operator, body: {} }), "schedule resume");
    await expectEntry("schedule.resume", `schedule:sched-echo/${sched}`);
    await ok(await call(`/api/schedules/${encodeURIComponent(`sched-echo::${sched}`)}/kick`, { ...operator, body: {} }), "schedule kick");
    await expectEntry("schedule.kick", `schedule:sched-echo::${sched}`);
    await ok(await call(`/api/schedules/sched-echo/${sched}`, { key: true, method: "DELETE" }), "schedule delete");
    await expectEntry("schedule.delete", `schedule:sched-echo/${sched}`);

    // Sign-in: a login, a logout, a revoked session; keys made, changed, revoked.
    const login = async () =>
      (await (
        await ok(await call("/api/auth/login", { key: true, body: { want: ["cli"], name: "laptop" } }), "login")
      ).json()) as { cli: { token: string; id: string } };
    const cli = await login();
    const loggedIn = await expectEntry("session.login", `session:${cli.cli.id}`);
    expect(loggedIn.actor).toMatchObject({ id: "env-key", source: "cli-session", login: "env-key", session: cli.cli.id });
    expect(loggedIn.detail).toMatchObject({ method: "env-key", outputs: "cli" });
    await ok(await call("/api/auth/logout", { headers: { Authorization: `Bearer ${cli.cli.token}` }, body: {} }), "logout");
    const out = await expectEntry("session.logout", `session:${cli.cli.id}`);
    expect(out.actor).toMatchObject({ source: "cli-session", session: cli.cli.id });
    const other = await login();
    await ok(await call(`/api/sessions/${other.cli.id}`, { key: true, method: "DELETE" }), "revoke session");
    await expectEntry("session.revoke", `session:${other.cli.id}`);

    const key = (await (
      await ok(await call("/api/keys", { key: true, body: { name: "ci", role: "operator" } }), "key create")
    ).json()) as { id: string; key: string };
    const made = await expectEntry("key.create", `key:${key.id}`);
    expect(made.detail).toMatchObject({ name: "ci", role: "operator" });
    await ok(await call(`/api/keys/${key.id}`, { key: true, method: "PATCH", body: { name: "ci-2" } }), "key update");
    await expectEntry("key.update", `key:${key.id}`);
    await ok(await call(`/api/keys/${key.id}`, { key: true, method: "DELETE" }), "key revoke");
    await expectEntry("key.revoke", `key:${key.id}`);

    // Nothing in the log is a secret: no key, CLI token or public token.
    const everything = JSON.stringify(await log("?limit=200"));
    for (const secret of [KEY, key.key, cli.cli.token, other.cli.token, tokenValue]) expect(everything).not.toContain(secret);

    // The destroy, recorded before its walk, last: it wipes this environment.
    await ok(await call(`/api/environments/${envName}/destroy`, { key: true, body: { confirm: envName } }), "destroy");
    await expectEntry("environment.destroy", `environment:${envName}`);

    // Every action the table lists for a route is exercised here, except
    // those with a test of their own below.
    const elsewhere = new Set([
      "POST /api/auth/login session.orphaned",
      "POST /api/auth/cloudflare/close auth.bootstrap-close",
      "POST /api/keys auth.bootstrap-close",
      "GET {mount}/auth/sign-in session.login",
      "GET {mount}/auth/sign-in auth.bootstrap-close",
      "POST {mount}/auth/sign-in/cli session.login",
      "POST {mount}/auth/sign-in/cli auth.bootstrap-close",
    ]);
    const listed = ROUTES.flatMap((r) =>
      "audit" in r && Array.isArray(r.audit) ? (r.audit as readonly string[]).map((a) => `${r.id} ${a}`) : []
    );
    expect(listed.filter((pair) => !covered.has(pair) && !elsewhere.has(pair))).toEqual([]);
    // A read that records something is the Access login path's, which a
    // test of its own below exercises (it needs an Access assertion).
    expect(
      ROUTES.filter((r) => !(r.methods as readonly string[]).some((m) => m !== "GET") && "audit" in r).map((r) => r.id)
    ).toEqual(["GET {mount}/auth/sign-in"]);
    // Every write declares what it records, or why it records nothing.
    const undeclared = ROUTES.filter((r) => (r.methods as readonly string[]).some((m) => m !== "GET") && !("audit" in r));
    expect(undeclared.map((r) => r.id)).toEqual([]);
  });

  it("records an app's manifest change through the identity headers, as the principal that presented them", async () => {
    const registered: string[] = [];
    const app = `hdr-app-${envName}`;
    const url = `https://${app}.example.com/api/runmill`;
    const saved = sdkConfig().appsFetch;
    configureSdk({
      appsFetch: async (input) => {
        registered.push(String(input));
        return Response.json({
          version: 1,
          app,
          url,
          tasks: [{ id: `${app}-task`, kind: "task", queue: `${app}-task`, hasSchema: false }],
          queues: {},
        });
      },
    });
    try {
      const res = await call("/api/tasks", { key: true, headers: { "x-runmill-app": app, "x-runmill-app-url": url } });
      expect(res.status).toBe(200);
    } finally {
      configureSdk({ appsFetch: saved });
    }
    expect(registered).toContain(url);
    const [entry] = (await log(`?target=${encodeURIComponent(`app:${app}`)}`)).filter((e) => e.action === "app.register");
    expect(entry).toMatchObject({ actor: { id: "env-key", source: "env-key" }, detail: { via: "headers" } });
  });
});

describe("machine triggers", () => {
  it("stay off the log, and on the run as its initiator", async () => {
    const byKey = await trigger("rd-open", { marker: "k" }, { key: true });
    const batch = (await (
      await ok(await call("/api/tasks/rd-open/batch-trigger", { key: true, body: { payloads: [{ marker: "m" }] } }), "batch")
    ).json()) as { batchId: string };
    const parked = await trigger("rd-open", { marker: "w", token: `mk-${envName}` }, { key: true });
    await runOf(parked, (r) => r.status === "waiting");
    await ok(await call(`/api/waitpoints/mk-${envName}/complete`, { key: true, body: { ok: true } }), "complete");
    const entries = await log();
    expect(entries.filter((e) => ["run.trigger", "batch.trigger", "waitpoint.complete"].includes(e.action))).toEqual([]);

    const envKey = { id: "env-key", source: "env-key", role: "admin" };
    expect((await runOf(byKey)).initiator).toEqual({ kind: "request", by: envKey });
    const done = await runOf(parked, (r) => r.status === "completed");
    expect(done.steps.find((s) => s.tokenId === `mk-${envName}`)?.completedBy).toEqual(envKey);
    let memberId: string | undefined;
    for (let i = 0; i < 200 && memberId === undefined; i++) {
      const listed = (await (await call(`/api/runs?batch=${batch.batchId}&since=1h`, { key: true })).json()) as {
        runs: Array<{ runId: string }>;
      };
      memberId = listed.runs[0]?.runId;
      if (memberId === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    const member = await runOf(memberId!);
    expect(member.initiator).toEqual({ kind: "batch", batchId: batch.batchId, by: envKey });
  });
});

describe("a run's initiator", () => {
  it("names how each run started: a person, a token, a replay, a bulk action, code and a schedule", async () => {
    const person = await trigger("rd-open", { marker: "p" }, { as: "operator" });
    expect((await runOf(person)).initiator).toMatchObject({ kind: "request", by: { id: "authorize:u-operator", source: "authorize" } });

    // A trigger token's grant: its scope, not a person.
    const token = (await (await call("/api/tokens", { key: true, body: { scope: "trigger:rd-open" } })).json()) as { token: string };
    const byGrant = await trigger("rd-open", { marker: "g" }, { headers: { Authorization: `Bearer ${token.token}` } });
    expect((await runOf(byGrant)).initiator).toEqual({ kind: "request", by: { id: "grant", source: "grant", scope: "trigger:rd-open" } });

    const replay = (await (await call(`/api/runs/${person}/replay`, { as: "operator", body: {} })).json()) as { runId: string };
    expect((await runOf(replay.runId)).initiator).toMatchObject({ kind: "replay", runId: person, by: { id: "authorize:u-operator" } });

    const bulk = (await (await call("/api/bulk", { key: true, body: { kind: "replay", runIds: [person] } })).json()) as { bulkId: string };
    const until = Date.now() + 20_000;
    let created: string | undefined;
    while (created === undefined && Date.now() < until) {
      const detail = (await (await call(`/api/bulk/${bulk.bulkId}`, { key: true })).json()) as { members: Array<{ createdRunId?: string }> };
      created = detail.members[0]?.createdRunId;
      if (created === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    expect((await runOf(created!)).initiator).toEqual({ kind: "bulk", bulkId: bulk.bulkId, runId: person });

    // Code inside the Worker: no request to attribute it to.
    const fromCode = await rdOpen.trigger({ marker: "code" }, { env: vars() });
    expect((await runOf(fromCode.runId)).initiator).toEqual({ kind: "code" });
  });

  it("is kept in a redacted view: who started a run is the audit trail's, not run data", async () => {
    const secret = await trigger("rd-secret", { marker: "s" }, { as: "operator" });
    const res = await call(`/api/runs/${secret}`, { as: "viewer" });
    const { run } = (await res.json()) as { run: RunSnapshot & { redacted?: string[] } };
    expect(run.redacted).toBeDefined();
    expect(run.initiator).toMatchObject({ kind: "request", by: { id: "authorize:u-operator" } });
  });
});

describe("a run's canceledBy", () => {
  it("names the person or bulk action that canceled it", async () => {
    const a = await trigger("rd-open", { marker: "x", token: `c1-${envName}` }, { key: true });
    await runOf(a, (r) => r.status === "waiting");
    await ok(await call(`/api/runs/${a}/cancel`, { as: "operator", body: {} }), "cancel");
    expect((await runOf(a, (r) => r.status === "canceled")).canceledBy).toMatchObject({
      kind: "request",
      by: { id: "authorize:u-operator", source: "authorize" },
    });
    const b = await trigger("rd-open", { marker: "y", token: `c2-${envName}` }, { key: true });
    await runOf(b, (r) => r.status === "waiting");
    const bulk = (await (await call("/api/bulk", { key: true, body: { kind: "cancel", runIds: [b] } })).json()) as { bulkId: string };
    expect((await runOf(b, (r) => r.status === "canceled")).canceledBy).toEqual({ kind: "bulk", bulkId: bulk.bulkId });
  });
});

describe("public token mints", () => {
  it("records none for a trigger token's follow tokens, however long the grant lasts", async () => {
    const minted = (await (
      await call("/api/tokens", { key: true, body: { scope: "trigger:rd-open", expiresIn: "2h" } })
    ).json()) as { token: string };
    const before = (await log("?action=token.mint")).map((e) => [e.seq, e.count ?? 1]);
    for (const marker of ["t1", "t2", "t3"]) {
      const res = await call("/api/tasks/rd-open/trigger", {
        headers: { Authorization: `Bearer ${minted.token}` },
        body: { payload: { marker } },
      });
      const body = (await res.json()) as { token?: string };
      expect(typeof body.token).toBe("string");
    }
    // The env key's one mint of the trigger token, and nothing from the grant.
    expect((await log("?action=token.mint")).map((e) => [e.seq, e.count ?? 1])).toEqual(before);
    expect((await log()).filter((e) => e.actor.source === "grant")).toEqual([]);
  });

  it("folds a key's mints of one scope kind within an hour into one entry, per key", async () => {
    const key = (await (await call("/api/keys", { key: true, body: { name: "backend", role: "operator" } })).json()) as { key: string };
    const run = await trigger("rd-open", { marker: "m" }, { key: true });
    for (let i = 0; i < 100; i++) {
      await ok(await call("/api/tokens", { key: true, body: { scope: `run:${run}`, expiresIn: "2h" } }), `mint ${i}`);
    }
    for (let i = 0; i < 3; i++) {
      await ok(
        await call("/api/tokens", { headers: { Authorization: `Bearer ${key.key}` }, body: { scope: `run:${run}`, expiresIn: "2h" } }),
        `key mint ${i}`
      );
    }
    const mints = await log("?action=token.mint");
    expect(mints.map((e) => [e.actor.id, e.target.id, e.count])).toEqual([
      [expect.stringMatching(/^key:k_/), "run:", 3],
      ["env-key", "run:", 100],
    ]);
    expect(mints[1]!.last).toBeGreaterThanOrEqual(mints[1]!.at);
    // A person's mint (a CLI session) is an entry of its own, naming the scope.
    const cli = (await (await call("/api/auth/login", { key: true, body: { want: ["cli"] } })).json()) as { cli: { token: string } };
    await ok(await call("/api/tokens", { headers: { Authorization: `Bearer ${cli.cli.token}` }, body: { scope: `run:${run}` } }), "cli mint");
    await ok(await call("/api/tokens", { headers: { Authorization: `Bearer ${cli.cli.token}` }, body: { scope: `run:${run}` } }), "cli mint");
    const own = (await log("?action=token.mint")).filter((e) => e.actor.source === "cli-session");
    expect(own.map((e) => [e.target.id, e.count])).toEqual([
      [`run:${run}`, undefined],
      [`run:${run}`, undefined],
    ]);
  });

  it("folds a key's replays of one run within an hour, and keeps a person's apart", async () => {
    const run = await trigger("rd-open", { marker: "r" }, { key: true });
    await runOf(run, (r) => r.status === "completed");
    for (let i = 0; i < 3; i++) await ok(await call(`/api/runs/${run}/replay`, { key: true, body: {} }), "key replay");
    for (let i = 0; i < 2; i++) await ok(await call(`/api/runs/${run}/replay`, { as: "operator", body: {} }), "person replay");
    const replays = await log(`?target=run:${run}&action=run.replay`);
    expect(replays.map((e) => [e.actor.id, e.count])).toEqual([
      ["authorize:u-operator", undefined],
      ["authorize:u-operator", undefined],
      ["env-key", 3],
    ]);
  });

  it("never folds a key's actions into a session that began with the key", async () => {
    const run = await trigger("rd-open", { marker: "s" }, { key: true });
    await runOf(run, (r) => r.status === "completed");
    // A CLI session that began with the env key carries the env key's id.
    const cli = (await (await call("/api/auth/login", { key: true, body: { want: ["cli"] } })).json()) as { cli: { token: string } };
    const asCli = { headers: { Authorization: `Bearer ${cli.cli.token}` } };
    await ok(await call(`/api/runs/${run}/replay`, { ...asCli, body: {} }), "cli replay");
    for (let i = 0; i < 2; i++) await ok(await call(`/api/runs/${run}/replay`, { key: true, body: {} }), "key replay");
    const replays = await log(`?target=run:${run}&action=run.replay`);
    expect(replays.map((e) => [e.actor.id, e.actor.source, e.count])).toEqual([
      ["env-key", "env-key", 2],
      ["env-key", "cli-session", undefined],
    ]);
    // Mints too, of a trigger and a runner scope.
    for (const scope of ["trigger:rd-open", "runner:billing"]) {
      await ok(await call("/api/tokens", { ...asCli, body: { scope, expiresIn: "2h" } }), `cli mint ${scope}`);
      for (let i = 0; i < 2; i++) await ok(await call("/api/tokens", { key: true, body: { scope, expiresIn: "2h" } }), `key mint ${scope}`);
      const mints = await log(`?target=${encodeURIComponent(`token:${scope}`)}`);
      expect(mints.map((e) => [e.actor.source, e.count]), scope).toEqual([
        ["env-key", 2],
        ["cli-session", undefined],
      ]);
    }
  });

  it("folds a key's tag mints by the tag, which names no single run", async () => {
    for (const tag of ["user:1", "user:1", "user:2"]) {
      await ok(await call("/api/tokens", { key: true, body: { scope: `tag:${tag}`, expiresIn: "2h" } }), `mint ${tag}`);
    }
    await ok(await call("/api/tokens", { key: true, body: { scope: "waitpoint:approve-1", expiresIn: "2h" } }), "mint wp");
    await ok(await call("/api/tokens", { key: true, body: { scope: "waitpoint:approve-2", expiresIn: "2h" } }), "mint wp");
    const mints = await log("?action=token.mint");
    expect(mints.map((e) => [e.target.id, e.count])).toEqual([
      ["waitpoint:", 2],
      ["tag:user:2", undefined],
      ["tag:user:1", 2],
    ]);
  });
});

describe("a run read with its public token", () => {
  it("names each actor by source only, on the read and on the live tail, while a principal sees them whole", async () => {
    const run = await trigger("rd-open", { marker: "f1", token: `f1-${envName}` }, { as: "operator" });
    await runOf(run, (r) => r.status === "waiting");
    const token = (await (await call("/api/tokens", { key: true, body: { scope: `run:${run}` } })).json()) as { token: string };
    await ok(await call(`/api/waitpoints/f1-${envName}/complete`, { as: "admin", body: { ok: true } }), "complete");
    await runOf(run, (r) => r.status === "completed");

    const asToken = (await (await call(`/api/runs/${run}`, { headers: { Authorization: `Bearer ${token.token}` } })).json()) as {
      run: RunSnapshot;
    };
    expect(asToken.run.initiator).toEqual({ kind: "request", by: { source: "authorize" } });
    expect(asToken.run.steps.find((s) => s.tokenId === `f1-${envName}`)?.completedBy).toEqual({ source: "authorize" });
    expect(JSON.stringify(asToken.run)).not.toContain("@example.com");
    // The run's data is still whole for the token, as it grants.
    expect(asToken.run.output).toBeDefined();

    const asPrincipal = await runOf(run);
    expect(asPrincipal.initiator).toMatchObject({ by: { id: "authorize:u-operator", name: "operator@example.com" } });

    // The live tail's snapshot frame, the only frame that carries the run.
    const res = await (handler as (req: Request, env: unknown) => Promise<Response | undefined>)(
      new Request(`${BASE}/api/runs/${run}/stream?token=${encodeURIComponent(token.token)}`, { headers: { Upgrade: "websocket" } }),
      vars()
    );
    const ws = res!.webSocket!;
    const first = new Promise<string>((resolve) => ws.addEventListener("message", (e) => resolve(String(e.data)), { once: true }));
    ws.accept();
    const frame = JSON.parse(await first) as { type: string; run: RunSnapshot };
    ws.close();
    expect(frame.type).toBe("snapshot");
    expect(frame.run.initiator).toEqual({ kind: "request", by: { source: "authorize" } });
    expect(JSON.stringify(frame.run)).not.toContain("@example.com");
  });
});

describe("GET /api/audit", () => {
  it("is an operator's, a viewer's for one run, and refuses a grant", async () => {
    const run = await trigger("rd-open", { marker: "v" }, { as: "operator" });
    expect((await call("/api/audit", { as: "viewer" })).status).toBe(403);
    expect(await (await call("/api/audit", { as: "viewer" })).json()).toMatchObject({ error: "forbidden", role: "viewer", need: "operator" });
    expect((await call("/api/audit?target=run:not-a-run", { as: "viewer" })).status).toBe(403);
    // A run that doesn't exist is one a viewer can't open.
    expect((await call(`/api/audit?target=run:${newRunId()}`, { as: "viewer" })).status).toBe(404);
    const viewer = await call(`/api/audit?target=run:${run}`, { as: "viewer" });
    expect(viewer.status).toBe(200);
    expect(((await viewer.json()) as { entries: AuditEntry[] }).entries.map((e) => e.action)).toEqual(["run.trigger"]);
    expect((await call("/api/audit", { as: "operator" })).status).toBe(200);
    const token = (await (await call("/api/tokens", { key: true, body: { scope: `run:${run}` } })).json()) as { token: string };
    expect((await call(`/api/audit?target=run:${run}`, { headers: { Authorization: `Bearer ${token.token}` } })).status).toBe(401);
    expect((await call("/api/audit")).status).toBe(401);
  });

  it("filters by actor, action and time, and pages by seq", async () => {
    for (const marker of ["1", "2", "3"]) await trigger("rd-open", { marker }, { as: "operator" });
    await trigger("rd-open", { marker: "4" }, { as: "admin" });
    expect((await log("?actor=authorize:u-operator")).map((e) => e.actor.id)).toEqual(Array(3).fill("authorize:u-operator"));
    expect(await log("?action=run.")).toHaveLength(4);
    expect(await log("?since=1h")).toHaveLength(4);
    expect(await log(`?until=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`)).toHaveLength(0);
    const page = (await (await call("/api/audit?limit=3", { key: true })).json()) as { entries: AuditEntry[]; next?: number };
    expect(page.entries).toHaveLength(3);
    const rest = await log(`?limit=3&before=${page.next}`);
    expect(rest.map((e) => e.seq)).toEqual([page.entries[2]!.seq - 1]);
    expect((await call("/api/audit?limit=0", { key: true })).status).toBe(400);
    expect((await call("/api/audit?before=x", { key: true })).status).toBe(400);
  });
});

describe("audit.ip", () => {
  it("records the caller's address only when it is on, and shows it to admins only", async () => {
    const headers = { "CF-Connecting-IP": "203.0.113.7", "cf-ray": "8f00000000000000-LHR" };
    await trigger("rd-open", { marker: "off" }, { as: "operator", headers });
    const [off] = await log();
    expect(off!.ip).toBeUndefined();
    expect(off!.ray).toBe("8f00000000000000-LHR");

    const withIp = createRunmillHandler({ auth: { authorize: testAuthorize, audit: { ip: true } } });
    await trigger("rd-open", { marker: "on" }, { as: "operator", headers, handler: withIp });
    const [on] = await log();
    expect(on!.ip).toBe("203.0.113.7");
    const asOperator = (await (await call("/api/audit", { as: "operator", handler: withIp })).json()) as { entries: AuditEntry[] };
    expect(asOperator.entries[0]!.ip).toBeUndefined();
  });
});

describe("a full log", () => {
  it("refuses entries without evicting any, writes them to the Worker's log, and leaves the actions working", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const capped = createRunmillHandler({ auth: { authorize: testAuthorize, audit: { maxEntries: 2 } } });
      const ids: string[] = [];
      for (const marker of ["1", "2", "3", "4"]) ids.push(await trigger("rd-open", { marker }, { as: "operator", handler: capped }));
      // The two that fit stay; the rest went to the Worker's log in full.
      expect((await log()).map((e) => e.target.id)).toEqual([ids[1], ids[0]]);
      const kept = errors.mock.calls.filter((c) => String(c[0]).includes("audit log full"));
      expect(kept.map((c) => JSON.parse(String(c[1])).target.id)).toEqual([ids[2], ids[3]]);
      // The runs started all the same.
      for (const id of ids) expect((await runOf(id)).initiator).toMatchObject({ kind: "request" });
    } finally {
      errors.mockRestore();
    }
  });

  it("goes to the Worker's log when the log can't be reached, and the action still succeeds", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = failing(env.RUNMILL, auditDOName(envName), "auditAppend");
    try {
      const runId = await trigger("rd-open", { marker: "down" }, { as: "operator", vars: vars({ RUNMILL: broken }) });
      expect(runId).toMatch(/^run_/);
      expect(errors.mock.calls.some((c) => String(c[0]).includes("audit entry not written") && String(c[1]).includes(runId))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it("writes nothing with audit: false, and still records the run's initiator", async () => {
    const off = createRunmillHandler({ auth: { authorize: testAuthorize, audit: false } });
    const runId = await trigger("rd-open", { marker: "nolog" }, { as: "operator", handler: off });
    expect(await log()).toEqual([]);
    expect((await runOf(runId)).initiator).toMatchObject({ kind: "request" });
  });
});

describe("the destroy walk", () => {
  async function destroyed(name: string, v: Record<string, unknown>) {
    const until = Date.now() + 60_000;
    for (;;) {
      const res = await call(`/api/environments/${name}/destroy`, { key: true, vars: v });
      if (res.status === 200) {
        const { destroy } = (await res.json()) as { destroy: { status: string } };
        if (destroy.status === "completed") return;
      }
      if (Date.now() > until) throw new Error("the destroy never finished");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it("keeps the log, and the entry recording it, when a deployment destroys its own environment", { timeout: 120_000 }, async () => {
    await trigger("rd-open", { marker: "before" }, { as: "operator" });
    await ok(await call(`/api/environments/${envName}/destroy`, { key: true, body: { confirm: envName } }), "destroy");
    await destroyed(envName, vars());
    const actions = (await log()).map((e) => e.action);
    expect(actions).toEqual(["environment.destroy", "run.trigger"]);
    expect((await log())[0]!.detail).toMatchObject({ own: true });
  });

  it("wipes another environment's log, and records the destroy in production's own", { timeout: 120_000 }, async () => {
    const branch = envName;
    await trigger("rd-open", { marker: "branch" }, { as: "operator" });
    expect(await log()).toHaveLength(1);
    // Production may destroy another environment; its own log keeps the entry.
    const prodName = `production`;
    const prefix = `${envName}-`;
    const ns = new Proxy(env.RUNMILL, {
      get(target, prop) {
        if (prop === "idFromName") {
          return (name: string) => target.idFromName(name.startsWith(`${prodName}:`) ? `${prefix}${name}` : name);
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const prod = vars({ RUNMILL: ns, RUNMILL_ENV: prodName });
    await ok(await call(`/api/environments/${branch}/destroy`, { key: true, vars: prod, body: { confirm: branch } }), "destroy");
    await destroyed(branch, prod);
    expect(await log()).toEqual([]);
    const prodLog = await log("", prod);
    expect(prodLog.map((e) => [e.action, e.target.id])).toEqual([["environment.destroy", branch]]);
    // The hub itself is gone, not merely emptied.
    const raw = env.RUNMILL.get(env.RUNMILL.idFromName(auditDOName(branch))) as unknown as {
      auditList(args: { env: string; query: object }): Promise<{ entries: unknown[] }>;
    };
    expect((await raw.auditList({ env: branch, query: {} })).entries).toEqual([]);
  });
});

// Cloudflare Access, a refused exchange, and the bootstrap closures.

const TEAM = "acme";
const ACCESS_ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const ACCESS_CERTS = `${ACCESS_ISSUER}/cdn-cgi/access/certs`;
const ACCESS_AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";

describe("logins and closures from Access, Cloudflare and keys", () => {
  let accessKey: { privateKey: CryptoKey; jwk: JWK };
  let restoreFetch: () => void;
  let prefix = "";
  beforeEach(async () => {
    if (accessKey === undefined) {
      const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
      accessKey = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "access-1", use: "sig" } };
    }
    restoreFetch = setJwksFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url === ACCESS_CERTS ? Response.json({ keys: [accessKey.jwk] }) : new Response("not found", { status: 404 });
    });
    clearJwksCache();
    prefix = `${envName}-`;
  });
  afterEach(() => restoreFetch());

  const assertion = (email: string) =>
    new SignJWT({ iss: ACCESS_ISSUER, aud: [ACCESS_AUD], sub: `sub-${email}`, email, type: "app" } as JWTPayload)
      .setProtectedHeader({ alg: "RS256", kid: "access-1" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(accessKey.privateKey);

  /** Who has which role, as the Access configuration's role() reads it: emails, or `*@domain`. */
  let lists: Record<string, string[]> = {};
  const roleOf = (email: string): Role | null => {
    for (const role of ["admin", "operator", "viewer"] as const) {
      if ((lists[role] ?? []).some((e) => e === email || (e.startsWith("*@") && email.endsWith(e.slice(1))))) return role;
    }
    return null;
  };
  /** A production environment of this test's own, with the login namespace, and these roles. */
  const prod = (roles: Record<string, string[]> = { admin: ["owner@example.com"], viewer: ["*@example.com"] }) => {
    lists = roles;
    const ns = new Proxy(env.RUNMILL, {
      get(target, prop) {
        if (prop === "idFromName") return (name: string) => target.idFromName(`${prefix}${name}`);
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const kv = { get: async () => null, delete: async () => {} };
    return vars({
      RUNMILL: ns,
      RUNMILL_ENV: "production",
      RUNMILL_LOGIN_KV: kv,
    });
  };
  const plain = createRunmillHandler({
    auth: { jwt: cloudflareAccess({ teamDomain: TEAM, aud: ACCESS_AUD, role: (claims) => roleOf(claims.email ?? "") }) },
  });
  const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "cross-site" };

  it("records an Access login on both paths, and the bootstrap closure the first admin made", async () => {
    const v = prod();
    const viewer = await call("/auth/sign-in", {
      handler: plain,
      vars: v,
      headers: { ...navigate, "Cf-Access-Jwt-Assertion": await assertion("ada@example.com") },
    });
    expect(viewer.status).toBe(302);
    const admin = await call("/auth/sign-in/cli", {
      handler: plain,
      vars: v,
      method: "POST",
      body: {},
      headers: { "Cf-Access-Jwt-Assertion": await assertion("owner@example.com") },
    });
    expect(admin.status).toBe(200);
    const entries = await log("", v);
    expect(entries.map((e) => [e.action, e.actor.name, e.detail?.method ?? e.detail?.reason])).toEqual([
      ["auth.bootstrap-close", "owner@example.com", "jwt"],
      ["session.login", "owner@example.com", "jwt"],
      ["session.login", "ada@example.com", "jwt"],
    ]);
    expect(entries[1]!.actor).toMatchObject({ source: "cli-session", login: "jwt" });
    expect(entries[2]!.actor).toMatchObject({ source: "session", login: "jwt", role: "viewer" });
  });

  it("records the closure by hand, and by the first admin key", async () => {
    const byHand = prod();
    await ok(await call("/api/auth/cloudflare/close", { handler: plain, key: true, vars: byHand, body: {} }), "close");
    expect((await log("", byHand)).map((e) => [e.action, e.detail?.reason])).toEqual([["auth.bootstrap-close", "closed"]]);
    // Closing it again closes nothing, and records nothing.
    await ok(await call("/api/auth/cloudflare/close", { handler: plain, key: true, vars: byHand, body: {} }), "close again");
    expect(await log("", byHand)).toHaveLength(1);

    prefix = `${envName}-key-`;
    const byKey = prod();
    await ok(await call("/api/keys", { handler: plain, key: true, vars: byKey, body: { name: "owner", role: "admin" } }), "admin key");
    expect((await log("", byKey)).map((e) => [e.action, e.detail?.reason])).toEqual([
      ["auth.bootstrap-close", "admin-key"],
      ["key.create", undefined],
    ]);
  });

  it("records the session a refused Access link exchange could not end", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Signed in through Access, then a link minted from that session.
    const v = prod({ admin: ["owner@example.com"], operator: ["ada@example.com"] });
    const signIn = await call("/auth/sign-in/cli", {
      handler: plain,
      vars: v,
      method: "POST",
      body: {},
      headers: { "Cf-Access-Jwt-Assertion": await assertion("ada@example.com") },
    });
    const cli = ((await signIn.json()) as { cli: { token: string } }).cli.token;
    const minted = await call("/api/auth/login", { handler: plain, vars: v, headers: { Authorization: `Bearer ${cli}` }, body: { want: ["link"] } });
    const link = ((await minted.json()) as { link: string }).link.split("#")[1]!;
    // Ada loses her role; the hub then fails the revoke of the refused session.
    const gone = prod({ admin: ["owner@example.com"] });
    const flaky = failing(gone.RUNMILL as DurableObjectNamespace, authDOName("production"), "authRevoke");
    try {
      const res = await call("/api/auth/login", {
        handler: plain,
        vars: { ...gone, RUNMILL: flaky },
        headers: { Origin: ORIGIN },
        body: { link },
      });
      expect(res.status).toBe(401);
    } finally {
      errors.mockRestore();
    }
    const [orphan] = (await log("", gone)).filter((e) => e.action === "session.orphaned");
    expect(orphan).toMatchObject({ actor: { name: "ada@example.com" }, detail: { reason: "role-gone" }, target: { kind: "session" } });
    expect(JSON.stringify(orphan)).not.toContain(link);
  });
});
