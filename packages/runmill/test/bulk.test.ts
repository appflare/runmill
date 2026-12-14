/**
 * Bulk actions over the three surfaces that expose them: the SDK namespace,
 * the HTTP routes, and the typed browser client. The engine suite proves what
 * the action object does; these tests prove that each surface starts the right
 * action, reports its live progress, and refuses a malformed request instead of
 * acting on a guess.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isBulkId, newBulkId, newRunId, type BulkDetail, type BulkDirectoryRow, type RunId } from "@runmill/engine";
import { bulk, runs } from "../src/index";
import { createClient } from "../src/client/index";
import { bulkGate, bulkTarget } from "./fixtures/worker";
import type * as jobs from "./fixtures/worker";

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

const client = createClient<typeof jobs>({
  url: BASE,
  apiKey: "rm_test_key",
  fetch: (input, init) => SELF.fetch(input, init),
});

/**
 * Bindings pointing at an environment of this test's own. The SDK reads the
 * name from `RUNMILL_ENV`, so a unique one isolates an action from every run
 * the rest of the suite has left in the shared environment.
 */
const ownEnv = () => ({
  ...(env as unknown as Record<string, unknown>),
  RUNMILL_ENV: `sdkbulk-${crypto.randomUUID().slice(0, 8)}`,
});

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  let last: unknown;
  for (;;) {
    const value = await fn();
    last = value;
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const runStatus = async (runId: RunId, vars: unknown) =>
  (await runs.get(runId, { env: vars }))?.status;

/** Trigger one target run and wait for it to finish. */
async function completedTarget(tag: string, vars: unknown): Promise<RunId> {
  const run = await bulkTarget.trigger({ tag }, { env: vars });
  await waitFor(
    () => runStatus(run.runId, vars),
    (status) => status === "completed"
  );
  return run.runId;
}

/** Trigger one target run and wait until it is parked on its token. */
async function parkedTarget(key: string, vars: unknown): Promise<RunId> {
  const run = await bulkGate.trigger({ key }, { env: vars });
  await waitFor(
    () => runStatus(run.runId, vars),
    (status) => status === "waiting"
  );
  // The run reads as waiting before its index row does, and a filter action
  // resolves against the index. Wait for the row the filter will see.
  await waitFor(
    () => runs.list({ env: vars, task: "bulk-gate", status: "waiting", since: "1h" }).then((p) => p.runs),
    (rows) => rows.some((row) => row.runId === run.runId)
  );
  return run.runId;
}

const finished = (bulkId: `bulk_${string}`, vars: unknown) =>
  waitFor(
    () => bulk.get(bulkId, { env: vars, limit: 100 }),
    (detail) =>
      detail !== undefined &&
      (detail.bulk.status === "completed" || detail.bulk.status === "aborted")
  ) as Promise<BulkDetail>;

describe("bulk actions through the SDK", () => {
  it("cancels a selection and reports every outcome", async () => {
    const vars = ownEnv();
    const live = await parkedTarget(`sdk-cancel-${crypto.randomUUID().slice(0, 6)}`, vars);
    const done = await completedTarget("sdk-cancel-done", vars);
    const missing = newRunId();

    const { bulkId } = await bulk.cancel([live, done, missing], {
      env: vars,
      name: "stop the imports",
    });
    expect(isBulkId(bulkId)).toBe(true);

    const detail = await finished(bulkId, vars);
    expect(detail.bulk.status).toBe("completed");
    expect(detail.bulk.displayName).toBe("stop the imports");
    expect(detail.bulk.matched).toBe(3);
    // The live run was stopped and the unknown id got a cancellation record its
    // first dispatch would honour. Only the run that had already finished is a
    // skip, because only that one was asked for something already true.
    expect(detail.bulk.done).toBe(2);
    expect(detail.bulk.skipped).toBe(1);
    expect(detail.bulk.failed).toBe(0);
    expect(detail.members.map((m) => m.reason)).toEqual([
      undefined,
      "already-terminal",
      undefined,
    ]);
    expect(detail.members.map((m) => m.detail)).toEqual([
      undefined,
      undefined,
      "canceled-before-start",
    ]);
    expect(await runStatus(live, vars)).toBe("canceled");
    expect(await runStatus(done, vars)).toBe("completed");

    // The directory lists what the action did, without opening it.
    const listing = await bulk.list({ env: vars });
    expect(listing).toHaveLength(1);
    expect(listing[0]).toMatchObject({ bulkId, kind: "cancel", status: "completed", done: 2 });
  });

  it("replays a selection and links each target to the run it created", async () => {
    const vars = ownEnv();
    const sources = [
      await completedTarget("sdk-replay-1", vars),
      await completedTarget("sdk-replay-2", vars),
    ];

    const { bulkId } = await bulk.replay(sources, { env: vars });
    const detail = await finished(bulkId, vars);
    expect(detail.bulk.status).toBe("completed");
    expect(detail.bulk.done).toBe(2);
    // No name was given, so the label is the kind and the final count.
    expect(detail.bulk.displayName).toBe("Replay 2 runs");

    for (const [i, member] of detail.members.entries()) {
      expect(member.outcome).toBe("done");
      expect(member.taskId).toBe("bulk-target");
      const created = member.createdRunId!;
      await waitFor(
        () => runStatus(created, vars),
        (status) => status === "completed"
      );
      const replayed = await runs.get(created, { env: vars });
      expect(replayed!.replayOf).toBe(sources[i]);
    }
  });

  it("resolves a filter, holds it, and acts only once confirmed", async () => {
    const vars = ownEnv();
    const target = await completedTarget("sdk-filter", vars);
    const other = await parkedTarget(`sdk-filter-other-${crypto.randomUUID().slice(0, 6)}`, vars);

    const { bulkId } = await bulk.replay(
      { filter: { taskId: "bulk-target", since: Date.now() - 60_000, until: Date.now() + 60_000 } },
      { env: vars }
    );
    const held = await waitFor(
      () => bulk.get(bulkId, { env: vars }),
      (detail) => detail !== undefined && detail.bulk.status === "awaiting-confirmation"
    );
    // The other task's run is in the window but not in the filter.
    expect(held!.bulk.matched).toBe(1);
    expect(held!.members[0]!.runId).toBe(target);
    expect(held!.bulk.pending).toBe(1);

    await bulk.confirm(bulkId, { env: vars });
    const detail = await finished(bulkId, vars);
    expect(detail.bulk.done).toBe(1);
    expect(await runStatus(other, vars)).toBe("waiting");
  });

  it("aborts a filter action before it touches anything", async () => {
    const vars = ownEnv();
    const target = await parkedTarget(`sdk-abort-${crypto.randomUUID().slice(0, 6)}`, vars);
    const { bulkId } = await bulk.cancel(
      { filter: { taskId: "bulk-gate", since: Date.now() - 60_000, until: Date.now() + 60_000 } },
      { env: vars }
    );
    await waitFor(
      () => bulk.get(bulkId, { env: vars }),
      (detail) => detail !== undefined && detail.bulk.status === "awaiting-confirmation"
    );

    const aborted = await bulk.abort(bulkId, { env: vars });
    expect(aborted!.status).toBe("aborted");
    expect(aborted!.skipped).toBe(aborted!.matched);
    expect(await runStatus(target, vars)).toBe("waiting");
  });

  it("refuses a malformed selection before it reaches the action", async () => {
    const vars = ownEnv();
    await expect(bulk.cancel([], { env: vars })).rejects.toThrow(/at least one run id/);
    await expect(
      bulk.cancel(["not-a-run-id" as RunId], { env: vars })
    ).rejects.toThrow(/malformed/);
  });

  it("reports nothing for an id no action ever used", async () => {
    const vars = ownEnv();
    expect(await bulk.get(newBulkId(), { env: vars })).toBeUndefined();
    expect(await bulk.confirm(newBulkId(), { env: vars })).toBeUndefined();
    expect(await bulk.list({ env: vars })).toEqual([]);
  });
});

describe("bulk actions over HTTP", () => {
  const post = (body: unknown) =>
    api("/api/bulk", { method: "POST", body: JSON.stringify(body) });

  it("starts a selection, reports progress, and pages its targets", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const first = await completedTarget("http-a", vars);
    const second = await completedTarget("http-b", vars);

    const res = await post({ kind: "replay", runIds: [first, second] });
    expect(res.status).toBe(200);
    const { bulkId } = (await res.json()) as { bulkId: `bulk_${string}` };
    expect(isBulkId(bulkId)).toBe(true);

    const detail = await waitFor(
      async () => {
        const page = await api(`/api/bulk/${bulkId}`);
        expect(page.status).toBe(200);
        return (await page.json()) as BulkDetail;
      },
      (body) => body.bulk.status === "completed"
    );
    expect(detail.bulk.matched).toBe(2);
    expect(detail.bulk.done).toBe(2);
    expect(detail.members.map((m) => m.runId)).toEqual([first, second]);
    for (const member of detail.members) expect(member.createdRunId).toBeDefined();

    // A page smaller than the action walks the cursor to the end.
    const paged = (await (await api(`/api/bulk/${bulkId}?limit=1`)).json()) as BulkDetail;
    expect(paged.members).toHaveLength(1);
    expect(paged.cursor).toBe(1);

    const listed = (await (await api("/api/bulk?limit=500")).json()) as {
      actions: BulkDirectoryRow[];
    };
    expect(listed.actions.some((action) => action.bulkId === bulkId)).toBe(true);
  });

  it("starts a filter action and gates it on confirmation", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const parked = await parkedTarget(`http-gate-${crypto.randomUUID().slice(0, 6)}`, vars);

    const res = await post({
      kind: "cancel",
      name: "stop the gates",
      filter: {
        taskId: "bulk-gate",
        status: "waiting",
        since: Date.now() - 60_000,
        until: Date.now() + 60_000,
      },
    });
    expect(res.status).toBe(200);
    const { bulkId } = (await res.json()) as { bulkId: `bulk_${string}` };

    const held = await waitFor(
      async () => (await (await api(`/api/bulk/${bulkId}`)).json()) as BulkDetail,
      (body) => body.bulk.status === "awaiting-confirmation"
    );
    // Other files leave runs in this environment, so the assertion is that the
    // filter resolved the right kind of run and included the one just parked.
    expect(held.bulk.displayName).toBe("stop the gates");
    expect(held.bulk.matched).toBeGreaterThanOrEqual(1);
    expect(held.members.some((m) => m.runId === parked)).toBe(true);
    for (const member of held.members) expect(member.state).toBe("pending");

    const confirmed = await api(`/api/bulk/${bulkId}/confirm`, { method: "POST" });
    expect(confirmed.status).toBe(200);
    expect(((await confirmed.json()) as { bulk: { status: string } }).bulk.status).toBe("acting");

    await waitFor(
      async () => (await (await api(`/api/bulk/${bulkId}`)).json()) as BulkDetail,
      (body) => body.bulk.status === "completed"
    );
    expect(await runStatus(parked, vars)).toBe("canceled");
  });

  it("aborts an action over HTTP", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const parked = await parkedTarget(`http-abort-${crypto.randomUUID().slice(0, 6)}`, vars);
    const res = await post({
      kind: "cancel",
      filter: { taskId: "bulk-gate", since: Date.now() - 60_000, until: Date.now() + 60_000 },
    });
    const { bulkId } = (await res.json()) as { bulkId: `bulk_${string}` };
    await waitFor(
      async () => (await (await api(`/api/bulk/${bulkId}`)).json()) as BulkDetail,
      (body) => body.bulk.status === "awaiting-confirmation"
    );

    const aborted = await api(`/api/bulk/${bulkId}/abort`, { method: "POST" });
    expect(aborted.status).toBe(200);
    const body = (await aborted.json()) as { bulk: { status: string; skipped: number; matched: number } };
    expect(body.bulk.status).toBe("aborted");
    expect(body.bulk.skipped).toBe(body.bulk.matched);
    expect(await runStatus(parked, vars)).toBe("waiting");
  });

  it("rejects a body that names no usable action", async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ runIds: [newRunId()] }, /kind must be/],
      [{ kind: "delete", runIds: [newRunId()] }, /kind must be/],
      [{ kind: "cancel" }, /exactly one of runIds or filter/],
      [{ kind: "cancel", runIds: [newRunId()], filter: {} }, /exactly one of runIds or filter/],
      [{ kind: "cancel", runIds: "run_1" }, /runIds must be an array/],
      [{ kind: "cancel", runIds: [] }, /at least one run/],
      [{ kind: "cancel", runIds: ["nope"] }, /runIds\[0\] is not a run id/],
      [{ kind: "cancel", name: "", runIds: [newRunId()] }, /name must be/],
      [{ kind: "cancel", filter: [] }, /filter must be an object/],
      [{ kind: "cancel", filter: { task: "x" } }, /unknown fields: task/],
      [{ kind: "cancel", filter: { status: "sleeping" } }, /status must be one of/],
      [{ kind: "cancel", filter: { since: "1h" } }, /since must be an epoch/],
      [{ kind: "cancel", filter: { since: 2, until: 1 } }, /until must not be before/],
      [{ kind: "cancel", filter: { batchKey: "nope" } }, /must be a batch id/],
      [{ kind: "cancel", filter: { rootOnly: "yes" } }, /rootOnly must be a boolean/],
    ];
    for (const [body, message] of cases) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(message);
    }

    const malformed = await api("/api/bulk", { method: "POST", body: "{oops" });
    expect(malformed.status).toBe(400);
  });

  it("answers 400 for a malformed id and 404 for an unknown one", async () => {
    for (const path of ["/api/bulk/nope", "/api/bulk/nope/confirm", "/api/bulk/nope/abort"]) {
      const res = await api(path, { method: path.endsWith("nope") ? "GET" : "POST" });
      expect(res.status).toBe(400);
    }
    const unknown = newBulkId();
    expect((await api(`/api/bulk/${unknown}`)).status).toBe(404);
    expect((await api(`/api/bulk/${unknown}/confirm`, { method: "POST" })).status).toBe(404);
    expect((await api(`/api/bulk/${unknown}/abort`, { method: "POST" })).status).toBe(404);
  });

  it("requires the API key on every bulk route", async () => {
    const wrong = { Authorization: "Bearer wrong-key" };
    const id = newBulkId();
    const calls: Array<[string, RequestInit]> = [
      ["/api/bulk", { method: "POST", body: "{}" }],
      ["/api/bulk", { method: "GET" }],
      [`/api/bulk/${id}`, { method: "GET" }],
      [`/api/bulk/${id}/confirm`, { method: "POST" }],
      [`/api/bulk/${id}/abort`, { method: "POST" }],
    ];
    for (const [path, init] of calls) {
      const res = await SELF.fetch(`${BASE}${path}`, { ...init, headers: wrong });
      expect(res.status).toBe(401);
    }
  });
});

