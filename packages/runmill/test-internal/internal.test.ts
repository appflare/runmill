/**
 * Calls through `RunmillInternal` (design §4.4): off without
 * `auth.internal`; `props.role` capped by it, and taken from it when absent;
 * the default export ignoring anything that claims to be internal; a
 * `ctx.exports` loopback call; the typed client over a binding; and the
 * audit actor `internal:<caller>`, whose machine-rate entries fold by caller.
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEntry, RunSnapshot } from "@runmill/engine";
import { createClient, RunmillClientError } from "../src/client/index";
import { configureSdk, sdkConfig } from "../src/config";
import { createRunmill } from "../src/runmill";
import { createRunmillHandler } from "../src/handler";
import { internalPrincipal, serveInternal } from "../src/internal";
import * as tasks from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    JOBS_VIEWER: Fetcher;
    JOBS_OPERATOR: Fetcher;
    JOBS_ADMIN: Fetcher;
    JOBS_NO_ROLE: Fetcher;
    JOBS_NO_CALLER: Fetcher;
    JOBS_BAD_ROLE: Fetcher;
  }
}

const KEY = "rm_test_key";
const MOUNT = "https://internal/admin/runmill";
const saved = sdkConfig();
afterEach(() => configureSdk(saved));

/** Who the binding's call is, as `GET /api/auth/me` answers it. */
async function me(binding: Fetcher, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await binding.fetch(`${MOUNT}/api/auth/me`, init);
  return { status: res.status, body: await res.json() };
}

/** An admin's read of the public mount, with the env key. */
async function asAdmin(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://jobs.example.com/admin/runmill${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...init.headers },
  });
}

