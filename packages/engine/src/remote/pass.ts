/**
 * Run one pass of a task inside an app and stream the result back to the
 * engine as frames. This is the app-side half of `protocol.ts`, and it is the
 * same `executeReplay` the Durable Object runs, fed a memo snapshot instead of
 * SQLite and host hooks that write frames instead of rows.
 *
 * A step's completion frame is flushed before the step's result reaches user
 * code, so what the engine has recorded is always a prefix of what ran. The
 * outcome is the last frame; the stream closes after it.
 */
import { EngineError } from "../errors";
import { executeReplay } from "../replay/executor";
import type {
  MemoEntry,
  MemoStore,
  ReplayOptions,
  ReplayOutcome,
  ResidentWaitResult,
  RetryOptions,
  TaskContext,
} from "../replay/types";
import { encodeFrame, type PassBegin, type PassFrame, type WaitPollResult } from "../protocol";
import { appCodeVersion } from "../version";

/**
 * Whether `entry` is what an app pass sends as a `once` step's start: a
 * pending step entry, with its attempt and start time, and the id of the
 * pass that made it (absent from an SDK older than it). Checked by the route
 * the app calls and by the run object.
 */
export function isStepStart(entry: unknown): entry is MemoEntry & { startedAt: number } {
  if (entry === null || typeof entry !== "object") return false;
  const e = entry as Partial<MemoEntry>;
  return (
    e.kind === "step" &&
    e.status === "pending" &&
    typeof e.key === "string" &&
    typeof e.id === "string" &&
    Number.isInteger(e.attempts) &&
    e.attempts! >= 1 &&
    typeof e.startedAt === "number" &&
    (e.startId === undefined || (typeof e.startId === "string" && e.startId.length > 0 && e.startId.length <= 64))
  );
}

export interface PassHost {
  /**
   * Store a `once` step's start in the engine and resolve once it is
   * committed there (see `ReplayOptions.commitStart`). A host without it
   * fails a `once` step with an `EngineError` rather than run it unrecorded.
   */
  commitStart?: ReplayOptions["commitStart"];
  spawnChildren?: ReplayOptions["spawnChildren"];
  createBatch?: ReplayOptions["createBatch"];
  readBatchOutcomes?: ReplayOptions["readBatchOutcomes"];
}

/**
 * How a pass stays alive inside a wait. `maxMs` bounds the stay; `poll` asks
 * the engine whether a token has completed and returns within `timeoutMs`
 * either way, so the pass keeps heartbeating between polls.
 */
export interface ResidentWaitHost {
  maxMs: number;
  poll: (key: string, timeoutMs: number, signal: AbortSignal) => Promise<WaitPollResult>;
}

export interface RunPassOptions<Env = unknown> {
  begin: PassBegin;
  run: (payload: unknown, ctx: TaskContext<Env>) => unknown;
  retry?: RetryOptions;
  env: Env;
  /** Reported in the first frame, so the trace can name where the pass ran. */
  hello?: { deploymentId?: string; region?: string; sdk?: string; instance?: string };
  /**
   * Epoch milliseconds at which the invocation will be killed. A step that
   * would start inside `detachMarginMs` of it is not started: the pass
   * reports a zero-length suspension instead and the engine invokes again.
   */
  deadline?: number;
  detachMarginMs?: number;
  /** Interval of the keepalive frame while the body is busy. Defaults to 5s. */
  heartbeatMs?: number;
  /** Aborts the pass: the engine closed the request, which is how it cancels. */
  signal?: AbortSignal;
  host?: PassHost;
  /**
   * Keep the pass alive through sleeps and token waits that fit inside
   * `maxMs` and the deadline, instead of ending it and being invoked again.
   * Omit it to park every wait.
   */
  residentWait?: ResidentWaitHost;
  warn?: (message: string) => void;
}

/**
 * Where an app pass's body context carries its outcome hold (see
 * `passHoldOf`): a registered symbol, enumerable so a context spread into a
 * scoped one keeps it, and off the `TaskContext` type, like the executor's.
 */
const PASS_HOLD = Symbol.for("runmill.passHold");

/** How long an app pass's outcome waits for the work held on it. */
const OUTCOME_HOLD_MS = 10_000;

/**
 * Hold an app pass's outcome until `work` settles: for an SDK adapter whose
 * body goes on after the pass ended for it, such as an Effect body whose
 * pass scope runs asynchronous finalizers once the run parked. The engine
 * reads the outcome as the end of the pass and closes the request, after
 * which a serverless host may freeze the invocation and the next pass can
 * start; so the outcome waits, up to 10 seconds and never past the
 * invocation's deadline. Undefined for a context that is not an app pass's
 * body.
 */
