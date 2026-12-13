/**
 * The HTTP surfaces for recovering stalled work, and the error shapes the API
 * answers with.
 *
 * Two things here. First, `kick` on a batch and on a bulk action: both drain on
 * their own alarm, and a lost alarm leaves them holding perfectly good state
 * with nothing to advance it. Local `wrangler dev` does not re-schedule
 * persisted alarms across a restart, which makes that the ordinary case rather
 * than the exotic one, so there is a button.
 *
 * Second, the two failures the API used to answer badly. Storage written by a
 * newer engine made `getState` throw, which the run read reported as 404: a run
 * that is sitting right there, described as missing. Everywhere else the same
 * error escaped the handler entirely and the Worker runtime answered with an
 * HTML error page, to a caller that sends and parses JSON. A version refusal is
 * two deployments disagreeing, which an operator fixes in one step once they
 * are told, so it gets its own status and its own message.
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  newBatchId,
  newBulkId,
  setChaosInjector,
  setFormatRefusal,
  type BatchProgress,
  type BulkRecord,
  type RunSnapshot,
} from "@runmill/engine";
import { batchEcho, signup } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
/** The environment name this deployment serves, which is what names its objects. */
const DO_ENV = "sdktest";

const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

const post = (path: string) => api(path, { method: "POST" });

const vars = () => env as unknown as Record<string, unknown>;

afterEach(() => {
  setFormatRefusal(undefined);
  setChaosInjector(DO_ENV, undefined);
});

/** Every API response is JSON, including the failures. That is the contract. */
async function expectJson(res: Response): Promise<Record<string, unknown>> {
  expect(res.headers.get("content-type")).toMatch(/application\/json/);
  return (await res.json()) as Record<string, unknown>;
}

describe("kick routes", () => {
  it("runs a batch's tick and answers with its live progress", async () => {
    const run = await batchEcho.trigger({ rows: [1, 2] }, { env: vars() });
    const { batchId } = await run.result({ timeoutMs: 25_000 });

    const res = await post(`/api/batches/${batchId}/kick`);
    expect(res.status).toBe(200);
    const { progress } = (await res.json()) as { progress: BatchProgress };
    expect(progress.batchId).toBe(batchId);
    expect(progress.total).toBe(2);
    expect(progress.settled).toBe(2);
    // The tick is the work the alarm does, so it is safe to repeat. An operator
    // pressing the button twice must not be a second outcome.
    const again = await post(`/api/batches/${batchId}/kick`);
    expect(again.status).toBe(200);
    const repeat = ((await again.json()) as { progress: BatchProgress }).progress;
    expect(repeat.settled).toBe(2);
    expect(repeat.succeeded).toBe(progress.succeeded);
  }, 40_000);

  it("runs a bulk action's tick and answers with its record", async () => {
    const run = await signup.trigger({ email: "kick@example.com" }, { env: vars() });
    const started = await post("/api/bulk");
    // A selection action needs a body, so this one is posted properly below.
    expect(started.status).toBe(400);

    const created = await api("/api/bulk", {
      method: "POST",
      body: JSON.stringify({ kind: "cancel", runIds: [run.runId] }),
    });
    expect(created.status).toBe(200);
    const { bulkId } = (await created.json()) as { bulkId: string };

    const res = await post(`/api/bulk/${bulkId}/kick`);
    expect(res.status).toBe(200);
    const { bulk } = (await res.json()) as { bulk: BulkRecord };
    expect(bulk.bulkId).toBe(bulkId);
    expect(bulk.kind).toBe("cancel");
  }, 40_000);

  it("answers 404 for an unknown id and 400 for a malformed one", async () => {
    expect((await post(`/api/batches/${newBatchId()}/kick`)).status).toBe(404);
    expect((await post(`/api/bulk/${newBulkId()}/kick`)).status).toBe(404);
    expect((await post("/api/batches/bat_nope/kick")).status).toBe(400);
    expect((await post("/api/bulk/blk_nope/kick")).status).toBe(400);
  });

  it("requires the API key", async () => {
    for (const path of [
      `/api/batches/${newBatchId()}/kick`,
      `/api/bulk/${newBulkId()}/kick`,
    ]) {
      const res = await SELF.fetch(`${BASE}${path}`, { method: "POST" });
      expect(res.status).toBe(401);
    }
  });
});

describe("a deployment meeting storage a newer engine wrote", () => {
  it("answers 409 with the engine's message instead of 404 on a run read", async () => {
    const run = await signup.trigger({ email: "skew@example.com" }, { env: vars() });
    // The run is readable right now, which is what makes the 404 that used to
    // come back wrong rather than merely unhelpful.
    const ok = await api(`/api/runs/${run.runId}`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { run: RunSnapshot }).run.id).toBe(run.runId);

    setFormatRefusal(DO_ENV);
    const res = await api(`/api/runs/${run.runId}`);
    expect(res.status).toBe(409);
    const body = await expectJson(res);
    // The engine's own message names both versions and the fix, so it is passed
    // through whole rather than replaced with a status-shaped summary.
    expect(String(body.error)).toMatch(/storage format is v\d+/);
    expect(String(body.error)).toMatch(/Upgrade the runmill package/);
  }, 30_000);

  it("answers 409 as JSON on the other routes that reach an object", async () => {
    setFormatRefusal(DO_ENV);
    // A listing, a queue read, and a batch read all open engine objects, and
    // every one of them used to escape the handler as an HTML 500.
    for (const path of ["/api/runs?since=1h", "/api/queues", `/api/batches/${newBatchId()}`]) {
      const res = await api(path);
      expect(res.status, path).toBe(409);
      const body = await expectJson(res);
      expect(String(body.error), path).toMatch(/storage format is v\d+/);
    }
  });

  it("leaves routes that touch no object alone", async () => {
    setFormatRefusal(DO_ENV);
    // The refusal is a property of storage, not of the deployment, so a route
    // that reads neither still answers normally.
    const res = await api("/api/environment");
    expect(res.status).toBe(200);
    expect((await res.json()) as { name: string }).toMatchObject({ name: DO_ENV });
  });
});

describe("an unexpected failure", () => {
  it("answers 500 as JSON rather than an HTML error page", async () => {
    // A `payloadSuperjson` that does not parse throws where the trigger route
    // classifies nothing, so it reaches the handler's last resort, which is
    // the thing being tested: whatever arrives there unclassified, the caller
    // still gets JSON. What is pinned is the shape, not the status. (The
    // over-long tag this used to send is now refused by the route with 400.)
    const res = await api("/api/tasks/signup/trigger", {
      method: "POST",
      body: JSON.stringify({ payloadSuperjson: "{not json" }),
    });
    expect(res.status).toBe(500);
    const body = await expectJson(res);
    expect(String(body.error)).toMatch(/JSON/);
    // Not the version refusal, which has a status of its own.
    expect(String(body.error)).not.toMatch(/storage format is v/);
  });
});
