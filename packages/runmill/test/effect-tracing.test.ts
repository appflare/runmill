/**
 * `runmill/effect` spans and the end of an app pass: the spans a body's
 * passes, steps, waits and triggers make through a tracer the app provides,
 * replay included, and an outcome that waits for the pass scope to close.
 * Passes run through `runPass`, the app side of the pass protocol that
 * `runmill/serve`, `next`, `node` and the runner use, each pass given the
 * memo the one before it wrote.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runPass, type MemoEntry, type PassHost, type ReplayOutcome } from "@runmill/engine";
import { runTaskBody } from "../src/context";
import { createTestEngine } from "../src/test";
import * as Runmill from "../src/effect/index";
import { fxLeaf } from "./fixtures/effect";

/** A tracer that keeps every span it makes. */
function testTracer() {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { tracer, spans, layer: Layer.succeed(Tracer.Tracer, tracer) };
}

type Frame = { t: string; entry?: MemoEntry; outcome?: ReplayOutcome };

/** One app pass of `handle`: its frames, and the memo the next pass starts from. */
async function pass(
  handle: { def: { run: (payload: unknown, ctx: any) => unknown } },
  opts: { taskId: string; pass: number; memo: MemoEntry[]; now: number; host?: PassHost; deadline?: number }
) {
  const running = runPass({
    begin: {
      version: 1,
      runId: "run_fx_trace",
      pass: opts.pass,
      attempt: 1,
      ticket: "t",
      taskId: opts.taskId,
      payload: superjson.stringify(null),
      memo: opts.memo,
      runAttempts: 0,
      runInfo: { id: "run_fx_trace", taskId: opts.taskId, queue: "default", createdAt: 0, tags: [], env: "test" },
      initialMetadata: {},
      now: opts.now,
    },
    run: (payload, ctx) => runTaskBody(ctx, payload, (p, c) => handle.def.run(p, c)),
    env: {},
    host: opts.host,
    deadline: opts.deadline,
    warn: () => {},
  });
  const text = await new Response(running.body).text();
  const frames = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Frame);
  const memo = new Map(opts.memo.map((e) => [e.key, e]));
  for (const f of frames) if (f.t === "step" && f.entry) memo.set(f.entry.key, f.entry);
  return { frames, outcome: frames.at(-1)?.outcome, memo: [...memo.values()] };
}

/** A span's shape: name, parent's name, and the attributes that matter here. */
function shape(span: Tracer.NativeSpan, all: Tracer.NativeSpan[]) {
  const parentId = span.parent._tag === "Some" ? span.parent.value.spanId : undefined;
  const parent = all.find((s) => s.spanId === parentId)?.name;
  const attributes = Object.fromEntries([...span.attributes].filter(([k]) => k.startsWith("runmill.")));
  return { name: span.name, parent, attributes, ended: span.status._tag === "Ended" };
}

const leaf = Runmill.task({ id: "fx-trace-leaf", run: () => Effect.succeed(1) });

const traced = Runmill.task({
  id: "fx-traced",
  run: Effect.fn("fx-traced")(function* () {
    const loaded = yield* Runmill.step("load", Effect.succeed(1));
    yield* Runmill.sleep("1 hour", { id: "nap" });
    yield* Runmill.step("send", Effect.succeed(loaded + 1));
    return yield* leaf.triggerAndWait();
  }),
});

