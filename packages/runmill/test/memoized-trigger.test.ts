/**
 * A `trigger` inside a task body is recorded in the run's memo, so a replay
 * returns the run the first pass started instead of starting another. The
 * child's id is derived from the parent and the call's memo key, so a call
 * whose reply was lost, or whose parent reset before the memo was written,
 * asks the queue for the run that already exists.
 *
 * The app path is in `apps.test.ts`; the executor's side is in the engine's
 * `memoized-trigger.test.ts`.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  ReservedIdempotencyKeyError,
  deriveTriggeredRunId,
  digest128,
  hashStepId,
  queueDOName,
  runDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "@runmill/engine";
import {
  trigControl,
  trigCounts,
  trigBesideStep,
  trigFailInStep,
  trigFanOut,
  trigInStep,
  trigLeaf,
  trigSeen,
  trigThenWait,
  trigTwice,
} from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const DO_ENV = "sdktest";
const vars = () => env as unknown as Record<string, unknown>;
const runStub = (runId: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(DO_ENV, runId as RunId))) as unknown as {
    getState(): Promise<RunSnapshot>;
    getTrace(): Promise<RunTrace>;
  };
/** Child key of the first call in the run body with `payload`. */
const firstTrigger = (payload: unknown) => `body/${callName(payload)}`;
const callName = (payload: unknown, n = 0) => `p:${digest128(superjson.stringify(payload))}#${n}`;
/** Child key of a call in the run body with the caller's own key. */
const keyedTrigger = (key: string) => `body/k:${digest128(key)}`;
let uniq = 0;
const tagFor = (what: string) => `mt-${what}-${Date.now()}-${++uniq}`;

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    let last: unknown;
    try {
      const value = await fn();
      if (pred(value)) return value;
      last = value;
    } catch (err) {
      // A run still queued has no object to read yet.
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

type Out = { runId: RunId; deduplicated: boolean; token: string };

/** Run a parent to completion and return its output and final snapshot. */
async function runParent(payload: Parameters<typeof trigThenWait.trigger>[0]) {
  const parent = await trigThenWait.trigger(payload, { env: vars() });
  const out = (await parent.result({ timeoutMs: 25_000 })) as Out;
  return { parentId: parent.runId, out, snap: await parent.state() };
}

/** The leaf a tag names has finished, however many times it ran. */
const leafSettled = (runId: RunId) =>
  waitFor(() => runStub(runId).getState(), (s) => s.status === "completed");

describe("a trigger in a task body", () => {
  it("starts the child once across every pass that reaches it", async () => {
    const tag = tagFor("passes");
    const { parentId, out, snap } = await runParent({ tag, waits: 3 });
    // Four passes: the first one and one after each wait.
    expect(trigSeen[tag]).toHaveLength(4);
    expect(new Set(trigSeen[tag])).toEqual(new Set([out.runId]));
    expect(out.runId).toBe(await deriveTriggeredRunId(parentId, "trig-leaf", firstTrigger({ tag })));
    expect(out.deduplicated).toBe(false);
    // A handle from inside a task body mints its token when asked, on every pass.
    expect(trigSeen[`${tag}/token`]).toEqual(["on demand", "on demand", "on demand", "on demand"]);
    expect(out.token).toMatch(/^eyJ/);
    await leafSettled(out.runId);
    expect(trigCounts[tag]).toBe(1);
    const entry = snap.steps.find((e) => e.id === "$trigger:trig-leaf")!;
    // `order`: the first call of a body that had nothing else in flight.
    expect(superjson.parse(entry.result!)).toEqual({ runId: out.runId, deduplicated: false, order: 0 });
    // The child knows its parent, and the parent lists it once, unwaited.
    const child = await runStub(out.runId).getState();
    expect(child.parentRunId).toBe(parentId);
    expect(child.rootRunId).toBe(parentId);
    expect(child.idempotencyKey).toBeUndefined();
    const trace = await runStub(parentId).getTrace();
    expect(trace.children.map((c) => [c.runId, c.waited])).toEqual([[out.runId, false]]);
    expect(snap.drift ?? []).toEqual([]);
  });

  it("retries onto the same child when the enqueue landed and its reply was lost", async () => {
    const tag = tagFor("lost");
    trigControl.drop = 1;
    const { parentId, out, snap } = await runParent({ tag, waits: 1, lossy: true });
    expect(trigControl.drop).toBe(0);
    // The lost reply failed the first body attempt; the retry reached the
    // same call and was answered with the run the first one created.
    expect(snap.runAttempts).toBe(1);
    await leafSettled(out.runId);
    expect(trigCounts[tag]).toBe(1);
    expect(out.runId).toBe(await deriveTriggeredRunId(parentId, "trig-leaf", firstTrigger({ tag })));
    expect(out.deduplicated).toBe(true);
    const trace = await runStub(parentId).getTrace();
    expect(trace.children.map((c) => c.runId)).toEqual([out.runId]);
  });

  it("starts the same child after the parent reset between the enqueue and the memo write", async () => {
    const tag = tagFor("reset");
    trigControl.held = false;
    trigControl.holdMs = 3_000;
    const parent = await trigThenWait.trigger({ tag, waits: 1, lossy: true }, { env: vars() });
    // The enqueue landed (the child runs) and its reply is held.
    await waitFor(() => trigControl.held, (h) => h);
    await waitFor(() => trigCounts[tag] ?? 0, (n) => n >= 1);
    const before = await parent.state();
    expect(before.steps.some((e) => e.id === "$trigger:trig-leaf")).toBe(false);
    await runInDurableObject(
      env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(DO_ENV, parent.runId))),
      async (_instance, state) => {
        try {
          state.abort("reset");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }
    ).catch(() => {});
    // The queue's lease watchdog dispatches the parent again, and that pass
    // replays the body into the trigger.
    const out = (await parent.result({ timeoutMs: 25_000 })) as Out;
    await leafSettled(out.runId);
    expect(trigCounts[tag]).toBe(1);
    expect(out.runId).toBe(await deriveTriggeredRunId(parent.runId, "trig-leaf", firstTrigger({ tag })));
    expect(new Set(trigSeen[tag])).toEqual(new Set([out.runId]));
  });
});

