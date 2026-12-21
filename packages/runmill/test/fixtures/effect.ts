/**
 * Effect task fixtures for the `runmill/effect` suites. Each records what
 * its passes saw in `fx`, keyed by the payload's `key`, so a test can tell
 * one pass from the next.
 */
import * as Cause from "effect/Cause";
import * as Chunk from "effect/Chunk";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Runmill from "../../src/effect/index";
import { withHostServices } from "../../src/effect/host";

/** What each run's passes saw, by payload key. */
export const fx = {
  events: new Map<string, unknown[]>(),
  push(key: string, value: unknown): void {
    const list = this.events.get(key) ?? [];
    list.push(value);
    this.events.set(key, list);
  },
  of(key: string): unknown[] {
    return this.events.get(key) ?? [];
  },
  builds: { layer: 0, layerReleased: 0, runtime: 0, flaky: 0 },
  /** Set by a test: the next build of `FlakyLive` fails. */
  flakyArmed: false,
};

const record = (key: string, value: unknown) => Effect.sync(() => fx.push(key, value));

// Schemas and errors

export class Order extends Schema.Class<Order>("Order")({
  id: Schema.String,
  placedAt: Schema.DateTimeUtc,
  coupon: Schema.Option(Schema.String),
}) {}

export class Receipt extends Schema.Class<Receipt>("Receipt")({
  orderId: Schema.String,
  approvedBy: Schema.String,
  placedAt: Schema.DateTimeUtc,
}) {}

export const Decision = Schema.Struct({ approved: Schema.Boolean, by: Schema.String });

export class CardDeclined extends Data.TaggedError("CardDeclined")<{
  readonly last4: string;
  readonly at: Date;
}> {}

export class CardDeclinedS extends Schema.TaggedError<CardDeclinedS>()("CardDeclinedS", {
  last4: Schema.String,
}) {}

export class Oops extends Data.TaggedError("Oops")<{ readonly reason: string }> {}

export class Point extends Data.Class<{ readonly x: number }> {}

export const OrderId = Schema.String.pipe(Schema.brand("OrderId"));

// Services

export class Counter extends Context.Service<Counter, { readonly next: Effect.Effect<number> }>()("test/Counter") {}

/** Built per pass, released when the pass ends; reads `Bindings`. */
export const CounterLive = Layer.effect(Counter)(
  Effect.gen(function* () {
    const bindings = yield* Runmill.Bindings;
    if (bindings.env === undefined) return yield* Effect.die(new Error("no bindings"));
    fx.builds.layer += 1;
    yield* Effect.addFinalizer(() => Effect.sync(() => (fx.builds.layerReleased += 1)));
    let n = 0;
    return { next: Effect.sync(() => ++n) };
  })
);

export class Shared extends Context.Service<Shared, { readonly id: number }>()("test/Shared") {}

export const sharedRuntime = ManagedRuntime.make(
  Layer.effect(Shared)(
    Effect.sync(() => {
      fx.builds.runtime += 1;
      return { id: fx.builds.runtime };
    })
  )
);

// Tasks

export const fxLeaf = Runmill.task({
  id: "fx-leaf",
  // An Effect duration, converted where the task is defined.
  retention: { completedRuns: "2 hours" },
  payload: Schema.Struct({ n: Schema.Number }),
  run: (payload) => Effect.succeed(payload.n),
});

/** A step, a sleep and a token wait, with schemas throughout. */
export const fxOrder = Runmill.task({
  id: "fx-order",
  payload: Schema.Struct({
    key: Schema.String,
    at: Schema.DateTimeUtc,
    coupon: Schema.Option(Schema.String),
  }),
  success: Receipt,
  run: Effect.fn("fx-order")(function* (payload) {
    const counter = yield* Counter;
    const pass = yield* counter.next;
    const order = yield* Runmill.step(
      "load-order",
      Effect.sync(() => {
        fx.push(`${payload.key}:loads`, 1);
        return new Order({ id: payload.key, placedAt: payload.at, coupon: payload.coupon });
      }),
      { success: Order }
    );
    yield* Effect.logInfo("loaded order", order.id).pipe(Effect.annotateLogs({ orderId: order.id }));
    yield* record(payload.key, {
      pass,
      order: order instanceof Order,
      placedAt: DateTime.isDateTime(order.placedAt),
      coupon: Option.isOption(order.coupon) ? Option.getOrNull(order.coupon) : "not an option",
    });
    yield* Runmill.sleep("1 hour");
    const decision = yield* Runmill.waitForToken({ id: `fx-approve-${payload.key}`, success: Decision });
    yield* Runmill.step("send", Effect.succeed("sent"));
    return new Receipt({ orderId: order.id, approvedBy: decision.by, placedAt: order.placedAt });
  }),
});

/**
 * A body that forks and joins fibers between engine calls, then triggers
 * with a payload that changes on every pass. Run one thing at a time, the
 * trigger keeps its child by order; seen as waiting on outside work, the
 * second pass fails the run instead.
 */
