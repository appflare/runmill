/**
 * Run lifecycle stamps, per-attempt records, span timings, the getTrace() view,
 * and the children a run started. These run inside Durable Objects because the
 * spans are written by the run object as the executor reports them.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildTrace,
  parseDuration,
  queueDOName,
  runDOName,
  type RunChildRef,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
  children(): Promise<RunChildRef[]>;
  advanceClock(ms: number): Promise<void>;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    delay?: number;
  }): Promise<{ runId: RunId }>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `trace${++uniq}`;
});

function runStub(runId: RunId): RunStub {
  return env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(testEnv, runId))) as unknown as RunStub;
}

function directRun(taskId: string, payload: unknown): { stub: RunStub; start: () => Promise<RunSnapshot> } {
  const runId = `run_${taskId}-${testEnv}` as RunId;
  const stub = runStub(runId);
  return {
    stub,
    start: () => stub.start({ env: testEnv, runId, taskId, payload: superjson.stringify(payload) }),
  };
}

/** Poll a run until `pred` holds, the way every queue-driven test does. */
async function poll(
  stub: RunStub,
  pred: (snap: RunSnapshot) => boolean,
  what: string
): Promise<RunSnapshot> {
  const deadline = Date.now() + 20_000;
  let snap: RunSnapshot | undefined;
  for (;;) {
    try {
      snap = await stub.getState();
      if (pred(snap)) return snap;
    } catch {
      // The run has not been dispatched yet.
    }
    if (Date.now() > deadline) throw new Error(`${what}: gave up with status ${snap?.status}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("run lifecycle timestamps", () => {
  it("orders createdAt, dequeuedAt, and startedAt for a queued run", async () => {
    const queue = env.RUNMILL.get(
      env.RUNMILL.idFromName(queueDOName(testEnv, "lifecycle"))
    ) as unknown as QueueStub;
    const { runId } = await queue.enqueue({
      env: testEnv,
      queue: "lifecycle",
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
      delay: 50,
    });
    const snap = await poll(runStub(runId), (s) => s.status === "completed", "delayed run");

    expect(snap.dequeuedAt).toBeDefined();
    expect(snap.startedAt).toBeDefined();
    expect(snap.createdAt).toBeLessThanOrEqual(snap.dequeuedAt!);
    expect(snap.dequeuedAt!).toBeLessThanOrEqual(snap.startedAt!);
    // The delay is queue time, so it sits between the trigger and admission.
    expect(snap.dequeuedAt! - snap.createdAt).toBeGreaterThanOrEqual(50);
    expect(snap.finishedAt).toBeGreaterThanOrEqual(snap.startedAt!);
  });

  it("leaves dequeuedAt unset for a run started without a queue", async () => {
    const { start } = directRun("simple", { n: 4 });
    const snap = await start();
    expect(snap.status).toBe("completed");
    expect(snap.dequeuedAt).toBeUndefined();
    expect(snap.startedAt).toBeGreaterThanOrEqual(snap.createdAt);
  });
});

describe("per-attempt records", () => {
  it("keeps one record per body attempt, with the error that ended it", async () => {
    const { stub, start } = directRun("body-flaky", null);
    await start();
    const snap = await poll(stub, (s) => s.status === "completed", "body-flaky");

    expect(snap.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(snap.attempts.map((a) => a.error?.message)).toEqual([
      "body outage 1",
      "body outage 2",
      undefined,
    ]);
    for (const record of snap.attempts) {
      expect(record.endedAt).toBeGreaterThanOrEqual(record.startedAt);
    }
    // Attempts do not overlap: each starts after the previous one ended.
    expect(snap.attempts[1]!.startedAt).toBeGreaterThanOrEqual(snap.attempts[0]!.endedAt!);
    expect(snap.attempts[2]!.startedAt).toBeGreaterThanOrEqual(snap.attempts[1]!.endedAt!);

    // The waterfall gets a bar per attempt with the backoff drawn between them.
    const trace = await stub.getTrace();
    expect(trace.spans.filter((s) => s.kind === "attempt").map((s) => s.status)).toEqual([
      "failed",
      "failed",
      "completed",
    ]);
    expect(trace.spans.filter((s) => s.kind === "retry-gap").map((s) => s.id)).toEqual([
      "retry-gap:2",
      "retry-gap:3",
    ]);
  });

  it("keeps one open record while a run is parked", async () => {
    const { start } = directRun("approval", null);
    const snap = await start();
    expect(snap.status).toBe("waiting");
    expect(snap.attempts).toHaveLength(1);
    expect(snap.attempts[0]!.endedAt).toBeUndefined();
  });
});

describe("span timings", () => {
  it("records one span per execution of a retried step", async () => {
    const { stub, start } = directRun("trace-steps", null);
    await start();
    await poll(stub, (s) => s.status === "completed", "trace-steps");
    const trace = await stub.getTrace();

    const executions = trace.spans.filter((s) => s.kind === "step" && s.name === "unreliable");
    expect(executions).toHaveLength(2);
    expect(executions.map((s) => s.status)).toEqual(["failed", "completed"]);
    expect(executions[0]!.error?.message).toBe("transient outage");
    for (const span of executions) {
      expect(span.endedAt).toBeGreaterThanOrEqual(span.startedAt);
      expect(span.meta?.execution).toBeDefined();
    }
    expect(executions[1]!.startedAt).toBeGreaterThanOrEqual(executions[0]!.endedAt!);
    expect(executions[1]!.resultJson).toBeDefined();
    expect(superjson.parse(executions[1]!.resultJson!)).toBe("recovered");
    // Both executions belong to the same body attempt.
    expect(new Set(executions.map((s) => s.parentId))).toEqual(new Set(["attempt:1"]));
  });

  it("records park and resume times around a wait", async () => {
    const { stub, start } = directRun("trace-wait", null);
    const parked = await start();
    expect(parked.status).toBe("waiting");

    const open = (await stub.getTrace()).spans.find((s) => s.kind === "wait");
    expect(open).toBeDefined();
    expect(open!.endedAt).toBeUndefined();
    expect(open!.status).toBe("waiting");
    const target = Number(open!.meta!.resumeAt);
    expect(target).toBeGreaterThan(open!.startedAt);

    await stub.advanceClock(parseDuration("2 days") + 1000);
    await poll(stub, (s) => s.status === "completed", "trace-wait");

    const trace = await stub.getTrace();
    const wait = trace.spans.find((s) => s.kind === "wait")!;
    expect(wait.status).toBe("completed");
    // The resume is the pass that woke the run, which is later than the target.
    expect(wait.endedAt).toBeGreaterThanOrEqual(target);
    expect(wait.startedAt).toBe(open!.startedAt);
    expect(trace.spans.filter((s) => s.kind === "step").map((s) => s.name)).toEqual([
      "prep",
      "after",
    ]);
  });
});

describe("getTrace()", () => {
  it("frames a failed run with its attempt error and log lines", async () => {
    const { stub, start } = directRun("boom", null);
    const snap = await start();
    expect(snap.status).toBe("failed");

    const trace = await stub.getTrace();
    expect(trace.run.status).toBe("failed");
    expect(trace.run.finishedAt).toBeDefined();
    const attempt = trace.spans.find((s) => s.kind === "attempt")!;
    expect(attempt.status).toBe("failed");
    expect(attempt.error?.message).toContain("kaboom");
    expect(Array.isArray(trace.logs)).toBe(true);
  });

  it("leaves the wait span of a parked run open", async () => {
    const { stub, start } = directRun("approval", null);
    await start();
    const trace = await stub.getTrace();
    const wait = trace.spans.find((s) => s.kind === "wait")!;
    expect(wait.endedAt).toBeUndefined();
    expect(wait.meta?.tokenId).toBe("tok-1");
    expect(trace.spans.find((s) => s.kind === "attempt")!.endedAt).toBeUndefined();
  });

  it("returns lifecycle framing for a run with no spans", async () => {
    const queue = env.RUNMILL.get(
      env.RUNMILL.idFromName(queueDOName(testEnv, "no-spans"))
    ) as unknown as QueueStub;
    const { runId } = await queue.enqueue({
      env: testEnv,
      queue: "no-spans",
      taskId: "simple",
      payload: superjson.stringify({ n: 5 }),
    });
    const stub = runStub(runId);
    await poll(stub, (s) => s.status === "completed", "no-spans run");

    const trace = await stub.getTrace();
    // `simple` memoizes nothing, so the only spans are the lifecycle ones.
    expect(trace.spans.map((s) => s.kind)).toEqual(["queue", "attempt"]);
    expect(trace.spans[0]!.endedAt).toBe(trace.run.dequeuedAt);
    expect(trace.children).toEqual([]);
  });
});

describe("children of a run", () => {
  it("lists an awaited child and links it from the trace", async () => {
    const { stub, start } = directRun("parent-one", { n: 6 });
    await start();
    const snap = await poll(stub, (s) => s.status === "completed", "parent-one");
    expect(superjson.parse(snap.output!)).toBe(12);

    const children = await stub.children();
    expect(children).toHaveLength(1);
    expect(children[0]!.taskId).toBe("simple");
    expect(children[0]!.waited).toBe(true);
    expect(children[0]!.status).toBeUndefined(); // resolved by the caller, not here

    const trace = await stub.getTrace();
    const child = trace.spans.find((s) => s.kind === "child")!;
    expect(child.childRunId).toBe(children[0]!.runId);
    expect(child.endedAt).toBeGreaterThanOrEqual(child.startedAt);
    expect(trace.children).toEqual(children);
  });

  it("records a child triggered without being awaited", async () => {
    const { stub, start } = directRun("fire-and-forget", { n: 7 });
    const snap = await start();
    expect(snap.status).toBe("completed");
    const childRunId = superjson.parse(snap.output!) as RunId;

    const deadline = Date.now() + 20_000;
    let children = await stub.children();
    while (children.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
      children = await stub.children();
    }
    expect(children).toHaveLength(1);
    expect(children[0]!.runId).toBe(childRunId);
    expect(children[0]!.taskId).toBe("simple");
    expect(children[0]!.waited).toBe(false);
    // A fire-and-forget child has no wait to hang a span on.
    expect((await stub.getTrace()).spans.some((s) => s.kind === "child")).toBe(false);
  });
});

describe("buildTrace", () => {
  const header = {
    id: "run_trace" as RunId,
    taskId: "simple",
    status: "completed" as const,
    createdAt: 1_000,
    dequeuedAt: 1_100,
    startedAt: 1_200,
    finishedAt: 1_900,
  };

  it("inserts a retry gap between attempts and orders spans by start", () => {
    const trace = buildTrace({
      run: { ...header, status: "failed" },
      attempts: [
        { attempt: 1, startedAt: 1_200, endedAt: 1_300, error: { name: "Error", message: "no" } },
        { attempt: 2, startedAt: 1_500, endedAt: 1_900 },
      ],
      spans: [],
      logs: [],
      children: [],
    });
    expect(trace.spans.map((s) => s.id)).toEqual([
      "queue",
      "attempt:1",
      "retry-gap:2",
      "attempt:2",
    ]);
    const gap = trace.spans[2]!;
    expect(gap.startedAt).toBe(1_300);
    expect(gap.endedAt).toBe(1_500);
    expect(trace.spans[1]!.status).toBe("failed");
  });

  it("omits the queue span for a run that never sat in a queue", () => {
    const trace = buildTrace({
      run: { ...header, dequeuedAt: undefined },
      attempts: [{ attempt: 1, startedAt: 1_200, endedAt: 1_900 }],
      spans: [],
      logs: [],
      children: [],
    });
    expect(trace.spans.map((s) => s.kind)).toEqual(["attempt"]);
  });
});