async function runOf(runId: string, until: (r: RunSnapshot) => boolean = () => true): Promise<RunSnapshot> {
  let run: RunSnapshot | undefined;
  for (let i = 0; i < 200; i++) {
    const res = await asAdmin(`/api/runs/${runId}`);
    if (res.ok) {
      run = ((await res.json()) as { run: RunSnapshot }).run;
      if (until(run)) return run;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${runId} never matched: ${JSON.stringify(run)}`);
}

async function log(query: string): Promise<AuditEntry[]> {
  const res = await asAdmin(`/api/audit${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { entries: AuditEntry[] }).entries;
}

describe("auth.internal", () => {
  it("is off without it: every call through the entrypoint answers 403 naming the setting", async () => {
    configureSdk({ auth: { ...saved.auth, internal: undefined } });
    for (const binding of [env.JOBS_ADMIN, env.JOBS_OPERATOR, env.JOBS_NO_ROLE]) {
      const res = await binding.fetch(`${MOUNT}/api/runs?since=1h`);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toMatch(/auth: \{ internal: \{ role \} \}/);
    }
    configureSdk({ auth: { ...saved.auth, internal: false } });
    expect((await me(env.JOBS_ADMIN)).status).toBe(403);
    // A key still reaches the public mount, whatever the entrypoint says.
    expect((await asAdmin("/api/auth/me")).status).toBe(200);
  });

  it("is refused when it names no role, and on a handler", () => {
    for (const internal of [{}, { role: "root" }, { role: undefined }, true, "operator"]) {
      expect(() => createRunmill({ tasks: [], auth: { internal: internal as never } })).toThrow(/auth\.internal must be/);
    }
    expect(() => createRunmillHandler({ auth: { internal: { role: "admin" } } as never })).toThrow(
      /createRunmill\(\{ auth: \{ internal/
    );
  });
});

describe("the role", () => {
  it("is props.role, capped at auth.internal.role", async () => {
    expect((await me(env.JOBS_VIEWER)).body.principal).toMatchObject({ id: "internal:billing", role: "viewer", source: "internal" });
    expect((await me(env.JOBS_OPERATOR)).body.principal).toMatchObject({ id: "internal:billing", role: "operator" });
    // Asks for admin; the target caps it at operator.
    expect((await me(env.JOBS_ADMIN)).body.principal).toMatchObject({ id: "internal:ops", role: "operator" });
    const keys = await env.JOBS_ADMIN.fetch(`${MOUNT}/api/keys`);
    expect(keys.status).toBe(403);
    expect(await keys.json()).toMatchObject({ role: "operator", need: "admin" });
    // A cap of admin lets the admin binding be one.
    configureSdk({ auth: { ...saved.auth, internal: { role: "admin" } } });
    expect((await me(env.JOBS_ADMIN)).body.principal).toMatchObject({ role: "admin" });
    expect((await env.JOBS_ADMIN.fetch(`${MOUNT}/api/keys`)).status).toBe(200);
  });

  it("is auth.internal.role when props name none", async () => {
    expect((await me(env.JOBS_NO_ROLE)).body.principal).toMatchObject({ id: "internal:search", name: "search", role: "operator" });
    configureSdk({ auth: { ...saved.auth, internal: { role: "viewer" } } });
    expect((await me(env.JOBS_NO_ROLE)).body.principal).toMatchObject({ role: "viewer" });
  });

  it("keeps a viewer binding to a viewer's routes", async () => {
    const res = await env.JOBS_VIEWER.fetch(`${MOUNT}/api/tasks/greet/trigger`, {
      method: "POST",
      body: JSON.stringify({ payload: { name: "v" } }),
    });
    expect(res.status).toBe(403);
    expect((await env.JOBS_VIEWER.fetch(`${MOUNT}/api/runs?since=1h`)).status).toBe(200);
  });

  it("refuses props with no caller, or a role that isn't one", async () => {
    const noCaller = await me(env.JOBS_NO_CALLER);
    expect(noCaller.status).toBe(403);
    expect(noCaller.body.error).toMatch(/props\.caller/);
    const badRole = await me(env.JOBS_BAD_ROLE);
    expect(badRole.status).toBe(403);
    expect(badRole.body.error).toMatch(/props\.role/);
  });

  it("refuses a caller outside letters, digits, '.', '_' and '-', or longer than 64", async () => {
    for (const caller of ["has space", "a/b", "ünï", "x".repeat(65), "", 7]) {
      const res = await serveInternal(new Request(`${MOUNT}/api/auth/me`), env, undefined, { caller });
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    expect(internalPrincipal({ caller: "billing-v2.eu_1" })).toMatchObject({ id: "internal:billing-v2.eu_1" });
  });

  it("reads only the props' own fields, and refuses an odd role with a 403", async () => {
    const inherited = Object.create({ caller: "billing", role: "admin" }) as object;
    expect((internalPrincipal(inherited) as Response).status).toBe(403);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const role of [10n, cyclic, Symbol("admin"), () => "admin", ["admin"]]) {
      const res = internalPrincipal({ caller: "billing", role });
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).status).toBe(403);
      expect(((await (res as Response).json()) as { error: string }).error).toMatch(/props\.role/);
    }
  });

  it("is not raised, or replaced, by a credential the call carries", async () => {
    // The env key is an admin on the public mount; through the entrypoint it is not read.
    const withKey = await me(env.JOBS_VIEWER, { headers: { Authorization: `Bearer ${KEY}` } });
    expect(withKey.body.principal).toMatchObject({ id: "internal:billing", role: "viewer" });
    const withJunk = await me(env.JOBS_VIEWER, { headers: { Authorization: "Bearer rmk_nonsense", Cookie: "a=b" } });
    expect(withJunk.status).toBe(200);
    expect(withJunk.body.principal).toMatchObject({ id: "internal:billing", role: "viewer" });
  });

  it("needs no production lock lifted: a deployment with only auth.internal serves its bindings", async () => {
    const vars = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production" };
    const http = await createRunmillHandler()(new Request(`${MOUNT}/api/runs?since=1h`), vars);
    expect(http!.status).toBe(403);
    expect(((await http!.json()) as { error: string }).error).toMatch(/locked in production/);
    const internal = await serveInternal(new Request(`${MOUNT}/api/auth/me`), vars, undefined, { caller: "billing" });
    expect(internal.status).toBe(200);
    expect(await internal.json()).toMatchObject({ principal: { id: "internal:billing", role: "operator" } });
  });
});

describe("the default export", () => {
  it("ignores every header, query parameter and cookie that claims to be internal", async () => {
    const claims: RequestInit[] = [
      { headers: { "X-Runmill-Internal": "1" } },
      { headers: { "X-Runmill-Caller": "billing", "X-Runmill-Role": "admin" } },
      { headers: { "CF-Worker": "billing" } },
      { headers: { Authorization: "Bearer internal:billing" } },
      { headers: { Cookie: "runmill-internal=billing; props=%7B%22role%22%3A%22admin%22%7D" } },
    ];
    for (const init of claims) {
      const res = await SELF.fetch("https://jobs.example.com/admin/runmill/api/auth/me", init);
      expect(res.status).toBe(401);
    }
    for (const query of ["?internal=1", "?caller=billing&role=admin", "?props=%7B%22caller%22%3A%22billing%22%7D"]) {
      const res = await SELF.fetch(`https://jobs.example.com/admin/runmill/api/runs${query}`);
      expect(res.status).toBe(401);
    }
  });
});

describe("the sign-in routes", () => {
  it("are not served through the entrypoint, which reads no credential from the request", async () => {
    for (const [method, path, init] of [
      ["POST", "/api/auth/login", { body: JSON.stringify({ key: KEY }) }],
      ["GET", "/auth/sign-in", { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }],
      ["POST", "/auth/sign-in/cli", { body: "{}" }],
    ] as const) {
      const res = await env.JOBS_ADMIN.fetch(`${MOUNT}${path}`, { method, ...init });
      expect(res.status, path).toBe(404);
      expect(res.headers.get("Set-Cookie"), path).toBeNull();
    }
    // The public mount still serves them: a key login there signs in.
    const login = await SELF.fetch("https://jobs.example.com/admin/runmill/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://jobs.example.com" },
      body: JSON.stringify({ key: KEY }),
    });
    expect(login.status).not.toBe(404);
  });
});

describe("a ctx.exports loopback call", () => {
  it("is internal, with the props the Worker chose, and still capped", async () => {
    const loop = async (props: unknown, path: string) =>
      SELF.fetch("https://jobs.example.com/loopback", { method: "POST", body: JSON.stringify({ props, path }) });
    const res = await loop({ caller: "self", role: "admin" }, "/api/auth/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ principal: { id: "internal:self", role: "operator", source: "internal" } });
    expect((await loop({ role: "viewer" }, "/api/auth/me")).status).toBe(403);
  });
});

describe("the typed client over a binding", () => {
  it("triggers and reads runs with no key", async () => {
    const client = createClient<typeof tasks>({ url: MOUNT, fetch: env.JOBS_OPERATOR.fetch.bind(env.JOBS_OPERATOR) });
    const { runId } = await client.trigger("greet", { name: "binding" });
    await runOf(runId, (r) => r.status === "completed");
    const run = await client.runs.get(runId);
    expect(run?.output).toBe("hello binding");
    // Who started it rides on the run.
    expect((await runOf(runId)).initiator).toEqual({
      kind: "request",
      by: { id: "internal:billing", name: "billing", source: "internal", role: "operator" },
    });
  });

  it("answers the binding's refusals as client errors", async () => {
    const viewer = createClient<typeof tasks>({ url: MOUNT, fetch: env.JOBS_VIEWER.fetch.bind(env.JOBS_VIEWER) });
    const err = await viewer.trigger("greet", { name: "no" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunmillClientError);
    expect((err as RunmillClientError).status).toBe(403);
  });
});

describe("the audit actor", () => {
  it("is internal:<caller>", async () => {
    const client = createClient<typeof tasks>({ url: MOUNT, fetch: env.JOBS_OPERATOR.fetch.bind(env.JOBS_OPERATOR) });
    const { runId } = await client.trigger("parked", { why: "cancel me" });
    await runOf(runId, (r) => r.status === "waiting");
    expect(await client.runs.cancel(runId)).toBe(true);
    const [entry] = (await log(`?target=${encodeURIComponent(`run:${runId}`)}`)).filter((e) => e.action === "run.cancel");
    expect(entry?.actor).toEqual({ id: "internal:billing", name: "billing", source: "internal", role: "operator" });
    expect((await runOf(runId)).canceledBy).toEqual({
      kind: "request",
      by: { id: "internal:billing", name: "billing", source: "internal", role: "operator" },
    });
  });

  it("folds machine-rate mints by caller, as a key's do", async () => {
    const mint = (binding: Fetcher) =>
      binding.fetch(`${MOUNT}/api/tokens`, {
        method: "POST",
        body: JSON.stringify({ scope: "tag:p6-fold", expiresIn: "2h" }),
      });
    const before = await log(`?target=${encodeURIComponent("token:tag:p6-fold")}`);
    for (let i = 0; i < 3; i++) expect((await mint(env.JOBS_OPERATOR)).status).toBe(200);
    expect((await mint(env.JOBS_NO_ROLE)).status).toBe(200);
    const after = (await log(`?target=${encodeURIComponent("token:tag:p6-fold")}`)).filter(
      (e) => !before.some((b) => b.seq === e.seq)
    );
    const counts = Object.fromEntries(after.map((e) => [e.actor.id, e.count ?? 1]));
    // Within one clock hour: one entry per caller. A run across an hour
    // boundary starts a second entry, so the counts are summed.
    const total = (id: string) => after.filter((e) => e.actor.id === id).reduce((n, e) => n + (e.count ?? 1), 0);
    expect(total("internal:billing")).toBe(3);
    expect(total("internal:search")).toBe(1);
    expect(after.filter((e) => e.actor.id === "internal:billing").length).toBeLessThanOrEqual(2);
    expect(Object.keys(counts).sort()).toEqual(["internal:billing", "internal:search"]);
  });

  it("records no IP address or ray from a call's headers, which the calling Worker set, and still folds", async () => {
    const scope = `tag:p6-ip-${crypto.randomUUID().slice(0, 8)}`;
    const target = `?target=${encodeURIComponent(`token:${scope}`)}`;
    for (let i = 0; i < 4; i++) {
      const res = await env.JOBS_OPERATOR.fetch(`${MOUNT}/api/tokens`, {
        method: "POST",
        headers: { "CF-Connecting-IP": `203.0.113.${i}`, "cf-ray": `ray-${i}` },
        body: JSON.stringify({ scope, expiresIn: "2h" }),
      });
      expect(res.status).toBe(200);
    }
    const entries = await log(target);
    expect(entries.reduce((n, e) => n + (e.count ?? 1), 0)).toBe(4);
    expect(entries.length).toBeLessThanOrEqual(2); // two only across an hour boundary
    for (const e of entries) {
      expect(e.ip).toBeUndefined();
      expect(e.ray).toBeUndefined();
    }
    // The public mount, behind Cloudflare's edge, records both.
    const res = await asAdmin("/api/tokens", {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.7", "cf-ray": "ray-edge" },
      body: JSON.stringify({ scope, expiresIn: "2h" }),
    });
    expect(res.status).toBe(200);
    const edge = (await log(target)).find((e) => e.actor.id === "env-key");
    expect(edge).toMatchObject({ ip: "198.51.100.7", ray: "ray-edge" });
  });
});