export const fxSequential = Runmill.task({
  id: "fx-sequential",
  run: Effect.fn("fx-sequential")(function* (payload: {
    key: string;
    mode: "sync" | "default-scheduler" | "timer";
  }) {
    const a = yield* Runmill.step("a", Effect.succeed(1));
    const region = Effect.gen(function* () {
      const fibers = yield* Effect.all([Effect.forkChild(Effect.succeed(1)), Effect.forkChild(Effect.succeed(2))]);
      const joined = yield* Effect.all(fibers.map((f) => Fiber.join(f)), { concurrency: "unbounded" });
      return joined.reduce((x, y) => x + y, 0);
    });
    const sum =
      payload.mode === "default-scheduler"
        ? yield* region.pipe(Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler()))
        : yield* region;
    if (payload.mode === "timer") yield* Effect.promise(() => new Promise((r) => setTimeout(r, 0)));
    const passes = fx.of(payload.key).length;
    const child = yield* fxLeaf.trigger({ n: passes });
    yield* record(payload.key, child.runId);
    yield* Runmill.sleep("1 minute");
    return a + sum;
  }),
});

const charge = (mode: string, key: string) => {
  const attempt = Effect.sync(() => fx.push(`${key}:attempts`, 1));
  switch (mode) {
    case "schema":
      return Runmill.step("charge", attempt.pipe(Effect.andThen(Effect.fail(new CardDeclinedS({ last4: "4242" })))), {
        retry: { maxAttempts: 2, minDelay: "1s" },
        error: CardDeclinedS,
      }).pipe(
        Effect.catchTag("CardDeclinedS", (e) =>
          Effect.succeed({ tag: e._tag, last4: e.last4, instance: e instanceof CardDeclinedS, message: e.message })
        )
      );
    case "defect":
    case "injected":
      return Runmill.step("charge", attempt.pipe(Effect.andThen(Effect.die(new Error("card reader on fire")))), {
        retry: { maxAttempts: 2, minDelay: "1s" },
      }).pipe(
        Effect.catchTag("StepFailed", (e) =>
          Effect.succeed({ tag: e._tag, stepId: e.stepId, attempts: e.attempts, error: e.error })
        )
      );
    case "uncaught":
      return Runmill.step(
        "charge",
        attempt.pipe(Effect.andThen(Effect.fail(new CardDeclined({ last4: "0000", at: new Date(0) })))),
        { retry: { maxAttempts: 2, minDelay: "1s" } }
      );
    default:
      return Runmill.step(
        "charge",
        attempt.pipe(Effect.andThen(Effect.fail(new CardDeclined({ last4: "4242", at: new Date(5) })))),
        { retry: { maxAttempts: 2, minDelay: "1s" } }
      ).pipe(
        Effect.catchTag("CardDeclined", (e) =>
          Effect.succeed({
            tag: e._tag,
            last4: e.last4,
            at: e.at instanceof Date ? e.at.getTime() : "not a date",
            instance: e instanceof CardDeclined,
            message: e.message,
          })
        )
      );
  }
};

/** Typed step failures, restored on the live pass and on every replay. */
export const fxCharge = Runmill.task({
  id: "fx-charge",
  retry: { maxAttempts: 3, minDelay: "10ms" },
  run: Effect.fn("fx-charge")(function* (payload: {
    key: string;
    mode: "structural" | "schema" | "defect" | "uncaught" | "injected";
  }) {
    const caught = yield* charge(payload.mode, payload.key);
    yield* record(payload.key, caught);
    yield* Runmill.sleep("1 minute");
    return "done";
  }),
});

/** `AbortRun` in a step or the body. */
export const fxAbort = Runmill.task({
  id: "fx-abort",
  retry: { maxAttempts: 3, minDelay: "10ms" },
  run: Effect.fn("fx-abort")(function* (payload: { key: string; mode: "step" | "body" | "step-die" | "caught" }) {
    const attempt = Effect.sync(() => fx.push(`${payload.key}:attempts`, 1));
    if (payload.mode === "body") return yield* Runmill.abort("bad body");
    if (payload.mode === "step-die") {
      yield* Runmill.step("validate", attempt.pipe(Effect.andThen(Effect.die(new Runmill.AbortRun({ message: "died" })))));
      return "unreachable";
    }
    const validated = Runmill.step("validate", attempt.pipe(Effect.andThen(Runmill.abort("bad input"))));
    if (payload.mode === "step") {
      yield* validated;
      return "unreachable";
    }
    const caught = yield* validated.pipe(Effect.catchTag("AbortRun", (e) => Effect.succeed(e.message)));
    yield* record(payload.key, caught);
    yield* Runmill.sleep("1 minute");
    return caught;
  }),
});

/** What an uncaught failure of the body becomes. */
export const fxExit = Runmill.task({
  id: "fx-exit",
  retry: { maxAttempts: 2, minDelay: "10ms" },
  run: Effect.fn("fx-exit")(function* (payload: { key: string; mode: "typed" | "timeout" | "interrupt" | "defect" }) {
    yield* record(payload.key, "pass");
    if (payload.mode === "typed") return yield* new Oops({ reason: "no luck" });
    if (payload.mode === "timeout") return yield* Runmill.waitForToken({ id: `fx-exit-${payload.key}`, timeout: "1 minute" });
    if (payload.mode === "defect") return yield* Effect.die(new RangeError("out of range"));
    return yield* Effect.interrupt;
  }),
});

