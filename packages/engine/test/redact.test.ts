/**
 * Redacted views of run data, and the `dataRole` stamp.
 *
 * Every projection is an allowlist: the tests give each shape every field it
 * has, plus fields it doesn't have yet at every level, and check that the
 * redacted view holds exactly the fields it names. A field added to a shape
 * later fails here until someone decides whether a viewer may see it.
 *
 * A run object sends a socket the view the handler put on its upgrade; a
 * missing view is redacted. A redacted socket gets the snapshot redacted, a
 * status frame without its output or error message, and no log, stream or
 * metadata frame, while a full socket on the same run gets everything.
 *
 * A run is stamped with its task's `dataRole` on the write that creates it,
 * and a replay keeps its source's stamp when that is stricter.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  effectiveDataRole,
  HEADERS,
  redactAlertActivity,
  redactAlertGroup,
  redactBatchOutcome,
  redactBulkMember,
  redactBulkRecord,
  redactAppRecord,
  redactBatchDetail,
  redactRunnerInstance,
  RUN_STATUSES,
  redactBatchDirectoryRow,
  redactBatchProgress,
  redactBulkDirectoryRow,
  redactIndexRow,
  redactPreflightReport,
  redactQueueInfo,
  redactQueuesMetrics,
  redactRunsMetrics,
  redactWaitpointRow,
  redactRunFrame,
  redactRunSnapshot,
  redactTrace,
  runDOName,
  stricterRole,
  tagRow,
  viewOf,
  type AlertGroupRow,
  type AppRecord,
  type BatchDirectoryRow,
  type BatchProgress,
  type BulkDirectoryRow,
  type IndexRow,
  type PreflightReport,
  type PreflightTask,
  type PreflightVersion,
  type QueuesMetrics,
  type RunnerInstance,
  type RunsMetrics,
  type RunsSeriesPoint,
  type RunStatus,
  type TaskDurationStats,
  type WaitpointRow,
  type BulkRecord,
  type RunId,
  type RunHeader,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

/** Every key path of a JSON value, arrays collapsed to `[]`. */
function paths(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => paths(v, `${at}[]`));
  if (value === null || typeof value !== "object") return [at];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) out.push(...paths(v, at === "" ? k : `${at}.${k}`));
  return out;
}

/** `value` with a field no shape has yet added to every object in it, at every depth. */
function withNewFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withNewFields) as T;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = { addedLater: "SECRET-new" };
  for (const [k, v] of Object.entries(value)) out[k] = withNewFields(v);
  return out as T;
}

const SECRET = /SECRET/;

const error = { name: "TypeError", message: "SECRET-message", stack: "SECRET-stack" };
const version = { id: "v1", tag: "t", source: "worker" as const };

/** A snapshot with every field set, the data fields holding a marker. */
const fullRun = (): RunSnapshot => ({
  id: "run_x" as RunId,
  taskId: "kyc",
  status: "failed",
  payloadJson: superjson.stringify({ passport: "SECRET-payload" }),
  output: superjson.stringify("SECRET-output"),
  error,
  runAttempts: 2,
  steps: [
    {
      key: "k1",
      id: "lookup",
      kind: "step",
      seq: 0,
      status: "completed",
      attempts: 1,
      result: superjson.stringify("SECRET-result"),
      error,
      resumeAt: 5,
      tokenId: "tok",
      aborted: false,
      startedAt: 4,
      startId: "SECRET-start-id",
      createdAt: 3,
      bodyAttempt: 1,
    },
  ],
  metadata: { "user:4711": superjson.stringify("SECRET-meta") },
  tags: ["user:4711"],
  streams: { tokens: ["SECRET-chunk", "SECRET-chunk"] },
  replayOf: "run_y" as RunId,
  concurrencyKey: "ck",
  idempotencyKey: "ik",
  queueName: "q",
  retry: { maxAttempts: 3, backoff: "exponential", minDelayMs: 1, maxDelayMs: 2 },
  parentRunId: "run_p" as RunId,
  rootRunId: "run_r" as RunId,
  batchId: "batch_b" as RunSnapshot["batchId"],
  createdAt: 1,
  dequeuedAt: 2,
  startedAt: 3,
  finishedAt: 9,
  attempts: [{ attempt: 1, startedAt: 3, endedAt: 4, error }],
  pendingVersion: { since: 7 },
  session: {
    pass: 1,
    attempt: 1,
    app: "billing",
    appUrl: "https://app",
    deploymentId: "d",
    region: "weur",
    instance: "i",
    state: "failed",
    dispatchedAt: 1,
    attachedAt: 2,
    lastSeenAt: 3,
    endedAt: 4,
    error: "SECRET-session-error",
  },
  version: { started: version, latest: version, history: [{ pass: 1, at: 1, version }] },
  drift: [{ kind: "reordered" as never, stepIds: ["a"], count: 1, pass: 1, lastPass: 2, at: 3, version, previousVersion: version }],
  interrupted: [{ pass: 1, attempt: 1, startedAt: 1, foundAt: 2 }],
  dataRole: "admin",
});