describe("a trigger inside a step", () => {
  it("makes one child however many times the step is retried", async () => {
    const tag = tagFor("step");
    const parent = await trigInStep.trigger({ tag }, { env: vars() });
    const childId = (await parent.result({ timeoutMs: 25_000 })) as RunId;
    const snap = await parent.state();
    expect(snap.steps.find((e) => e.id === "send")?.attempts).toBe(2);
    // The step's own result is the memo; the trigger records nothing of its own.
    expect(snap.steps.some((e) => e.id.startsWith("$trigger:"))).toBe(false);
    await leafSettled(childId);
    expect(trigCounts[tag]).toBe(1);
    expect(trigSeen[tag]).toEqual([childId, childId]);
    const stepKey = `${hashStepId("send")}#0`;
    expect(childId).toBe(await deriveTriggeredRunId(parent.runId, "trig-leaf", `${stepKey}/${callName({ tag })}`));
  });
});

describe("a trigger repeated after its child failed", () => {
  const failQueue = () =>
    env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(DO_ENV, "trig-fail-solo"))) as unknown as {
      stats(): Promise<QueueStats>;
    };
  const LEASE_MS = 1_000;

  for (const own of [false, true]) {
    it(`leaves nothing holding the child's queue${own ? ", with the caller's own key" : ""}`, async () => {
      // The step triggers a child that fails, then fails itself; its retry
      // comes after the child has settled and triggers again. Each parent
      // used to leave one more item on the child's queue, executing for good.
      for (let i = 0; i < 2; i++) {
        const tag = tagFor(`failed-${own ? "own" : "derived"}-${i}`);
        const parent = await trigFailInStep.trigger(
          { tag, key: own ? `k-${tag}` : undefined },
          { env: vars() }
        );
        const childId = (await parent.result({ timeoutMs: 25_000 })) as RunId;
        expect(trigSeen[tag]).toEqual([childId, childId]);
        expect(trigCounts[tag]).toBe(1);
        expect((await runStub(childId).getState()).status).toBe("failed");
      }
      await waitFor(
        () => failQueue().stats(),
        (s) => s.executing === 0 && s.pending === 0,
        3 * LEASE_MS
      );
      await new Promise((r) => setTimeout(r, 3 * LEASE_MS));
      expect(await failQueue().stats()).toMatchObject({ executing: 0, pending: 0 });
    });
  }
});