/** Values that do and do not survive storage, with and without a schema. */
export const fxValues = Runmill.task({
  id: "fx-values",
  run: Effect.fn("fx-values")(function* (payload: {
    key: string;
    mode: "schema" | "plain" | "unknown" | "option" | "datetime" | "chunk" | "data" | "class";
  }) {
    const when = DateTime.makeUnsafe(Date.UTC(2026, 0, 2));
    if (payload.mode === "schema") {
      const opt = yield* Runmill.step("opt", Effect.succeed(Option.some(3)), { success: Schema.Option(Schema.Number) });
      const dt = yield* Runmill.step("dt", Effect.succeed(when), { success: Schema.DateTimeUtc });
      const ch = yield* Runmill.step("chunk", Effect.succeed(Chunk.make(1, 2)), { success: Schema.Chunk(Schema.Number) });
      const cls = yield* Runmill.step(
        "class",
        Effect.succeed(new Order({ id: "o", placedAt: when, coupon: Option.none() })),
        { success: Order }
      );
      const brand = yield* Runmill.step("brand", Effect.succeed(OrderId.make("o-1")), { success: OrderId });
      yield* record(payload.key, {
        opt: Option.isSome(opt) ? opt.value : "none",
        dt: DateTime.isDateTime(dt) ? DateTime.toEpochMillis(dt) : "not a DateTime",
        chunk: Chunk.isChunk(ch) ? Chunk.toArray(ch) : "not a chunk",
        cls: cls instanceof Order && Option.isNone(cls.coupon),
        brand,
      });
      yield* Runmill.sleep("1 minute");
      return "ok";
    }
    if (payload.mode === "unknown") {
      // Compiles: an effect of unknown success is not checked against its schema.
      yield* Runmill.step("raw", Effect.succeed(JSON.parse('"not a number"') as unknown), { success: Schema.Number });
      return "unreachable";
    }
    if (payload.mode === "plain") {
      const plain = yield* Runmill.step("plain", Effect.succeed({ d: new Date(7), m: new Map([["k", 1n]]), s: new Set([1]), b: OrderId.make("o-2") }));
      yield* record(payload.key, {
        d: plain.d instanceof Date,
        m: plain.m instanceof Map && plain.m.get("k") === 1n,
        s: plain.s instanceof Set,
        b: plain.b,
      });
      yield* Runmill.sleep("1 minute");
      return "ok";
    }
    const value =
      payload.mode === "option"
        ? Option.some(1)
        : payload.mode === "datetime"
          ? when
          : payload.mode === "chunk"
            ? Chunk.make(1)
            : payload.mode === "data"
              ? new Point({ x: 1 })
              : new Order({ id: "o", placedAt: when, coupon: Option.none() });
    yield* Runmill.step(`bare-${payload.mode}`, Effect.succeed({ nested: [value] }));
    return "unreachable";
  }),
});

/** Concurrent steps and waits, and calls made inside a step. */
export const fxConcurrent = Runmill.task({
  id: "fx-concurrent",
  run: Effect.fn("fx-concurrent")(function* (payload: {
    key: string;
    mode: "steps" | "waits" | "two-sleeps" | "nested" | "trigger-in-step";
  }) {
    const log = (what: string) => Effect.sync(() => fx.push(`${payload.key}:log`, what));
    if (payload.mode === "steps") {
      const both = yield* Effect.all(
        [
          Runmill.step("a", log("a start").pipe(Effect.andThen(Effect.sleep("20 millis")), Effect.andThen(log("a end")), Effect.as(1))),
          Runmill.step("b", log("b start").pipe(Effect.andThen(log("b end")), Effect.as(2))),
        ],
        { concurrency: "unbounded" }
      );
      return both;
    }
    if (payload.mode === "waits") {
      const [, token] = yield* Effect.all(
        [Runmill.sleep("1 hour", { id: "hour" }), Runmill.waitForToken<{ v: number }>({ id: `fx-cw-${payload.key}` })],
        { concurrency: "unbounded" }
      );
      return token.v;
    }
    if (payload.mode === "two-sleeps") {
      yield* Effect.all([Runmill.sleep("1 hour", { id: "short" }), Runmill.sleep("2 hours", { id: "long" })], {
        concurrency: "unbounded",
      });
      return "slept";
    }
    if (payload.mode === "nested") {
      yield* Runmill.step("outer", Runmill.step("inner", Effect.succeed(1)));
      return "unreachable";
    }
    const runId = yield* Runmill.step(
      "spawn",
      ({ attempt }) =>
        fxLeaf.trigger({ n: 7 }).pipe(
          Effect.orDie,
          Effect.tap((run) => record(payload.key, run.runId)),
          Effect.flatMap((run) => (attempt === 1 ? Effect.die(new Error("first attempt fails")) : Effect.succeed(run.runId)))
        ),
      { retry: { maxAttempts: 2, minDelay: "1s" } }
    );
    return runId;
  }),
});

/** Scopes per pass and per attempt. */
export const fxScope = Runmill.task({
  id: "fx-scope",
  run: Effect.fn("fx-scope")(function* (payload: { key: string }) {
    const log = (what: string) => record(payload.key, what);
    yield* Effect.acquireRelease(log("acquire"), () => log("release"));
    yield* Runmill.step(
      "work",
      Effect.addFinalizer(() => log("step finalizer")).pipe(Effect.andThen(log("step body")), Effect.as(1))
    );
    yield* log("after step");
    yield* Runmill.sleep("1 minute").pipe(Effect.onInterrupt(() => log("sleep interrupted")));
    yield* log("after sleep");
    return "done";
  }),
});

