/**
 * The pre-deploy check over HTTP, and an app registration bringing back the
 * runs that parked because nothing served their task.
 *
 * The engine suite covers the grouping and the wake paths on the objects
 * themselves; these cover the route, its paging, filter and auth, the queue
 * directory reaching a queue no configuration names, and the Worker's half of
 * an app registration, end to end through `PUT /api/apps`.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { ENGINE_FORMAT_VERSION, queueDOName, retryDOCall, type PreflightReport, type RunId, type RunSnapshot } from "@runmill/engine";
import { appHandler } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (ok(last)) return last;
    } catch {
      // Not there yet.
    }
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const runState = async (runId: string): Promise<RunSnapshot> => {
  const res = await api(`/api/runs/${runId}`);
  if (!res.ok) throw new Error(`run ${runId}: ${res.status}`);
  return ((await res.json()) as { run: RunSnapshot }).run;
};

const page = async (query = ""): Promise<PreflightReport> => {
  const res = await api(`/api/preflight${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as PreflightReport;
};

/** Every page of one check, the way the CLI reads them. */
const preflight = async (tasks: string[] = []): Promise<PreflightReport[]> => {
  const pages: PreflightReport[] = [];
  let cursor: string | undefined;
  do {
    const params = new URLSearchParams();
    for (const task of tasks) params.append("task", task);
    if (cursor !== undefined) params.set("cursor", cursor);
    params.set("limit", "3");
    pages.push(await page(`?${params}`));
    cursor = pages.at(-1)!.next;
  } while (cursor !== undefined);
  return pages;
};

const taskIn = (pages: PreflightReport[], taskId: string) =>
  pages.flatMap((p) => p.tasks).filter((t) => t.taskId === taskId);

/** Enqueue straight onto a queue shard, the way a run queued earlier sits there. */
const enqueue = (shardKey: string, taskId: string, payload: unknown) =>
  retryDOCall(() => {
    // A fresh stub per attempt: the pool may swap the object's module between
    // files, which invalidates a stub taken before.
    const queue = env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(env.RUNMILL_ENV, shardKey))) as unknown as {
      enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
    };
    return queue.enqueue({ env: env.RUNMILL_ENV, queue: shardKey, taskId, payload: superjson.stringify(payload) });
  });

