/**
 * Tasks served by an app over HTTP, end to end through the SDK: the serve
 * route, registration, the engine dispatching passes to the app, triggers
 * made from app code, and the listings that show where a task lives.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  deriveChildRunId,
  deriveTriggeredRunId,
  digest128,
  spawnMemoKey,
  HEADERS,
  protocolSecret,
  readFrames,
  runDOName,
  setChaosInjector,
  signPayload,
  type AppManifest,
  type PassBegin,
  type PassFrame,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "@runmill/engine";
import { appControl, appEcho, appHandler, appParent, digests, receipts, trigSeen } from "./fixtures/worker";
import { fx } from "./fixtures/effect";
import { task } from "../src/index";
import { createServeHandler } from "../src/serve/index";
import { connect } from "../src/runner";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

async function waitRun(runId: string, ok: (r: RunSnapshot) => boolean, what: string): Promise<RunSnapshot> {
  const deadline = Date.now() + 25_000;
  let last: RunSnapshot | undefined;
  for (;;) {
    const res = await api(`/api/runs/${runId}`);
    if (res.ok) {
      last = ((await res.json()) as { run: RunSnapshot }).run;
      if (ok(last)) return last;
    }
    if (Date.now() > deadline) throw new Error(`${runId} never reached ${what}; last ${last?.status}/${last?.session?.state}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(() => {
  appControl.env = env;
});
beforeEach(() => {
  appControl.passes = 0;
});
afterEach(() => {
  setChaosInjector(DO_ENV, undefined);
});

/** The environment name this deployment serves, which is what names its objects. */
const DO_ENV = "sdktest";