/** A step cut short by `Effect.timeout` around it. */
export const fxRace = Runmill.task({
  id: "fx-race",
  run: Effect.fn("fx-race")(function* (_payload: { key: string }) {
    const out = yield* Runmill.step("slow", Effect.sleep("300 millis").pipe(Effect.as("slow done"))).pipe(
      Effect.timeout("10 millis"),
      Effect.option
    );
    return Option.getOrElse(out, () => "timed out");
  }),
});

/** A long step, for a cancel to interrupt. */
export const fxCancel = Runmill.task({
  id: "fx-cancel",
  run: Effect.fn("fx-cancel")(function* (payload: { key: string }) {
    const log = (what: string) => record(payload.key, what);
    yield* Runmill.step(
      "long",
      log("step started").pipe(
        Effect.andThen(Effect.sleep("20 seconds")),
        Effect.onInterrupt(() => log("step interrupted"))
      )
    ).pipe(Effect.onInterrupt(() => log("body interrupted")));
    return "finished";
  }),
});

/** Effect logging to the run log. */
export const fxLog = Runmill.task({
  id: "fx-log",
  run: (_payload: { key: string }) =>
    Effect.logWarning("hello", 42).pipe(
      Effect.annotateLogs("k", "v"),
      Effect.withLogSpan("span"),
      Effect.andThen(Effect.logDebug("hidden at the default level")),
      Effect.as("logged")
    ),
});

/** Services from a layer, built per pass. */
export const fxLayer = Runmill.task({
  id: "fx-layer",
  run: Effect.fn("fx-layer")(function* (payload: { key: string }) {
    const counter = yield* Counter;
    yield* record(payload.key, yield* counter.next);
    yield* Runmill.sleep("1 minute");
    return "ok";
  }),
});

/** Services from a `ManagedRuntime`, built once. */
export const fxRuntime = Runmill.task({
  id: "fx-runtime",
  run: Effect.fn("fx-runtime")(function* (payload: { key: string }) {
    const shared = yield* Shared;
    yield* record(payload.key, shared.id);
    yield* Runmill.sleep("1 minute");
    return shared.id;
  }),
});

/** Registered by its bare handle, never through `provide`. */
export const fxUnprovided = Runmill.task({
  id: "fx-unprovided",
  run: (_payload: { key: string }) => Effect.succeed("never runs"),
});

export const fxChild = Runmill.task({
  id: "fx-child",
  payload: Schema.Struct({ orderId: Schema.String, fail: Schema.Boolean }),
  success: Receipt,
  retry: { maxAttempts: 1 },
  run: (payload) =>
    payload.fail
      ? Effect.fail(new Oops({ reason: `child ${payload.orderId} fails` }))
      : Effect.succeed(
          new Receipt({ orderId: payload.orderId, approvedBy: "child", placedAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1)) })
        ),
});

/** `triggerAndWait` and a waited batch of Effect children. */
export const fxParent = Runmill.task({
  id: "fx-parent",
  run: Effect.fn("fx-parent")(function* (payload: { key: string }) {
    const ok = yield* fxChild.triggerAndWait({ orderId: `${payload.key}-1`, fail: false });
    const failed = yield* fxChild
      .triggerAndWait({ orderId: `${payload.key}-2`, fail: true })
      .pipe(Effect.catchTag("ChildRunFailed", (e) => Effect.succeed(e.error.name)));
    const result = yield* Runmill.batch.triggerAndWait([
      fxChild.with({ orderId: `${payload.key}-3`, fail: false }),
      fxChild.with({ orderId: `${payload.key}-4`, fail: true }),
    ]);
    const page = yield* result.outcomes().pipe(Effect.orDie);
    const rows = page.outcomes.map((row) => (row.ok ? row.output instanceof Receipt && row.output.orderId : row.error.name));
    yield* record(payload.key, { ok: ok instanceof Receipt ? ok.orderId : "not a receipt", failed, rows, total: result.total });
    return "done";
  }),
});

/** Metadata, a stream, a token made in the body, sleepUntil and a batch. */
export const fxMisc = Runmill.task({
  id: "fx-misc",
  run: Effect.fn("fx-misc")(function* (payload: { key: string }) {
    yield* Runmill.metadata.set("stage", "start");
    yield* Runmill.metadata.append("seen", 1);
    const stage = yield* Runmill.metadata.get<string>("stage");
    const token = yield* Runmill.createToken({ timeout: "1 day" });
    const count = yield* Runmill.stream("numbers", Stream.make("a", "b", "c"));
    const batch = yield* Runmill.batch.trigger([fxLeaf.with({ n: 1 }), fxLeaf.with({ n: 2 })]).pipe(Effect.orDie);
    yield* Runmill.sleepUntil(new Date(0));
    yield* record(payload.key, { stage, tokenId: token.id, batchId: batch.batchId });
    const completion = yield* Runmill.waitForToken({ id: token.id, success: Decision });
    return { count, total: batch.total, by: completion.by, metadata: yield* Runmill.metadata.current() };
  }),
});

export const fxDisabled = Runmill.task({
  id: "fx-disabled",
  enabled: (env) => env.isProduction,
  run: (_payload: { key: string }) => Effect.succeed("never"),
});

export const fxSchedule = Runmill.schedule({
  id: "fx-schedule",
  every: "1 hour",
  retention: { completedRuns: "1h" },
  run: ({ scheduledAt }) => Effect.succeed(scheduledAt instanceof Date ? "a date" : "not a date"),
});

