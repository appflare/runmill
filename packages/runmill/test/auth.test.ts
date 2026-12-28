/**
 * `authenticate()` and the route table: the order credentials are read in,
 * the `Authorization` values that are refused, the strict shape of a public
 * token, that every route declares what it needs, and that a forwarded
 * WebSocket upgrade carries only what the handler sets.
 */
/// <reference types="vite/client" />
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newRunId } from "@runmill/engine";
import {
  authenticate,
  authorizeRoute,
  matchRoute,
  mountPublicUrl,
  normalizeMountUrl,
  readAuthorization,
  ROUTES,
  type Authentication,
  type RouteId,
} from "../src/auth";
import { createRunmillHandler, forwardedUpgrade } from "../src/handler";
import { isPublicTokenShaped, mintPublicToken, publicToken, verifyPublicToken } from "../src/public-tokens";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const handlerSource = Object.values(
  import.meta.glob("../src/handler.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>
)[0]!;

const KEY = "rm_test_key";
const BASE = "https://app/admin/runmill";
const handler = createRunmillHandler();
const keyed = () => ({ RUNMILL: env.RUNMILL, RUNMILL_ENV: "sdktest", RUNMILL_API_KEY: KEY });

/** Call the handler with headers given as pairs, so a header can repeat. */
async function call(path: string, headers: Array<[string, string]> = [], vars: Record<string, unknown> = keyed()) {
  const h = new Headers();
  for (const [name, value] of headers) h.append(name, value);
  const res = await handler(new Request(`${BASE}${path}`, { headers: h }), vars);
  return res!;
}

const runToken = (runId: string) => publicToken({ run: runId }, { env: keyed() });

/** Re-sign a token's body under another header, with the same secret. */
async function resign(header: object, body: object, secret = KEY): Promise<string> {
  const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const signed = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(body))}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed)));
  return `${signed}.${b64(String.fromCharCode(...sig))}`;
}

describe("the order credentials are read in", () => {
  it("takes the env key as a bearer, and never from ?token=", async () => {
    expect((await call("/api/tasks", [["Authorization", `Bearer ${KEY}`]])).status).toBe(200);
    expect((await call(`/api/tasks?token=${KEY}`)).status).toBe(401);
  });

  it("takes a public token as a bearer or as ?token=, for its own resource only", async () => {
    const runId = newRunId();
    const token = await runToken(runId);
    // Past authentication, an unknown run is a 404.
    expect((await call(`/api/runs/${runId}`, [["Authorization", `Bearer ${token}`]])).status).toBe(404);
    expect((await call(`/api/runs/${runId}?token=${token}`)).status).toBe(404);
    expect((await call(`/api/runs/${newRunId()}?token=${token}`)).status).toBe(401);
    expect((await call(`/api/tasks?token=${token}`)).status).toBe(401);
  });

  it("lets a bearer no method accepts decide the request, whatever ?token= holds", async () => {
    const runId = newRunId();
    const token = await runToken(runId);
    const res = await call(`/api/runs/${runId}?token=${token}`, [["Authorization", "Bearer not-the-key"]]);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    // A bearer the handler accepts wins over a bad ?token=.
    expect((await call("/api/tasks?token=garbage", [["Authorization", `Bearer ${KEY}`]])).status).toBe(200);
  });

  it("refuses an invalid ?token= rather than treating it as absent", async () => {
    const runId = newRunId();
    const expired = await mintPublicToken({ run: runId }, { secret: KEY, env: "sdktest", expiresAt: 1 });
    const otherEnv = await mintPublicToken({ run: runId }, { secret: KEY, env: "staging" });
    const otherSecret = await mintPublicToken({ run: runId }, { secret: "another", env: "sdktest" });
    for (const token of [expired, otherEnv, otherSecret, "garbage", ""]) {
      expect((await call(`/api/runs/${runId}?token=${token}`)).status, token).toBe(401);
    }
  });

  it("leaves another scheme to proxies: Basic stops neither a token nor open mode", async () => {
    const runId = newRunId();
    const token = await runToken(runId);
    const basic: Array<[string, string]> = [["Authorization", "Basic dXNlcjpwYXNz"]];
    expect((await call(`/api/runs/${runId}?token=${token}`, basic)).status).toBe(404);
    // Basic alone is no credential.
    expect((await call("/api/tasks", basic)).status).toBe(401);
    const open = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "development" };
    const res = await handler(
      new Request("http://localhost:8787/admin/runmill/api/tasks", { headers: { Authorization: "Basic dXNlcjpwYXNz" } }),
      open
    );
    expect(res?.status).toBe(200);
  });

  it("checks nothing a request presents in open mode", async () => {
    const open = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "development" };
    for (const value of ["Bearer wrong", "", "bare-token", "Bearer a, Bearer b"]) {
      const res = await handler(
        new Request("http://localhost:8787/admin/runmill/api/tasks", { headers: { Authorization: value } }),
        open
      );
      expect(res?.status, value).toBe(200);
    }
  });

  it("yields one principal or one grant", async () => {
    const input = (headers: HeadersInit, query = "", open = false) => ({
      req: new Request(`${BASE}/api/tasks${query}`, { headers }),
      url: new URL(`${BASE}/api/tasks${query}`),
      envName: "sdktest",
      open,
      apiKey: KEY,
      signingSecret: KEY,
    });
    expect(await authenticate(input({}, "", true))).toEqual({
      principal: { id: "open", name: "open mode", role: "admin", source: "open", apps: "*" },
    });
    expect(await authenticate(input({ Authorization: `Bearer ${KEY}` }))).toEqual({
      principal: { id: "env-key", role: "admin", source: "env-key", apps: "*" },
    });
    const token = await mintPublicToken({ tag: "t" }, { secret: KEY, env: "sdktest" });
    const fromQuery = await authenticate(input({}, `?token=${token}`));
    expect(fromQuery).toMatchObject({ grant: { scope: "tag:t", env: "sdktest" } });
    expect(await authenticate(input({}))).toEqual({});
    expect(await authenticate(input({ Authorization: "Bearer nope" }))).toEqual({ refused: true });
  });
});

