import type { RunId } from "@runmill/engine";
/**
 * Environment teardown. Each test seeds its own environment name so it never
 * touches the shared `sdktest` fixtures, then destroys it and checks that the
 * runs, tags, waitpoint tokens, schedules, queues, and index are empty.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  runDOName,
  scheduleDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  SCHEDULE_DIR_SHARDS,
  type ScheduleState,
} from "@runmill/engine";
import {
  awaitEnvironmentDestroy,
  batches,
  createRunmillHandler,
  destroyEnvironment,
  destroyEnvironmentStatus,
  queues,
  runs,
  schedules,
  wait,
  type BatchId,
  type DestroyHandle,
  type DestroyProgress,
} from "../src/worker";
import { batchEcho, expense, heartbeat, sendDigest, sendReceipt } from "./fixtures/worker";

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

/** A fresh environment name, so no test destroys another test's state. */
const freshEnv = () => `destroy-${crypto.randomUUID().slice(0, 8)}`;

const varsFor = (envName: string): Record<string, unknown> => ({
  ...(env as unknown as Record<string, unknown>),
  RUNMILL_ENV: envName,
});

async function waitForStatus(
  runId: RunId,
  status: string,
  vars: Record<string, unknown>
): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const snap = await runs.get(runId, { env: vars });
    if (snap?.status === status) return;
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} never reached "${status}" (last: ${snap?.status ?? "queued"})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

const scheduleStateOf = (envName: string, key: string) =>
  (
    env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(envName, key))) as unknown as {
      scheduleState(): Promise<ScheduleState>;
    }
  ).scheduleState();

interface Seeded {
  vars: Record<string, unknown>;
  tag: string;
  completedRunId: RunId;
  parkedRunId: RunId;
  parkedToken: string;
  canceledRunId: string;
  batchId: BatchId;
}

/** Fill an environment with one of everything the teardown has to reach. */
async function seed(envName: string): Promise<Seeded> {
  const vars = varsFor(envName);
  const tag = `tag-${envName}`;

  const completed = await sendReceipt.trigger(
    { orderId: `${envName}-1`, to: "a@b.c" },
    { env: vars, tags: [tag] }
  );
  await completed.result({ timeoutMs: 10_000 });

  const parkedToken = `${envName}-parked`;
  const parked = await expense.trigger({ key: parkedToken, amount: 10 }, { env: vars });
  await waitForStatus(parked.runId, "waiting", vars);

  // A batch, so the teardown has a batch object and a batch directory to reach.
  const batchRun = await batchEcho.trigger({ rows: [1, 2] }, { env: vars });
  const batchId = (await batchRun.result({ timeoutMs: 20_000 })).batchId as BatchId;

  const canceled = await expense.trigger({ key: `${envName}-canceled`, amount: 20 }, { env: vars });
  await waitForStatus(canceled.runId, "waiting", vars);
  expect(await runs.cancel(canceled.runId, { env: vars })).toMatchObject({ canceled: true });

  await heartbeat.reconcile(vars);
  await schedules.create(sendDigest, {
    id: "nightly",
    externalId: "owner-1",
    every: "1h",
    payload: { userId: "u1" },
    env: vars,
  });
  // A paused schedule is not on the alert hub's registry: only the directory
  // shards name it to the destroyer.
  await schedules.create(sendDigest, {
    id: "paused",
    externalId: "owner-2",
    every: "1h",
    payload: { userId: "u2" },
    active: false,
    env: vars,
  });
  expect((await queues.pause("emails", { env: vars }))?.paused).toBe(true);

  return {
    vars,
    tag,
    completedRunId: completed.runId,
    parkedRunId: parked.runId,
    parkedToken,
    canceledRunId: canceled.runId,
    batchId,
  };
}

/** Whether an object still holds any engine state. */
const holdsState = (name: string) =>
  runInDurableObject(
    env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as DurableObjectStub,
    async (_i, state) =>
      // A run object keeps everything it has behind its `run` key.
      [...state.storage.kv.list({ limit: 1 })].length > 0 ||
      (state.storage.sql
        .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_rm_meta'`)
        .toArray().length > 0 &&
        // The object's record: the `object` column of its format row.
        state.storage.sql
          .exec(`SELECT * FROM _rm_meta WHERE key = 'format_version'`)
          .toArray()
          .some((r) => r.object !== undefined && r.object !== null))
  );

