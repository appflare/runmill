/**
 * Schema validation, queue overrides, task context fields, waitpoint URLs,
 * automatic run tokens, and production authentication defaults.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import superjson from "superjson";
import {
  createRunmillHandler,
  EngineQueueUnknownError,
  PayloadValidationError,
  verifyPublicToken,
  wait,
  withRunmill,
} from "../src/worker";
import { createTestEngine } from "../src/test";
import {
  approvals,
  awaitToken,
  handleShape,
  handleShapes,
  introspect,
  signup,
  sendReceipt,
  stubbornStep,
} from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const testVars = () => env as unknown as Record<string, unknown>;
const admin = { Authorization: "Bearer rm_test_key", "Content-Type": "application/json" };

describe("schema payloads (Standard Schema)", () => {
  it("rejects an invalid payload with issue paths, before anything enqueues", async () => {
    await expect(
      signup.trigger({ email: "not-an-email" } as never, { env: testVars() })
    ).rejects.toThrow(PayloadValidationError);
  });

  it("parses the payload: the run body sees defaults applied", async () => {
    const run = await signup.trigger({ email: "a@b.c" }, { env: testVars() });
    expect(await run.result()).toEqual({ email: "a@b.c", plan: "free" });
  });

  it("HTTP trigger returns 400 with issues on invalid payloads", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/tasks/signup/trigger", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ payload: { email: 42 } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: unknown[] };
    expect(body.error).toContain("signup");
    expect(body.issues.length).toBeGreaterThan(0);
  });

  it("malformed JSON bodies are a 400, not a silent empty payload", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/tasks/signup/trigger", {
      method: "POST",
      headers: admin,
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });
});

describe("task queue overrides", () => {
  it("routes through the named queue on override, visible on ctx.run.queue", async () => {
    const run = await introspect.trigger(undefined, { env: testVars(), queue: "bulk" });
    const out = (await run.result()) as { queue: string };
    expect(out.queue).toBe("bulk");
  });

  it("rejects an override naming a queue the deploy never configured", async () => {
    await expect(
      sendReceipt.trigger({ orderId: "x", to: "y" }, { env: testVars(), queue: "nope" })
    ).rejects.toThrow(EngineQueueUnknownError);
  });
});

describe("task context and metadata", () => {
  it("exposes run identity, queue, tags, idempotency key, and env", async () => {
    const run = await introspect.trigger(undefined, {
      env: testVars(),
      tags: ["team:core"],
      idempotencyKey: `intro-${Date.now()}`,
    });
    const out = (await run.result()) as Record<string, unknown>;
    expect(out.runId).toBe(run.runId);
    expect(out.taskId).toBe("introspect");
    expect(out.queue).toBe("introspect"); // The default queue uses the task ID.
    expect(out.attempt).toBe(1);
    expect(out.tags).toEqual(["team:core"]);
    expect(String(out.idempotencyKey)).toMatch(/^intro-/);
    expect(out.createdAtIsDate).toBe(true);
    expect(out.envName).toBe("sdktest");
    // metadata.get sees writes from this pass; current() returns the whole map.
    expect(out.metaWho).toBe("introspect");
    expect(out.metaLog).toEqual(["a", "b"]);
    expect(out.metaKeys).toEqual(["log", "who"]);
  });

  it("carries a trigger concurrency key to ctx.run and the run snapshot", async () => {
    const run = await introspect.trigger(undefined, { env: testVars(), concurrencyKey: "org-42" });
    const out = (await run.result()) as Record<string, unknown>;
    expect(out.concurrencyKey).toBe("org-42");
    expect((await run.state()).concurrencyKey).toBe("org-42");
  });

  // No per-test timeout override: settling twice through the retry backoff is
  // the slowest thing this suite does under full load, and an override below
  // the config's testTimeout has tripped where the config value would not.
  it("step callbacks receive their attempt number", async () => {
    const engine = await createTestEngine();
    const run = await engine.trigger(stubbornStep);
    await engine.settle();
    await engine.advance("2s"); // past the 1s retry backoff
    await engine.settle();
    expect(await run.result()).toBe(2); // succeeded on attempt 2
    expect(run.step("wobble").attempts).toBe(2);
  });
});

describe("wait.createToken", () => {
  it("returns an ID, JWT, and URL that completes the run", async () => {
    const run = await approvals.trigger(undefined, { env: testVars() });

    // Wait for the run to park and publish its token metadata.
    let approvalUrl: string | undefined;
    const deadline = Date.now() + 20_000;
    while (approvalUrl === undefined && Date.now() < deadline) {
      try {
        const snap = await run.state();
        const raw = snap.metadata.approvalUrl;
        if (raw !== undefined) approvalUrl = superjson.parse(raw) as string;
      } catch {
        // The run may still be queued.
      }
      if (approvalUrl === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    expect(approvalUrl).toBeDefined();
    // Without RUNMILL_PUBLIC_URL, the URL is a path. Its query token allows
    // a webhook to post without an Authorization header.
    expect(approvalUrl!).toMatch(/^\/admin\/runmill\/api\/waitpoints\/.+\/complete\?token=/);
    const res = await SELF.fetch(`https://app${approvalUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true }),
    });
    expect(res.status).toBe(200);
    expect(await run.result()).toEqual({ approved: true, hadJwt: true });
  });

  it("allows completion of only its own waitpoint", async () => {
    const run = await approvals.trigger(undefined, { env: testVars() });
    let url: string | undefined;
    const deadline = Date.now() + 20_000;
    while (url === undefined && Date.now() < deadline) {
      try {
        const snap = await run.state();
        const raw = snap.metadata.approvalUrl;
        if (raw !== undefined) url = superjson.parse(raw) as string;
      } catch {}
      if (url === undefined) await new Promise((r) => setTimeout(r, 50));
    }
    const token = new URL(`https://app${url}`).searchParams.get("token")!;
    const res = await SELF.fetch(
      `https://app/admin/runmill/api/waitpoints/some-other-waitpoint/complete?token=${token}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
    );
    expect(res.status).toBe(401);
    // Clean up: complete the real one so no run lingers parked.
    await SELF.fetch(`https://app${url}`, { method: "POST", body: JSON.stringify({ ok: false }) });
  });

  it("creates a token outside a run and completes it before the task waits", async () => {
    const token = await withRunmill(testVars(), undefined, () =>
      wait.createToken({ timeout: "1h" })
    );
    expect(token.id).toMatch(/^wpt_[0-9a-hjkmnp-tv-z]{26}$/);
    const claims = await verifyPublicToken(token.publicAccessToken, "rm_test_key");
    expect(claims?.scope).toBe(`waitpoint:${token.id}`);
    expect(token.url).toMatch(/^\/admin\/runmill\/api\/waitpoints\/.+\/complete\?token=/);

    // The approval lands before any run parks on the token. The directory
    // holds it, so the flow does not depend on the run getting there first.
    const early = await SELF.fetch(`https://app${token.url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true, by: "early-bird" }),
    });
    expect(early.status).toBe(200);
    expect(await early.json()).toEqual({ completed: true });

    const run = await awaitToken.trigger({ token: { id: token.id } }, { env: testVars() });
    expect(await run.result({ timeoutMs: 10_000 })).toBe("approved by early-bird");
  });

  it("throws outside a task, withRunmill, and an env option", async () => {
    await expect(wait.createToken()).rejects.toThrow(/withRunmill/);
  });
});

describe("automatic publicAccessToken", () => {
  it("every trigger returns a run-read JWT when a signing secret exists", async () => {
    const run = await sendReceipt.trigger({ orderId: "tok-1", to: "a@b.c" }, { env: testVars() });
    expect(run.publicAccessToken).toBeDefined();
    const claims = await verifyPublicToken(run.publicAccessToken!, "rm_test_key");
    expect(claims?.scope).toBe(`run:${run.runId}`);
    expect(claims?.env).toBe("sdktest");
    // JWT NumericDate values use seconds, not milliseconds.
    expect(claims!.exp).toBeLessThan(Date.now()); // ms value would exceed now
    expect(claims!.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it("is kept when the handle is spread or sent as JSON, and nothing else of the handle's internals is", async () => {
    const run = await sendReceipt.trigger({ orderId: "tok-2", to: "a@b.c" }, { env: testVars() });
    const plain = { runId: run.runId, taskId: "send-receipt", deduplicated: false, publicAccessToken: run.publicAccessToken };
    expect(Object.keys(run).sort()).toEqual(Object.keys(plain).sort());
    expect({ ...run }).toEqual(plain);
    expect(JSON.parse(JSON.stringify(run))).toEqual(plain);
    expect(superjson.parse(superjson.stringify(run))).toEqual(plain);
  });

  it("a handle from a task body throws when its token is read, and carries no token key; one a step returned is plain data on every pass", async () => {
    const tag = `shape-${Date.now()}`;
    await (await handleShape.trigger({ tag }, { env: testVars() })).result({ timeoutMs: 25_000 });
    const passes = handleShapes[tag]!;
    expect(passes.length).toBeGreaterThanOrEqual(2);
    for (const pass of passes as { body: { keys: string[]; json: object; read: string }; kept: object }[]) {
      expect(pass.body.read).toBe("throws");
      expect(pass.body.keys).toEqual(["deduplicated", "runId", "taskId"]);
      expect(Object.keys(pass.body.json).sort()).toEqual(["deduplicated", "runId", "taskId"]);
      expect(pass.kept).toEqual({
        keys: ["deduplicated", "runId", "taskId"],
        json: expect.objectContaining({ taskId: "trig-leaf" }),
        read: "undefined",
        handle: "Object",
      });
    }
  });
});

describe("production authentication", () => {
  it("returns 403 when production has no API key", async () => {
    const handler = createRunmillHandler();
    const res = await handler(
      new Request("https://app/admin/runmill/api/runs"),
      { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production" }
    );
    expect(res?.status).toBe(403);
    const body = (await res!.json()) as { error: string };
    expect(body.error).toContain("RUNMILL_API_KEY");
    // Each way to fix it: a secret under either CLI, or a named local
    // environment, including the mode Wrangler's bundler leaves unset.
    expect(body.error).toContain("wrangler secret put RUNMILL_API_KEY");
    expect(body.error).toContain("cf workers secrets update RUNMILL_API_KEY --worker <name>");
    expect(body.error).toContain("RUNMILL_ENV: in .dev.vars under Wrangler");
    expect(body.error).toContain("runmill/cf's `environment` option");
    expect(body.error).toContain("cf dev --mode development");
    expect(body.error).toContain("runmill/alchemy's env()");
  });

  it("non-production without a key stays open on localhost (dev mode)", async () => {
    const handler = createRunmillHandler();
    const res = await handler(
      new Request("http://localhost:8787/admin/runmill/api/tasks"),
      { RUNMILL: env.RUNMILL, RUNMILL_ENV: "devmode" }
    );
    expect(res?.status).toBe(200);
  });

  describe("RUNMILL_OPEN=loopback", () => {
    const vars = () => ({ RUNMILL: env.RUNMILL, RUNMILL_ENV: "development", RUNMILL_OPEN: "loopback" });

    it("stays open on every loopback host", async () => {
      const handler = createRunmillHandler();
      for (const host of ["localhost:1337", "127.0.0.1:8787", "127.4.5.6", "[::1]:5173", "app.localhost"]) {
        const res = await handler(new Request(`http://${host}/admin/runmill/api/tasks`), vars());
        expect(res?.status, host).toBe(200);
      }
    });

    it("restricts on a misspelt value too, rather than opening the API", async () => {
      const handler = createRunmillHandler();
      const misspelt = { ...vars(), RUNMILL_OPEN: "Loopback" };
      const foreign = await handler(new Request("https://jobs.example.com/admin/runmill/api/tasks"), misspelt);
      expect(foreign?.status).toBe(403);
      const local = await handler(new Request("http://localhost:1337/admin/runmill/api/tasks"), misspelt);
      expect(local?.status).toBe(200);
    });

    it("refuses any other host with a 403 that names the fix, over HTTP and the WebSocket path", async () => {
      const handler = createRunmillHandler();
      for (const req of [
        new Request("https://jobs.example.com/admin/runmill/api/tasks"),
        new Request("https://localhost.example.com/admin/runmill/api/runs/run_x/stream", {
          headers: { Upgrade: "websocket" },
        }),
        new Request("http://10.0.0.5/admin/runmill/api/tasks", { headers: { Authorization: "Bearer guess" } }),
      ]) {
        const res = await handler(req, vars());
        expect(res?.status, req.url).toBe(403);
        const body = (await res!.json()) as { error: string };
        expect(body.error).toContain("open on localhost only");
        expect(body.error).toContain("`apiKey` option");
      }
    });

    it("changes nothing once a key is set, and matches a Worker without it", async () => {
      const handler = createRunmillHandler();
      const keyed = await handler(
        new Request("https://jobs.example.com/admin/runmill/api/tasks", { headers: { Authorization: "Bearer k" } }),
        { ...vars(), RUNMILL_API_KEY: "k" }
      );
      expect(keyed?.status).toBe(200);
      // Loopback only is the rule for every keyless environment now.
      const plain = await handler(new Request("https://jobs.example.com/admin/runmill/api/tasks"), {
        RUNMILL: env.RUNMILL,
        RUNMILL_ENV: "development",
      });
      expect(plain?.status).toBe(403);
    });
  });

  it("open mode still mints the scoped tokens the dashboard needs", async () => {
    const handler = createRunmillHandler();
    const res = await handler(
      new Request("http://localhost:8787/admin/runmill/api/tokens", {
        method: "POST",
        body: JSON.stringify({ scope: "run:open-mode-run" }),
      }),
      { RUNMILL: env.RUNMILL, RUNMILL_ENV: "devmode" }
    );
    expect(res?.status).toBe(200);
    const { token } = (await res!.json()) as { token: string };
    expect(token.split(".")).toHaveLength(3);
  });
});