describe("a redacted run snapshot", () => {
  it("keeps exactly what §6.2 lists", () => {
    expect(redactRunSnapshot(fullRun())).toEqual({
      id: "run_x",
      taskId: "kyc",
      status: "failed",
      runAttempts: 2,
      tags: ["user:4711"],
      replayOf: "run_y",
      concurrencyKey: "ck",
      idempotencyKey: "ik",
      queueName: "q",
      parentRunId: "run_p",
      rootRunId: "run_r",
      batchId: "batch_b",
      createdAt: 1,
      dequeuedAt: 2,
      startedAt: 3,
      finishedAt: 9,
      dataRole: "admin",
      error: { name: "TypeError" },
      retry: { maxAttempts: 3, backoff: "exponential", minDelayMs: 1, maxDelayMs: 2 },
      attempts: [{ attempt: 1, startedAt: 3, endedAt: 4, error: { name: "TypeError" } }],
      steps: [
        {
          key: "k1",
          id: "lookup",
          kind: "step",
          seq: 0,
          status: "completed",
          attempts: 1,
          createdAt: 3,
          resumeAt: 5,
          tokenId: "tok",
          aborted: false,
          startedAt: 4,
          bodyAttempt: 1,
          error: { name: "TypeError" },
        },
      ],
      pendingVersion: { since: 7 },
      session: {
        pass: 1,
        attempt: 1,
        app: "billing",
        appUrl: "https://app",
        deploymentId: "d",
        region: "weur",
        instance: "i",
        state: "failed",
        dispatchedAt: 1,
        attachedAt: 2,
        lastSeenAt: 3,
        endedAt: 4,
      },
      version: { started: version, latest: version, history: [{ pass: 1, at: 1, version }] },
      drift: [{ kind: "reordered", stepIds: ["a"], count: 1, pass: 1, lastPass: 2, at: 3, version, previousVersion: version }],
      interrupted: [{ pass: 1, attempt: 1, startedAt: 1, foundAt: 2 }],
      metadataKeys: ["user:4711"],
      streamChunks: { tokens: 2 },
      redacted: [
        "payload",
        "output",
        "error.message",
        "error.stack",
        "attempts.error.message",
        "session.error",
        "steps.result",
        "steps.error.message",
        "metadata",
        "streams",
      ],
    });
  });

  it("keeps a field added to the snapshot later out, at every depth (the allowlist test)", () => {
    const before = new Set(paths(redactRunSnapshot(fullRun())));
    const later = withNewFields(fullRun());
    // `metadata` and `streams` are keyed by name, not by field: a new key
    // there is another stream, not a field of the shape.
    later.metadata = fullRun().metadata;
    later.streams = fullRun().streams;
    const after = redactRunSnapshot(later);
    expect(JSON.stringify(after)).not.toMatch(SECRET);
    // The new field appears nowhere, and nothing else changed.
    expect(new Set(paths(after))).toEqual(before);
  });

  it("copies rather than shares what it keeps", () => {
    const run = fullRun();
    const view = redactRunSnapshot(run);
    run.tags.push("later");
    expect(view.tags).toEqual(["user:4711"]);
  });
});