describe("destroyEnvironment", () => {
  it("wipes runs, tags, tokens, schedules, queues, and the index", async () => {
    const envName = freshEnv();
    const seeded = await seed(envName);
    const { vars } = seeded;
    // The schedule directories hold state now, so their wipe below is seen.
    const owners = [scheduleOwnerDOName(envName, "owner-1"), scheduleOwnerDOName(envName, "owner-2")];
    const shards = Array.from({ length: SCHEDULE_DIR_SHARDS }, (_, i) => scheduleShardDOName(envName, i));
    for (const name of owners) expect(await holdsState(name)).toBe(true);
    expect((await Promise.all(shards.map(holdsState))).some(Boolean)).toBe(true);
    // Run objects: their run, format and name in key-value storage.
    const runObjects = [seeded.completedRunId, seeded.parkedRunId].map((id) => runDOName(envName, id as RunId));
    for (const name of runObjects) expect(await holdsState(name)).toBe(true);

    const final = await awaitEnvironmentDestroy(envName, {
      confirm: envName,
      env: vars,
      since: "2h",
    });
    expect(final.status).toBe("completed");
    expect(final.phase).toBe("done");
    expect(final.cursor).toBeUndefined();
    const summary = final.destroyed;
    expect(summary.runs).toBeGreaterThanOrEqual(3);
    expect(summary.tags).toBeGreaterThanOrEqual(1);
    expect(summary.tokens).toBeGreaterThanOrEqual(2);
    // The static schedule reconciled above plus the two dynamic ones.
    expect(summary.schedules).toBeGreaterThanOrEqual(3);
    expect(summary.queues).toBeGreaterThanOrEqual(2);
    expect(summary.indexBuckets).toBeGreaterThan(0);
    // The walk names every run it destroys before it destroys it, so the two
    // agree unless something was already gone.
    expect(final.matched).toBeGreaterThanOrEqual(summary.runs);

    expect((await runs.list({ env: vars, since: "2h", limit: 100 })).runs).toEqual([]);
    expect(await runs.get(seeded.completedRunId, { env: vars })).toBeUndefined();
    expect((await runs.list({ env: vars, tag: seeded.tag })).runs).toEqual([]);

    // Batch objects are reached through the directory, and the directory goes
    // with them, so neither the listing nor the batch itself survives.
    expect(await batches.list({ env: vars })).toEqual([]);
    expect(await batches.get(seeded.batchId, { env: vars, since: "2h" })).toBeUndefined();

    expect(await scheduleStateOf(envName, "heartbeat")).toEqual({ active: false });
    expect(await schedules.get(sendDigest, { id: "nightly", env: vars })).toBeUndefined();
    expect(await schedules.get(sendDigest, { id: "paused", env: vars })).toBeUndefined();
    // The directories went with them.
    expect((await schedules.list({ env: vars })).schedules).toEqual([]);
    expect((await schedules.list({ externalId: "owner-1", env: vars })).schedules).toEqual([]);
    expect((await schedules.list({ externalId: "owner-2", env: vars })).schedules).toEqual([]);
    for (const name of [...owners, ...shards, ...runObjects]) {
      expect(await holdsState(name)).toBe(false);
    }

    // The token directory forgot the run it held, so a late completion has
    // nothing to resume.
    await wait.complete(seeded.parkedToken, { approved: true, by: "nobody" }, { env: vars });
    expect(await runs.get(seeded.parkedRunId, { env: vars })).toBeUndefined();

    const listed = await queues.list({ env: vars });
    expect(listed.find((q) => q.name === "emails")).toMatchObject({
      pending: 0,
      executing: 0,
      parked: 0,
      paused: false,
    });
  }, 30_000);

  it("refuses a confirm that does not match and destroys nothing", async () => {
    const envName = freshEnv();
    const vars = varsFor(envName);
    const run = await sendReceipt.trigger({ orderId: `${envName}-keep`, to: "a@b.c" }, { env: vars });
    await run.result({ timeoutMs: 10_000 });

    await expect(
      destroyEnvironment(envName, { confirm: `${envName} `, env: vars, since: "2h" })
    ).rejects.toThrow(/confirm must equal the environment name/);

    expect((await runs.get(run.runId, { env: vars }))?.status).toBe("completed");
  }, 45_000);

  it("is safe to repeat and reports nothing left the second time", async () => {
    const envName = freshEnv();
    const vars = varsFor(envName);
    const run = await sendReceipt.trigger({ orderId: `${envName}-twice`, to: "a@b.c" }, { env: vars });
    await run.result({ timeoutMs: 10_000 });

    const first = await awaitEnvironmentDestroy(envName, {
      confirm: envName,
      env: vars,
      since: "2h",
    });
    expect(first.destroyed.runs).toBe(1);
    expect(first.destroyed.queues).toBe(1);

    const second = await awaitEnvironmentDestroy(envName, {
      confirm: envName,
      env: vars,
      since: "2h",
    });
    expect(second.status).toBe("completed");
    expect(second.destroyed).toMatchObject({
      runs: 0,
      queues: 0,
      schedules: 0,
      tags: 0,
      tokens: 0,
    });
  }, 45_000);

  it("visits every index object of the window with full", async () => {
    const envName = freshEnv();
    const vars = varsFor(envName);
    const run = await sendReceipt.trigger({ orderId: `${envName}-full`, to: "a@b.c" }, { env: vars });
    await run.result({ timeoutMs: 10_000 });

    const final = await awaitEnvironmentDestroy(envName, { confirm: envName, env: vars, since: "6h", full: true });
    expect(final.status).toBe("completed");
    expect(final.destroyed.runs).toBe(1);
    expect(await destroyEnvironmentStatus(envName, { env: vars })).toMatchObject({ status: "completed" });
  }, 45_000);
});

