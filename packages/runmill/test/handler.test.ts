/**
 * HTTP handler authentication, task triggers, run queries, waitpoint
 * completion, and WebSocket forwarding.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  ENGINE_FORMAT_VERSION,
  HEADERS,
  isBatchId,
  newBatchId,
  newRunId,
  type BatchDirectoryRow,
  type BatchId,
  type BatchMemberOutcome,
  type BatchProgress,
  type IndexRow,
  type RunSnapshot,
  type RunTrace,
  type WaitpointRow,
} from "@runmill/engine";
import { configureSdk } from "../src/config";
import { createRunmillHandler } from "../src/handler";
import { publicToken, reconcileSchedules, wait, withRunmill } from "../src/index";
import { awaitToken, batchEcho, batchImport } from "./fixtures/worker";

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

async function pollRunDetail(runId: string, pred: (run: RunSnapshot) => boolean): Promise<RunSnapshot> {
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

async function listRuns(path: string): Promise<IndexRow[]> {
  const res = await api(path);
  expect(res.status).toBe(200);
  return ((await res.json()) as { runs: IndexRow[] }).runs;
}

/** Index writes land after the run settles, so a listing assertion polls. */
async function pollRunsList(
  path: string,
  pred: (rows: IndexRow[]) => boolean
): Promise<IndexRow[]> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await listRuns(path);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`${path} never converged: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Watch one batch object's live progress, which is how the dashboard does. */
async function pollBatchProgress(
  batchId: BatchId,
  pred: (progress: BatchProgress) => boolean
): Promise<BatchProgress> {
  const deadline = Date.now() + 20_000;
  let last: unknown;
  for (;;) {
    const res = await api(`/api/batches/${batchId}`);
    if (res.status === 200) {
      const detail = (await res.json()) as { progress?: BatchProgress };
      last = detail.progress;
      if (detail.progress && pred(detail.progress)) return detail.progress;
    }
    if (Date.now() > deadline) {
      throw new Error(`batch ${batchId} never converged; last: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Page every settled outcome of a batch, walking the cursor to the end. */