describe("the other redacted shapes", () => {
  const trace = (): RunTrace => ({
    run: { id: "run_x" as RunId, taskId: "kyc", status: "completed", createdAt: 1, startedAt: 2, finishedAt: 3, app: "a", dataRole: "admin" },
    spans: [
      {
        id: "s1",
        parentId: "attempt:1",
        kind: "step",
        name: "lookup",
        startedAt: 1,
        endedAt: 2,
        attempt: 1,
        status: "failed",
        error,
        resultJson: "SECRET-result",
        childRunId: "run_c" as RunId,
        meta: { memoKey: "k", pass: 1, codeVersion: "v1", url: "SECRET-meta" },
      },
    ],
    logs: [{ seq: 1, pass: 1, level: "info", message: "SECRET-log", at: 1 }],
    children: [{ runId: "run_c" as RunId, taskId: "t", createdAt: 1, waited: true }],
    truncated: false,
    versions: [{ pass: 1, at: 1, version }],
  });

  it("a trace keeps its spans' frame and the listed meta keys, and counts its log lines", () => {
    expect(redactTrace(trace())).toEqual({
      run: { id: "run_x", taskId: "kyc", status: "completed", createdAt: 1, startedAt: 2, finishedAt: 3, app: "a", dataRole: "admin" },
      spans: [
        {
          id: "s1",
          parentId: "attempt:1",
          kind: "step",
          name: "lookup",
          startedAt: 1,
          endedAt: 2,
          attempt: 1,
          status: "failed",
          childRunId: "run_c",
          error: { name: "TypeError" },
          meta: { memoKey: "k", pass: 1, codeVersion: "v1" },
        },
      ],
      children: [{ runId: "run_c", taskId: "t", createdAt: 1, waited: true }],
      truncated: false,
      versions: [{ pass: 1, at: 1, version }],
      logCount: 1,
      redacted: ["spans.resultJson", "spans.error.message", "spans.meta", "logs"],
    });
    const later = redactTrace(withNewFields(trace()));
    expect(JSON.stringify(later)).not.toMatch(SECRET);
    expect(new Set(paths(later))).toEqual(new Set(paths(redactTrace(trace()))));
  });

  it("a batch outcome keeps its member's identity, outcome and error name", () => {
    const row = { ordinal: 0, taskId: "kyc", runId: "run_m" as RunId, ok: false, outputJson: "SECRET-out", error, dataRole: "admin" as const };
    expect(redactBatchOutcome(row)).toEqual({
      ordinal: 0,
      taskId: "kyc",
      runId: "run_m",
      ok: false,
      dataRole: "admin",
      error: { name: "TypeError" },
      redacted: ["outputJson", "error.message"],
    });
    expect(JSON.stringify(redactBatchOutcome(withNewFields(row)))).not.toMatch(SECRET);
  });

  it("a bulk member and record lose their error messages", () => {
    const member = {
      ordinal: 1,
      runId: "run_a" as RunId,
      taskId: "kyc",
      state: "failed" as const,
      outcome: "failed" as const,
      error,
      updatedAt: 1,
    };
    expect(redactBulkMember(member)).toEqual({
      ordinal: 1,
      runId: "run_a",
      taskId: "kyc",
      state: "failed",
      outcome: "failed",
      updatedAt: 1,
      error: { name: "TypeError" },
      redacted: ["error.message"],
    });
    const record: BulkRecord = {
      bulkId: "bulk_1" as BulkRecord["bulkId"],
      kind: "replay",
      displayName: "Replay 1 run",
      source: "filter",
      filter: { taskId: "kyc" },
      status: "acting",
      matched: 1,
      done: 0,
      skipped: 0,
      failed: 0,
      pending: 1,
      createdAt: 1,
      updatedAt: 1,
      retrying: { runId: "run_a" as RunId, since: 1, error },
    };
    const view = redactBulkRecord(record);
    expect(view.retrying).toEqual({ runId: "run_a", since: 1, error: { name: "TypeError" } });
    expect(view.redacted).toEqual(["retrying.error.message"]);
    expect(JSON.stringify(redactBulkMember(withNewFields(member)))).not.toMatch(SECRET);
    expect(JSON.stringify(redactBulkRecord(withNewFields(record)))).not.toMatch(SECRET);
  });

  it("an alert group loses its last event's error message, and activity its detail", () => {
    const group: AlertGroupRow = {
      key: "0:kyc:TypeError",
      rule: { on: "run.failed", channels: ["ops"] },
      windowStart: 1,
      digestAt: 2,
      suppressed: 3,
      acked: false,
      lastEvent: { type: "run.failed", taskId: "kyc", runId: "run_a" as RunId, error, at: 1 },
    };
    expect(redactAlertGroup(group)).toEqual({
      key: "0:kyc:TypeError",
      rule: { on: "run.failed", channels: ["ops"] },
      windowStart: 1,
      digestAt: 2,
      suppressed: 3,
      acked: false,
      lastEvent: { type: "run.failed", taskId: "kyc", runId: "run_a", error: { name: "TypeError" }, at: 1 },
      redacted: ["lastEvent.error.message"],
    });
    expect(JSON.stringify(redactAlertGroup(withNewFields(group)))).not.toMatch(SECRET);
    const activity = { seq: 1, at: 1, kind: "alert" as const, eventType: "run.failed" as const, channel: "ops", status: "failed" as const, detail: "SECRET-detail" };
    expect(redactAlertActivity(activity)).toEqual({ seq: 1, at: 1, kind: "alert", eventType: "run.failed", channel: "ops", status: "failed" });
    expect(JSON.stringify(redactAlertActivity(withNewFields(activity)))).not.toMatch(SECRET);
  });

  it("a tag row goes through an allowlist, and frames past a status are dropped", () => {
    const row = { runId: "run_a", taskId: "t", status: "running", createdAt: 1, listedAt: 1, updatedAt: 1, tags: ["x"] };
    expect(tagRow(withNewFields(row))).toEqual(row);
    expect(redactRunFrame({ seq: 3, type: "status", status: "completed", output: "SECRET-out", error, updatedAt: 4 })).toEqual({
      type: "status",
      seq: 3,
      status: "completed",
      updatedAt: 4,
      error: { name: "TypeError" },
    });
    for (const type of ["log", "stream", "stream-end", "metadata", "metadata-append", "something-new"]) {
      expect(redactRunFrame({ seq: 1, type, data: "SECRET" }), type).toBeUndefined();
    }
  });
});

