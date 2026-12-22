/**
 * Runmill for Effect v4 apps: define and trigger tasks as Effects.
 *
 * ```ts
 * // src/jobs/receipts.ts
 * import * as Runmill from "runmill/effect";
 *
 * export const sendReceipt = Runmill.task({
 *   id: "send-receipt",
 *   payload: Schema.Struct({ orderId: Schema.String }),
 *   success: Receipt,
 *   run: Effect.fn("send-receipt")(function* (payload) {
 *     const orders = yield* Orders;
 *     const mailer = yield* Mailer;
 *     const order = yield* Runmill.step("load-order", orders.get(payload.orderId), { success: Order });
 *     yield* Runmill.sleep("1 day");
 *     yield* Runmill.step("send", mailer.send(order), { retry: { maxAttempts: 2 }, timeout: "30 seconds" });
 *     return new Receipt({ orderId: order.id });
 *   }),
 * });
 *
 * // src/worker.ts: the entry exports the class as `Runmill`, so it imports
 * // `provide` by name rather than the `Runmill` namespace.
 * import { provide } from "runmill/effect";
 * import { createRunmill } from "runmill/worker";
 *
 * export const Runmill = createRunmill({
 *   tasks: provide([sendReceipt], Layer.merge(OrdersLive, MailerLive)),
 * });
 * ```
 *
 * A task body is an Effect run from the top on every replay pass, as a core
 * task body is: `step` results are stored and handed back, waits park the
 * run, and code between steps runs again on every pass. Each pass runs the
 * body in a fiber of its own, in a `Scope` of its own.
 *
 * **Finalizers run once per pass, not once per run.** When a pass ends by
 * suspension (a wait parks, a step is retried later), the body fiber is
 * interrupted and the pass scope is closed, so a resource acquired before a
 * wait is released when the run parks and acquired again on the next pass.
 * For the same reason `Effect.onInterrupt` around a wait fires every time the
 * run parks on it. A layer given to `provide` is built once per pass in that
 * scope; a `ManagedRuntime` lives as long as you keep it.
 *
 * **Engine calls do not belong in finalizers.** A step or a wait made in a
 * finalizer (`Effect.acquireRelease`'s release, `Effect.ensuring`,
 * `Effect.onInterrupt`) runs on a pass whose body ends by itself, but on a
 * pass that ends because the run parked it never reaches the engine: it is
 * interrupted at once and the finalizer goes on. An engine call left
 * running in an uninterruptible region ends the same way when the pass
 * ends, so the pass scope always closes.
 *
 * **Do not race or time out a step or a wait.** `Effect.timeout` or
 * `Effect.race` around `step` or a wait cannot be honored: a replay would
 * take a different path from the pass that recorded it. Around a step the
 * run log carries a warning. Around a wait it depends on the host: on a
 * Worker the wait parks the run at once, the timeout never fires and
 * nothing is logged; on an app host a wait can stay resident for a few
 * seconds (5 by default) before it parks, and a shorter `Effect.timeout`
 * does fire there, taking a path the next pass will not. Put the timeout
 * inside the step (its `timeout` option applies one to each attempt), and
 * give a token wait its own `timeout` option.
 *
 * **Engine calls run one at a time.** Concurrent steps (`Effect.all` with
 * `concurrency`) run one after the other, and a wait or `triggerAndWait`
 * waits for a running step; a step beside a wait an app host keeps
 * resident waits for the wait. Inside a step's effect, `step`, the waits,
 * `triggerAndWait` and batches die at once.
 *
 * **Ids must be unique across concurrent branches.** The engine tells two
 * steps with the same id apart only by the order they reach it, and waits
 * without an id only by their position, and concurrent branches can reach
 * them in another order on the next pass, swapping their results or wake
 * times. So a step in a branch that runs beside others needs an id no
 * other branch uses (put the item's key in it:
 * `Runmill.step(\`notify-${user.id}\`, ...)`), and so does every wait in
 * one (`Runmill.sleep("7 days", { id: "escalate" })`,
 * `Runmill.waitForToken({ id })`). Concurrent waits still run one after
 * another: the first parks the run, the next pass gets past it and parks
 * on the next, so the total is the sum of their durations. A step whose id
 * is already running, and a wait without an id entered while another call
 * is pending, die saying so; but that guard is best effort, since it sees
 * only calls that overlap in time: two branches that use one id without
 * overlapping on this pass get no error, and may swap on the next. A loop
 * that runs one id one call at a time is fine.
 *
 * **Values are stored as JSON or SuperJSON.** Give a step, a task payload,
 * a task output or a token wait an Effect schema to store values through
 * `Schema.toCodecJson`, which keeps `Option`, `DateTime`, `Schema.Class`
 * instances and the rest as themselves. Without one, values go through
 * SuperJSON as they are, which keeps plain data, `Date`, `Map`, `Set` and
 * `bigint`, and a value holding a class instance fails with a message that
 * asks for a schema.
 *
 * **Spans go through the app's `Tracer`.** Each pass, step call, step
 * attempt, wait and trigger makes a span through the tracer the layer or
 * runtime given to `provide` supplies (an OTLP tracer layer, say). A step
 * replayed from storage has `runmill.step.replayed` set and no attempt span.
 * With only Effect's built-in tracer no spans are made.
 *
 * Every fiber of a pass runs on a scheduler that dispatches through
 * microtasks, so the engine sees a body that forks and joins fibers between
 * its calls as one that does one thing at a time.
 *
 * Requires Effect v4 (`effect` >= 4.1).
 */
export {
  AbortRun,
  ChildRunFailed,
  IdempotencyKeyReserved,
  PayloadInvalid,
  PayloadTooLarge,
  QueueUnknown,
  ReplayPayloadUnavailable,
  ResultTimeout,
  RunFailed,
  RunmillError,
  ScheduleNotFound,
  StepFailed,
  StepOutcomeUnknown,
  TaskDisabled,
  WaitTimeout,
  type ErrorInfo,
  type TriggerError,
} from "./errors";
export { Bindings, CurrentRun, layerApp, layerBindings, type BindingsShape, type CurrentRunShape } from "./services";
export { AuthorizeError, Authorizer, authorizer, mount, type AuthorizeResult, type RunmillHttpHandler } from "./http";
export {
  batches,
  bulk,
  metrics,
  publicToken,
  queues,
  runs,
  schedules,
  verifyPublicToken,
  waitpoints,
  type ScheduleChanges,
  type ScheduleCreateOptions,
  type ScheduleTask,
} from "./operations";
export {
  abort,
  completeToken,
  createToken,
  metadata,
  sleep,
  sleepUntil,
  step,
  stream,
  waitForToken,
  type CreateTokenOptions,
  type SleepOptions,
  type Schema,
  type StepEffect,
  type StepOptions,
  type WaitForTokenOptions,
} from "./ops";
export {
  batch,
  EffectSchedule,
  EffectTask,
  provide,
  Run,
  schedule,
  task,
  type BatchOutcome,
  type BatchResult,
  type Bound,
  type ProvidableTask,
  type Provided,
  type Retention,
  type ScheduleDef,
  type ServicesOf,
  type TaskDef,
  type TriggerAndWaitOptions,
  type TriggerOptions,
} from "./task";
export type { DurationLike } from "./codec";
export type { RetryOptions } from "./retry";
export type { WaitToken } from "../ambient";
export type { SchedulePayload } from "../schedule";