describe("Authorization values", () => {
  it("refuses an empty value, two headers, and a bare token with no scheme", async () => {
    const runId = newRunId();
    const token = await runToken(runId);
    const cases: Array<Array<[string, string]>> = [
      [["Authorization", ""]],
      [["Authorization", "   "]],
      [["Authorization", "Bearer"]],
      [["Authorization", `Bearer ${KEY}`], ["Authorization", `Bearer ${KEY}`]],
      [["Authorization", "Basic dXNlcjpwYXNz"], ["Authorization", `Bearer ${KEY}`]],
      [["Authorization", `Bearer ${KEY} extra`]],
      [["Authorization", KEY]],
      [["Authorization", token]],
    ];
    for (const headers of cases) {
      // Each is refused even beside a valid ?token= for the run.
      const res = await call(`/api/runs/${runId}?token=${token}`, headers);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect((await call("/api/tasks", headers)).status, JSON.stringify(headers)).toBe(401);
    }
  });

  it("matches the Bearer scheme in any case", async () => {
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      expect((await call("/api/tasks", [["Authorization", `${scheme} ${KEY}`]])).status, scheme).toBe(200);
    }
  });

  it("reads one bearer credential, nothing for another scheme, and malformed otherwise", () => {
    expect(readAuthorization(null)).toBeUndefined();
    expect(readAuthorization("Bearer abc.def-_~+/=")).toEqual({ bearer: "abc.def-_~+/=", oneToken: true });
    expect(readAuthorization("bearer   abc")).toEqual({ bearer: "abc", oneToken: true });
    // More than one token after Bearer: read, but only the env key may match it whole.
    expect(readAuthorization("Bearer a,b")).toEqual({ bearer: "a,b", oneToken: false });
    expect(readAuthorization("Bearer a, Bearer b")).toEqual({ bearer: "a, Bearer b", oneToken: false });
    expect(readAuthorization("Basic dXNlcjpwYXNz")).toBeUndefined();
    expect(readAuthorization('Digest username="a", realm="b", nonce="c"')).toBeUndefined();
    expect(readAuthorization("Basic a, Basic b")).toBeUndefined();
    for (const value of ["", " ", "Bearer", "Basic a, Bearer b", "token", "a b"]) {
      if (value === "a b") {
        // A scheme the handler doesn't know, with a credential: not its business.
        expect(readAuthorization(value)).toBeUndefined();
        continue;
      }
      expect(readAuthorization(value), value).toBe("malformed");
    }
  });
});

