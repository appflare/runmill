/**
 * Run control over the HTTP API and the SDK: canceling a waiting run, a run
 * that is still queued, and replaying a finished run.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { newRunId, queueDOName, runDOName, type QueueStats, type RunSnapshot } from "@runmill/engine";
import { editRun } from "../../engine/test/fixtures/run-record";
import { ReplayPayloadUnavailableError, runs } from "../src/index";
import { sendReceipt } from "./fixtures/worker";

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

async function trigger(taskId: string, payload: unknown): Promise<string> {
  const res = await api(`/api/tasks/${taskId}/trigger`, {
    method: "POST",
    body: JSON.stringify({ payload }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { runId: string }).runId;
}

async function pollRun(runId: string, pred: (run: RunSnapshot) => boolean): Promise<RunSnapshot> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await api(`/api/runs/${runId}`);
    if (res.status === 200) {
      const { run } = (await res.json()) as { run: RunSnapshot };
      if (pred(run)) return run;
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} never converged over HTTP`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("cancel and replay", () => {
  it("cancels a waiting run over HTTP and reports it as canceled", async () => {
    const key = `cancel-http-${crypto.randomUUID().slice(0, 8)}`;
    const runId = await trigger("expense", { key, amount: 42 });
    await pollRun(runId, (run) => run.status === "waiting");

    const res = await api(`/api/runs/${runId}/cancel`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ canceled: true });

    const canceled = await pollRun(runId, (run) => run.status === "canceled");
    expect(canceled.error?.name).toBe("RunCanceled");

    // A settled run cannot be canceled twice.
    const again = await api(`/api/runs/${runId}/cancel`, { method: "POST" });
    expect(await again.json()).toEqual({ canceled: false });
  });

  it("removes a queued run from its queue", async () => {
    const envName = `cancelq-${crypto.randomUUID().slice(0, 8)}`;
    const vars = { ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName };
    const ns = env.RUNMILL;
    const queue = ns.get(
      ns.idFromName(queueDOName(envName, "emails"))
    ) as unknown as { stats(): Promise<QueueStats> };

    const run = await sendReceipt.trigger(
      { orderId: "queued-cancel", to: "a@b.c" },
      { env: vars, delay: "1h" }
    );
    expect((await queue.stats()).pending).toBe(1);

    expect(await runs.cancel(run.runId, { env: vars })).toMatchObject({ canceled: true });
    expect(await queue.stats()).toEqual({
      pending: 0,
      executing: 0,
      parked: 0,
      duePending: 0,
      lanes: 0,
      paused: false,
    });
    // The run is settled as canceled, as any canceled run is, so a parent or
    // batch waiting on it hears of it.
    expect(await runs.get(run.runId, { env: vars })).toMatchObject({
      status: "canceled",
      error: { name: "RunCanceled" },
    });
  });

  it("does not answer with the engine object that canceled the run", async () => {
    // A bulk action names itself in its cancels, and the run keeps the name
    // so the action can tell its own repeat. That is between the action and
    // the run: runs.cancel answers with what this call did, not with it.
    const envName = `cancelby-${crypto.randomUUID().slice(0, 8)}`;
    const vars = { ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName };
    const runId = newRunId();
    const ns = env.RUNMILL;
    const object = ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as {
      cancel(args?: { by?: string }): Promise<{ by?: string }>;
    };
    expect(await object.cancel({ by: "bulk_x" })).toMatchObject({ by: "bulk_x" });
    const answer = await runs.cancel(runId, { env: vars });
    expect(answer).toMatchObject({ canceled: false, pending: true });
    expect(answer).not.toHaveProperty("by");
  });

  it("replays a finished run as a new run that records its source", async () => {
    const sourceId = await trigger("send-receipt", { orderId: "replay-1", to: "r@b.c" });
    const source = await pollRun(sourceId, (run) => run.status === "completed");

    const res = await api(`/api/runs/${sourceId}/replay`, { method: "POST" });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };
    expect(runId).not.toBe(sourceId);

    const replayed = await pollRun(runId, (run) => run.status === "completed");
    expect(replayed.replayOf).toBe(sourceId);
    expect(replayed.taskId).toBe("send-receipt");
    expect(superjson.parse(replayed.output!)).toEqual(superjson.parse(source.output!));
  });

  it("replays with an overridden payload and validates it like a trigger", async () => {
    const sourceId = await trigger("signup", { email: "first@example.com" });
    const source = await pollRun(sourceId, (run) => run.status === "completed");
    // The stored payload is the parsed one, so the schema default is on it.
    expect(superjson.parse(source.payloadJson)).toEqual({
      email: "first@example.com",
      plan: "free",
    });

    const res = await api(`/api/runs/${sourceId}/replay`, {
      method: "POST",
      body: JSON.stringify({ payload: { email: "second@example.com", plan: "pro" } }),
    });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };

    const replayed = await pollRun(runId, (run) => run.status === "completed");
    expect(replayed.replayOf).toBe(sourceId);
    // The schema applied to the override, so the payload the run received is
    // the parsed value, not the raw body.
    expect(superjson.parse(replayed.payloadJson)).toEqual({
      email: "second@example.com",
      plan: "pro",
    });
    expect(superjson.parse(replayed.output!)).toEqual({
      email: "second@example.com",
      plan: "pro",
    });
    // The source run is untouched by the override.
    const stillSource = await pollRun(sourceId, (run) => run.status === "completed");
    expect(superjson.parse(stillSource.payloadJson)).toEqual({
      email: "first@example.com",
      plan: "free",
    });
  });

  it("rejects an invalid replay override with 400 and the schema issues", async () => {
    const sourceId = await trigger("signup", { email: "valid@example.com" });
    await pollRun(sourceId, (run) => run.status === "completed");

    const res = await api(`/api/runs/${sourceId}/replay`, {
      method: "POST",
      body: JSON.stringify({ payload: { email: "not-an-email" } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: Array<{ message: string }> };
    expect(body.error).toContain("invalid payload");
    expect(body.issues.length).toBeGreaterThan(0);
    expect(body.issues[0]!.message).toBeTypeOf("string");
  });

  it("keeps the stored payload when the replay body carries none", async () => {
    const sourceId = await trigger("signup", { email: "kept@example.com" });
    await pollRun(sourceId, (run) => run.status === "completed");

    // An empty body and no body at all both mean "reuse what was recorded".
    for (const init of [{ method: "POST" }, { method: "POST", body: "" }] as RequestInit[]) {
      const res = await api(`/api/runs/${sourceId}/replay`, init);
      expect(res.status).toBe(200);
      const { runId } = (await res.json()) as { runId: string };
      const replayed = await pollRun(runId, (run) => run.status === "completed");
      expect(superjson.parse(replayed.payloadJson)).toEqual({
        email: "kept@example.com",
        plan: "free",
      });
    }
  });

  it("rejects a replay body that is not JSON", async () => {
    const sourceId = await trigger("signup", { email: "badbody@example.com" });
    await pollRun(sourceId, (run) => run.status === "completed");
    const res = await api(`/api/runs/${sourceId}/replay`, { method: "POST", body: "{oops" });
    expect(res.status).toBe(400);
  });

  it("replays with an override through the SDK", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const sourceId = await trigger("signup", { email: "sdk@example.com" });
    await pollRun(sourceId, (run) => run.status === "completed");

    const replayed = await runs.replay(sourceId as `run_${string}`, {
      env: vars,
      payload: { email: "sdk-override@example.com", plan: "pro" },
    });
    const settled = await pollRun(replayed!.runId, (run) => run.status === "completed");
    expect(superjson.parse(settled.payloadJson)).toEqual({
      email: "sdk-override@example.com",
      plan: "pro",
    });

    await expect(
      runs.replay(sourceId as `run_${string}`, { env: vars, payload: { email: "nope" } })
    ).rejects.toThrow(/invalid payload/);
  });

  it("refuses with 409 a replay whose source payload it cannot read, and starts no run", async () => {
    const sourceId = await trigger("send-receipt", { orderId: "replay-gone", to: "r@b.c" });
    await pollRun(sourceId, (run) => run.status === "completed");
    // The source's payload is kept in R2, and this deployment has no payloads
    // option to read it with.
    const run = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName("sdktest", sourceId as `run_${string}`)));
    await runInDurableObject(run, async (_i, state) => {
      editRun(state, (record) => {
        record.payload = JSON.stringify({ __runmillR2__: `runmill/spill/sdktest/${sourceId}/payload-gone`, bytes: 9_000 });
      });
    });
    await runInDurableObject(run, async (_i, state) => {
      try {
        state.abort("read the record again");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});

    const res = await api(`/api/runs/${sourceId}/replay`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/payload to replay/);
    const vars = env as unknown as Record<string, unknown>;
    await expect(runs.replay(sourceId as `run_${string}`, { env: vars })).rejects.toBeInstanceOf(
      ReplayPayloadUnavailableError
    );
  });

  it("returns 404 when replaying an unknown run", async () => {
    const res = await api(`/api/runs/no-such-run/replay`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("requires the API key for cancel and replay", async () => {
    const runId = await trigger("send-receipt", { orderId: "replay-auth", to: "r@b.c" });
    for (const path of [`/api/runs/${runId}/cancel`, `/api/runs/${runId}/replay`]) {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-key" },
      });
      expect(res.status).toBe(401);
    }
  });
});