async function pollOutcomes(
  batchId: BatchId,
  pred: (rows: BatchMemberOutcome[]) => boolean
): Promise<BatchMemberOutcome[]> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows: BatchMemberOutcome[] = [];
    let cursor: number | undefined;
    for (;;) {
      const qs = cursor === undefined ? "?limit=1" : `?cursor=${cursor}&limit=1`;
      const res = await api(`/api/batches/${batchId}/outcomes${qs}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as {
        outcomes: Array<BatchMemberOutcome & { outputJson?: string }>;
        cursor?: number;
      };
      for (const row of page.outcomes) {
        rows.push(
          row.ok
            ? { ...row, output: superjson.parse((row as { outputJson: string }).outputJson) }
            : row
        );
      }
      if (page.cursor === undefined) break;
      cursor = page.cursor;
    }
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`batch ${batchId} outcomes never converged`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * The batch directory is written when a batch seals, is canceled, and settles,
 * so a listing assertion polls until the transition it wants has landed.
 */
async function pollBatchList(
  pred: (rows: BatchDirectoryRow[]) => boolean
): Promise<BatchDirectoryRow[]> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await api("/api/batches");
    expect(res.status).toBe(200);
    const { batches: rows } = (await res.json()) as { batches: BatchDirectoryRow[] };
    if (pred(rows)) return rows;
    if (Date.now() > deadline) {
      throw new Error(`/api/batches never converged: ${JSON.stringify(rows)}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe("HTTP handler", () => {
  it("rejects missing or wrong API keys", async () => {
    const noKey = await SELF.fetch(`${BASE}/api/runs`);
    expect(noKey.status).toBe(401);
    const wrongKey = await SELF.fetch(`${BASE}/api/runs`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(wrongKey.status).toBe(401);
  });

  it("does not swallow non-runmill routes", async () => {
    const res = await SELF.fetch("https://app/unrelated");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("not found"); // the app's own 404, not JSON
  });

  it("triggers a task, reads run detail and logs, lists runs", async () => {
    const trigger = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "http-1", to: "a@b.c" } }),
    });
    expect(trigger.status).toBe(200);
    const { runId } = (await trigger.json()) as { runId: string };

    const run = await pollRunDetail(runId, (r) => r.status === "completed");
    expect(superjson.parse(run.output!)).toEqual({ sent: true, to: "a@b.c" });

    // The run's terminal index write is a duty sent after its status flips,
    // so the listing can trail the run object by a moment.
    const runs = await pollRunsList(`/api/runs?task=send-receipt&status=completed&since=1h`, (rows) =>
      rows.some((r) => r.runId === runId)
    );
    expect(runs.some((r) => r.runId === runId)).toBe(true);
  });

  it("caps the runs list at 1,000 rows a request and pages on with `after`", async () => {
    for (const limit of ["1001", "0", "2.5", "x"]) {
      const res = await api(`/api/runs?since=1h&limit=${limit}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("from 1 to 1000");
    }
    expect((await api(`/api/runs?since=1h&after=nope`)).status).toBe(400);
    // A window wider than one request's read budget (14 days is 1,008 index
    // objects on this layout, against 800) is answered, not refused: a
    // filter that matches nothing spends the budget and says where to read on.
    const wide = await api(`/api/runs?since=14d&task=no-such-task`);
    expect(wide.status).toBe(200);
    const widePage = (await wide.json()) as { runs: unknown[]; next?: string };
    expect(widePage.runs).toEqual([]);
    expect(widePage.next).toMatch(/^\d+$/);
    const rest = await api(`/api/runs?since=14d&task=no-such-task&after=${widePage.next}`);
    expect(rest.status).toBe(200);
    expect((await rest.json()) as { runs: unknown[]; next?: string }).toEqual({ runs: [] });

    const key = `page-${crypto.randomUUID().slice(0, 8)}`;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await api("/api/tasks/send-receipt/trigger", {
        method: "POST",
        body: JSON.stringify({ payload: { orderId: `${key}-${i}`, to: "p@b.c" }, concurrencyKey: key }),
      });
      ids.push(((await res.json()) as { runId: string }).runId);
    }
    for (const id of ids) await pollRunDetail(id, (r) => r.status === "completed");
    const all = await pollRunsList(`/api/runs?ckey=${key}&since=1h&status=completed`, (r) => r.length === 3);

    // Two pages of two: the first carries `next`, the second, short, does not.
    const first = (await (await api(`/api/runs?ckey=${key}&since=1h&status=completed&limit=2`)).json()) as {
      runs: IndexRow[];
      next?: string;
    };
    expect(first.runs.map((r) => r.runId)).toEqual(all.slice(0, 2).map((r) => r.runId));
    expect(first.next).toBe(`${first.runs[1]!.listedAt}:${first.runs[1]!.runId}`);
    const second = (await (
      await api(`/api/runs?ckey=${key}&since=1h&status=completed&limit=2&after=${first.next}`)
    ).json()) as { runs: IndexRow[]; next?: string };
    expect(second.runs.map((r) => r.runId)).toEqual([all[2]!.runId]);
    expect(second.next).toBeUndefined();

    // A cursor that is a time alone, the kind a page the read budget cut
    // short hands back, resumes below that time.
    const below = (await (
      await api(`/api/runs?ckey=${key}&since=1h&status=completed&after=${all[1]!.listedAt}`)
    ).json()) as { runs: IndexRow[]; next?: string };
    expect(below.runs.map((r) => r.runId)).toEqual(
      all.filter((r) => r.listedAt < all[1]!.listedAt).map((r) => r.runId)
    );
    for (const bad of [
      `${all[1]!.listedAt}:`,
      `${all[1]!.listedAt}:nope`,
      `${all[1]!.listedAt}:${all[1]!.runId}:`,
      `${all[1]!.listedAt}:${all[1]!.runId}:${all[1]!.listedAt}`,
      "-5",
      "1.5",
    ]) {
      const res = await api(`/api/runs?since=1h&after=${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as { error: string }).error, bad).toContain("list again without after");
    }
  });


  it("filters the runs list by concurrency key", async () => {
    const key = `ckey-${crypto.randomUUID().slice(0, 8)}`;
    const mine = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({
        payload: { orderId: key, to: "ck@b.c" },
        concurrencyKey: key,
      }),
    });
    const { runId } = (await mine.json()) as { runId: string };
    const other = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: `${key}-other`, to: "ck@b.c" } }),
    });
    const { runId: otherId } = (await other.json()) as { runId: string };
    await pollRunDetail(runId, (r) => r.status === "completed");
    await pollRunDetail(otherId, (r) => r.status === "completed");

    const rows = await pollRunsList(`/api/runs?ckey=${key}&since=1h`, (r) =>
      r.some((row) => row.runId === runId)
    );
    expect(rows.map((r) => r.runId)).toEqual([runId]);
    expect(rows[0]!.concurrencyKey).toBe(key);

    const none = await listRuns(`/api/runs?ckey=${key}-nobody&since=1h`);
    expect(none).toHaveLength(0);
  });

  it("scopes an idempotency key sent to the trigger route to its task", async () => {
    const key = `route:${crypto.randomUUID()}`;
    const trigger = (task: string, payload: unknown) =>
      api(`/api/tasks/${task}/trigger`, {
        method: "POST",
        body: JSON.stringify({ payload, idempotencyKey: key }),
      }).then(async (res) => {
        expect(res.status).toBe(200);
        return (await res.json()) as { runId: string; deduplicated?: boolean };
      });
    const a = await trigger("bulk-noop", null);
    const b = await trigger("batch-leaf", { row: 3 });
    expect(b.runId).not.toBe(a.runId);
    expect((await trigger("batch-leaf", { row: 4 })).runId).toBe(b.runId);
    // The run reports the caller's key, not the form the queue stores it in.
    const run = await pollRunDetail(b.runId, (r) => r.status === "completed");
    expect(run.idempotencyKey).toBe(key);
    // A key in the stored form's reserved prefix is the caller's mistake.
    const reserved = await api(`/api/tasks/bulk-noop/trigger`, {
      method: "POST",
      body: JSON.stringify({ payload: null, idempotencyKey: "task:1:x:y" }),
    });
    expect(reserved.status).toBe(400);
  });

  it("filters the runs list to root runs with root=1", async () => {
    const trigger = await api("/api/tasks/import-contacts/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orgId: `root-${crypto.randomUUID().slice(0, 8)}`, values: [1] } }),
    });
    const { runId } = (await trigger.json()) as { runId: string };
    await pollRunDetail(runId, (r) => r.status === "completed");

    // The child ran on its own row, and only it carries a parent.
    const children = await pollRunsList(`/api/runs?task=upsert-row&since=1h`, (r) => r.length > 0);
    expect(children.every((row) => row.parentRunId !== undefined)).toBe(true);
    expect(await listRuns(`/api/runs?task=upsert-row&root=1&since=1h`)).toHaveLength(0);

    const roots = await pollRunsList(`/api/runs?task=import-contacts&root=1&since=1h`, (r) =>
      r.some((row) => row.runId === runId)
    );
    expect(roots.every((row) => row.parentRunId === undefined)).toBe(true);
    // Any value other than "1" leaves parentage unfiltered.
    const unfiltered = await listRuns(`/api/runs?task=upsert-row&root=0&since=1h`);
    expect(unfiltered.length).toBeGreaterThan(0);
  });

  it("filters the runs list by schedule origin", async () => {
    const trigger = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "sched-filter", to: "s@b.c" } }),
    });
    const { runId } = (await trigger.json()) as { runId: string };
    await pollRunDetail(runId, (r) => r.status === "completed");

    // A hand-triggered run has no schedule origin, so no schedule matches it.
    await pollRunsList(`/api/runs?since=1h`, (r) => r.some((row) => row.runId === runId));
    for (const schedule of ["heartbeat", "no-such-schedule"]) {
      const rows = await listRuns(`/api/runs?schedule=${schedule}&since=1h`);
      expect(rows.some((row) => row.runId === runId)).toBe(false);
      expect(rows.every((row) => row.scheduleKey === schedule)).toBe(true);
    }
  });

  it("dedupes via idempotencyKey over HTTP", async () => {
    const first = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "http-idem", to: "x@y.z" }, idempotencyKey: "http-idem" }),
    });
    const a = (await first.json()) as { runId: string };
    await pollRunDetail(a.runId, (r) => r.status === "completed");
    const second = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { orderId: "DIFFERENT", to: "x@y.z" }, idempotencyKey: "http-idem" }),
    });
    const b = (await second.json()) as { runId: string; deduplicated: boolean };
    expect(b.runId).toBe(a.runId);
    expect(b.deduplicated).toBe(true);
  });

  it("routes a trigger body concurrencyKey onto the run", async () => {
    const res = await api("/api/tasks/send-receipt/trigger", {
      method: "POST",
      body: JSON.stringify({
        payload: { orderId: "http-lane", to: "a@b.c" },
        concurrencyKey: "org-http",
      }),
    });
    const { runId } = (await res.json()) as { runId: string };
    const run = await pollRunDetail(runId, (r) => r.status === "completed");
    expect(run.concurrencyKey).toBe("org-http");
  });

  it("gates disabled tasks with 403; force overrides; unknown task 404", async () => {
    const gated = await api("/api/tasks/prod-only/trigger", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(gated.status).toBe(403);

    const forced = await api("/api/tasks/prod-only/trigger", {
      method: "POST",
      body: JSON.stringify({ force: true }),
    });
    expect(forced.status).toBe(200);

    const unknown = await api("/api/tasks/nope/trigger", { method: "POST", body: "{}" });
    expect(unknown.status).toBe(404);
  });

  it("answers a trigger with a label the engine refuses with a 400 and the engine's message", async () => {
    const trigger = (extra: Record<string, unknown>) =>
      api("/api/tasks/expense/trigger", {
        method: "POST",
        body: JSON.stringify({ payload: { key: "label-check", amount: 1 }, ...extra }),
      });
    const key = await trigger({ idempotencyKey: "k".repeat(513) });
    expect(key.status).toBe(400);
    expect(((await key.json()) as { error: string }).error).toBe(
      "invalid idempotency key of 513 characters; expected at most 512"
    );
    const tag = await trigger({ tags: ["t".repeat(129)] });
    expect(tag.status).toBe(400);
    expect(((await tag.json()) as { error: string }).error).toMatch(/^invalid tag "t+"; expected 1 to 128 characters$/);
  });

  it("refuses a waitpoint id longer than 512 characters with a 400", async () => {
    const res = await api(`/api/waitpoints/${"w".repeat(513)}/complete`, {
      method: "POST",
      body: JSON.stringify({ approved: true }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/513 characters; expected at most 512/);
  });

  it("completes a waitpoint by stable id over HTTP", async () => {
    const trigger = await api("/api/tasks/expense/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { key: "expense-http-1", amount: 500 } }),
    });
    const { runId } = (await trigger.json()) as { runId: string };
    await pollRunDetail(runId, (r) => r.status === "waiting");

    // Waitpoint registration may finish after the run enters its waiting state.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const res = await api("/api/waitpoints/expense-http-1/complete", {
        method: "POST",
        body: JSON.stringify({ approved: true, by: "http-admin" }),
      });
      if (res.status === 200) break;
      if (Date.now() > deadline) throw new Error("waitpoint never completable");
      await new Promise((r) => setTimeout(r, 15));
    }

    const run = await pollRunDetail(runId, (r) => r.status === "completed");
    expect(superjson.parse(run.output!)).toBe("approved by http-admin");

    // The run consumed the first completion. Later ones are kept for a run
    // created before they arrived.
    const again = await api("/api/waitpoints/expense-http-1/complete", {
      method: "POST",
      body: JSON.stringify({ approved: false, by: "late" }),
    });
    expect(again.status).toBe(200);
    const third = await api("/api/waitpoints/expense-http-1/complete", {
      method: "POST",
      body: JSON.stringify({ approved: false, by: "later" }),
    });
    expect(third.status).toBe(200);
    const after = await pollRunDetail(runId, (r) => r.status === "completed");
    expect(superjson.parse(after.output!)).toBe("approved by http-admin");

    // An id keeps ten completions no run took, and refuses the eleventh.
    for (let i = 0; i < 10; i++) {
      const early = await api("/api/waitpoints/expense-http-unused/complete", {
        method: "POST",
        body: JSON.stringify({ approved: true, by: `early ${i}` }),
      });
      expect(early.status).toBe(200);
    }
    const refused = await api("/api/waitpoints/expense-http-unused/complete", {
      method: "POST",
      body: JSON.stringify({ approved: false, by: "later" }),
    });
    expect(refused.status).toBe(404);
  });

  it("forwards the run live-tail WS upgrade", async () => {
    const trigger = await api("/api/tasks/expense/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { key: "expense-ws-1", amount: 1 } }),
    });
    const { runId } = (await trigger.json()) as { runId: string };
    await pollRunDetail(runId, (r) => r.status === "waiting");

    const res = await api(`/api/runs/${runId}/stream`, {
      headers: { ...AUTH, Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const first = await new Promise<{ type: string }>((resolve) => {
      ws.addEventListener("message", (evt) =>
        resolve(JSON.parse(String((evt as MessageEvent).data)) as { type: string })
      );
    });
    expect(first.type).toBe("snapshot");
    ws.close();
  });
});