describe("the shapes with no run data", () => {
  const indexRow = {
    runId: "run_a", taskId: "t", status: "completed", queue: "q", errorName: "TypeError", createdAt: 1, listedAt: 2,
    updatedAt: 3, startedAt: 4, finishedAt: 5, parentRunId: "run_p", concurrencyKey: "ck", scheduleKey: "s",
    tags: ["x"], attempts: 1, batchKey: "batch_b", drifted: true, codeVersion: "v", codeTag: "t", pruneAt: 6,
    // Every field the type has: one added to it later fails to typecheck here
    // until the sample names it, and then the projection test until the
    // allowlist does, or decides to leave it out.
  } satisfies Required<IndexRow>;
  const directory = {
    batchId: "batch_b", parentRunId: "run_p", status: "settled", total: 2, created: 2, settled: 2, succeeded: 1,
    failed: 1, canceled: 0, tasks: ["t"], moreTasks: false, createdAt: 1, updatedAt: 2, settledAt: 3,
  } satisfies Required<BatchDirectoryRow>;
  const progress = {
    batchId: "batch_b", parentRunId: "run_p", sealed: true, appended: 2, total: 2, created: 2, settled: 2,
    succeeded: 1, failed: 1, canceled: 0, done: true, notified: true, notifyAttempts: 1, canceling: false,
    createdAt: 1, updatedAt: 2, settledAt: 3, tasks: ["t"], moreTasks: false,
  } satisfies Required<BatchProgress>;
  // Every status, as a run listing's totals and buckets count them.
  const counts = Object.fromEntries(RUN_STATUSES.map((status, i) => [status, i])) as Record<RunStatus, number>;
  const preflightVersion = { codeVersion: "v", codeTag: "t", runs: 1, drifted: 0 } satisfies Required<PreflightVersion>;
  const preflightTask = {
    taskId: "t", inFlight: 1, running: 1, waiting: 0, pendingVersion: 0, drifted: 0, lastResumeAt: 2,
    openWaits: 0, oldestOpenWaitAt: 3, notStarted: 0, versions: [preflightVersion],
  } satisfies Required<PreflightTask>;
  const appTask = {
    id: "t", kind: "schedule", queue: "q", queueConfig: { concurrency: 2, shards: 1, rateLimit: { max: 1, per: 2 } },
    retry: { maxAttempts: 3, backoff: "fixed", minDelay: "1s", maxDelay: "1m" }, hasSchema: true, dataRole: "admin",
    schedule: { cron: "0 * * * *", everyMs: 60_000, timezone: "UTC", active: true },
  } satisfies Omit<Required<AppRecord["tasks"][number]>, "retry"> & { retry: Record<string, unknown> };
  const shapes: Array<[string, (v: Record<string, unknown>) => Record<string, unknown>, Record<string, unknown>]> = [
    ["index row", redactIndexRow, indexRow],
    ["batch directory row", redactBatchDirectoryRow, directory],
    ["batch progress", redactBatchProgress, progress],
    // `BatchDetail` and `QueueInfo` are the SDK's: their typed samples are in
    // its redaction test.
    ["batch detail", redactBatchDetail, { batch: directory, runs: [indexRow], progress, source: "object" }],
    [
      "bulk directory row",
      redactBulkDirectoryRow,
      { bulkId: "bulk_1", kind: "cancel", name: "n", displayName: "n", status: "completed", matched: 1, done: 1, skipped: 0, failed: 0, createdAt: 1, updatedAt: 2 } satisfies Required<BulkDirectoryRow>,
    ],
    ["waitpoint row", redactWaitpointRow, { tokenId: "tok", runId: "run_a", taskId: "t", state: "outstanding", createdAt: 1, timeoutAt: 2, updatedAt: 3 } satisfies Required<WaitpointRow>],
    [
      "queue",
      redactQueueInfo,
      { name: "q", pending: 1, executing: 1, parked: 0, lanes: 1, paused: false, concurrency: 2, rateLimit: { max: 1, per: 1 }, shards: 1 },
    ],
    [
      "runs metrics",
      redactRunsMetrics,
      {
        range: "24h", since: 1, until: 2, bucketMs: 3, sampleCap: 4, truncated: false,
        series: [{ at: 1, total: 2, counts } satisfies Required<RunsSeriesPoint>],
        totals: counts,
        tasks: [{ taskId: "t", runs: 2, sampled: 1, p50: 3, p95: 4 } satisfies Required<TaskDurationStats>],
      } satisfies Required<RunsMetrics>,
    ],
    [
      "queues metrics",
      redactQueuesMetrics,
      {
        range: "24h", since: 1, until: 2, bucketMs: 3,
        queues: [{ name: "q", shards: 1, points: [{ at: 1, pending: 2, executing: 3 }] }],
      } satisfies Required<QueuesMetrics>,
    ],
    [
      "preflight report",
      redactPreflightReport,
      {
        // The SDK adds the storage format its engine migrates objects to.
        storageFormat: 1,
        ...({
          env: "e", checkedAt: 1, shards: 2, next: "c", knownTasks: ["t"],
          totals: { inFlight: 1, drifted: 0, notStarted: 0 },
          tasks: [preflightTask],
        } satisfies Required<PreflightReport>),
      },
    ],
    [
      "app record",
      redactAppRecord,
      {
        app: "a", url: "https://a.test/api/runmill", deploymentId: "d", branch: "main", sdk: "0.1.0", tasks: [appTask],
        registeredAt: 1, updatedAt: 2, hasBypass: true, settling: true,
      } satisfies Omit<Required<AppRecord>, "tasks"> & { tasks: unknown[] },
    ],
    [
      "runner",
      redactRunnerInstance,
      { instance: "box-1", app: "a", capacity: 2, inFlight: 1, tasks: ["t"], sdk: "0.1.0", connectedAt: 1 } satisfies Required<RunnerInstance>,
    ],
  ];

  for (const [name, project, sample] of shapes) {
    it(`keeps every field of a ${name} today, and none added later`, () => {
      expect(project(sample), name).toEqual(sample);
      const later = project(withNewFields(sample));
      expect(JSON.stringify(later), name).not.toMatch(SECRET);
      expect(new Set(paths(later)), name).toEqual(new Set(paths(sample)));
    });
  }
});

