/**
 * The handler's authorization edges: `force` and follow tokens on scoped
 * triggers, cache headers, key comparison, keyless open mode's host and
 * origin rules, the signing secret outside open mode, and which environments
 * a deployment may destroy.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  HEADERS,
  MissingProtocolSecretError,
  OPEN_MODE_SECRET,
  protocolSecret,
  signPayload,
} from "@runmill/engine";
import { DASHBOARD_BUILD } from "../src/dashboard/assets.gen";
import { createRunmillHandler } from "../src/handler";
import { awaitEnvironmentDestroy, publicToken, verifyPublicToken } from "../src/index";
import { bytesEqual, secretsEqual } from "../src/secret-compare";
import { createServeHandler } from "../src/serve";
import { prodOnly, sendReceipt } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const ADMIN = { Authorization: "Bearer rm_test_key", "Content-Type": "application/json" };
const workerVars = () => env as unknown as Record<string, unknown>;
// Registered with the worker's registry by importing them.
void prodOnly;
void sendReceipt;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

describe("force on the trigger route", () => {
  it("is refused from a trigger token, for a disabled task and an enabled one", async () => {
    for (const taskId of ["prod-only", "send-receipt"]) {
      const token = await publicToken({ trigger: taskId }, { env: workerVars() });
      const res = await SELF.fetch(`${BASE}/api/tasks/${taskId}/trigger`, {
        method: "POST",
        headers: bearer(token),
        body: JSON.stringify({ payload: { orderId: "force-scoped", to: "a@b.c" }, force: true }),
      });
      expect(res.status, taskId).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain("force requires the API key");
    }
  });

  it("leaves a scoped trigger of a disabled task refused without force", async () => {
    const token = await publicToken({ trigger: "prod-only" }, { env: workerVars() });
    const res = await SELF.fetch(`${BASE}/api/tasks/prod-only/trigger`, {
      method: "POST",
      headers: bearer(token),
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("disabled");
  });

  it("is honoured with the API key", async () => {
    const res = await SELF.fetch(`${BASE}/api/tasks/prod-only/trigger`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ force: true }),
    });
    expect(res.status).toBe(200);
  });

  it("is refused as a 400 when it is not a boolean, rather than silently not forcing", async () => {
    for (const force of [1, "true"]) {
      const res = await SELF.fetch(`${BASE}/api/tasks/prod-only/trigger`, {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ force }),
      });
      expect(res.status, String(force)).toBe(400);
    }
  });
});

describe("the follow token on a scoped trigger", () => {
  it("is withheld when the trigger was deduplicated onto an existing run", async () => {
    const key = `dedup-follow-${crypto.randomUUID()}`;
    const first = await SELF.fetch(`${BASE}/api/tasks/send-receipt/trigger`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ payload: { orderId: key, to: "a@b.c" }, idempotencyKey: key }),
    });
    const original = (await first.json()) as { runId: string };

    const token = await publicToken({ trigger: "send-receipt" }, { env: workerVars() });
    const res = await SELF.fetch(`${BASE}/api/tasks/send-receipt/trigger`, {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify({ payload: { orderId: key, to: "a@b.c" }, idempotencyKey: key }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; deduplicated: boolean; token?: string };
    expect(body.runId).toBe(original.runId);
    expect(body.deduplicated).toBe(true);
    expect(body.token).toBeUndefined();

    // The API key still gets one for the run it names.
    const admin = await SELF.fetch(`${BASE}/api/tasks/send-receipt/trigger`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ payload: { orderId: key, to: "a@b.c" }, idempotencyKey: key }),
    });
    const adminBody = (await admin.json()) as { deduplicated: boolean; token?: string };
    expect(adminBody.deduplicated).toBe(true);
    expect((await verifyPublicToken(adminBody.token!, "rm_test_key"))?.scope).toBe(`run:${original.runId}`);
  });

  it("is minted for a run the scoped trigger created", async () => {
    const token = await publicToken({ trigger: "send-receipt" }, { env: workerVars() });
    const key = `fresh-follow-${crypto.randomUUID()}`;
    const res = await SELF.fetch(`${BASE}/api/tasks/send-receipt/trigger`, {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify({ payload: { orderId: key, to: "a@b.c" }, idempotencyKey: key }),
    });
    const body = (await res.json()) as { runId: string; deduplicated: boolean; token?: string };
    expect(body.deduplicated).toBe(false);
    expect((await verifyPublicToken(body.token!, "rm_test_key"))?.scope).toBe(`run:${body.runId}`);
  });
});

describe("Cache-Control", () => {
  it("is no-store on API answers, refusals included", async () => {
    const ok = await SELF.fetch(`${BASE}/api/tasks`, { headers: ADMIN });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    const refused = await SELF.fetch(`${BASE}/api/tasks`);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    const token = await SELF.fetch(`${BASE}/api/tokens`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ scope: "run:cache-check" }),
    });
    expect(token.headers.get("Cache-Control")).toBe("no-store");
  });

  it("leaves the dashboard's own caching in place", async () => {
    const asset = await SELF.fetch(`${BASE}/assets/index.js?v=${DASHBOARD_BUILD}`);
    expect(asset.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    const page = await SELF.fetch(`${BASE}/`);
    expect(page.headers.get("Cache-Control")).toBe("private, no-cache");
  });
});

describe("secret comparison", () => {
  it("is true for equal values and false for different ones, of any length", async () => {
    expect(await secretsEqual("rm_live_abc", "rm_live_abc")).toBe(true);
    expect(await secretsEqual("", "")).toBe(true);
    expect(await secretsEqual("rm_live_abc", "rm_live_abd")).toBe(false);
    expect(await secretsEqual("rm_live_abc", "rm_live_ab")).toBe(false);
    expect(await secretsEqual("rm_live_abc", "rm_live_abcd")).toBe(false);
    expect(await secretsEqual("rm_live_abc", "")).toBe(false);
  });

  it("compares bytes of unequal length as different", () => {
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
  });

  it("admits the API key and refuses a prefix or an extension of it", async () => {
    for (const [key, status] of [
      ["rm_test_key", 200],
      ["rm_test_ke", 401],
      ["rm_test_keyy", 401],
      ["rm_test_kez", 401],
    ] as const) {
      const res = await SELF.fetch(`${BASE}/api/tasks`, { headers: { Authorization: `Bearer ${key}` } });
      expect(res.status, key).toBe(status);
    }
  });
});

describe("keyless open mode", () => {
  const handler = createRunmillHandler();
  const vars = (extra: Record<string, unknown> = {}) => ({
    RUNMILL: env.RUNMILL,
    RUNMILL_ENV: "development",
    ...extra,
  });
  const trigger = (origin: string, headers: Record<string, string> = {}, extra?: Record<string, unknown>) =>
    handler(
      new Request(`${origin}/admin/runmill/api/tasks/send-receipt/trigger`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ payload: { orderId: `open-${crypto.randomUUID()}`, to: "a@b.c" } }),
      }),
      vars(extra)
    );

  it("refuses a change requested by a page on another site", async () => {
    const cases: Record<string, string>[] = [
      { Origin: "https://elsewhere.example" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
    ];
    for (const headers of cases) {
      const res = await trigger("http://localhost:8787", headers);
      expect(res?.status, JSON.stringify(headers)).toBe(403);
      expect(((await res!.json()) as { error: string }).error).toContain("RUNMILL_API_KEY");
    }
  });

  it("refuses a WebSocket opened by a page on another site", async () => {
    const res = await handler(
      new Request("http://localhost:8787/admin/runmill/api/tags/open-ws/stream", {
        headers: { Upgrade: "websocket", Origin: "https://elsewhere.example" },
      }),
      vars()
    );
    expect(res?.status).toBe(403);
  });

  it("accepts the dashboard's own requests, other local pages, and clients outside a browser", async () => {
    const cases: Record<string, string>[] = [
      { Origin: "http://localhost:8787", "Sec-Fetch-Site": "same-origin" },
      { Origin: "http://localhost:5173", "Sec-Fetch-Site": "same-site" },
      {},
      // An app or runner names itself and sends no Origin.
      { [HEADERS.app]: "bots" },
    ];
    for (const headers of cases) {
      const res = await trigger("http://localhost:8787", headers);
      expect(res?.status, JSON.stringify(headers)).toBe(200);
    }
    const read = await handler(
      new Request("http://localhost:8787/admin/runmill/api/tasks", { headers: { Origin: "https://elsewhere.example" } }),
      vars()
    );
    // A read carries no CORS headers, so the page cannot see the answer.
    expect(read?.status).toBe(200);
  });

  it("answers on a loopback host only", async () => {
    for (const host of ["localhost:1337", "127.0.0.1:8787", "[::1]:5173", "app.localhost"]) {
      const res = await handler(new Request(`http://${host}/admin/runmill/api/tasks`), vars());
      expect(res?.status, host).toBe(200);
    }
    for (const host of ["jobs.example.com", "10.0.0.5", "localhost.example.com"]) {
      const res = await handler(new Request(`http://${host}/admin/runmill/api/tasks`), vars());
      expect(res?.status, host).toBe(403);
      const body = (await res!.json()) as { error: string };
      expect(body.error).toContain("open on localhost only");
      expect(body.error).toContain("RUNMILL_OPEN=any-host");
    }
  });

  it("answers on any host with RUNMILL_OPEN=any-host, still refusing other sites' changes", async () => {
    const anyHost = { RUNMILL_OPEN: "any-host" };
    const read = await handler(new Request("https://dev.example.com/admin/runmill/api/tasks"), vars(anyHost));
    expect(read?.status).toBe(200);
    const misspelt = await handler(
      new Request("https://dev.example.com/admin/runmill/api/tasks"),
      vars({ RUNMILL_OPEN: "any_host" })
    );
    expect(misspelt?.status).toBe(403);
    expect((await trigger("https://dev.example.com", { Origin: "https://dev.example.com" }, anyHost))?.status).toBe(200);
    // Behind a proxy that terminates TLS the page is https and the Worker sees http: same site.
    expect((await trigger("http://dev.example.com", { Origin: "https://dev.example.com" }, anyHost))?.status).toBe(200);
    expect((await trigger("https://dev.example.com", { Origin: "https://elsewhere.example" }, anyHost))?.status).toBe(
      403
    );
  });
});

describe("the signing secret outside open mode", () => {
  it("is the configured key, the placeholder in open mode, and an error otherwise", () => {
    expect(protocolSecret({ RUNMILL_SIGNING_KEY: "s", RUNMILL_API_KEY: "k" }, { open: false })).toBe("s");
    expect(protocolSecret({ RUNMILL_API_KEY: "k" }, { open: false })).toBe("k");
    expect(protocolSecret({}, { open: true })).toBe(OPEN_MODE_SECRET);
    expect(() => protocolSecret({}, { open: false })).toThrow(MissingProtocolSecretError);
  });

  it("is not trusted by a keyless app whose engine is not local", async () => {
    const begin = JSON.stringify({ taskId: "app-echo" });
    const signed = async () => ({ [HEADERS.signature]: await signPayload(OPEN_MODE_SECRET, begin) });
    // `process.env` holds the test worker's own key; blank it, as a keyless app has none.
    const keyless = { RUNMILL_API_KEY: "", RUNMILL_SIGNING_KEY: "" };
    const remote = createServeHandler({ tasks: [], url: "https://engine.example/admin/runmill", env: keyless });
    const refused = await remote.fetch(
      new Request("https://bots.local/api/runmill", { method: "POST", body: begin, headers: await signed() })
    );
    expect(refused.status).toBe(500);
    expect(((await refused.json()) as { error: string }).error).toContain("RUNMILL_SIGNING_KEY");

    // A keyless app of a local engine takes the placeholder: the request gets
    // past the signature to the task lookup.
    const local = createServeHandler({ tasks: [], url: "http://localhost:8787/admin/runmill", env: keyless });
    const accepted = await local.fetch(
      new Request("https://bots.local/api/runmill", { method: "POST", body: begin, headers: await signed() })
    );
    expect(accepted.status).toBe(404);
  });

  it("is what POST /api/tokens signs with in open mode", async () => {
    const res = await createRunmillHandler()(
      new Request("http://localhost:8787/admin/runmill/api/tokens", {
        method: "POST",
        body: JSON.stringify({ scope: "run:open-mode-run" }),
      }),
      { RUNMILL: env.RUNMILL, RUNMILL_ENV: "devmode" }
    );
    expect(res?.status).toBe(200);
    const { token } = (await res!.json()) as { token: string };
    expect(await verifyPublicToken(token, OPEN_MODE_SECRET)).toBeDefined();
  });
});

describe("POST /api/environments/:name/destroy across environments", () => {
  const destroy = (name: string, vars: Record<string, unknown>, origin = "https://app", key?: string) =>
    createRunmillHandler()(
      new Request(`${origin}/admin/runmill/api/environments/${name}/destroy`, {
        method: "POST",
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        // A window, as in environments.test.ts: the default 90 days is a walk
        // over 8,640 index objects, each a SQLite database in this one workerd.
        body: JSON.stringify({ confirm: name, iKnowThisIsProduction: true, since: "2h" }),
      }),
      vars
    );
  // Wait out a walk the route accepted, so it does not run on into later files.
  const finished = async (name: string) =>
    (
      await awaitEnvironmentDestroy(name, {
        confirm: name,
        env: { RUNMILL: env.RUNMILL, RUNMILL_ENV: name },
        since: "2h",
      })
    ).status;

  it("refuses production, and any other environment, from a non-production deployment", async () => {
    const staging = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "staging", RUNMILL_API_KEY: "k" };
    for (const name of ["production", "feature-x"]) {
      const res = await destroy(name, staging, "https://app", "k");
      expect(res?.status, name).toBe(403);
      expect(((await res!.json()) as { error: string }).error).toContain("may destroy only that environment");
    }
  });

  it("refuses another environment to a keyless open-mode caller, and allows its own", async () => {
    const own = `open-own-${crypto.randomUUID().slice(0, 8)}`;
    const open = { RUNMILL: env.RUNMILL, RUNMILL_ENV: own };
    expect((await destroy("production", open, "http://localhost:8787"))?.status).toBe(403);
    expect((await destroy("feature-x", open, "http://localhost:8787"))?.status).toBe(403);
    expect((await destroy(own, open, "http://localhost:8787"))?.status).toBe(202);
    expect(await finished(own)).toBe("completed");
  });

  it("lets production destroy another environment", async () => {
    const other = `prod-target-${crypto.randomUUID().slice(0, 8)}`;
    const prod = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production", RUNMILL_API_KEY: "k" };
    expect((await destroy(other, prod, "https://app", "k"))?.status).toBe(202);
    expect(await finished(other)).toBe("completed");
  });
});