describe("destroy progress", () => {
  it("reports nothing for an environment nobody asked to destroy", async () => {
    const envName = freshEnv();
    expect(await destroyEnvironmentStatus(envName, { env: varsFor(envName) })).toBeUndefined();
    const res = await api(`/api/environments/${envName}/destroy`);
    expect(res.status).toBe(404);
  });

  it("returns the walk in flight rather than starting a second one", async () => {
    const envName = freshEnv();
    const vars = varsFor(envName);
    const run = await sendReceipt.trigger({ orderId: `${envName}-once`, to: "a@b.c" }, { env: vars });
    await run.result({ timeoutMs: 10_000 });

    const first = await destroyEnvironment(envName, { confirm: envName, env: vars, since: "2h" });
    const second = await destroyEnvironment(envName, { confirm: envName, env: vars, since: "2h" });
    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(second.destroyId).toBe(first.destroyId);

    const final = await awaitEnvironmentDestroy(envName, {
      confirm: envName,
      env: vars,
      since: "2h",
    });
    expect(final.destroyId).toBe(first.destroyId);
    expect(final.status).toBe("completed");
  }, 45_000);
});

describe("POST /api/environments/:name/destroy", () => {
  it("requires the API key", async () => {
    const res = await SELF.fetch(`${BASE}/api/environments/whatever/destroy`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("rejects a body whose confirm does not match the path", async () => {
    const mismatch = await api("/api/environments/branch-a/destroy", {
      method: "POST",
      body: JSON.stringify({ confirm: "branch-b" }),
    });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as { error: string }).error).toContain("branch-a");

    const malformed = await api("/api/environments/branch-a/destroy", {
      method: "POST",
      body: "{",
    });
    expect(malformed.status).toBe(400);
  });

  it("destroys the environment named in the path from production, not production's own", async () => {
    const envName = freshEnv();
    const vars = varsFor(envName);
    const run = await sendReceipt.trigger({ orderId: `${envName}-http`, to: "a@b.c" }, { env: vars });
    await run.result({ timeoutMs: 10_000 });
    // A run in the environment that serves the request, which must survive.
    const trigger = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "destroy-survivor", to: "a@b.c" } }),
    });
    const { runId: survivorId } = (await trigger.json()) as { runId: RunId };

    // Only production may name another environment: every other deployment
    // may destroy only its own.
    const production = createRunmillHandler();
    const prodVars = { RUNMILL: env.RUNMILL, RUNMILL_ENV: "production", RUNMILL_API_KEY: "k" };
    const fromProduction = (init: RequestInit = {}) =>
      production(
        new Request(`${BASE}/api/environments/${envName}/destroy`, {
          ...init,
          headers: { Authorization: "Bearer k" },
        }),
        prodVars
      ) as Promise<Response>;
    const notBoolean = await fromProduction({
      method: "POST",
      body: JSON.stringify({ confirm: envName, full: "yes" }),
    });
    expect(notBoolean.status).toBe(400);
    expect(((await notBoolean.json()) as { error: string }).error).toContain("full");
    const res = await fromProduction({
      method: "POST",
      body: JSON.stringify({ confirm: envName, since: "2h" }),
    });
    // Accepted, not finished: the walk runs on its own object.
    expect(res.status).toBe(202);
    const body = (await res.json()) as DestroyHandle;
    expect(body.environment).toBe(envName);
    expect(body.started).toBe(true);
    expect(body.status).toBe("running");

    const status = await fromProduction();
    expect(status.status).toBe(200);
    const { destroy } = (await status.json()) as { destroy: DestroyProgress };
    expect(destroy.destroyId).toBe(body.destroyId);

    const final = await awaitEnvironmentDestroy(envName, {
      confirm: envName,
      env: vars,
      since: "2h",
    });
    expect(final.destroyed.runs).toBeGreaterThanOrEqual(1);
    expect(await runs.get(run.runId, { env: vars })).toBeUndefined();

    // Another environment kept its own state.
    expect((await api(`/api/runs/${survivorId}`)).status).toBe(200);
  }, 45_000);

  it("refuses this deployment's own production environment without the flag", async () => {
    const handler = createRunmillHandler();
    const prodVars = {
      RUNMILL: env.RUNMILL,
      RUNMILL_ENV: "production",
      RUNMILL_API_KEY: "k",
    };
    const res = await handler(
      new Request(`${BASE}/api/environments/production/destroy`, {
        method: "POST",
        headers: { Authorization: "Bearer k" },
        body: JSON.stringify({ confirm: "production" }),
      }),
      prodVars
    );
    expect(res?.status).toBe(400);
    expect(((await res!.json()) as { error: string }).error).toContain("iKnowThisIsProduction");
  });
});