describe("roles", () => {
  it("takes the stricter of a stamp and the current setting, and admin when neither is known", () => {
    expect(stricterRole("viewer", "admin")).toBe("admin");
    expect(stricterRole(undefined, "viewer")).toBe("viewer");
    // Raised since: the current setting covers older runs at once.
    expect(effectiveDataRole("viewer", "operator")).toBe("operator");
    // Lowered since: runs created before keep their stamp.
    expect(effectiveDataRole("admin", "viewer")).toBe("admin");
    // A task removed from the code keeps its runs at their stamp.
    expect(effectiveDataRole("operator", undefined)).toBe("operator");
    // A run created before stamps, by a task no longer deployed.
    expect(effectiveDataRole(undefined, undefined)).toBe("admin");
  });

  it("reads a missing or unknown view as redacted", () => {
    expect(viewOf("full")).toBe("full");
    for (const v of [null, undefined, "", "FULL", "admin"]) expect(viewOf(v as string | null)).toBe("redacted");
  });
});

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string; replayOf?: RunId }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  runHeader(): Promise<RunHeader | undefined>;
  replaySource(): Promise<{ dataRole?: string }>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

let n = 0;
const newEnv = () => `redact${++n}${crypto.randomUUID().slice(0, 6)}`;
const newRun = () => `run_rd-${crypto.randomUUID().slice(0, 8)}` as RunId;
const runStub = (e: string, runId: RunId) => env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(e, runId))) as unknown as RunStub;

