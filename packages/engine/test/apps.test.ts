/**
 * Passes that run in an app over HTTP. The fake app in the fixture speaks the
 * real protocol through `runPass`, so these cover the engine side end to end:
 * registration, dispatch, frames landing in the run's tables, sleeps across
 * passes, children and batches from an app pass, loss, refusal, cancel,
 * deadline detach, and ticket fencing.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  chaosFaults,
  deriveChildRunId,
  hashStepId,
  spawnMemoKey,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type AppManifest,
  type AppRecord,
  type AppTaskRoute,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { appControl, appCounters, appHold, appRegistry, counters } from "./fixtures/worker";
import { editRun, readRun } from "./fixtures/run-record";
import { MAX_ERROR_MESSAGE, MAX_ERROR_NAME } from "../src/serialize";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
  logs(): Promise<Array<{ level: string; message: string }>>;
  advanceClock(ms: number): Promise<void>;
  cancel(): Promise<{ canceled: boolean }>;
  passSpawnChildren(args: { pass: number; ticket: string; items: unknown[] }): Promise<void>;
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  configureQueue(args: { env: string; queue: string; config: { concurrency?: number } }): Promise<void>;
}

interface AppsStub {
  registerApp(args: { env: string; manifest: AppManifest; bypass?: string }): Promise<{ changed: boolean }>;
  listApps(args: { env: string }): Promise<AppRecord[]>;
  resolveAppTask(args: { env: string; taskId: string }): Promise<AppTaskRoute | undefined>;
  removeApp(args: { env: string; app: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `apps${++uniq}`;
  appControl.mode = "normal";
  appControl.deadlineOnce = undefined;
  appControl.deadlineAlways = false;
  appControl.residentMs = 5_000;
  appControl.calls = [];
  appControl.stepClockShift = undefined;
  appControl.stepStamps = [];
  appControl.ns = env.RUNMILL_APPS;
  appHold.release = undefined;
  appHold.reached = undefined;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL_APPS.get(env.RUNMILL_APPS.idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const hub = () => stub<AppsStub>(appsDOName(testEnv));

const manifest = (over: Partial<AppManifest> = {}): AppManifest => ({
  version: 1,
  app: "bots",
  url: "https://bots.test/api/runmill",
  deploymentId: "dpl_test",
  tasks: Object.keys(appRegistry).map((id) => ({
    id,
    kind: "task" as const,
    queue: id === "app-observant" ? "app-q" : id,
    hasSchema: false,
    retry: appRegistry[id]!.retry,
  })),
  queues: { "app-q": { concurrency: 2 } },
  ...over,
});

async function registerApp(over?: Partial<AppManifest>) {
  return hub().registerApp({ env: testEnv, manifest: manifest(over), bypass: "byp" });
}

async function trigger(taskId: string, payload: unknown): Promise<RunId> {
  const queue = manifest().tasks.find((t) => t.id === taskId)?.queue ?? taskId;
  const { runId } = await stub<QueueStub>(queueDOName(testEnv, queue)).enqueue({
    env: testEnv,
    queue,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

async function waitFor(
  runId: RunId,
  ok: (s: RunSnapshot) => boolean,
  what: string,
  timeoutMs = 20_000
): Promise<RunSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await run(runId).getState();
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`${runId} never reached ${what}; last status ${last?.status}, session ${last?.session?.state}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

const dispatchSpans = (trace: RunTrace) => trace.spans.filter((s) => s.kind === "dispatch");

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}
const completeToken = (key: string, value: unknown) =>
  stub<TokenStub>(tokenDOName(testEnv, key)).completeTokenById({
    env: testEnv,
    key,
    resultJson: superjson.stringify(value),
  });

describe("the app registry", () => {
  it("records an app, resolves its tasks, and keeps task ids unique", async () => {
    expect((await registerApp()).changed).toBe(true);
    expect((await registerApp()).changed).toBe(false);
    const apps = await hub().listApps({ env: testEnv });
    expect(apps.map((a) => a.app)).toEqual(["bots"]);
    expect(apps[0]!.hasBypass).toBe(true);
    expect(apps[0]!.tasks.map((t) => t.id)).toContain("app-observant");
    const route = await hub().resolveAppTask({ env: testEnv, taskId: "app-observant" });
    expect(route?.url).toBe("https://bots.test/api/runmill");
    expect(route?.bypass).toBe("byp");
    expect(route?.task.queue).toBe("app-q");
    expect(await hub().resolveAppTask({ env: testEnv, taskId: "nope" })).toBeUndefined();
    await expect(
      hub().registerApp({
        env: testEnv,
        manifest: manifest({ app: "other", tasks: [manifest().tasks[0]!] }),
      })
    ).rejects.toThrow(/already served by app "bots"/);
    await expect(
      hub().registerApp({
        env: testEnv,
        manifest: manifest({ app: "other", tasks: [{ id: "simple", kind: "task", queue: "simple", hasSchema: false }] }),
      })
    ).rejects.toThrow(/registered in this Worker/);
    expect(await hub().removeApp({ env: testEnv, app: "bots" })).toBe(true);
    expect(await hub().resolveAppTask({ env: testEnv, taskId: "app-observant" })).toBeUndefined();
  });

  it("refuses a queue concurrency that is not a whole number of at least 1, before storing it", async () => {
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      await expect(registerApp({ queues: { "app-q": { concurrency } } })).rejects.toThrow(
        /queue "app-q": concurrency must be a whole number of at least 1/
      );
      await expect(
        stub<QueueStub>(queueDOName(testEnv, "app-q")).configureQueue({ env: testEnv, queue: "app-q", config: { concurrency } })
      ).rejects.toThrow(/queue "app-q": concurrency must be a whole number of at least 1/);
    }
    expect(await hub().listApps({ env: testEnv })).toEqual([]);
    await registerApp();
    expect((await hub().listApps({ env: testEnv })).map((a) => a.app)).toEqual(["bots"]);
  });
});

describe("a pass that runs in an app", () => {
  it("lands every frame in the run's own tables", async () => {
    await registerApp();
    const runId = await trigger("app-observant", { n: 21 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ doubled: 42 });
    expect(done.queueName).toBe("app-q");
    expect(done.steps.map((s) => [s.id, s.status])).toEqual([["double", "completed"]]);
    expect(superjson.parse(done.metadata.phase!)).toBe("working");
    expect(superjson.parse(done.metadata.events!)).toEqual(["doubled"]);
    expect(done.streams.progress).toEqual(["half", "done"]);
    expect(done.session?.state).toBe("ended");
    expect(done.session?.app).toBe("bots");
    expect(done.session?.region).toBe("test");
    expect(done.session?.deploymentId).toBe("dpl_test");
    const logs = await run(runId).logs();
    expect(logs.map((l) => `${l.level}:${l.message}`)).toEqual(["info:app starting", "warn:app done"]);
    const trace = await run(runId).getTrace();
    expect(trace.run.app).toBe("bots");
    const dispatch = dispatchSpans(trace);
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]!.status).toBe("completed");
    expect(dispatch[0]!.meta?.session).toBe("ended");
    expect(dispatch[0]!.parentId).toBe("attempt:1");
    expect(trace.spans.filter((s) => s.kind === "step").map((s) => s.name)).toEqual(["double"]);
    // The pass request itself carried the signed begin body.
    expect(appControl.calls).toHaveLength(1);
    expect(appControl.calls[0]!.taskId).toBe("app-observant");
    expect(appControl.calls[0]!.pass).toBe(1);
  });

  it("parks on a sleep and continues in a second pass without re-running steps", async () => {
    await registerApp();
    appControl.residentMs = 0; // every wait parks
    const runId = await trigger("app-sleeper", { n: 1 });
    const parked = await waitFor(runId, (s) => s.status === "waiting", "waiting");
    expect(parked.session?.state).toBe("ended");
    expect(appCounters["app-sleeper.first"]).toBe(1);
    await run(runId).advanceClock(2_000);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(3);
    expect(appCounters["app-sleeper.first"]).toBe(1);
    expect(appCounters["app-sleeper.second"]).toBe(1);
    expect(appControl.calls.map((c) => c.pass)).toEqual([1, 2]);
    // The second pass began from the memo the first one recorded.
    expect(appControl.calls[1]!.memo.map((e) => [e.id, e.status])).toEqual([
      ["first", "completed"],
      ["$sleep", "pending"],
    ]);
    const trace = await run(runId).getTrace();
    expect(dispatchSpans(trace)).toHaveLength(2);
    // Each pass settled: the first parked, the second finished.
    expect(trace.spans.filter((s) => s.kind === "interrupted")).toEqual([]);
    expect(done.interrupted).toBeUndefined();
  });

  it("closes each step's and wait's span, at the clock the app stamps on its step frames", async () => {
    await registerApp();
    appControl.residentMs = 0;
    // The app's clock runs ten minutes ahead of the engine's, so a span
    // closed at the engine's own time would show it.
    appControl.stepClockShift = 600_000;
    const runId = await trigger("app-sleeper", { n: 1 });
    await waitFor(runId, (s) => s.status === "waiting", "waiting");
    await run(runId).advanceClock(2_000);
    await waitFor(runId, (s) => s.status === "completed", "completed");
    const spans = (await run(runId).getTrace()).spans.filter((s) => s.kind === "step" || s.kind === "wait");
    expect(spans.map((s) => [s.kind, s.name, s.status])).toEqual([
      ["step", "first", "completed"],
      ["wait", "$sleep", "completed"],
      ["step", "second", "completed"],
    ]);
    // Each span ends at the stamp on the frame that settled its entry.
    const settledAt = (key: unknown) =>
      appControl.stepStamps.find((f) => f.key === key && f.status === "completed")?.at;
    for (const s of spans) {
      expect(s.endedAt, s.name).toBe(settledAt(s.meta?.memoKey));
      expect(s.endedAt, s.name).toBeGreaterThanOrEqual(s.startedAt);
    }
  });

  it("shows a pass cut off between its session ending and its settle", async () => {
    await registerApp();
    appControl.residentMs = 0;
    const runId = await trigger("app-sleeper", { n: 1 });
    await waitFor(runId, (s) => s.status === "waiting", "waiting");
    // What a reset during an app pass's settle leaves (an output being
    // spilled, say): the session ended, which comes first, and nothing of
    // the settle written, so the pass log has not recorded it as settled.
    const object = stub<DurableObjectStub>(runDOName(testEnv, runId));
    await runInDurableObject(object, async (_i, state) => {
      editRun(state, (run) => {
        run.status = "running";
        delete run.passLog.end;
      });
    });
    await runInDurableObject(object, async (_i, state) => {
      try {
        state.abort("reset during the settle");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    const seen = await waitFor(runId, () => true, "read");
    expect(seen.session?.state).toBe("ended");
    expect(seen.interrupted?.map((p) => p.pass)).toEqual([1]);
  });

  it("spawns children in the Worker and in the app, and settles on both", async () => {
    await registerApp();
    const runId = await trigger("app-parent", { n: 5 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toEqual({
      local: { ok: true, output: 10 },
      remote: { ok: true, output: { doubled: 10 } },
    });
    const trace = await run(runId).getTrace();
    expect(trace.children.map((c) => c.taskId).sort()).toEqual(["app-observant", "simple"]);
    expect(trace.children.every((c) => c.waited)).toBe(true);
  });

  // The spawn lands and its reply is held, so the first child finishes and
  // reports before the app pass has written the entry for it. The run keeps
  // that completion and applies it where the app pass meets the wait: in a
  // resident wait, and in the park when the wait does not stay resident.
  for (const resident of [true, false]) {
    it(`wakes on a child that settled before the app registered the wait (${resident ? "resident" : "parked"})`, async () => {
      appControl.residentMs = resident ? 5_000 : 0;
      await registerApp();
      setChaosInjector(testEnv, {
        seed: 7,
        rate: 1,
        methods: ["enqueueMany"],
        modes: ["delay-after"],
        delayMs: 2_000,
        maxFaults: 1,
      });
      const runId = await trigger("app-parent", { n: 4 });
      const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
      expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["enqueueMany"]);
      expect(superjson.parse(done.output!)).toEqual({
        local: { ok: true, output: 8 },
        remote: { ok: true, output: { doubled: 8 } },
      });
      // The child whose spawn reply was held finished before its entry existed.
      const early = [];
      for (const entry of done.steps.filter((e) => e.id.startsWith("$token:$child:"))) {
        const child = await run(entry.tokenId!.slice("$child:".length) as RunId).getState();
        if (child.taskId === "simple") early.push(child.finishedAt! < entry.createdAt);
      }
      expect(early).toEqual([true]);
    });
  }

  // The spawn lands and its reply is lost, so the app's `$spawn` step fails
  // with the child already enqueued and is retried on a later pass. That pass
  // derives the same child id the first one did, so the retry finds the child
  // rather than starting a second one.
  it("retries a spawn whose reply was lost onto the same child", async () => {
    await registerApp();
    setChaosInjector(testEnv, {
      seed: 8,
      rate: 1,
      roles: ["queue"],
      methods: ["enqueueMany"],
      modes: ["after"],
      maxFaults: 1,
    });
    const tag = `${testEnv}-app-lost`;
    const runId = await trigger("app-spawn-counted", { tag });
    await waitFor(
      runId,
      (s) => s.steps.some((e) => e.id === "$spawn" && e.attempts >= 1 && e.status === "pending"),
      "a failed spawn attempt"
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["enqueueMany"]);
    await run(runId).advanceClock(6_000);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toBe(tag);
    expect(counters[`count-only.${tag}`]).toBe(1);
    const trace = await run(runId).getTrace();
    expect(trace.children.map((c) => c.runId)).toEqual([
      await deriveChildRunId(
        runId,
        "count-only",
        spawnMemoKey({ taskId: "count-only" }, { payload: superjson.stringify({ tag }) }),
        0
      ),
    ]);
  });

  it("runs a batch from an app pass", async () => {
    await registerApp();
    const runId = await trigger("app-batch", { ns: [1, 2, 3] });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toEqual({ total: 3, outputs: [2, 4, 6] });
  });

  it("fails the run when the app's task throws", async () => {
    await registerApp();
    const runId = await trigger("app-fails", null);
    const done = await waitFor(runId, (s) => s.status === "failed", "failed");
    expect(done.error?.message).toBe("app task failed");
    expect(done.session?.state).toBe("ended");
  });

  it("parks a task nothing serves as pending-version", async () => {
    const runId = await trigger("app-observant", { n: 1 });
    const parked = await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    expect(parked.session).toBeUndefined();
  });
});

describe("an app task's dataRole stamp", () => {
  const withRole = (dataRole: "viewer" | "operator" | "admin") =>
    manifest({ tasks: manifest().tasks.map((t) => (t.id === "app-observant" ? { ...t, dataRole } : t)) });

  it("is admin until the first pass reads the manifest, then the manifest's", async () => {
    await hub().registerApp({ env: testEnv, manifest: withRole("viewer"), bypass: "byp" });
    const runId = await trigger("app-observant", { n: 2 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(done.dataRole).toBe("viewer");
  });

  it("takes the environment's default for a manifest that names none", async () => {
    await registerApp();
    const runId = await trigger("app-observant", { n: 3 });
    expect((await waitFor(runId, (s) => s.status === "completed", "completed")).dataRole).toBe("operator");
  });

  it("stays admin for a run parked before any pass and canceled, whatever the app says later", async () => {
    // Nothing serves the task yet, so the run parks without a pass.
    const runId = await trigger("app-observant", { n: 4 });
    const parked = await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    expect(parked.dataRole).toBe("admin");
    await run(runId).cancel();
    await hub().registerApp({ env: testEnv, manifest: withRole("viewer"), bypass: "byp" });
    const canceled = await waitFor(runId, (s) => s.status === "canceled", "canceled");
    expect(canceled.dataRole).toBe("admin");
  });

  it("keeps a replay's stricter floor through its first pass", async () => {
    await hub().registerApp({ env: testEnv, manifest: withRole("viewer"), bypass: "byp" });
    // A source stamped admin: a run of the same task that parked before any
    // pass and was canceled.
    const source = `run_rd-src-${crypto.randomUUID().slice(0, 8)}` as RunId;
    const sourceStub = stub<{ start(a: object): Promise<RunSnapshot> }>(runDOName(testEnv, source));
    await hub().removeApp({ env: testEnv, app: "bots" });
    await sourceStub.start({ env: testEnv, runId: source, taskId: "app-observant", payload: superjson.stringify({ n: 5 }) });
    await run(source).cancel();
    expect((await run(source).getState()).dataRole).toBe("admin");
    await hub().registerApp({ env: testEnv, manifest: withRole("viewer"), bypass: "byp" });
    const queue = "app-q";
    const { runId } = await stub<{ enqueue(i: object): Promise<{ runId: RunId }> }>(queueDOName(testEnv, queue)).enqueue({
      env: testEnv,
      queue,
      taskId: "app-observant",
      payload: superjson.stringify({ n: 6 }),
      replayOf: source,
    });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(done.dataRole).toBe("admin");
  });
});

describe("an app's errors", () => {
  // An app on an SDK that does not cut its errors sends them whole; the
  // engine cuts them as it cuts its own, wherever the app reports one.
  afterEach(() => {
    appControl.inflateErrors = undefined;
  });
  const cut = (max: number) => expect.stringMatching(new RegExp(`^.{${max}}… \\[\\d+ more characters cut\\]$`, "s"));
  const bounded = { name: cut(MAX_ERROR_NAME), message: cut(MAX_ERROR_MESSAGE) };

  it("are cut on a failed outcome, the name to its cap", async () => {
    await registerApp();
    appControl.inflateErrors = { name: 1_000, message: 20_000 };
    const runId = await trigger("app-fails", null);
    const done = await waitFor(runId, (s) => s.status === "failed", "failed");
    expect(done.error).toMatchObject(bounded);
  });

  it("are cut on a step's error", async () => {
    await registerApp();
    appControl.inflateErrors = { name: 1_000, message: 20_000 };
    const runId = await trigger("app-step-fails", null);
    const done = await waitFor(runId, (s) => s.status === "failed", "failed");
    expect(done.steps.find((s) => s.id === "fails")?.error).toMatchObject(bounded);
  });

  it("are cut on the attempt a body retry ends", async () => {
    await registerApp();
    appControl.inflateErrors = { name: 1_000, message: 20_000 };
    const runId = await trigger("app-retries-once", { key: testEnv });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(done.attempts?.[0]?.error).toMatchObject(bounded);
  });
});

describe("a pass that stays resident in a wait", () => {
  it("holds the process through a token wait and continues in the same pass", async () => {
    await registerApp();
    const loginsBefore = appCounters["app-2fa.login"] ?? 0;
    const runId = await trigger("app-2fa", { token: "code-for-alice" });
    const waiting = await waitFor(
      runId,
      (s) => s.status === "waiting" && s.session?.state === "attached",
      "waiting while attached"
    );
    expect(waiting.steps.map((e) => [e.id, e.status])).toEqual([
      ["login", "completed"],
      ["$token:code-for-alice", "pending"],
    ]);
    expect(appCounters["app-2fa.login"]).toBe(loginsBefore + 1);
    expect(await completeToken("code-for-alice", { code: "4242" })).toBe(true);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("code:4242");
    // One invocation carried the whole run: login, the wait, and the finish.
    expect(appControl.calls).toHaveLength(1);
    expect(appCounters["app-2fa.login"]).toBe(loginsBefore + 1);
    const trace = await run(runId).getTrace();
    expect(dispatchSpans(trace)).toHaveLength(1);
    const wait = trace.spans.find((s) => s.kind === "wait")!;
    expect(wait.status).toBe("completed");
    expect(wait.endedAt).toBeDefined();
  });

  it("sleeps in place when the sleep fits the budget", async () => {
    await registerApp();
    const runId = await trigger("app-nap", null);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual([1, 1]);
    expect(appControl.calls).toHaveLength(1);
    expect(done.steps.map((e) => [e.id, e.status])).toEqual([
      ["a", "completed"],
      ["$sleep", "completed"],
      ["b", "completed"],
    ]);
  });

  it("parks the wait when it outlives the budget, and finishes in a later pass", async () => {
    await registerApp();
    appControl.residentMs = 300;
    const loginsBefore = appCounters["app-2fa.login"] ?? 0;
    const runId = await trigger("app-2fa", { token: "code-for-bob" });
    const parked = await waitFor(
      runId,
      (s) => s.status === "waiting" && s.session?.state === "ended",
      "parked after the budget"
    );
    expect(parked.steps.find((e) => e.id === "login")?.status).toBe("completed");
    expect(appControl.calls).toHaveLength(1);
    expect(await completeToken("code-for-bob", { code: "1111" })).toBe(true);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("code:1111");
    expect(appControl.calls).toHaveLength(2);
    // The second pass replayed the login from the memo rather than running it.
    expect(appCounters["app-2fa.login"]).toBe(loginsBefore + 1);
  });

  it("keeps a completion that lands before the body reaches its wait", async () => {
    await registerApp();
    const runId = await trigger("app-2fa", { token: "code-early", slowLogin: true });
    await waitFor(runId, (s) => s.session?.state === "attached", "attached");
    // The login step is still running; the code arrives now.
    expect(await completeToken("code-early", { code: "0000" })).toBe(true);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("code:0000");
    expect(appControl.calls).toHaveLength(1);
  });

  it("stops polling when the run is canceled mid-wait", async () => {
    await registerApp();
    const runId = await trigger("app-2fa", { token: "code-never" });
    await waitFor(runId, (s) => s.status === "waiting" && s.session?.state === "attached", "waiting");
    expect((await run(runId).cancel()).canceled).toBe(true);
    const after = await run(runId).getState();
    expect(after.status).toBe("canceled");
    expect(after.session?.state).toBe("ended");
    // A late completion does not resume it. Nothing waiting takes it, so it
    // is held for the next run to park on the id, and this run stays canceled.
    expect(await completeToken("code-never", { code: "late" })).toBe(true);
    expect((await run(runId).getState()).status).toBe("canceled");
  });
});

describe("a keyless production engine", () => {
  it("fails the pass with a configuration error instead of signing it with the open-mode placeholder", async () => {
    // The test worker binds no key. Only an environment named production is
    // outside open mode, so this one runs there, under a task id of its own.
    testEnv = "production";
    await registerApp();
    const runId = await trigger("app-observant", { n: 3 });
    try {
      const parked = await waitFor(runId, (s) => s.session?.state === "failed", "a failed session");
      expect(parked.status).not.toBe("completed");
      const dispatch = dispatchSpans(await run(runId).getTrace());
      expect(dispatch[0]!.error?.message).toContain("RUNMILL_SIGNING_KEY");
      expect(appControl.calls.some((c) => c.runId === runId)).toBe(false);
    } finally {
      await run(runId).cancel();
      await hub().removeApp({ env: testEnv, app: "bots" });
    }
  });
});

describe("a pass the app does not finish", () => {
  it("is dispatched again after the app answers with an error", async () => {
    await registerApp();
    appControl.mode = "reject-once";
    const runId = await trigger("app-observant", { n: 2 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ doubled: 4 });
    const dispatch = dispatchSpans(await run(runId).getTrace());
    expect(dispatch.map((s) => s.status)).toEqual(["failed", "completed"]);
    expect(dispatch[0]!.error?.message).toMatch(/answered 503/);
    expect(dispatch[0]!.meta?.session).toBe("failed");
  });

  it("never follows a redirect a pass is answered with: the pass fails, and the next one runs", async () => {
    await registerApp();
    appControl.redirects = [];
    appControl.mode = "redirect-once";
    const runId = await trigger("app-observant", { n: 3 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ doubled: 6 });
    // Every pass went out asking not to be redirected, the redirected one included.
    expect(appControl.redirects.length).toBeGreaterThanOrEqual(2);
    expect(appControl.redirects.every((r) => r === "manual")).toBe(true);
    const dispatch = dispatchSpans(await run(runId).getTrace());
    expect(dispatch.map((s) => s.status)).toEqual(["failed", "completed"]);
    expect(dispatch[0]!.error?.message).toMatch(/redirect \(307\), which is not followed/);
  });

  it("is dispatched again after the app goes silent", async () => {
    await registerApp();
    appControl.mode = "silent-once";
    const runId = await trigger("app-observant", { n: 3 });
    await waitFor(runId, (s) => s.session?.state === "attached", "attached");
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toEqual({ doubled: 6 });
    const dispatch = dispatchSpans(await run(runId).getTrace());
    expect(dispatch.map((s) => s.meta?.session)).toEqual(["lost", "ended"]);
    expect(appControl.calls.map((c) => c.pass)).toEqual([1, 2]);
  });

  it("detaches before a step that would not fit the invocation and continues in the next one", async () => {
    await registerApp();
    appControl.deadlineOnce = Date.now() + 1_000; // inside the 15s detach margin
    const runId = await trigger("app-steps", null);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual([1, 1, 1]);
    expect(appCounters["app-steps.a"]).toBe(1);
    expect(appControl.calls.map((c) => c.pass)).toEqual([1, 2]);
    // The first pass ran nothing: it detached at its first step.
    expect(appControl.calls[1]!.memo).toEqual([]);
    expect(done.session?.pass).toBe(2);
  });

  it("backs off an app that detaches without ever completing a step", async () => {
    await registerApp();
    appControl.deadlineAlways = true;
    const ranBefore = appCounters["app-steps.a"] ?? 0;
    const runId = await trigger("app-steps", null);
    await waitFor(runId, (s) => s.session !== undefined, "dispatched");
    // Without the backoff the engine would invoke again the instant each
    // pass detached, which is hundreds of passes in this window.
    await new Promise((r) => setTimeout(r, 1_500));
    const snap = await run(runId).getState();
    expect(snap.status).toBe("running");
    expect(appControl.calls.length).toBeGreaterThanOrEqual(2);
    expect(appControl.calls.length).toBeLessThan(12);
    expect(appCounters["app-steps.a"] ?? 0).toBe(ranBefore);
    // Once the app can make progress, the run finishes on its next pass.
    appControl.deadlineAlways = false;
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 30_000);
    // The counters are shared across tests, so the outputs are one past what
    // earlier tests left, and each step ran exactly once.
    expect(superjson.parse(done.output!)).toEqual([ranBefore + 1, ranBefore + 1, ranBefore + 1]);
  });

  it("aborts the app's pass when the run is canceled", async () => {
    await registerApp();
    let reached: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    appHold.reached = () => reached();
    const runId = await trigger("app-hang", null);
    await atHold;
    const attached = await waitFor(runId, (s) => s.session?.state === "attached", "attached");
    expect(attached.status).toBe("running");
    expect((await run(runId).cancel()).canceled).toBe(true);
    const after = await run(runId).getState();
    expect(after.status).toBe("canceled");
    expect(after.session?.state).toBe("ended");
    // The task saw the abort through its signal and unwound on its own.
    await new Promise((r) => setTimeout(r, 100));
    expect(appHold.release).toBeDefined();
  });

  it("refuses a ticket from a pass that is over", async () => {
    await registerApp();
    const runId = await trigger("app-observant", { n: 1 });
    await waitFor(runId, (s) => s.status === "completed", "completed");
    const begin = appControl.calls[0]!;
    await expect(
      run(runId).passSpawnChildren({ pass: begin.pass, ticket: begin.ticket, items: [] })
    ).rejects.toThrow(/stale pass ticket/);
    await expect(
      run(runId).passSpawnChildren({ pass: 99, ticket: "nope", items: [] })
    ).rejects.toThrow(/stale pass ticket/);
  });
});

describe("retention of a run the engine Worker does not register", () => {
  it("uses the engine's global period for a task an app serves", async () => {
    await registerApp();
    const runId = await trigger("app-n-steps", { n: 1 });
    await waitFor(runId, (s) => s.status === "completed", "completed");
    const deadline = Date.now() + 15_000;
    let pruneAt: number | undefined;
    while ((pruneAt = (await runInDurableObject(run(runId) as never, async (_i, state) => readRun(state)))?.pruneAt) === undefined) {
      if (Date.now() > deadline) throw new Error("run never got a deletion time");
      await new Promise((r) => setTimeout(r, 20));
    }
    // TestRunmillApps sets no retention: completed runs are kept 14 days.
    const keptFor = Number(pruneAt) - Date.now();
    expect(keptFor).toBeGreaterThan(14 * 86_400_000 - 60_000);
    expect(keptFor).toBeLessThanOrEqual(14 * 86_400_000);
  });
});