// Round 1 fixes

/** Steps under one id: side by side (refused) or one after another (fine). */
export const fxSameId = Runmill.task({
  id: "fx-same-id",
  run: Effect.fn("fx-same-id")(function* (payload: { key: string; mode: "concurrent" | "sequential" }) {
    const notify = (n: number) => Runmill.step("notify", Effect.succeed(n * 10));
    const out =
      payload.mode === "concurrent"
        ? yield* Effect.forEach([1, 2, 3], notify, { concurrency: "unbounded" })
        : yield* Effect.forEach([1, 2, 3], notify);
    yield* record(payload.key, out);
    yield* Runmill.sleep("1 minute");
    return out;
  }),
});

/** A step that fails for good beside a token wait. */
export const fxHandoff = Runmill.task({
  id: "fx-handoff",
  run: Effect.fn("fx-handoff")(function* (payload: { key: string; mode: "concurrent" | "sequential" }) {
    const send = Runmill.step("send", Effect.die(new Error("mail server gone")), { retry: { maxAttempts: 1 } });
    const approval = Runmill.waitForToken({ id: `fx-handoff-${payload.key}` });
    if (payload.mode === "concurrent") yield* Effect.all([send, approval], { concurrency: "unbounded" });
    else yield* Effect.all([send, approval]);
    return "unreachable";
  }),
});

/** Engine calls in uninterruptible regions and in finalizers. */
export const fxUninterruptible = Runmill.task({
  id: "fx-uninterruptible",
  run: Effect.fn("fx-uninterruptible")(function* (payload: { key: string; mode: "acquire-use-release" | "uninterruptible" }) {
    const log = (what: string) => record(payload.key, what);
    yield* Counter;
    yield* Effect.addFinalizer(() => log("pass scope closed"));
    if (payload.mode === "uninterruptible") {
      yield* Effect.uninterruptible(Runmill.sleep("1 minute"));
      return "done";
    }
    return yield* Effect.acquireUseRelease(
      Runmill.step("create", log("created").pipe(Effect.as("vm-1"))),
      () => Runmill.sleep("1 minute").pipe(Effect.as("done")),
      () => log("release").pipe(Effect.andThen(Runmill.step("delete", log("deleted"))), Effect.orDie)
    );
  }),
});

export class Slow extends Context.Service<Slow, { readonly ready: boolean }>()("test/Slow") {}

/** A layer whose acquire awaits a timer, a macrotask, on every pass. */
export const SlowLive = Layer.effect(Slow)(
  Effect.promise(() => new Promise<void>((r) => setTimeout(r, 5))).pipe(Effect.as({ ready: true }))
);

/** Triggers a child with a payload that changes every pass, behind a slow layer. */
export const fxSlowLayer = Runmill.task({
  id: "fx-slow-layer",
  run: Effect.fn("fx-slow-layer")(function* (payload: { key: string }) {
    yield* Slow;
    yield* Runmill.step("a", Effect.succeed(1));
    const child = yield* fxLeaf.trigger({ n: fx.of(payload.key).length });
    yield* record(payload.key, child.runId);
    yield* Runmill.sleep("1 minute");
    return "done";
  }),
});

/** A call to the probe object through `env`: answered at once, the object refuses a request that is not the engine's. */
const callProbe = (env: unknown) => {
  const ns = (env as { RUNMILL: DurableObjectNamespace }).RUNMILL;
  return ns
    .get(ns.idFromName("fx-outside-probe"))
    .fetch("https://probe/")
    .then(async (r) => {
      await r.arrayBuffer();
      return r.status;
    });
};

export class Probe extends Context.Service<Probe, { readonly ping: Effect.Effect<number> }>()("test/Probe") {}

/**
 * A service built on each pass from the run's bindings, as a database client
 * is: it keeps the `env` that `Bindings` gave it. Its build calls the object
 * too, as a connection check would; that is the pass's own work, which
 * builds the body's services, not the body's.
 */
export const ProbeLive = Layer.effect(Probe)(
  Effect.gen(function* () {
    const { env } = yield* Runmill.Bindings;
    yield* Effect.promise(() => callProbe(env));
    return { ping: Effect.promise(() => callProbe(env)) };
  })
);

/**
 * Calls a Durable Object that answers at once (#45), in one of six places,
 * then triggers a child with a payload that changes on every pass. Through
 * `CurrentRun.env`, a service built from `Bindings` or a forked fiber, in
 * the body, the call is work outside the engine, warned about unless the
 * executor's timer sees it, when it fails the run; in a step (with a new id
 * each pass, so it runs on the pass that matches the trigger), or nowhere,
 * it is not the body's. Either way the trigger keeps its child by order.
 */