describe("an env key with a space, a comma or a tab", () => {
  it("is accepted as the whole Bearer value, as before", async () => {
    for (const key of ["pass phrase key", "a,b", "x\ty"]) {
      const vars = { ...keyed(), RUNMILL_API_KEY: key };
      const ok = await call("/api/tasks", [["Authorization", `Bearer ${key}`]], vars);
      expect(ok.status, JSON.stringify(key)).toBe(200);
      // A part of it, or another value with the same shape, is still refused.
      const part = await call("/api/tasks", [["Authorization", `Bearer ${key.slice(0, 1)}`]], vars);
      expect(part.status, JSON.stringify(key)).toBe(401);
      const joined = await call("/api/tasks", [["Authorization", "Bearer x, Bearer y"]], vars);
      expect(joined.status, JSON.stringify(key)).toBe(401);
    }
  });
});

describe("public-token parsing", () => {
  it("refuses a valid token with a fourth part", async () => {
    const runId = newRunId();
    const token = await runToken(runId);
    expect((await call(`/api/runs/${runId}?token=${token}`)).status).toBe(404);
    for (const extended of [`${token}.x`, `${token}.`]) {
      expect(await verifyPublicToken(extended, KEY)).toBeUndefined();
      expect((await call(`/api/runs/${runId}?token=${extended}`)).status).toBe(401);
      expect((await call(`/api/runs/${runId}`, [["Authorization", `Bearer ${extended}`]])).status).toBe(401);
    }
  });

  it("refuses a token signed with the right secret under another header", async () => {
    const runId = newRunId();
    const claims = { scope: `run:${runId}`, env: "sdktest", iat: 1, exp: Math.floor(Date.now() / 1000) + 600 };
    for (const header of [{ alg: "HS256" }, { typ: "JWT", alg: "HS256" }, { alg: "HS256", typ: "JWT", kid: "x" }]) {
      const token = await resign(header, claims);
      expect(isPublicTokenShaped(token), JSON.stringify(header)).toBe(false);
      expect(await verifyPublicToken(token, KEY)).toBeUndefined();
      expect((await call(`/api/runs/${runId}?token=${token}`)).status).toBe(401);
    }
    // The same claims under Runmill's own header pass.
    const own = await resign({ alg: "HS256", typ: "JWT" }, claims);
    expect(isPublicTokenShaped(own)).toBe(true);
    expect((await call(`/api/runs/${runId}?token=${own}`)).status).toBe(404);
  });

  it("does not take an app's own HS256 token, or an unknown scope, for one", async () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const header = { alg: "HS256", typ: "JWT" };
    for (const claims of [{ sub: "user-1", exp }, { scope: "admin:all", env: "sdktest", exp }, { scope: "run:x", exp }]) {
      const token = await resign(header, claims);
      expect(isPublicTokenShaped(token), JSON.stringify(claims)).toBe(false);
      expect(await verifyPublicToken(token, KEY)).toBeUndefined();
    }
  });
});

/** A run id for the samples, well formed so a route gets past its id check. */
const R = newRunId();