describe("bulk actions through the typed client", () => {
  it("starts, reads, and lists an action", async () => {
    const vars = env as unknown as Record<string, unknown>;
    const source = await completedTarget("client-bulk", vars);

    const { bulkId } = await client.bulk.replay([source], { name: "client replay" });
    const detail = await waitFor(
      () => client.bulk.get(bulkId),
      (body) => body !== undefined && body.bulk.status === "completed"
    );
    expect(detail!.bulk.displayName).toBe("client replay");
    expect(detail!.members[0]!.createdRunId).toBeDefined();

    const listing = await client.bulk.list({ limit: 500 });
    expect(listing.some((action) => action.bulkId === bulkId)).toBe(true);
    expect(await client.bulk.get(newBulkId())).toBeUndefined();
  });

  it("aborts an action it started from a filter", async () => {
    const vars = env as unknown as Record<string, unknown>;
    await parkedTarget(`client-abort-${crypto.randomUUID().slice(0, 6)}`, vars);
    const { bulkId } = await client.bulk.cancel({
      filter: { taskId: "bulk-gate", since: Date.now() - 60_000, until: Date.now() + 60_000 },
    });
    await waitFor(
      () => client.bulk.get(bulkId),
      (body) => body !== undefined && body.bulk.status === "awaiting-confirmation"
    );
    const aborted = await client.bulk.abort(bulkId);
    expect(aborted.status).toBe("aborted");
  });
});