export const fxOutside = Runmill.task({
  id: "fx-outside",
  run: Effect.fn("fx-outside")(function* (payload: {
    key: string;
    mode: "none" | "current-run" | "awaited-later" | "service" | "in-step" | "forked";
  }) {
    const passes = fx.of(payload.key).length;
    const probe = yield* Probe;
    if (payload.mode === "current-run") {
      const { env } = yield* Runmill.CurrentRun;
      yield* Effect.promise(() => callProbe(env));
    }
    if (payload.mode === "awaited-later") {
      // Awaited after Runmill work, by when the answer is back: no
      // macrotask goes by with nothing in flight, on any isolate.
      const { env } = yield* Runmill.CurrentRun;
      const answer = callProbe(env);
      yield* Runmill.createToken({ id: `fx-outside-${payload.key}` });
      yield* Effect.promise(() => answer);
    }
    if (payload.mode === "service") yield* probe.ping;
    if (payload.mode === "forked") {
      // Fire-and-forget on a fiber of its own, as a telemetry call is.
      const { env } = yield* Runmill.CurrentRun;
      yield* Effect.forkDetach(Effect.promise(() => callProbe(env)));
      yield* Effect.yieldNow;
    }
    if (payload.mode === "in-step") yield* Runmill.step(`ping-${passes}`, probe.ping);
    const child = yield* fxLeaf.trigger({ n: passes });
    yield* record(payload.key, child.runId);
    yield* Runmill.sleep("1 minute");
    return "done";
  }),
});

export class Flaky extends Context.Service<Flaky, { readonly ok: true }>()("test/Flaky") {}

/** A layer whose build fails once when a test arms it, as a connection that cannot be opened would. */
export const FlakyLive = Layer.effect(Flaky)(
  Effect.suspend(() => {
    fx.builds.flaky += 1;
    if (!fx.flakyArmed) return Effect.succeed({ ok: true as const });
    fx.flakyArmed = false;
    return Effect.fail(new Oops({ reason: "no connection" }));
  })
);

/** A body behind a layer that can fail to build; the task retries its body once. */
export const fxFlakyLayer = Runmill.task({
  id: "fx-flaky-layer",
  retry: { maxAttempts: 2, minDelay: "10ms" },
  run: Effect.fn("fx-flaky-layer")(function* (_payload: { key: string }) {
    yield* Flaky;
    return "done";
  }),
});

/** Typed failures that are no objects, or objects of other kinds, with and without a schema. */
export const fxFailValues = Runmill.task({
  id: "fx-fail-values",
  run: Effect.fn("fx-fail-values")(function* (payload: {
    key: string;
    mode: "string-schema" | "string" | "number" | "array" | "option-schema" | "option" | "huge";
  }) {
    const once = { retry: { maxAttempts: 1 } };
    const failing = (() => {
      switch (payload.mode) {
        case "string-schema":
          return Runmill.step("fail", Effect.fail("boom"), { ...once, error: Schema.String });
        case "string":
          return Runmill.step("fail", Effect.fail("boom"), once);
        case "number":
          return Runmill.step("fail", Effect.fail(42), once);
        case "array":
          return Runmill.step("fail", Effect.fail(["a", 1]), once);
        case "option-schema":
          return Runmill.step("fail", Effect.fail(Option.some("x")), { ...once, error: Schema.Option(Schema.String) });
        case "option":
          return Runmill.step("fail", Effect.fail(Option.some("x")), once);
        case "huge":
          return Runmill.step("fail", Effect.fail(new Oops({ reason: "x".repeat(20_000) })), once);
      }
    })() as Effect.Effect<never, unknown, Runmill.CurrentRun>;
    // Uncaught: the step cannot store what it failed with.
    if (payload.mode === "option") return yield* failing;
    const exit = yield* Effect.exit(failing);
    // Park before looking at it: the next pass has only what was stored.
    yield* Runmill.sleep("1 minute");
    const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    const value = Option.getOrUndefined(failure);
    yield* record(
      payload.key,
      Option.isOption(value)
        ? { option: Option.getOrNull(value) }
        : value instanceof Runmill.StepFailed
          ? { tag: value._tag, name: value.error.name }
          : value
    );
    return "done";
  }),
});

/** A typed failure, then the run parks before the body looks at it. */
export const fxFailThenPark = Runmill.task({
  id: "fx-fail-then-park",
  run: Effect.fn("fx-fail-then-park")(function* (payload: { key: string }) {
    const exit = yield* Effect.exit(
      Runmill.step("charge", Effect.fail(new CardDeclinedS({ last4: "4242" })), {
        retry: { maxAttempts: 1 },
        error: CardDeclinedS,
      })
    );
    yield* Runmill.sleep("1 minute");
    const failure = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
    yield* record(payload.key, { instance: failure instanceof CardDeclinedS, last4: (failure as CardDeclinedS).last4 });
    return "done";
  }),
});

/** Two steps whose branches reach the engine in a different order on the second pass. */
export const fxDrift = Runmill.task({
  id: "fx-drift",
  run: Effect.fn("fx-drift")(function* (payload: { key: string }) {
    const pass = fx.of(payload.key).length;
    yield* record(payload.key, pass);
    const late = (n: number): Effect.Effect<void> => (n === 0 ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(late(n - 1))));
    yield* Effect.all(
      [
        // First pass: both at once, a first. Second: a a little later, so b
        // goes first and a queues behind it.
        late(pass === 0 ? 0 : 1).pipe(Effect.andThen(Runmill.step("a", Effect.succeed("a")))),
        Runmill.step("b", Effect.succeed("b")),
      ],
      { concurrency: "unbounded" }
    );
    yield* Runmill.sleep("1 minute");
    return "done";
  }),
});

// Round 2 fixes