/** A method and path that reach each route. */
const SAMPLES: Record<RouteId, [method: string, path: string]> = {
  "POST /api/tokens": ["POST", "/api/tokens"],
  "POST /api/tasks/:id/trigger": ["POST", "/api/tasks/send-receipt/trigger"],
  "POST /api/tasks/:id/batch-trigger": ["POST", "/api/tasks/send-receipt/batch-trigger"],
  "GET /api/runs": ["GET", "/api/runs"],
  "GET /api/tags/:tag/stream": ["GET", "/api/tags/t/stream"],
  "GET /api/runs/:id": ["GET", `/api/runs/${R}`],
  "GET /api/runs/:id/stream": ["GET", `/api/runs/${R}/stream`],
  "GET /api/runs/:id/trace": ["GET", `/api/runs/${R}/trace`],
  "POST /api/runs/:id/cancel": ["POST", `/api/runs/${R}/cancel`],
  "POST /api/runs/:id/replay": ["POST", `/api/runs/${R}/replay`],
  "GET /api/waitpoints": ["GET", "/api/waitpoints"],
  "GET /api/waitpoints/:id": ["GET", "/api/waitpoints/w"],
  "POST /api/waitpoints/:id/complete": ["POST", "/api/waitpoints/w/complete"],
  "GET /api/batches": ["GET", "/api/batches"],
  "GET /api/batches/:id/outcomes": ["GET", "/api/batches/b/outcomes"],
  "POST /api/batches/:id/kick": ["POST", "/api/batches/b/kick"],
  "GET /api/batches/:id": ["GET", "/api/batches/b"],
  "POST /api/bulk": ["POST", "/api/bulk"],
  "GET /api/bulk": ["GET", "/api/bulk"],
  "POST /api/bulk/:id/confirm": ["POST", "/api/bulk/b/confirm"],
  "POST /api/bulk/:id/abort|kick": ["POST", "/api/bulk/b/abort"],
  "GET /api/bulk/:id": ["GET", "/api/bulk/b"],
  "POST /api/alerts/test": ["POST", "/api/alerts/test"],
  "GET /api/alerts/activity": ["GET", "/api/alerts/activity"],
  "GET /api/alerts/groups": ["GET", "/api/alerts/groups"],
  "POST /api/alerts/groups/:key/ack|snooze": ["POST", "/api/alerts/groups/g/ack"],
  "GET /api/alerts/channels": ["GET", "/api/alerts/channels"],
  "GET /api/tasks": ["GET", "/api/tasks"],
  "PUT /api/apps": ["PUT", "/api/apps"],
  "GET /api/apps": ["GET", "/api/apps"],
  "DELETE /api/apps/:name": ["DELETE", "/api/apps/a"],
  "GET /api/connect": ["GET", "/api/connect?app=a"],
  "GET /api/runs/:id/execute": ["GET", `/api/runs/${R}/execute`],
  "GET /api/runners": ["GET", "/api/runners"],
  "POST /api/runs/:id/passes/:n/children|batches|starts": ["POST", `/api/runs/${R}/passes/1/children`],
  "GET /api/runs/:id/passes/:n/wait/:key": ["GET", `/api/runs/${R}/passes/1/wait/k`],
  "GET /api/runs/:id/passes/:n/batches/:id/outcomes": ["GET", `/api/runs/${R}/passes/1/batches/b/outcomes`],
  "GET /api/environment": ["GET", "/api/environment"],
  "GET /api/preflight": ["GET", "/api/preflight"],
  "GET /api/queues": ["GET", "/api/queues"],
  "GET /api/metrics/runs": ["GET", "/api/metrics/runs"],
  "GET /api/metrics/queues": ["GET", "/api/metrics/queues"],
  "POST /api/queues/:name/pause|resume": ["POST", "/api/queues/q/pause"],
  "POST /api/environments/:name/destroy": ["POST", "/api/environments/e/destroy"],
  "GET /api/environments/:name/destroy": ["GET", "/api/environments/e/destroy"],
  "GET /api/schedules": ["GET", "/api/schedules"],
  "POST /api/schedules/:task/:id/pause|resume": ["POST", "/api/schedules/t/s/pause"],
  "GET /api/schedules/:task/:id": ["GET", "/api/schedules/t/s"],
  "DELETE /api/schedules/:task/:id": ["DELETE", "/api/schedules/t/s"],
  "PUT|PATCH /api/schedules/:task/:id": ["PATCH", "/api/schedules/t/s"],
  "POST /api/schedules/:id/kick": ["POST", "/api/schedules/s/kick"],
  "GET /api/audit": ["GET", "/api/audit"],
  "GET /api/auth/methods": ["GET", "/api/auth/methods"],
  "GET /api/auth/me": ["GET", "/api/auth/me"],
  "POST /api/auth/login": ["POST", "/api/auth/login"],
  "POST /api/auth/logout": ["POST", "/api/auth/logout"],
  "GET /api/sessions": ["GET", "/api/sessions"],
  "DELETE /api/sessions/:id": ["DELETE", "/api/sessions/s_1"],
  "POST /api/auth/cloudflare/close": ["POST", "/api/auth/cloudflare/close"],
  "GET /api/keys": ["GET", "/api/keys"],
  "POST /api/keys": ["POST", "/api/keys"],
  "PATCH /api/keys/:id": ["PATCH", "/api/keys/k_1"],
  "DELETE /api/keys/:id": ["DELETE", "/api/keys/k_1"],
  "GET /api/access/team": ["GET", "/api/access/team"],
  "PUT /api/access/team/:entry": ["PUT", "/api/access/team/ada%40example.com"],
  "DELETE /api/access/team/:entry": ["DELETE", "/api/access/team/ada%40example.com"],
  "GET {mount}/auth/access": ["GET", "/auth/access"],
  "POST {mount}/auth/access/cli": ["POST", "/auth/access/cli"],
  "GET {mount}/login": ["GET", "/login"],
  "GET {mount}/*": ["GET", "/"],
};