describe("run trace over HTTP", () => {
  const triggered = async (taskId: string, payload: unknown): Promise<string> => {
    const res = await api(`/api/tasks/${taskId}/trigger`, {
      method: "POST",
      body: JSON.stringify({ payload }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { runId: string }).runId;
  };

  const traceOf = async (path: string, headers: Record<string, string> = {}): Promise<RunTrace> => {
    const res = await SELF.fetch(`${BASE}${path}`, { headers: { ...AUTH, ...headers } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { trace: RunTrace }).trace;
  };

  it("returns spans, logs, and children for a completed run", async () => {
    const runId = await triggered("generate-report", { prompt: "one two three" });
    await pollRunDetail(runId, (r) => r.status === "completed");

    const trace = await traceOf(`/api/runs/${runId}/trace`);
    expect(trace.run.id).toBe(runId);
    expect(trace.run.status).toBe("completed");
    expect(trace.children).toEqual([]);
    expect(Array.isArray(trace.logs)).toBe(true);

    const attempt = trace.spans.find((span) => span.kind === "attempt");
    expect(attempt).toBeDefined();
    const steps = trace.spans.filter((span) => span.kind === "step");
    expect(steps.map((span) => span.name)).toEqual(expect.arrayContaining(["gather", "save"]));
    // The flat list links a step to the attempt that executed it.
    expect(steps.every((span) => span.parentId === attempt!.id)).toBe(true);
  });

  it("caps log lines with ?logs=", async () => {
    const runId = await triggered("reporter", { userId: "trace-logs" });
    await pollRunDetail(runId, (r) => r.status === "completed");

    const full = await traceOf(`/api/runs/${runId}/trace`);
    expect(full.logs.length).toBeGreaterThan(1);
    const capped = await traceOf(`/api/runs/${runId}/trace?logs=1`);
    expect(capped.logs).toHaveLength(1);
  });

  it("lets a run-scoped token read only its own run's trace", async () => {
    const runId = await triggered("send-receipt", { orderId: "trace-jwt-1", to: "a@b.c" });
    const otherId = await triggered("send-receipt", { orderId: "trace-jwt-2", to: "a@b.c" });
    await pollRunDetail(runId, (r) => r.status === "completed");
    const token = await publicToken(
      { run: runId },
      { env: env as unknown as Record<string, unknown>, expiresIn: "5m" }
    );

    const scoped = await traceOf(`/api/runs/${runId}/trace`, { Authorization: `Bearer ${token}` });
    expect(scoped.run.id).toBe(runId);

    const wrongRun = await SELF.fetch(`${BASE}/api/runs/${otherId}/trace`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(wrongRun.status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/runs/${runId}/trace`)).status).toBe(401);
  });

  it("answers 404 for an unknown run and 400 for a malformed id", async () => {
    expect((await api(`/api/runs/${newRunId()}/trace`)).status).toBe(404);
    expect((await api("/api/runs/not-a-run-id/trace")).status).toBe(400);
  });
});

describe("environment endpoint", () => {
  it("names the environment this deployment serves", async () => {
    const res = await api("/api/environment");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "sdktest",
      isProduction: false,
      // The storage format the engine writes, so an upgrade that moves it
      // (the one-way kind) can be told from one that does not.
      storageFormat: ENGINE_FORMAT_VERSION,
    });
  });

  it("requires the API key", async () => {
    expect((await SELF.fetch(`${BASE}/api/environment`)).status).toBe(401);
  });
});

describe("schedule kick over HTTP", () => {
  it("runs the tick and re-arms an armed schedule", async () => {
    await reconcileSchedules(env as unknown as Record<string, unknown>);
    const res = await api("/api/schedules/heartbeat/kick", { method: "POST" });
    expect(res.status).toBe(200);
    const { schedule } = (await res.json()) as {
      schedule: { id: string; taskId?: string; active: boolean; nextTick?: number };
    };
    expect(schedule.id).toBe("heartbeat");
    expect(schedule.taskId).toBe("heartbeat");
    expect(schedule.active).toBe(true);
    expect(schedule.nextTick).toBeGreaterThan(Date.now());
  });

  it("answers 404 for a schedule this environment never configured", async () => {
    const res = await api("/api/schedules/no-such-schedule/kick", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("requires the API key", async () => {
    const res = await SELF.fetch(`${BASE}/api/schedules/heartbeat/kick`, { method: "POST" });
    expect(res.status).toBe(401);
  });
});

describe("batch over the SDK", () => {
  it("batch.triggerAndWait with .with() keeps order and types", { timeout: 30_000 }, async () => {
    const run = await batchImport.trigger(
      { orgId: "acme", values: [7, 8, 9] },
      { env: env as unknown as Record<string, unknown> }
    );
    // Three children through a concurrency-1 queue crawl when the engine and
    // SDK suites share the machine, so the budget is generous.
    const output = await run.result({ timeoutMs: 25_000 });
    expect(output).toEqual(["acme-7", "acme-8", "acme-9"]);
  });

  it("batch.trigger outside a run returns before the children exist", { timeout: 30_000 }, async () => {
    const res = await SELF.fetch("https://app/batch-outside", {
      method: "POST",
      body: JSON.stringify({ rows: [11, 12, 13] }),
    });
    expect(res.status).toBe(200);
    const started = (await res.json()) as { batchId: BatchId; total: number };
    expect(isBatchId(started.batchId)).toBe(true);
    expect(started.total).toBe(3);

    // Creation proceeds in the background, so progress is what a caller
    // watches rather than a return value it never received.
    const progress = await pollBatchProgress(started.batchId, (p) => p.done);
    expect(progress.total).toBe(3);
    expect(progress.succeeded).toBe(3);
    expect(progress.failed).toBe(0);
    // Nobody is waiting on a fire-and-forget batch, so it settles outright.
    expect(progress.notified).toBe(true);
  });
});

describe("batch triggers over HTTP", () => {
  it("starts one batch of a task from a list of payloads", { timeout: 30_000 }, async () => {
    const res = await api("/api/tasks/signup/batch-trigger", {
      method: "POST",
      body: JSON.stringify({
        payloads: [{ email: "a@example.com" }, { email: "b@example.com", plan: "pro" }],
      }),
    });
    expect(res.status).toBe(200);
    const started = (await res.json()) as { batchId: BatchId; total: number };
    expect(isBatchId(started.batchId)).toBe(true);
    expect(started.total).toBe(2);

    const progress = await pollBatchProgress(started.batchId, (p) => p.done);
    expect(progress.succeeded).toBe(2);
    // The schema's default was applied before the payload reached the batch,
    // exactly as it is for a single trigger.
    const page = await pollOutcomes(started.batchId, (rows) => rows.length === 2);
    expect(page.map((row) => row.ok && (row.output as { plan: string }).plan)).toEqual([
      "free",
      "pro",
    ]);
  });

  it("reports the position of every payload the schema rejects", async () => {
    const res = await api("/api/tasks/signup/batch-trigger", {
      method: "POST",
      body: JSON.stringify({
        payloads: [{ email: "ok@example.com" }, { email: "nope" }, { email: 7 }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      issues: Array<{ index: number; issues: unknown[] }>;
    };
    // Positions, so a caller can fix the two bad rows rather than the batch.
    expect(body.issues.map((issue) => issue.index)).toEqual([1, 2]);
    expect(body.issues[0]!.issues.length).toBeGreaterThan(0);
    expect(body.error).toContain("1, 2");
  });

  it("rejects a body without a payloads array and an unknown task", async () => {
    const noArray = await api("/api/tasks/signup/batch-trigger", {
      method: "POST",
      body: JSON.stringify({ payloads: "all of them" }),
    });
    expect(noArray.status).toBe(400);
    const unknown = await api("/api/tasks/not-a-task/batch-trigger", {
      method: "POST",
      body: JSON.stringify({ payloads: [] }),
    });
    expect(unknown.status).toBe(404);
    const unauthorized = await SELF.fetch(`${BASE}/api/tasks/signup/batch-trigger`, {
      method: "POST",
      body: JSON.stringify({ payloads: [] }),
    });
    expect(unauthorized.status).toBe(401);
    // A disabled task refuses the batch before any member is streamed.
    const disabled = await api("/api/tasks/prod-only/batch-trigger", {
      method: "POST",
      body: JSON.stringify({ payloads: [null] }),
    });
    expect(disabled.status).toBe(403);
  });
});

describe("batches over HTTP", () => {
  it("returns the batch id, filters the runs list, lists the batch, and reads it", async () => {
    // One batch covers every read, because each of these tests would otherwise
    // start four more runs and poll the index grouping for them.
    const run = await batchEcho.trigger(
      { rows: [1, 2, 3] },
      { env: env as unknown as Record<string, unknown> }
    );
    const { batchId, outputs, total, succeeded, failed, canceled } = await run.result({
      timeoutMs: 25_000,
    });
    // The fixture walks the outcomes two at a time, so this also proves the
    // cursor reaches every member of a batch larger than one page.
    expect(outputs).toEqual([2, 4, 6]);
    expect({ total, succeeded, failed, canceled }).toEqual({
      total: 3,
      succeeded: 3,
      failed: 0,
      canceled: 0,
    });
    expect(batchId).toBeDefined();
    expect(isBatchId(batchId!)).toBe(true);

    // The runs list filter reaches the members and nothing else.
    const rows = await pollRunsList(`/api/runs?batch=${batchId}&since=1h`, (r) => r.length === 3);
    expect(rows.every((row) => row.batchKey === batchId)).toBe(true);
    expect(rows.every((row) => row.taskId === "batch-leaf")).toBe(true);
    expect(rows.map((r) => r.runId)).not.toContain(run.runId);

    const listed = await pollBatchList((l) =>
      l.some((b) => b.batchId === batchId && b.status === "settled")
    );
    const row = listed.find((b) => b.batchId === batchId)!;
    expect(row.total).toBe(3);
    expect(row.succeeded).toBe(3);
    expect(row.failed).toBe(0);
    expect(row.tasks).toEqual(["batch-leaf"]);
    expect(row.moreTasks).toBe(false);
    expect(row.createdAt).toBeLessThanOrEqual(row.updatedAt);
    expect(row.parentRunId).toBe(run.runId);

    const res = await api(`/api/batches/${batchId}`);
    expect(res.status).toBe(200);
    const detail = (await res.json()) as {
      batch: BatchDirectoryRow;
      runs: IndexRow[];
      progress?: BatchProgress;
      source: string;
    };
    expect(detail.batch.batchId).toBe(batchId);
    expect(detail.batch.total).toBe(3);
    expect(detail.source).toBe("object");
    expect(detail.runs.map((r) => r.runId).sort()).toEqual(rows.map((r) => r.runId).sort());
    // The batch object answers alongside the headline, which is what gives the
    // detail view live counters instead of only settled index rows.
    expect(detail.progress).toMatchObject({
      batchId,
      sealed: true,
      done: true,
      total: 3,
      created: 3,
      succeeded: 3,
      tasks: ["batch-leaf"],
    });
    expect(detail.progress!.parentRunId).toBe(run.runId);
  }, 40_000);

  it("rejects a malformed batch id rather than reading it as an empty batch", async () => {
    expect((await api("/api/runs?batch=bat_nope&since=1h")).status).toBe(400);
    expect((await api("/api/batches/bat_nope")).status).toBe(400);
  });

  it("answers 400 for a once step's start that is not a pending step entry", async () => {
    const start = (entry: unknown) =>
      api(`/api/runs/${newRunId()}/passes/1/starts`, {
        method: "POST",
        headers: { [HEADERS.ticket]: "tkt", "content-type": "application/json" },
        body: JSON.stringify({ entry }),
      });
    expect((await start(undefined)).status).toBe(400);
    expect((await start({ kind: "step", status: "pending", key: "k#0", id: "charge", attempts: 1 })).status).toBe(400);
    expect((await start({ kind: "step", status: "completed", key: "k#0", id: "charge", attempts: 1, startedAt: 1 })).status).toBe(400);
  });

  it("answers 404 for an id no object, row, or member run carries", async () => {
    // No object, no directory row, and no member index row: nothing anywhere
    // knows the id, which is the one case that can be answered as unknown.
    expect((await api(`/api/batches/${newBatchId()}`)).status).toBe(404);
  });

  it("requires the API key", async () => {
    expect((await SELF.fetch(`${BASE}/api/batches`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/batches/${newBatchId()}`)).status).toBe(401);
  });
});

describe("handler base path", () => {
  it("a handler that names no base path leaves the one a token's completion URL uses", async () => {
    try {
      createRunmillHandler({ basePath: "/api/jobs/" });
      createRunmillHandler();
      const token = await withRunmill(env as unknown as Record<string, unknown>, undefined, () =>
        wait.createToken({ timeout: "1h" })
      );
      expect(new URL(token.url, "https://app").pathname).toBe(
        `/api/jobs/api/waitpoints/${encodeURIComponent(token.id)}/complete`
      );
    } finally {
      configureSdk({ basePath: "/admin/runmill" });
    }
  });
});

describe("waitpoint directory over HTTP", () => {
  const findWaitpoint = async (tokenId: string): Promise<WaitpointRow | undefined> => {
    const res = await api("/api/waitpoints?limit=500");
    expect(res.status).toBe(200);
    const { waitpoints } = (await res.json()) as { waitpoints: WaitpointRow[] };
    return waitpoints.find((row) => row.tokenId === tokenId);
  };

  /** The directory is written after the call it follows, so reads converge. */
  const pollWaitpoint = async (
    tokenId: string,
    pred: (row: WaitpointRow | undefined) => boolean
  ): Promise<WaitpointRow | undefined> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const row = await findWaitpoint(tokenId);
      if (pred(row)) return row;
      if (Date.now() > deadline) {
        throw new Error(`waitpoint ${tokenId} never converged: ${JSON.stringify(row)}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it("requires the API key on both reads", async () => {
    expect((await SELF.fetch(`${BASE}/api/waitpoints`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/waitpoints/anything`)).status).toBe(401);
  });

  it("answers 404 for an id the directory does not list", async () => {
    const res = await api("/api/waitpoints/never-minted-here");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown waitpoint "never-minted-here"' });
  });

  it("lists a minted token, names the run that parks on it, and drops it on completion", async () => {
    const token = await withRunmill(env as unknown as Record<string, unknown>, undefined, () =>
      wait.createToken({ timeout: "1h" })
    );

    // Minting alone lists the token: nothing has parked on it yet.
    const minted = await pollWaitpoint(token.id, (row) => row !== undefined);
    expect(minted).toMatchObject({ tokenId: token.id, state: "outstanding" });
    expect(minted!.runId).toBeUndefined();
    expect(minted!.timeoutAt).toBeGreaterThan(Date.now());

    const single = await api(`/api/waitpoints/${encodeURIComponent(token.id)}`);
    expect(single.status).toBe(200);
    expect(await single.json()).toEqual({ waitpoint: minted, buffered: false });

    // A run parking on the id fills in the run and task columns.
    const run = await awaitToken.trigger(
      { token: { id: token.id } },
      { env: env as unknown as Record<string, unknown> }
    );
    const parked = await pollWaitpoint(token.id, (row) => row?.runId !== undefined);
    expect(parked).toMatchObject({ runId: run.runId, taskId: "await-token" });

    const completed = await api(`/api/waitpoints/${encodeURIComponent(token.id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ ok: true, by: "directory-test" }),
    });
    expect(completed.status).toBe(200);
    expect(await run.result({ timeoutMs: 10_000 })).toBe("approved by directory-test");

    // The delivered completion closes the token, so it leaves the listing.
    await pollWaitpoint(token.id, (row) => row === undefined);
    expect((await api(`/api/waitpoints/${encodeURIComponent(token.id)}`)).status).toBe(404);
  });

  it("lists a completion that arrived before any waiter as buffered", async () => {
    const token = await withRunmill(env as unknown as Record<string, unknown>, undefined, () =>
      wait.createToken()
    );
    const early = await api(`/api/waitpoints/${encodeURIComponent(token.id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ ok: true, by: "early" }),
    });
    expect(early.status).toBe(200);

    await pollWaitpoint(token.id, (row) => row?.state === "buffered");
    const res = await api(`/api/waitpoints/${encodeURIComponent(token.id)}`);
    const body = (await res.json()) as { waitpoint: WaitpointRow; buffered: boolean };
    expect(body.buffered).toBe(true);
    expect(body.waitpoint.state).toBe("buffered");

    // The first run to park consumes the held completion, which closes it.
    const run = await awaitToken.trigger(
      { token: { id: token.id } },
      { env: env as unknown as Record<string, unknown> }
    );
    expect(await run.result({ timeoutMs: 10_000 })).toBe("approved by early");
    await pollWaitpoint(token.id, (row) => row === undefined);
  });
});