describe("runmill/effect tracing", () => {
  it("makes a span per pass, step call, attempt and wait, marking replayed steps and parked waits", async () => {
    const { spans, layer } = testTracer();
    const [handle] = Runmill.provide([traced], layer);
    const host: PassHost = { spawnChildren: async () => {} };
    const now = Date.now();

    const first = await pass(handle as never, { taskId: "fx-traced", pass: 1, memo: [], now, host });
    expect(first.outcome?.type).toBe("suspended");
    const firstRaw = spans.splice(0);
    const firstSpans = firstRaw.map((s) => shape(s, firstRaw));

    const second = await pass(handle as never, { taskId: "fx-traced", pass: 2, memo: first.memo, now: now + 2 * 3_600_000, host });
    expect(second.outcome?.type).toBe("suspended");
    const secondSpans = spans.splice(0);

    const run = {
      "runmill.run.id": "run_fx_trace",
      "runmill.task.id": "fx-traced",
      "runmill.run.attempt": 1,
      "runmill.queue": "default",
      "runmill.environment": "test",
    };
    // First pass: `load` runs, the sleep parks the run.
    expect(firstSpans.filter((s) => s.name.startsWith("Runmill."))).toEqual([
      { name: "Runmill.pass fx-traced", parent: undefined, attributes: { ...run, "runmill.pass.end": "suspended" }, ended: true },
      { name: "Runmill.step load", parent: "fx-traced", attributes: { "runmill.step.id": "load", "runmill.step.replayed": false }, ended: true },
      {
        name: "Runmill.step.attempt load",
        parent: "Runmill.step load",
        attributes: { "runmill.step.id": "load", "runmill.step.attempt": 1 },
        ended: true,
      },
      {
        name: "Runmill.sleep",
        parent: "fx-traced",
        attributes: { "runmill.wait.kind": "sleep", "runmill.wait.id": "nap", "runmill.wait.duration_ms": 3_600_000, "runmill.wait.parked": true },
        ended: true,
      },
    ]);
    // Second pass: `load` comes from storage, with no attempt; the sleep is
    // over; `send` runs; the child wait parks the run.
    expect(secondSpans.map((s) => shape(s, secondSpans)).filter((s) => s.name.startsWith("Runmill."))).toEqual([
      { name: "Runmill.pass fx-traced", parent: undefined, attributes: { ...run, "runmill.pass.end": "suspended" }, ended: true },
      { name: "Runmill.step load", parent: "fx-traced", attributes: { "runmill.step.id": "load", "runmill.step.replayed": true }, ended: true },
      {
        name: "Runmill.sleep",
        parent: "fx-traced",
        attributes: { "runmill.wait.kind": "sleep", "runmill.wait.id": "nap", "runmill.wait.duration_ms": 3_600_000 },
        ended: true,
      },
      { name: "Runmill.step send", parent: "fx-traced", attributes: { "runmill.step.id": "send", "runmill.step.replayed": false }, ended: true },
      {
        name: "Runmill.step.attempt send",
        parent: "Runmill.step send",
        attributes: { "runmill.step.id": "send", "runmill.step.attempt": 1 },
        ended: true,
      },
      {
        name: "Runmill.triggerAndWait fx-trace-leaf",
        parent: "fx-traced",
        attributes: { "runmill.wait.kind": "child", "runmill.trigger.task_id": "fx-trace-leaf", "runmill.wait.parked": true },
        ended: true,
      },
    ]);
    // The body's own span (`Effect.fn`) is the pass span's child, in one trace.
    const passSpan = secondSpans.find((s) => s.name === "Runmill.pass fx-traced")!;
    const bodySpan = secondSpans.find((s) => s.name === "fx-traced")!;
    expect(bodySpan.parent._tag === "Some" && bodySpan.parent.value.spanId).toBe(passSpan.spanId);
    expect(new Set(secondSpans.map((s) => s.traceId)).size).toBe(1);
  });

  it("makes a producer span for a trigger, with the run it started", async () => {
    const engine = await createTestEngine();
    const { spans, layer } = testTracer();
    const run = await Effect.runPromise(
      fxLeaf.trigger({ n: 1 }).pipe(Effect.provide(Layer.merge(Runmill.layerBindings(engine.bindings), layer)))
    );
    const trigger = spans.find((s) => s.name === "Runmill.trigger fx-leaf")!;
    expect(trigger.kind).toBe("producer");
    expect(Object.fromEntries(trigger.attributes)).toEqual({
      "runmill.trigger.task_id": "fx-leaf",
      "runmill.trigger.run_id": run.runId,
      "runmill.trigger.deduplicated": false,
    });
  });

  it("makes no spans without a tracer of the app's", async () => {
    const seen: Array<string | undefined> = [];
    const task = Runmill.task({
      id: "fx-untraced",
      run: () =>
        Runmill.step(
          "look",
          Effect.map(Effect.option(Effect.currentSpan), (s) => (s._tag === "Some" ? s.value.name : undefined))
        ).pipe(Effect.tap((name) => Effect.sync(() => seen.push(name)))),
    });
    const [handle] = Runmill.provide([task]);
    const done = await pass(handle as never, { taskId: "fx-untraced", pass: 1, memo: [], now: Date.now() });
    expect(done.outcome?.type).toBe("completed");
    expect(seen).toEqual([undefined]);
  });
});

describe("runmill/effect on an app host", () => {
  it("returns a parked pass's outcome only once the pass scope's async finalizers are done", async () => {
    const log: string[] = [];
    const task = Runmill.task({
      id: "fx-finalize",
      run: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sleep("50 millis").pipe(Effect.andThen(Effect.sync(() => log.push("finalized"))))
          );
          yield* Runmill.sleep("1 hour");
        }),
    });
    const [handle] = Runmill.provide([task]);
    const done = await pass(handle as never, { taskId: "fx-finalize", pass: 1, memo: [], now: Date.now() });
    expect(done.outcome?.type).toBe("suspended");
    expect(log).toEqual(["finalized"]);
  });

  it("returns the outcome without a finalizer that never ends, once the deadline is near", async () => {
    const task = Runmill.task({
      id: "fx-finalize-forever",
      run: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.never);
          yield* Runmill.sleep("1 hour");
        }),
    });
    const [handle] = Runmill.provide([task]);
    const started = Date.now();
    const done = await pass(handle as never, {
      taskId: "fx-finalize-forever",
      pass: 1,
      memo: [],
      now: started,
      deadline: started + 1_300,
    });
    expect(done.outcome?.type).toBe("suspended");
    expect(Date.now() - started).toBeLessThan(5_000);
    const log = done.frames.find((f) => f.t === "log") as { level?: string; message?: string } | undefined;
    expect(log?.level).toBe("warn");
    expect(log?.message).toContain("cleanup was still running");
  });
});