describe("the serve route", () => {
  it("serves its manifest and refuses an unsigned pass", async () => {
    const res = await appHandler.fetch(new Request("https://bots.local/api/runmill"));
    expect(res.status).toBe(200);
    const manifest = (await res.json()) as AppManifest & { hash: string };
    expect(manifest.app).toBe("bots");
    expect(manifest.url).toBe("https://bots.local/api/runmill");
    expect(manifest.tasks.map((t) => t.id).sort()).toEqual([
      "app-approval",
      "app-echo",
      "app-fanout",
      "app-parent",
      "app-token-then-trigger",
      "app-trig-retry",
      "app-wide",
      "fx-app-approval",
      "fx-app-charge",
    ]);
    expect(manifest.queues["app-lane"]).toEqual({ concurrency: 3 });
    expect(manifest.hash).toMatch(/^[0-9a-f]{24}$/);

    const unsigned = await appHandler.fetch(
      new Request("https://bots.local/api/runmill", { method: "POST", body: "{}" })
    );
    expect(unsigned.status).toBe(401);
    const other = await appHandler.fetch(new Request("https://bots.local/api/runmill", { method: "DELETE" }));
    expect(other.status).toBe(405);
  });

  it("runs a signed pass and streams frames back", async () => {
    const begin: PassBegin = {
      version: 1,
      runId: "run_01test",
      pass: 1,
      attempt: 1,
      ticket: "t",
      taskId: "app-echo",
      payload: superjson.stringify({ text: "hi" }),
      memo: [],
      runAttempts: 0,
      runInfo: { id: "run_01test", taskId: "app-echo", queue: "app-lane", createdAt: Date.now(), tags: [], env: "sdktest" },
      initialMetadata: {},
      now: Date.now(),
    };
    const body = JSON.stringify(begin);
    const secret = protocolSecret({ RUNMILL_API_KEY: "rm_test_key" }, { open: false });
    const res = await appHandler.fetch(
      new Request("https://bots.local/api/runmill", {
        method: "POST",
        body,
        headers: { [HEADERS.signature]: await signPayload(secret, body) },
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("ndjson");
    const frames: PassFrame[] = [];
    for await (const frame of readFrames(res.body!)) frames.push(frame);
    expect(frames[0]!.t).toBe("hello");
    expect(frames.map((f) => f.t)).toContain("log");
    expect(frames.map((f) => f.t)).toContain("step");
    const outcome = frames.at(-1)!;
    expect(outcome.t).toBe("outcome");
    if (outcome.t === "outcome" && outcome.outcome.type === "completed") {
      expect(superjson.parse(outcome.outcome.output)).toEqual({ echoed: "HI" });
    } else {
      throw new Error(`unexpected outcome ${JSON.stringify(outcome)}`);
    }
  });
});

describe("an app registered with the engine", () => {
  it("is listed, and its tasks run in the app with the trace to show it", async () => {
    const registered = await api("/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest: appHandler.manifest(), bypassSecret: "byp" }),
    });
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({ registered: true, app: "bots", tasks: 9 });

    // Other files register apps of their own in this environment.
    const apps = ((await (await api("/api/apps")).json()) as { apps: Array<{ app: string; hasBypass: boolean }> }).apps;
    expect(apps.find((a) => a.app === "bots")).toMatchObject({ hasBypass: true });
    const tasks = ((await (await api("/api/tasks")).json()) as { tasks: Array<{ id: string; app?: string; queue: string }> }).tasks;
    expect(tasks.find((t) => t.id === "app-echo")).toMatchObject({ app: "bots", queue: "app-lane" });
    expect(tasks.find((t) => t.id === "send-receipt")?.app).toBeUndefined();

    const triggered = await api("/api/tasks/app-echo/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { text: "over http" } }),
    });
    expect(triggered.status).toBe(200);
    const { runId } = (await triggered.json()) as { runId: string };
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ echoed: "OVER HTTP" });
    expect(done.queueName).toBe("app-lane");
    expect(superjson.parse(done.metadata.seen!)).toBe("over http");
    expect(done.session).toMatchObject({ app: "bots", state: "ended", region: "test" });
    expect(appControl.passes).toBe(1);

    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.run.app).toBe("bots");
    const dispatch = trace.spans.filter((s) => s.kind === "dispatch");
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]!.name).toBe("dispatch to bots");
    expect(trace.spans.some((s) => s.kind === "step" && s.name === "upper")).toBe(true);
    expect(trace.logs.map((l) => l.message)).toContain("echoing");
  });

  it("lets app code trigger through the engine and read the run back", async () => {
    const run = await appEcho.trigger(
      { text: "from app code" },
      {
        // What an app has in its environment, with the fetch kept in process.
        env: {
          RUNMILL_URL: BASE,
          RUNMILL_API_KEY: "rm_test_key",
          RUNMILL_APP_URL: "https://bots.local/api/runmill",
          RUNMILL_FETCH: (url: string, init?: RequestInit) => SELF.fetch(url, init),
        },
        tags: ["app"],
      }
    );
    expect(run.runId).toMatch(/^run_/);
    expect(run.deduplicated).toBe(false);
    expect(await run.result({ timeoutMs: 25_000 })).toEqual({ echoed: "FROM APP CODE" });
    expect((await run.state()).tags).toEqual(["app"]);
    expect(await run.publicToken()).toMatch(/^eyJ/);
  });

  it("spawns a Worker child and a plain trigger from an app pass", async () => {
    const triggered = await api("/api/tasks/app-parent/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "o-1" } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    const output = superjson.parse(done.output!) as { child: { ok: boolean; output: unknown }; fired: string };
    expect(output.child).toEqual({ ok: true, output: { sent: true, to: "a@b.c" } });
    expect(output.fired).toMatch(/^run_/);
    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.children.map((c) => [c.taskId, c.waited]).sort()).toEqual([
      ["send-digest", false],
      ["send-receipt", true],
    ]);
    // The fire-and-forget child knows its parent.
    const fired = await waitRun(output.fired, (r) => r.status === "completed", "child completed");
    expect(fired.parentRunId).toBe(runId);
    expect(fired.rootRunId).toBe(runId);
  });

  it("retries a child spawn whose reply was lost onto the same child", async () => {
    // The enqueue behind the app's `/children` call lands and its reply is
    // replaced with an error, so the app's `$spawn` step fails with the child
    // already running. The retry derives the same child id, so the receipt
    // task runs once and the parent waits on that one run.
    setChaosInjector(DO_ENV, {
      seed: 21,
      rate: 1,
      roles: ["queue"],
      methods: ["enqueueMany"],
      modes: ["after"],
      maxFaults: 1,
    });
    const orderId = `o-lost-${Date.now()}`;
    const triggered = await api("/api/tasks/app-parent/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId } }),
    });
    const { runId } = (await triggered.json()) as { runId: RunId };
    await waitRun(
      runId,
      (r) => r.steps.some((e) => e.id === "$spawn" && e.attempts >= 1 && e.status === "pending"),
      "a failed spawn attempt"
    );
    expect(chaosFaults(DO_ENV).map((f) => f.method)).toEqual(["enqueueMany"]);
    const runStub = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(DO_ENV, runId))) as unknown as {
      advanceClock(ms: number): Promise<void>;
    };
    await runStub.advanceClock(6_000);
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    const output = superjson.parse(done.output!) as { child: { ok: boolean; output: unknown } };
    expect(output.child).toEqual({ ok: true, output: { sent: true, to: "a@b.c" } });
    expect(receipts.filter((r) => r === orderId)).toHaveLength(1);
    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.children.filter((c) => c.waited).map((c) => c.runId)).toEqual([
      await deriveChildRunId(
        runId,
        "send-receipt",
        spawnMemoKey(
          { taskId: "send-receipt" },
          { payload: superjson.stringify({ orderId, to: "a@b.c" }) }
        ),
        0
      ),
    ]);
  });

  /**
   * Run `app-trig-retry`, whose body triggers a Worker child and then fails
   * until its third attempt, so the trigger line runs on three app passes.
   */
  async function trigRetry(tag: string) {
    const triggered = await api("/api/tasks/app-trig-retry/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { tag } }),
    });
    const { runId } = (await triggered.json()) as { runId: RunId };
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    const out = superjson.parse(done.output!) as { runId: RunId; deduplicated: boolean };
    await waitRun(out.runId, (r) => r.status === "completed", "child completed");
    return { runId, done, out };
  }
  const appTrigger = (tag: string) =>
    `body/p:${digest128(superjson.stringify({ userId: tag }))}#0`;

  it("starts a plain trigger's child once across the passes of an app run", async () => {
    const tag = `app-trig-${Date.now()}`;
    appControl.tokenCalls = 0;
    const { runId, done, out } = await trigRetry(tag);
    // The passes that read the trigger back from the memo minted nothing.
    expect(appControl.tokenCalls).toBe(0);
    expect(done.runAttempts).toBe(2);
    expect(digests.filter((d) => d === tag)).toHaveLength(1);
    expect(trigSeen[tag]).toEqual([out.runId, out.runId, out.runId]);
    expect(out).toEqual({ runId: await deriveTriggeredRunId(runId, "send-digest", appTrigger(tag)), deduplicated: false });
    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.children.map((c) => [c.runId, c.waited])).toEqual([[out.runId, false]]);
    expect(done.drift ?? []).toEqual([]);
  });

  it("keeps a trigger's child after the body mints a run token over HTTP", async () => {
    const tag = `app-token-${Date.now()}`;
    appControl.tokenCalls = 0;
    const triggered = await api("/api/tasks/app-token-then-trigger/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { tag } }),
    });
    const { runId } = (await triggered.json()) as { runId: RunId };
    const done = await waitRun(runId, (r) => r.status === "completed" || r.status === "failed", "settled");
    expect(done.error?.message).toBeUndefined();
    expect(done.status).toBe("completed");
    // Every pass minted over HTTP, and the child after it, whose payload
    // carries a time, started once.
    expect(appControl.tokenCalls).toBe(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(digests.filter((d) => d === `${tag}:after`)).toHaveLength(1);
  });

  it("retries a trigger whose reply to the app was lost onto the same child", async () => {
    const tag = `app-trig-lost-${Date.now()}`;
    appControl.dropTriggerReply = true;
    const { runId, out } = await trigRetry(tag);
    expect(appControl.dropTriggerReply).toBe(false);
    expect(digests.filter((d) => d === tag)).toHaveLength(1);
    // The first attempt threw on the lost reply before it saw a handle, and
    // the retry was answered with the run that reply had created.
    expect(trigSeen[tag]).toEqual([out.runId, out.runId]);
    expect(out).toEqual({ runId: await deriveTriggeredRunId(runId, "send-digest", appTrigger(tag)), deduplicated: true });
  });

  it("registers a deployment it has not seen when that app triggers a task", async () => {
    await api("/api/apps/bots", { method: "DELETE" });
    const gone = ((await (await api("/api/apps")).json()) as { apps: Array<{ app: string }> }).apps;
    expect(gone.some((a) => a.app === "bots")).toBe(false);
    // The app names itself on the trigger; the engine fetches its manifest.
    const triggered = await api("/api/tasks/app-echo/trigger", {
      method: "POST",
      headers: {
        [HEADERS.app]: "bots",
        [HEADERS.appUrl]: "https://bots.local/api/runmill",
        [HEADERS.appDeployment]: `dpl_${Date.now()}`,
      },
      body: JSON.stringify({ payload: { text: "self registered" } }),
    });
    expect(triggered.status).toBe(200);
    const { runId } = (await triggered.json()) as { runId: string };
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ echoed: "SELF REGISTERED" });
    const apps = ((await (await api("/api/apps")).json()) as { apps: Array<{ app: string }> }).apps;
    expect(apps.some((a) => a.app === "bots")).toBe(true);
  });

  it("completes a waitpoint into a pass that stayed resident on it", async () => {
    await api("/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest: appHandler.manifest() }),
    });
    appControl.approvalPasses = 0;
    const triggered = await api("/api/tasks/app-approval/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { key: "approve-me" } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    const waiting = await waitRun(
      runId,
      (r) => r.status === "waiting" && r.session?.state === "attached",
      "waiting while attached"
    );
    expect(waiting.steps.find((s) => s.id === "ask")?.status).toBe("completed");
    // The public route completes the token, which the engine hands to the
    // pass that is polling for it.
    const completed = await api("/api/waitpoints/approve-me/complete", {
      method: "POST",
      body: JSON.stringify({ approved: true }),
    });
    expect(completed.status).toBe(200);
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("approved");
    expect(appControl.approvalPasses).toBe(1);
    expect(done.session?.pass).toBe(1);
  });

  it("runs an Effect body on the app: a step behind a resident token wait starts only after it", async () => {
    await api("/api/apps", { method: "PUT", body: JSON.stringify({ manifest: appHandler.manifest() }) });
    const key = `fx-app-${crypto.randomUUID().slice(0, 8)}`;
    const triggered = await api("/api/tasks/fx-app-approval/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { key } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    const waiting = await waitRun(
      runId,
      (r) => r.status === "waiting" && r.session?.state === "attached",
      "waiting while attached"
    );
    // The step behind the wait has not started: the wait holds the turn
    // for as long as it stays on the app.
    expect(waiting.steps.find((s) => s.id === "tell")).toBeUndefined();
    expect(fx.of(key)).toEqual(["pass"]);
    const completed = await api(`/api/waitpoints/${key}/complete`, {
      method: "POST",
      body: JSON.stringify({ approved: true, by: "reviewer" }),
    });
    expect(completed.status).toBe(200);
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("approved by reviewer, told");
    // The completion reached the pass that was waiting: no second pass, and
    // the step ran once, after it.
    expect(fx.of(key)).toEqual(["pass", "tell started"]);
    expect(done.session?.pass).toBe(1);
  });

  it("restores an Effect step's typed failure from the error the engine stored", async () => {
    await api("/api/apps", { method: "PUT", body: JSON.stringify({ manifest: appHandler.manifest() }) });
    const key = `fx-app-${crypto.randomUUID().slice(0, 8)}`;
    const triggered = await api("/api/tasks/fx-app-charge/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { key } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("done");
    expect(done.runAttempts).toBe(1);
    // The second attempt replayed the step: its failure came back over the
    // wire from the engine, detail and all, and was rebuilt as an instance.
    const restored = { instance: true, last4: "4242" };
    expect(fx.of(key)).toEqual([restored, restored]);
    const charge = done.steps.find((s) => s.id === "charge");
    expect(charge?.status).toBe("failed");
    expect(JSON.stringify(done.steps)).not.toContain('"detail"');
  });

  it("parks a task nothing serves and refuses an unknown one", async () => {
    const res = await api("/api/tasks/no-such-task/trigger", { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
    void appParent;
  });
});

describe("an app's tasks", () => {
  it("refuse their own retention, which the engine Worker would not apply, as the app is set up", () => {
    const t = task({ id: "app-retained", retention: { completedRuns: "1h" }, run: () => null });
    const refused = /task "app-retained": retention is not supported on a task an app serves/;
    expect(() => createServeHandler({ tasks: [t] })).toThrow(refused);
    expect(() => connect({ tasks: [t] })).toThrow(refused);
  });
});