describe("the route table", () => {
  it("gives every route one requirement and a unique id", () => {
    const ids = ROUTES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const route of ROUTES) {
      const need = route.need as Record<string, unknown>;
      const kinds = ["public", "ticket", "role", "login", "any"].filter((k) => k in need);
      expect(kinds, route.id).toHaveLength(1);
      if ("role" in need) expect(["viewer", "operator", "admin"], route.id).toContain(need.role);
    }
  });

  it("matches each route's sample to that route", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(ROUTES.map((r) => r.id).sort());
    for (const [id, [method, path]] of Object.entries(SAMPLES)) {
      expect(matchRoute(method, new URL(path, "https://x").pathname)?.route.id, id).toBe(id);
    }
  });

  it("is the only way the handler matches a route, and every route has a branch", () => {
    // Routes used to be matched inline; none may be matched outside the table.
    expect(handlerSource).not.toMatch(/\.exec\(rest\)/);
    expect(handlerSource).not.toMatch(/rest === "/);
    const branches = new Set([...handlerSource.matchAll(/routeId === "([^"]+)"/g)].map((m) => m[1]));
    expect([...branches].sort()).toEqual(ROUTES.map((r) => r.id).sort());
  });

  it("refuses an anonymous caller on every route that needs a role, and only those", async () => {
    for (const route of ROUTES) {
      const [method, path] = SAMPLES[route.id];
      const res = await handler(new Request(`${BASE}${path}`, { method }), keyed());
      const body = await res!.text();
      if ("role" in route.need || "any" in route.need) {
        expect(res!.status, route.id).toBe(401);
        expect(JSON.parse(body), route.id).toEqual({ error: "unauthorized" });
      } else if (route.id.includes("{mount}/auth/access")) {
        // Cloudflare Access's login paths, on a mount that doesn't configure Access.
        expect(res!.status, route.id).toBe(404);
        expect(JSON.parse(body).error, route.id).toContain("Cloudflare Access is not configured");
      } else if ("login" in route.need) {
        // A login with no credential and no link is a malformed login.
        expect(res!.status, route.id).toBe(400);
      } else if ("ticket" in route.need) {
        expect(res!.status, route.id).toBe(401);
        expect(JSON.parse(body).error, route.id).toBe("missing pass ticket");
      } else {
        expect(res!.status, route.id).toBe(200);
      }
    }
  });

  it("refuses a grant on every route it doesn't name", async () => {
    const token = await mintPublicToken({ run: R }, { secret: KEY, env: "sdktest" });
    for (const route of ROUTES) {
      if (!("role" in route.need)) continue;
      const [method, path] = SAMPLES[route.id];
      const res = await handler(
        new Request(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}` } }),
        keyed()
      );
      const named = route.id.startsWith("GET /api/runs/:id");
      if (named) expect(res!.status, route.id).not.toBe(401);
      else expect(res!.status, route.id).toBe(401);
    }
  });

  it("answers a principal below the route's role with 403 and both roles", async () => {
    const { route, m } = matchRoute("POST", `/api/runs/${R}/cancel`)!;
    const viewer: Authentication = { principal: { id: "test", role: "viewer", source: "env-key" } };
    const res = authorizeRoute(route.need, viewer, m, new URL(`${BASE}/api/runs/r/cancel`));
    expect(res?.status).toBe(403);
    expect(await res!.json()).toEqual({ error: "forbidden", role: "viewer", need: "operator" });
    const operator: Authentication = { principal: { id: "test", role: "operator", source: "env-key" } };
    expect(authorizeRoute(route.need, operator, m, new URL(`${BASE}/api/runs/r/cancel`))).toBeUndefined();
  });

  it("still answers an unknown route 404, whatever credential it carries", async () => {
    const cases: Array<Record<string, string>> = [{}, { Authorization: "Bearer wrong" }, { Authorization: `Bearer ${KEY}` }];
    for (const headers of cases) {
      const res = await handler(new Request(`${BASE}/api/nope`, { method: "POST", headers }), keyed());
      expect(res?.status).toBe(404);
    }
  });
});

describe("forwarded upgrades", () => {
  /** A namespace that records what the handler forwards to each object. */
  function recordingNamespace() {
    const seen: Array<{ name: string; req: Request }> = [];
    const ns = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (req: Request) => {
          seen.push({ name, req });
          return new Response("forwarded");
        },
        runHeader: async () => undefined,
      }),
    };
    return { seen, vars: { RUNMILL: ns, RUNMILL_ENV: "fwd", RUNMILL_API_KEY: "k" } };
  }
  const injected = "env=production&tag=evil&pool=1&ticket=forged&pass=9&view=full";
  const trusted = {
    "x-runmill-view": "full",
    "x-runmill-until": "99999999999999",
    "x-runmill-authorized-app": "billing",
  };
  const send = async (vars: Record<string, unknown>, path: string, extra: Record<string, string> = {}) =>
    handler(
      new Request(`https://app/admin/runmill${path}`, {
        headers: { Upgrade: "websocket", Authorization: "Bearer k", ...trusted, ...extra },
      }),
      vars
    );
  const forwardedHeaders = (req: Request) => [...req.headers.keys()].sort();

  it("carries only the query the handler sets, and no client copies of trusted headers", async () => {
    const { seen, vars } = recordingNamespace();
    const runId = newRunId();
    await send(vars, `/api/tags/t1/stream?${injected}`);
    await send(vars, `/api/runs/${runId}/stream?${injected}`);
    await send(vars, `/api/connect?app=bots&${injected}`);
    expect(seen.map((s) => new URL(s.req.url).search)).toEqual(["?env=fwd&tag=t1", "", "?env=fwd&pool=1"]);
    // The run stream carries the view the handler decided, never the
    // client's: an admin's is full. The runner socket carries the app the
    // handler authorized, never the client's copy of it.
    expect(seen.map(({ req }) => forwardedHeaders(req))).toEqual([
      ["upgrade"],
      ["upgrade", "x-runmill-view"],
      ["upgrade", "x-runmill-authorized-app"],
    ]);
    expect(seen[1]!.req.headers.get("x-runmill-view")).toBe("full");
    expect(seen[2]!.req.headers.get("x-runmill-authorized-app")).toBe("bots");
    for (const { req } of seen) expect(req.headers.get("Upgrade")).toBe("websocket");
  });

  it("forwards a lower principal's run stream with the view the run's dataRole allows, never the client's", async () => {
    const { seen, vars } = recordingNamespace();
    const viewerHandler = createRunmillHandler({
      auth: { authorize: () => ({ id: "v", role: "viewer", via: "header" }) },
    });
    await viewerHandler(
      new Request(`https://app/admin/runmill/api/runs/${newRunId()}/stream`, {
        headers: { Upgrade: "websocket", Authorization: "Bearer app-token", ...trusted },
      }),
      vars
    );
    expect(seen).toHaveLength(1);
    // The recording namespace has no run, so its header is unknown: redacted.
    expect(seen[0]!.req.headers.get("x-runmill-view")).toBe("redacted");
    expect(seen[0]!.req.headers.get("x-runmill-until")).not.toBe(trusted["x-runmill-until"]);
    expect(seen[0]!.req.headers.get("x-runmill-authorized-app")).toBeNull();
  });

  it("keeps the executor socket's ticket and pass, and nothing else", async () => {
    const { seen, vars } = recordingNamespace();
    const runId = newRunId();
    await handler(
      new Request(
        `https://app/admin/runmill/api/runs/${runId}/execute?env=production&tag=evil&pool=1&ticket=abc&pass=2`,
        { headers: { Upgrade: "websocket", ...trusted } }
      ),
      vars
    );
    expect(seen).toHaveLength(1);
    const forwarded = new URL(seen[0]!.req.url);
    expect([...forwarded.searchParams]).toEqual([
      ["ticket", "abc"],
      ["pass", "2"],
    ]);
    expect(forwardedHeaders(seen[0]!.req)).toEqual(["upgrade"]);
  });

  it("keeps a run stream from making an unstarted run's object answer as a tag or the pool", async () => {
    const runId = newRunId();
    for (const query of ["env=sdktest&tag=evil", "env=sdktest&pool=1"]) {
      const res = await SELF.fetch(`${BASE}/api/runs/${runId}/stream?${query}`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${KEY}` },
      });
      expect(res.status, query).toBe(409);
      expect(await res.text()).toBe("run not started");
    }
  });

  it("builds the request from the client's Upgrade header alone", () => {
    const built = forwardedUpgrade(
      new Request("https://app/x?a=1", { headers: { Upgrade: "websocket", Cookie: "c=1", ...trusted } }),
      { env: "e" }
    );
    expect(built.url).toBe("https://app/x?env=e");
    expect(forwardedHeaders(built)).toEqual(["upgrade"]);
    expect(forwardedHeaders(forwardedUpgrade(new Request("https://app/x"), {}))).toEqual([]);
  });
});

describe("the mount's public URL", () => {
  it("is RUNMILL_PUBLIC_URL and the mount path when set, else the request's origin", () => {
    const url = new URL("http://engine.internal:8787/admin/runmill/api/runs");
    expect(mountPublicUrl({}, url, "/admin/runmill")).toBe("http://engine.internal:8787/admin/runmill");
    expect(mountPublicUrl({ RUNMILL_PUBLIC_URL: "https://Jobs.Example.com/" }, url, "/admin/runmill")).toBe(
      "https://jobs.example.com/admin/runmill"
    );
  });

  it("takes RUNMILL_PUBLIC_URL as the parsed origin and path, so a query or fragment can't swallow the mount path", () => {
    const url = new URL("http://engine.internal:8787/admin/runmill/api/runs");
    expect(mountPublicUrl({ RUNMILL_PUBLIC_URL: "https://jobs.example.com/?from=deploy" }, url, "/admin/runmill")).toBe(
      "https://jobs.example.com/admin/runmill"
    );
    expect(mountPublicUrl({ RUNMILL_PUBLIC_URL: "HTTPS://Jobs.Example.com:443/proxy/#top" }, url, "/admin/runmill")).toBe(
      "https://jobs.example.com/proxy/admin/runmill"
    );
  });

  it("compares as origin and path, in lower case, without a default port or a trailing slash", () => {
    expect(normalizeMountUrl("HTTPS://Example.COM:443/admin/runmill/")).toBe("https://example.com/admin/runmill");
    expect(normalizeMountUrl("http://example.com:80/x?q=1#f")).toBe("http://example.com/x");
    expect(normalizeMountUrl("http://example.com:8080/x")).toBe("http://example.com:8080/x");
  });
});