describe("GET /api/preflight", () => {
  it("needs the admin key", async () => {
    const res = await SELF.fetch(`${BASE}/api/preflight`);
    expect(res.status).toBe(401);
  });

  it("refuses a page size out of range", async () => {
    expect((await api("/api/preflight?limit=0")).status).toBe(400);
    expect((await api("/api/preflight?limit=1001")).status).toBe(400);
    expect((await api("/api/preflight?limit=two")).status).toBe(400);
  });

  it("counts a parked run on its task, filtered by task, across pages", async () => {
    const triggered = await api("/api/tasks/onboarding-drip/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { userId: "preflight" } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    await until(() => runState(runId), (r) => r.status === "waiting", "the drip to park");

    const pages = await preflight(["onboarding-drip"]);
    // Three shards a page over every configured queue: more than one page.
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages.slice(0, -1)) expect(p.shards).toBe(3);
    expect(pages.at(-1)!.next).toBeUndefined();
    const found = taskIn(pages, "onboarding-drip");
    expect(found).toHaveLength(1);
    const drip = found[0]!;
    expect(pages[0]!.env).toBe(env.RUNMILL_ENV);
    // Every page says which storage format the deployed engine writes.
    for (const p of pages) {
      expect((p as PreflightReport & { storageFormat?: number }).storageFormat).toBe(ENGINE_FORMAT_VERSION);
    }
    expect(drip.inFlight).toBeGreaterThanOrEqual(1);
    expect(drip.waiting).toBeGreaterThanOrEqual(1);
    // The two-day sleep is the longest wait the task has to go.
    expect(drip.lastResumeAt! - pages[0]!.checkedAt).toBeGreaterThan(47 * 3_600_000);

    // Repeated and comma-separated filters both narrow the same way.
    const both = await preflight(["onboarding-drip,no-such-task", "also-missing"]);
    expect(both.flatMap((p) => p.tasks).map((t) => t.taskId)).toEqual(["onboarding-drip"]);
    const none = await preflight(["no-such-task"]);
    expect(none.flatMap((p) => p.tasks)).toEqual([]);
  });

  it("says which requested task ids the deployment serves, so a typo is not read as no runs", async () => {
    const pages = await preflight(["onboarding-drip", "onboarding-dirp"]);
    for (const p of pages) expect(p.knownTasks).toEqual(["onboarding-drip"]);
    // Without a filter there is nothing to look up.
    expect((await page("?limit=3")).knownTasks).toBeUndefined();
  });

  it("reaches runs on a queue no configuration names, through the queue directory", async () => {
    // A task this deployment removed, on its own default queue: neither is in
    // the Worker's config any more, which is where its runs wait.
    const { runId } = await enqueue("retired-lane", "retired-task", { n: 1 });
    await until(() => runState(runId), (r) => r.status === "pending-version", "pending-version");
    const found = taskIn(await preflight(["retired-task"]), "retired-task");
    expect(found).toHaveLength(1);
    // It was dispatched, so it is in flight, though it never ran a step.
    expect(found[0]).toMatchObject({ inFlight: 1, notStarted: 0, pendingVersion: 1 });
    // Nothing serves it any more, and it still has runs: a task draining.
    expect((await preflight(["retired-task"]))[0]!.knownTasks).toEqual([]);
    await api(`/api/runs/${runId}/cancel`, { method: "POST" });
  });
});

describe("an app registration", () => {
  it("puts the runs of the tasks it serves back in line, on the shard that holds them", async () => {
    // Nothing serves the app's tasks once the app is gone. The trigger route
    // refuses an unknown task, so the runs are enqueued the way runs already
    // queued before the app went away would be: one on a plain queue, and
    // one on the second shard of a sharded queue, and one on the last shard
    // of a queue the Worker configures rather than the app.
    await api("/api/apps/bots", { method: "DELETE" });
    const echo = await enqueue("app-lane", "app-echo", { text: "came back" });
    const fan = await enqueue("app-fan#1", "app-fanout", { n: 21 });
    const wide = await enqueue("app-wide#2", "app-wide", { n: 5 });
    for (const { runId } of [echo, fan, wide]) {
      const parked = await until(() => runState(runId), (r) => r.status === "pending-version", "pending-version");
      expect(parked.pendingVersion?.since).toBeLessThanOrEqual(Date.now());
    }

    // They were dispatched, so the check counts them in flight.
    const before = await preflight(["app-echo", "app-fanout", "app-wide"]);
    for (const taskId of ["app-echo", "app-fanout", "app-wide"]) {
      expect(taskIn(before, taskId)[0]).toMatchObject({ inFlight: 1, pendingVersion: 1, notStarted: 0 });
    }

    // Their shards' first check is a minute out, so only the registration
    // can bring them back inside this test.
    const registered = await api("/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest: appHandler.manifest() }),
    });
    expect(registered.status).toBe(200);
    const echoed = await until(() => runState(echo.runId), (r) => r.status === "completed", "echo completed");
    expect(superjson.parse(echoed.output!)).toEqual({ echoed: "CAME BACK" });
    expect(echoed.pendingVersion).toBeUndefined();
    const fanned = await until(() => runState(fan.runId), (r) => r.status === "completed", "fanout completed");
    expect(superjson.parse(fanned.output!)).toEqual({ doubled: 42 });
    const widened = await until(() => runState(wide.runId), (r) => r.status === "completed", "wide completed");
    expect(superjson.parse(widened.output!)).toEqual({ tripled: 15 });
  });
});