/** A sequential body: two steps, then a child whose payload changes every pass. */
export const fxSeqChild = Runmill.task({
  id: "fx-seq-child",
  run: Effect.fn("fx-seq-child")(function* (payload: { key: string; mode: "trigger" | "trigger-and-wait" }) {
    const pass = fx.of(`${payload.key}:passes`).length;
    yield* record(`${payload.key}:passes`, pass);
    yield* Runmill.step("load", Effect.succeed("loaded"));
    yield* Runmill.step("prep", Effect.succeed("prepared"));
    if (payload.mode === "trigger") {
      const child = yield* fxLeaf.trigger({ n: pass }).pipe(Effect.orDie);
      yield* record(payload.key, child.runId);
    } else {
      const receipt = yield* fxChild.triggerAndWait({ orderId: `${payload.key}-${pass}`, fail: false }).pipe(Effect.orDie);
      yield* record(payload.key, receipt.orderId);
    }
    yield* Runmill.sleep("1 minute");
    yield* Runmill.step("after", Effect.succeed("after"));
    yield* Runmill.sleep("1 minute");
    return "done";
  }),
});

/** Two branches with sleeps of different lengths: a step then 7 days, pure work then 2 hours. */
export const fxBranchSleeps = Runmill.task({
  id: "fx-branch-sleeps",
  run: Effect.fn("fx-branch-sleeps")(function* (payload: { key: string; named: boolean }) {
    const log = (what: string) => record(payload.key, what);
    const id = (name: string) => (payload.named ? { id: name } : {});
    const escalation = Runmill.step("charge", Effect.succeed("charged")).pipe(
      Effect.andThen(Runmill.sleep("7 days", id("escalate-wait"))),
      Effect.andThen(Runmill.step("escalate", log("escalate")))
    );
    const reminder = Effect.sync(() => Array.from({ length: 1000 }, (_, i) => i * i).reduce((a, b) => a + b, 0)).pipe(
      Effect.andThen(Runmill.sleep("2 hours", id("remind-wait"))),
      Effect.andThen(Runmill.step("remind", log("remind")))
    );
    yield* Effect.all([escalation, reminder], { concurrency: "unbounded" });
    return "done";
  }),
});

/** A pass that ends while a call holds the lock, with engine calls in finalizers and an uninterruptible waiter. */
export const fxLockAtPassEnd = Runmill.task({
  id: "fx-lock-at-pass-end",
  run: Effect.fn("fx-lock-at-pass-end")(function* (payload: { key: string; mode: "retry" | "trigger-and-wait" }) {
    const log = (what: string) => record(payload.key, what);
    yield* Counter;
    yield* Effect.addFinalizer(() => log("outer finalizer"));
    yield* Effect.addFinalizer(() => Runmill.step("cleanup", log("cleanup ran")).pipe(Effect.ignore));
    const first =
      payload.mode === "retry"
        ? Runmill.step(
            "flaky",
            ({ attempt }) => (attempt === 1 ? Effect.die(new Error("first attempt fails")) : Effect.succeed("ok")),
            { retry: { maxAttempts: 2, minDelay: "1 second" } }
          )
        : fxChild.triggerAndWait({ orderId: `${payload.key}-child`, fail: false }).pipe(Effect.orDie);
    yield* Effect.all([first, Effect.uninterruptible(Runmill.step("b", log("b ran")))], { concurrency: "unbounded" });
    return "done";
  }),
});

/** Two sleeps without ids side by side: the first parks the run before the second is reached. */
export const fxBareSleeps = Runmill.task({
  id: "fx-bare-sleeps",
  run: Effect.fn("fx-bare-sleeps")(function* (_payload: { key: string }) {
    yield* Effect.all([Runmill.sleep("7 days"), Runmill.sleep("1 hour")], { concurrency: "unbounded" });
    return "done";
  }),
});

/** One id in two branches that do not overlap in time: no error. */
export const fxSameIdLate = Runmill.task({
  id: "fx-same-id-late",
  run: Effect.fn("fx-same-id-late")(function* (_payload: { key: string }) {
    const late = (n: number): Effect.Effect<void> => (n === 0 ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(late(n - 1))));
    return yield* Effect.all(
      [Runmill.step("x", Effect.succeed("A")), late(50).pipe(Effect.andThen(Runmill.step("x", Effect.succeed("B"))))],
      { concurrency: "unbounded" }
    );
  }),
});

// Served by the test app (`appHandler`), not by the Worker.

/**
 * A typed step failure, then a body failure that retries the run: the
 * second attempt restores the failure from the error the engine stored.
 */
export const fxAppCharge = Runmill.task({
  id: "fx-app-charge",
  retry: { maxAttempts: 2, minDelay: "10ms" },
  run: Effect.fn("fx-app-charge")(function* (payload: { key: string }) {
    const exit = yield* Effect.exit(
      Runmill.step("charge", Effect.fail(new CardDeclinedS({ last4: "4242" })), {
        retry: { maxAttempts: 1 },
        error: CardDeclinedS,
      })
    );
    const failure = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
    yield* record(payload.key, { instance: failure instanceof CardDeclinedS, last4: (failure as CardDeclinedS).last4 });
    if (fx.of(payload.key).length === 1) return yield* new Oops({ reason: "first attempt" });
    return "done";
  }),
});

/**
 * A token wait with a step behind it, in one pass that stays on the app
 * while it waits. The wait comes first, so the step has to wait its turn:
 * started while the wait is resident, it would be cut off when the wait
 * detached and run again on the next pass.
 */