describe("what names a trigger in a task body", () => {
  it("a fan-out in a step runs each payload once, however the retry orders it", async () => {
    const tag = tagFor("fan");
    const parent = await trigFanOut.trigger({ tag }, { env: vars() });
    const ids = (await parent.result({ timeoutMs: 25_000 })) as RunId[];
    expect((await parent.state()).steps.find((e) => e.id === "fan-out")?.attempts).toBe(2);
    await Promise.all(ids.map((id) => leafSettled(id)));
    expect(new Set(ids).size).toBe(3);
    expect(["a", "b", "c"].map((item) => trigCounts[`${tag}:${item}`])).toEqual([1, 1, 1]);
  });

  it("a trigger beside a running step belongs to the body: one child on every pass", async () => {
    const tag = tagFor("beside");
    const parent = await trigBesideStep.trigger({ tag }, { env: vars() });
    const childId = (await parent.result({ timeoutMs: 25_000 })) as RunId;
    await leafSettled(childId);
    expect(trigSeen[tag]).toHaveLength(3);
    expect(new Set(trigSeen[tag])).toEqual(new Set([childId]));
    await new Promise((r) => setTimeout(r, 300));
    expect(trigCounts[tag]).toBe(1);
  });

  it("two identical calls are two children, the same two on every pass", async () => {
    const tag = tagFor("twice");
    const parent = await trigTwice.trigger({ tag }, { env: vars() });
    const ids = (await parent.result({ timeoutMs: 25_000 })) as RunId[];
    expect(new Set(ids).size).toBe(2);
    expect(trigSeen[tag]).toEqual([ids.join(), ids.join(), ids.join()]);
    await Promise.all(ids.map((id) => leafSettled(id)));
    await new Promise((r) => setTimeout(r, 300));
    expect(trigCounts[tag]).toBe(2);
  });

  it("changed options, or a changed payload under one key, start no second child", async () => {
    const tag = tagFor("vary");
    const parent = await trigTwice.trigger({ tag, key: `k-${tag}` }, { env: vars() });
    const [childId] = (await parent.result({ timeoutMs: 25_000 })) as RunId[];
    expect(trigSeen[tag]).toEqual([childId, childId, childId]);
    const child = await leafSettled(childId!);
    // The first pass's options stand.
    expect(child.tags).toEqual(["pass-1"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(trigCounts[tag]).toBe(1);
  });
});

describe("trigger options inside a run", () => {
  it("returns the run already holding the caller's idempotency key, and records it", async () => {
    const tag = tagFor("key-held");
    const key = `k-${tag}`;
    const outside = await trigLeaf.trigger({ tag }, { env: vars(), idempotencyKey: key });
    await leafSettled(outside.runId);
    const { out, snap } = await runParent({ tag, waits: 2, opts: { key } });
    expect(out).toMatchObject({ runId: outside.runId, deduplicated: true });
    expect(new Set(trigSeen[tag])).toEqual(new Set([outside.runId]));
    expect(trigCounts[tag]).toBe(1);
    const entry = snap.steps.find((e) => e.id === "$trigger:trig-leaf")!;
    expect(superjson.parse(entry.result!)).toEqual({ runId: outside.runId, deduplicated: true, order: 0 });
  });

  it("keeps the caller's key on a derived child, through a lost reply", async () => {
    const tag = tagFor("key-own");
    const key = `k-${tag}`;
    trigControl.drop = 1;
    const { parentId, out, snap } = await runParent({ tag, waits: 1, lossy: true, opts: { key } });
    expect(snap.runAttempts).toBe(1);
    // The retry was answered with the run the lost reply had created.
    expect(out).toMatchObject({
      runId: await deriveTriggeredRunId(parentId, "trig-leaf", keyedTrigger(key)),
      deduplicated: true,
    });
    await leafSettled(out.runId);
    expect(trigCounts[tag]).toBe(1);
    expect((await runStub(out.runId).getState()).idempotencyKey).toBe(key);
    // Outside the run the key still means what it says.
    const again = await trigLeaf.trigger({ tag }, { env: vars(), idempotencyKey: key });
    expect(again).toMatchObject({ runId: out.runId, deduplicated: true });
  });

  it("applies delay, tags, concurrency key, and a queue override to the child", async () => {
    const tag = tagFor("opts");
    const { parentId, out } = await runParent({
      tag,
      waits: 2,
      opts: { delay: "300ms", tags: ["memo", tag], concurrencyKey: "lane-a", queue: "spread" },
    });
    const child = await leafSettled(out.runId);
    expect(trigCounts[tag]).toBe(1);
    expect(out.runId).toBe(await deriveTriggeredRunId(parentId, "trig-leaf", firstTrigger({ tag })));
    expect(child.tags).toEqual(["memo", tag]);
    expect(child.concurrencyKey).toBe("lane-a");
    expect(child.queueName?.startsWith("spread")).toBe(true);
    expect((child.startedAt ?? 0) - child.createdAt).toBeGreaterThanOrEqual(250);
  });
});

describe("a trigger outside a run", () => {
  it("mints a new run on every call, as before", async () => {
    const tag = tagFor("outside");
    const a = await trigLeaf.trigger({ tag }, { env: vars() });
    const b = await trigLeaf.trigger({ tag }, { env: vars() });
    expect(a.runId).not.toBe(b.runId);
    expect([a.deduplicated, b.deduplicated]).toEqual([false, false]);
    expect((await leafSettled(a.runId)).parentRunId).toBeUndefined();
    await leafSettled(b.runId);
    expect(trigCounts[tag]).toBe(2);
  });

  it("takes no child key from a caller's own options", async () => {
    const tag = tagFor("no-key");
    const parentRunId = (await trigLeaf.trigger({ tag: `${tag}-p` }, { env: vars() })).runId;
    // `childKey` is not an option any more; one smuggled in is ignored.
    const opts = { env: vars(), parentRunId, childKey: "k#0" } as Parameters<typeof trigLeaf.trigger>[1];
    const a = await trigLeaf.trigger({ tag }, opts);
    const b = await trigLeaf.trigger({ tag }, opts);
    expect(a.runId).not.toBe(b.runId);
    expect(a.runId).not.toBe(await deriveTriggeredRunId(parentRunId, "trig-leaf", "k#0"));
    await Promise.all([leafSettled(a.runId), leafSettled(b.runId)]);
  });

  it("derives an id over HTTP only for an admin caller naming the parent", async () => {
    const tag = tagFor("http");
    const post = (body: Record<string, unknown>, auth = true) =>
      SELF.fetch("https://app/admin/runmill/api/tasks/trig-leaf/trigger", {
        method: "POST",
        headers: auth ? { Authorization: "Bearer rm_test_key" } : {},
        body: JSON.stringify({ payload: { tag }, ...body }),
      }).then(async (res) => ({ status: res.status, ...((await res.json()) as { runId: RunId; deduplicated: boolean }) }));

    // A child key without a parent is ignored: two calls, two runs.
    const loose = [await post({ childKey: "k#0" }), await post({ childKey: "k#0" })];
    expect(loose[0]!.runId).not.toBe(loose[1]!.runId);

    // With the parent, the key derives the id and a repeat is the same run.
    const parentRunId = (await trigLeaf.trigger({ tag: `${tag}-p` }, { env: vars() })).runId;
    const first = await post({ parentRunId, childKey: "k#0" });
    const repeat = await post({ parentRunId, childKey: "k#0" });
    const expected = await deriveTriggeredRunId(parentRunId, "trig-leaf", "k#0");
    expect([first.runId, repeat.runId]).toEqual([expected, expected]);
    expect([first.deduplicated, repeat.deduplicated]).toEqual([false, true]);
    await leafSettled(expected);
    expect(trigCounts[tag]).toBe(3);
  });
});

describe("reserved idempotency keys", () => {
  it("refuses a caller's key that starts with an engine prefix, at every entry point", async () => {
    const tag = tagFor("reserved");
    // A caller who knows a parent run id can compute the child id the parent
    // will derive, and would otherwise take its `child:` key first.
    for (const key of ["child:run_0000000000000000000000000", "sched:nightly:1"]) {
      await expect(trigLeaf.trigger({ tag }, { env: vars(), idempotencyKey: key })).rejects.toBeInstanceOf(
        ReservedIdempotencyKeyError
      );
      const res = await SELF.fetch("https://app/admin/runmill/api/tasks/trig-leaf/trigger", {
        method: "POST",
        headers: { Authorization: "Bearer rm_test_key" },
        body: JSON.stringify({ payload: { tag }, idempotencyKey: key }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("reserves");
    }
    // A key that only contains a prefix further in is the caller's own.
    const ok = await trigLeaf.trigger({ tag }, { env: vars(), idempotencyKey: `order:child:${tag}` });
    await leafSettled(ok.runId);
    expect(trigCounts[tag]).toBe(1);
  });
});