export function passHoldOf(ctx: TaskContext): ((work: Promise<unknown>) => void) | undefined {
  return (ctx as { [PASS_HOLD]?: (work: Promise<unknown>) => void })[PASS_HOLD];
}

export interface RunningPass {
  /** Newline-delimited frames. Send it as the response body. */
  body: ReadableStream<Uint8Array>;
  /** Settles when the pass ends. Undefined when the pass was aborted first. */
  done: Promise<ReplayOutcome | undefined>;
}

/** The memo snapshot, with each put reported to the engine as a frame. */
class FrameMemoStore implements MemoStore {
  #entries = new Map<string, MemoEntry>();
  constructor(
    entries: MemoEntry[],
    private readonly emit: (frame: PassFrame) => void,
    private readonly now: () => number
  ) {
    for (const e of entries) this.#entries.set(e.key, { ...e });
  }
  all(): MemoEntry[] {
    return [...this.#entries.values()].map((e) => ({ ...e }));
  }
  put(entry: MemoEntry): void {
    this.#entries.set(entry.key, { ...entry });
    // A `once` step's start goes to the engine by `commitStart`, which waits
    // for it to be stored. As a frame too, it could land after an app died
    // before the callback ran, and read as an attempt whose outcome is unknown.
    if (entry.startedAt !== undefined && entry.status === "pending") return;
    this.emit({ t: "step", entry: { ...entry }, at: this.now() });
  }
}

export function runPass<Env = unknown>(opts: RunPassOptions<Env>): RunningPass {
  const encoder = new TextEncoder();
  const { begin } = opts;
  const detachMarginMs = opts.detachMarginMs ?? 15_000;
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  // The engine's clock at dispatch, so a virtual clock a test moved reaches
  // sleeps and retry backoffs computed here.
  const offset = begin.now - Date.now();
  const now = () => Date.now() + offset;

  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  let lastFrameAt = Date.now();
  const emit = (frame: PassFrame): void => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(encodeFrame(frame)));
      lastFrameAt = Date.now();
    } catch {
      closed = true;
    }
  };

  // Work the body's adapter holds the outcome for (see `passHoldOf`).
  const holds: Promise<unknown>[] = [];
  const run: RunPassOptions<Env>["run"] = (payload, ctx) => {
    (ctx as { [PASS_HOLD]?: (work: Promise<unknown>) => void })[PASS_HOLD] = (work) => {
      holds.push(work);
    };
    return opts.run(payload, ctx);
  };

  let resolveDone!: (outcome: ReplayOutcome | undefined) => void;
  const done = new Promise<ReplayOutcome | undefined>((r) => (resolveDone = r));

  // Everything the pass is waiting on, from a sleep timer to an engine poll,
  // stops when the pass is aborted.
  const passAbort = new AbortController();
  opts.signal?.addEventListener("abort", () => passAbort.abort());

  const resident = opts.residentWait;
  const residentWait =
    resident === undefined
      ? undefined
      : (entry: MemoEntry): Promise<ResidentWaitResult> | undefined => {
          if (passAbort.signal.aborted) return undefined;
          const budgetEnd = Math.min(
            Date.now() + resident.maxMs,
            opts.deadline === undefined ? Infinity : opts.deadline - detachMarginMs
          );
          // Memo times are the engine's clock; timers here are real time.
          const wakeAt = entry.resumeAt === undefined ? undefined : entry.resumeAt - offset;
          if (entry.kind === "sleep") {
            if (wakeAt === undefined || wakeAt > budgetEnd) return undefined;
            emit({ t: "waiting", key: entry.key });
            return new Promise<ResidentWaitResult>((resolve) => {
              const timer = setTimeout(() => {
                emit({ t: "resumed", key: entry.key });
                resolve({ type: "completed" });
              }, Math.max(0, wakeAt - Date.now()));
              passAbort.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve({ type: "detach" });
              });
            });
          }
          const until = Math.min(budgetEnd, wakeAt ?? Infinity);
          if (until <= Date.now()) return undefined;
          emit({ t: "waiting", key: entry.key });
          return (async (): Promise<ResidentWaitResult> => {
            while (Date.now() < until && !passAbort.signal.aborted) {
              let polled: WaitPollResult;
              try {
                polled = await resident.poll(
                  entry.key,
                  Math.max(1_000, Math.min(25_000, until - Date.now())),
                  passAbort.signal
                );
              } catch {
                return { type: "detach" };
              }
              if (polled.state === "completed") {
                emit({ t: "resumed", key: entry.key });
                return { type: "completed", result: polled.result };
              }
              if (polled.state === "failed") {
                emit({ t: "resumed", key: entry.key });
                return { type: "failed", error: polled.error };
              }
              if (polled.state === "detach") return { type: "detach" };
            }
            return { type: "detach" };
          })();
        };

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      emit({ t: "hello", ...opts.hello, deadline: opts.deadline });
      const heartbeat = setInterval(() => {
        if (Date.now() - lastFrameAt >= heartbeatMs) emit({ t: "heartbeat" });
      }, Math.max(250, Math.floor(heartbeatMs / 2)));
      const finish = (outcome: ReplayOutcome | undefined) => {
        clearInterval(heartbeat);
        if (outcome) emit({ t: "outcome", outcome });
        if (!closed) {
          closed = true;
          try {
            c.close();
          } catch {
            // The engine went away first. Nothing is listening.
          }
        }
        resolveDone(outcome);
      };
      // The outcome once the held work has settled, or the hold is up.
      const report = (outcome: ReplayOutcome | undefined) => {
        if (holds.length === 0) return finish(outcome);
        const limit = Math.min(OUTCOME_HOLD_MS, (opts.deadline ?? Infinity) - Date.now() - 1_000);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<boolean>((r) => (timer = setTimeout(() => r(true), Math.max(0, limit))));
        void Promise.race([Promise.allSettled(holds).then(() => false), timedOut]).then((late) => {
          if (timer !== undefined) clearTimeout(timer);
          if (late) {
            emit({
              t: "log",
              level: "warn",
              message:
                `the task body's cleanup was still running ${Math.max(0, limit)} ms after the pass ended; ` +
                `the outcome went back without waiting for it`,
            });
          }
          finish(outcome);
        });
      };
      const store = new FrameMemoStore(begin.memo, emit, now);
      executeReplay({
        run: run as ReplayOptions["run"],
        payload: begin.payload,
        store,
        now,
        retry: opts.retry,
        runAttempts: begin.runAttempts,
        // The app's deployment is the code this pass runs, read the way the
        // engine reads it from the hello frame: an empty id is none.
        codeVersion: appCodeVersion("app", opts.hello?.deploymentId)?.id,
        runInfo: begin.runInfo,
        initialMetadata: begin.initialMetadata,
        env: opts.env,
        signal: opts.signal,
        warn: opts.warn ?? ((m) => console.warn(`[runmill] run ${begin.runId}: ${m}`)),
        emitLog: (level, message, data) => emit({ t: "log", level, message, data }),
        emitSpan: (span) => emit({ t: "span", span }),
        metadataOp: (op, key, value) => emit({ t: "metadata", op, key, value }),
        emitStreamChunk: (stream, index, data) => emit({ t: "stream", stream, index, data }),
        emitStreamEnd: (stream, count) => emit({ t: "stream-end", stream, count }),
        residentWait,
        beforeStep: () => {
          if (opts.signal?.aborted) return "detach";
          if (opts.deadline !== undefined && Date.now() + detachMarginMs >= opts.deadline) {
            return "detach";
          }
          return "run";
        },
        // Tells this pass's starts from another runner's of the same pass,
        // which can carry the same start time (see `passStartStep`).
        startId: crypto.randomUUID(),
        commitStart:
          opts.host?.commitStart ??
          (() => Promise.reject(new EngineError("this app's host cannot store a step's start, so a once step cannot run"))),
        spawnChildren: opts.host?.spawnChildren,
        createBatch: opts.host?.createBatch,
        readBatchOutcomes: opts.host?.readBatchOutcomes,
      }).then(
        (outcome) => report(outcome),
        (err) => {
          // The executor only throws on a broken host hook. Report it as a
          // failed pass so the engine records the reason rather than a lost
          // session.
          report({
            type: "failed",
            error: { name: err instanceof Error ? err.name : "Error", message: String(err?.message ?? err) },
            aborted: false,
            runAttempts: begin.runAttempts,
          });
        }
      );
      opts.signal?.addEventListener("abort", () => {
        clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          try {
            c.error(new Error("pass aborted"));
          } catch {
            // Already closed.
          }
        }
        resolveDone(undefined);
      });
    },
    cancel() {
      closed = true;
      resolveDone(undefined);
    },
  });

  return { body, done };
}