async function tail(stub: RunStub, view?: string) {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (view !== undefined) headers[HEADERS.view] = view;
  const res = await stub.fetch("https://runmill/stream", { headers });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const frames: Array<Record<string, unknown>> = [];
  const raw: string[] = [];
  ws.addEventListener("message", (evt) => {
    const text = String((evt as MessageEvent).data);
    raw.push(text);
    frames.push(JSON.parse(text));
  });
  return {
    ws,
    frames,
    raw,
    async waitFor(pred: () => boolean, ms = 10_000) {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timeout; frames ${raw.join("\n")}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

describe("a run's live tail, by view", () => {
  it("sends a redacted socket no output, log, stream or metadata frame while a full one on the same run gets them", async () => {
    const e = newEnv();
    const runId = newRun();
    const stub = runStub(e, runId);
    await stub.start({ env: e, runId, taskId: "secret-data", payload: superjson.stringify({ ssn: "SECRET-payload" }) });
    const full = await tail(stub, "full");
    const redacted = await tail(stub, "redacted");
    // An upgrade forwarded without a view is redacted.
    const unset = await tail(stub);
    await stub.completeWaitpoint("tok-data", superjson.stringify({}));
    const done = (t: Awaited<ReturnType<typeof tail>>) => () =>
      t.frames.some((f) => f.type === "status" && f.status === "completed");
    await full.waitFor(done(full));
    await redacted.waitFor(done(redacted));
    await unset.waitFor(done(unset));

    const fullText = full.raw.join("\n");
    for (const marker of ["SECRET-payload", "SECRET-step", "SECRET-log", "SECRET-meta", "SECRET-chunk", "SECRET-output"]) {
      expect(fullText, marker).toContain(marker);
    }
    expect(full.frames.map((f) => f.type)).toEqual(expect.arrayContaining(["snapshot", "log", "metadata", "stream", "status"]));
    for (const t of [redacted, unset]) {
      expect(t.raw.join("\n")).not.toMatch(SECRET);
      const types = new Set(t.frames.map((f) => f.type));
      expect([...types].sort()).toEqual(["snapshot", "status"]);
      expect((t.frames[0]!.run as { redacted?: unknown }).redacted).toBeDefined();
    }
    for (const t of [full, redacted, unset]) t.ws.close();
  });
});

describe("the dataRole stamp", () => {
  it("is the task's own, else the engine's default, and rides on the snapshot and the header", async () => {
    const e = newEnv();
    for (const [taskId, role] of [
      ["secret-data", "admin"],
      ["open-data", "viewer"],
      ["simple", "operator"],
    ] as const) {
      const runId = newRun();
      const stub = runStub(e, runId);
      const snap = await stub.start({ env: e, runId, taskId, payload: superjson.stringify({ n: 1 }) });
      expect(snap.dataRole, taskId).toBe(role);
      // A Worker task's run: its own root, and no app ever served it.
      expect(await stub.runHeader(), taskId).toEqual({ taskId, dataRole: role, rootRunId: runId });
    }
  });

  it("answers no header for a run that has no object yet", async () => {
    expect(await runStub(newEnv(), newRun()).runHeader()).toBeUndefined();
  });

  it("keeps a replay at its source's stamp when that is stricter than the task's", async () => {
    const e = newEnv();
    const source = newRun();
    await runStub(e, source).start({ env: e, runId: source, taskId: "secret-data", payload: superjson.stringify(null) });
    // A replay of the admin-stamped run under a task that is viewer now.
    const replay = newRun();
    const snap = await runStub(e, replay).start({
      env: e,
      runId: replay,
      taskId: "open-data",
      payload: superjson.stringify({ n: 1 }),
      replayOf: source,
    });
    expect(snap.dataRole).toBe("admin");
    // A source looser than the task's current setting takes the task's.
    const loose = newRun();
    await runStub(e, loose).start({ env: e, runId: loose, taskId: "open-data", payload: superjson.stringify({ n: 1 }) });
    const third = newRun();
    expect(
      (await runStub(e, third).start({ env: e, runId: third, taskId: "simple", payload: superjson.stringify({ n: 1 }), replayOf: loose }))
        .dataRole
    ).toBe("operator");
  });

  it("stamps a replay whose source is gone as admin", async () => {
    const e = newEnv();
    const replay = newRun();
    const snap = await runStub(e, replay).start({
      env: e,
      runId: replay,
      taskId: "open-data",
      payload: superjson.stringify({ n: 1 }),
      replayOf: newRun(),
    });
    expect(snap.dataRole).toBe("admin");
  });
});