export const fxAppApproval = Runmill.task({
  id: "fx-app-approval",
  run: Effect.fn("fx-app-approval")(function* (payload: { key: string }) {
    yield* record(payload.key, "pass");
    const [decision, told] = yield* Effect.all(
      [
        Runmill.waitForToken({ id: payload.key, timeout: "1 minute", success: Decision }),
        Runmill.step("tell", record(payload.key, "tell started").pipe(Effect.as("told"))),
      ],
      { concurrency: "unbounded" }
    );
    return `${decision.approved ? "approved" : "rejected"} by ${decision.by}, ${told}`;
  }),
});

/**
 * A stream written between two token waits, so a reader can subscribe
 * before it starts and see it end while the run waits.
 */
export const fxGatedStream = Runmill.task({
  id: "fx-gated-stream",
  run: Effect.fn("fx-gated-stream")(function* (payload: { key: string }) {
    yield* Runmill.waitForToken({ id: `${payload.key}-go` });
    yield* Runmill.stream("words", Stream.make("x", "y"));
    yield* Runmill.waitForToken({ id: `${payload.key}-done` });
    return "done";
  }),
});

/** Set by a test: called when a `fx-once` attempt in `hold` mode reaches its hold, which never ends. */
export const onceHold: { reached: (() => void) | undefined } = { reached: undefined };

/**
 * A `once` step. `hold` stops inside the effect for good, so a test can cut
 * the pass off there; `fail-first` fails the first attempt; `timeout` runs
 * past the step's timeout. A `StepOutcomeUnknown` is the output.
 */
export const fxOnce = Runmill.task({
  id: "fx-once",
  retry: { maxAttempts: 2, minDelay: "10ms" },
  run: Effect.fn("fx-once")(function* (payload: { key: string; mode: "hold" | "fail-first" | "timeout" }) {
    return yield* Runmill.step(
      "refund",
      ({ attempt }) =>
        Effect.gen(function* () {
          fx.push(`${payload.key}:attempts`, attempt);
          if (payload.mode === "fail-first" && attempt === 1) return yield* Effect.die(new Error("declined"));
          if (payload.mode === "hold") {
            onceHold.reached?.();
            return yield* Effect.never;
          }
          if (payload.mode === "timeout") yield* Effect.sleep("2 seconds");
          return `refunded:${attempt}`;
        }),
      { once: true, timeout: payload.mode === "timeout" ? "20 millis" : undefined }
    ).pipe(Effect.catchTag("StepOutcomeUnknown", (e) => Effect.succeed(`unknown:${e.stepId}:${e.attempt}`)));
  }),
});

// A host's services on every pass (`withHostServices`, which runmill/alchemy's
// engine() uses to give Alchemy's WorkerEnvironment): read the way Alchemy's
// runtime accessors read it, from the fiber, in the body and in a step,
// across a sleep that parks the run. `own` provides one itself, which wins.
const hostSecret = Effect.map(Effect.serviceOption(WorkerEnvironment), (env) =>
  Option.isSome(env) ? (env.value.HOST_SECRET as string | undefined) : undefined
);

export const fxHostEnv = Runmill.task({
  id: "fx-host-env",
  payload: Schema.Struct({ key: Schema.String }),
  run: ({ key }) =>
    Effect.gen(function* () {
      const env = yield* Effect.serviceOption(WorkerEnvironment);
      const { env: runEnv } = yield* Runmill.CurrentRun;
      const inStep = yield* Runmill.step("read", hostSecret);
      yield* record(key, { body: yield* hostSecret, inStep, sameAsRunEnv: Option.getOrUndefined(env) === runEnv });
      yield* Runmill.sleep("1 minute");
      return yield* hostSecret;
    }),
});

export const fxHostEnvOwn = Runmill.task({ id: "fx-host-env-own", run: () => hostSecret });

const hostEnv = (env: unknown) => Context.make(WorkerEnvironment, env as Record<string, any>);

/** The Effect fixtures the test app serves. */
export const effectAppTasks = Runmill.provide([fxAppCharge, fxAppApproval]);

/** Every Effect fixture, as the handles the Worker registers. */
export const effectTasks = [
  ...Runmill.provide(
    [
      fxLeaf,
      fxOrder,
      fxSequential,
      fxCharge,
      fxAbort,
      fxExit,
      fxValues,
      fxConcurrent,
      fxScope,
      fxRace,
      fxCancel,
      fxLog,
      fxLayer,
      fxChild,
      fxParent,
      fxDisabled,
      fxSchedule,
      fxMisc,
      fxSameId,
      fxHandoff,
      fxUninterruptible,
      fxFailValues,
      fxFailThenPark,
      fxDrift,
      fxSeqChild,
      fxBranchSleeps,
      fxLockAtPassEnd,
      fxSameIdLate,
      fxBareSleeps,
      fxGatedStream,
      fxOnce,
    ],
    CounterLive
  ),
  ...Runmill.provide([fxSlowLayer], SlowLive),
  ...Runmill.provide([fxOutside], ProbeLive),
  ...Runmill.provide([fxFlakyLayer], FlakyLive),
  ...Runmill.provide([fxRuntime], sharedRuntime),
  ...withHostServices(
    [
      ...Runmill.provide([fxHostEnv]),
      ...Runmill.provide([fxHostEnvOwn], Layer.succeed(WorkerEnvironment, { HOST_SECRET: "own" })),
    ],
    hostEnv
  ),
  fxUnprovided.handle,
];
