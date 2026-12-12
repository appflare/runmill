import type { RunId } from "../id";
import type { SerializedError } from "../serialize";
import type { LogLine, RunStatus } from "./runmill";
import type { RunSessionInfo } from "../protocol";
import type { RunVersionChange } from "../version";

/**
 * Normalized view of one run for a waterfall. The engine keeps the shape flat
 * and links spans through `parentId` instead of nesting them: a flat list
 * stays stable when a later engine version adds a level, and a client that
 * wants a tree builds one in a single pass.
 */

export type TraceSpanKind =
  /** Time between the trigger and the queue admitting the run. */
  | "queue"
  /** One task body attempt, covering its steps, waits, and child runs. */
  | "attempt"
  /** Backoff between one attempt ending and the next starting. */
  | "retry-gap"
  /** Time between the engine asking an app for a pass and the app answering. */
  | "dispatch"
  /**
   * A replay pass that ended without settling. Most often the run's object
   * was reset while it ran (a deploy, an eviction, a crash) or the app
   * running it went away; an error in the engine before the settle does it
   * too. From the pass's start to when it was found cut off; it ended
   * somewhere in between.
   */
  | "interrupted"
  | "step"
  | "wait"
  | "child";

export type TraceSpanStatus = "running" | "waiting" | "completed" | "failed" | "canceled";

export interface TraceSpan {
  /** Stable within one run's trace. Not an id any other object accepts. */
  id: string;
  /** Span this one sits under. Root spans leave it unset. */
  parentId?: string;
  kind: TraceSpanKind;
  name: string;
  startedAt: number;
  /** Unset while the span is still open, which is how a parked wait reads. */
  endedAt?: number;
  /** Run attempt the span belongs to. Queue spans have none. */
  attempt?: number;
  status: TraceSpanStatus;
  error?: SerializedError;
  /** SuperJSON-encoded result of a completed step, resolved from any spill. */
  resultJson?: string;
  childRunId?: RunId;
  /**
   * Facts that only some kinds carry: memo key, replay pass, wait target, and
   * `codeVersion`, the code version id the span's pass ran on when it
   * reported one.
   */
  meta?: Record<string, string | number | boolean>;
}

/** Run identity and lifecycle stamps, for the header and the time axis. */
export interface RunTraceHeader {
  id: RunId;
  taskId: string;
  status: RunStatus;
  /** Trigger time: when the queue accepted the item. */
  createdAt: number;
  /** Queue admission. Unset for a run started without a queue. */
  dequeuedAt?: number;
  /** First replay pass. Unset for a run that never executed. */
  startedAt?: number;
  /** First time the run reached a terminal status. */
  finishedAt?: number;
  /** App that serves the task, when one does. */
  app?: string;
}

/** A run started by this run, awaited or not. */
export interface RunChildRef {
  runId: RunId;
  taskId: string;
  createdAt: number;
  /** True when the parent parked on the child through `triggerAndWait`. */
  waited: boolean;
  /**
   * Left unset by the run Durable Object, which never fans out to children to
   * read their status. A caller that needs it resolves it separately.
   */
  status?: RunStatus;
}

export interface RunTrace {
  run: RunTraceHeader;
  /** Flat, ordered by start time. Tree structure lives in `parentId`. */
  spans: TraceSpan[];
  /** Run log lines, each carrying its replay pass, for interleaving. */
  logs: LogLine[];
  children: RunChildRef[];
  /**
   * True when the run passed the span cap and the oldest rows were dropped,
   * or found more cut-off passes than it keeps (`MAX_INTERRUPTED_PASSES`) and
   * dropped the oldest of those. What remains is the newest, so the waterfall
   * is complete only at its right edge.
   */
  truncated: boolean;
  /**
   * Where the run's code changed between passes, oldest first, as the run
   * snapshot's `version.history` reports it. Empty for a run with no record,
   * which is any run whose engine predates storage v23 and had no pass since.
   */
  versions: RunVersionChange[];
}

/**
 * A replay pass that ended without settling, as the run snapshot reports it.
 * A run keeps its latest `MAX_INTERRUPTED_PASSES`.
 */
export interface RunInterruptedPass {
  pass: number;
  /** Body attempt the pass ran in. */
  attempt: number;
  /** When the pass opened. */
  startedAt: number;
  /**
   * When it was first found cut off: by a read of the run, by the next pass
   * opening, or by the write that ended the run.
   */
  foundAt: number;
}

/** Interrupted passes a run keeps, newest last. */
export const MAX_INTERRUPTED_PASSES = 10;

/** One task body attempt of a run. Step retries stay inside one attempt. */
export interface RunAttemptRecord {
  /** Attempt number, starting at 1. */
  attempt: number;
  startedAt: number;
  /** Unset while the attempt is running or parked. */
  endedAt?: number;
  /** Error that ended the attempt. Unset for the attempt that finished the run. */
  error?: SerializedError;
}

/** A persisted span row, as the run Durable Object stores it. */
export interface SpanRow {
  seq: number;
  kind: "step" | "wait" | "child";
  memoKey: string;
  name: string;
  /** Execution number inside the memo entry: a retried step has several. */
  execution: number;
  /** Run attempt that executed this span. */
  attempt: number;
  /** Replay pass that opened the span. */
  pass: number;
  startedAt: number;
  endedAt?: number;
  status: "running" | "waiting" | "completed" | "failed";
  error?: SerializedError;
  childRunId?: RunId;
  resumeAt?: number;
  tokenId?: string;
  resultJson?: string;
}

const attemptSpanId = (attempt: number) => `attempt:${attempt}`;

/** Engine-internal operations are named with a leading `$`. */
const isInternal = (name: string) => name.startsWith("$");

function attemptStatus(record: RunAttemptRecord, run: RunTraceHeader): TraceSpanStatus {
  if (record.error !== undefined) {
    return record.error.name === "RunCanceled" ? "canceled" : "failed";
  }
  if (record.endedAt !== undefined) return "completed";
  return run.status === "waiting" ? "waiting" : "running";
}


function runStatusAsSpan(status: RunStatus): TraceSpanStatus {
  if (status === "completed" || status === "failed" || status === "canceled") return status;
  return status === "waiting" ? "waiting" : "running";
}

/**
 * Assemble the trace from stored rows. Rows written before this engine version
 * do not exist, so every part is optional: a run with no span rows still
 * returns its queue and attempt framing, and a run with no attempt rows falls
 * back to a single attempt derived from the run's own timestamps.
 */
export function buildTrace(input: {
  run: RunTraceHeader;
  attempts: RunAttemptRecord[];
  spans: SpanRow[];
  logs: LogLine[];
  children: RunChildRef[];
  /** Left unset by a caller that never trims span rows. */
  truncated?: boolean;
  /** App passes of the run, oldest first. Absent for a run executed in the Worker. */
  sessions?: RunSessionInfo[];
  /** Version changes, oldest first. Absent for a caller with no record. */
  versions?: RunVersionChange[];
  /** Passes that ended without settling, oldest first. */
  interrupted?: RunInterruptedPass[];
}): RunTrace {
  const { run } = input;
  const spans: TraceSpan[] = [];
  const versions = [...(input.versions ?? [])].sort((a, b) => a.pass - b.pass);
  /** Version id in effect at `pass`: the newest change at or before it. */
  const versionAt = (pass: number): string | undefined => {
    let found: string | undefined;
    for (const change of versions) {
      if (change.pass > pass) break;
      found = change.version?.id;
    }
    return found;
  };

  if (run.dequeuedAt !== undefined) {
    spans.push({
      id: "queue",
      kind: "queue",
      name: "queued",
      startedAt: run.createdAt,
      endedAt: run.dequeuedAt,
      status: "completed",
    });
  }

  const attempts = [...input.attempts].sort((a, b) => a.attempt - b.attempt);
  const attemptIds = new Set<string>();
  for (const record of attempts) {
    attemptIds.add(attemptSpanId(record.attempt));
    spans.push({
      id: attemptSpanId(record.attempt),
      kind: "attempt",
      name: `attempt ${record.attempt}`,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      attempt: record.attempt,
      status: attemptStatus(record, run),
      error: record.error,
    });
  }
  for (let i = 1; i < attempts.length; i++) {
    const previous = attempts[i - 1]!;
    const next = attempts[i]!;
    if (previous.endedAt === undefined || next.startedAt <= previous.endedAt) continue;
    spans.push({
      id: `retry-gap:${next.attempt}`,
      kind: "retry-gap",
      name: `retry backoff before attempt ${next.attempt}`,
      startedAt: previous.endedAt,
      endedAt: next.startedAt,
      attempt: next.attempt,
      status: "completed",
    });
  }
  // A run stored before attempt records existed still shows one bar, drawn
  // from the run's own lifecycle stamps.
  let fallbackAttemptId: string | undefined;
  if (attempts.length === 0 && run.startedAt !== undefined) {
    fallbackAttemptId = attemptSpanId(1);
    attemptIds.add(fallbackAttemptId);
    spans.push({
      id: fallbackAttemptId,
      kind: "attempt",
      name: "attempt 1",
      startedAt: run.startedAt,
      endedAt: run.finishedAt,
      attempt: 1,
      status: runStatusAsSpan(run.status),
    });
  }

  // One dispatch span per app pass, from the request leaving the engine to
  // the app's first frame. It is where a cold start shows, and where a pass
  // that never attached shows what went wrong.
  for (const session of input.sessions ?? []) {
    const attached = session.attachedAt !== undefined;
    const status: TraceSpanStatus =
      session.state === "dispatching"
        ? "running"
        : attached || session.state === "ended"
          ? "completed"
          : "failed";
    const meta: Record<string, string | number | boolean> = {
      app: session.app,
      pass: session.pass,
      session: session.state,
    };
    if (session.deploymentId !== undefined) meta.deploymentId = session.deploymentId;
    if (session.region !== undefined) meta.region = session.region;
    const sessionVersion = versionAt(session.pass);
    if (sessionVersion !== undefined && session.attachedAt !== undefined) meta.codeVersion = sessionVersion;
    spans.push({
      id: `dispatch:${session.pass}`,
      parentId: attemptIds.has(attemptSpanId(session.attempt))
        ? attemptSpanId(session.attempt)
        : fallbackAttemptId,
      kind: "dispatch",
      name: `dispatch to ${session.app}`,
      startedAt: session.dispatchedAt,
      endedAt: session.attachedAt ?? session.endedAt,
      attempt: session.attempt,
      status,
      error:
        status === "failed" && session.error !== undefined
          ? { name: "DispatchFailed", message: session.error }
          : undefined,
      meta,
    });
  }

  // A pass that never settled. The step it was in is not known unless the
  // pass followed another that was cut off: such a pass writes each step's
  // start, so a run that keeps dying in one step shows which.
  for (const cut of input.interrupted ?? []) {
    const meta: Record<string, string | number | boolean> = { pass: cut.pass };
    const version = versionAt(cut.pass);
    if (version !== undefined) meta.codeVersion = version;
    spans.push({
      id: `interrupted:${cut.pass}`,
      parentId: attemptIds.has(attemptSpanId(cut.attempt)) ? attemptSpanId(cut.attempt) : fallbackAttemptId,
      kind: "interrupted",
      name: `pass ${cut.pass} interrupted`,
      startedAt: cut.startedAt,
      endedAt: cut.foundAt,
      attempt: cut.attempt,
      status: "failed",
      error: {
        name: "PassInterrupted",
        message: "the pass ended without settling",
      },
      meta,
    });
  }

  for (const row of input.spans) {
    const parentId = attemptIds.has(attemptSpanId(row.attempt))
      ? attemptSpanId(row.attempt)
      : fallbackAttemptId;
    const meta: Record<string, string | number | boolean> = {
      memoKey: row.memoKey,
      execution: row.execution,
      pass: row.pass,
    };
    if (row.resumeAt !== undefined) meta.resumeAt = row.resumeAt;
    if (row.tokenId !== undefined) meta.tokenId = row.tokenId;
    const version = versionAt(row.pass);
    if (version !== undefined) meta.codeVersion = version;
    if (isInternal(row.name)) meta.internal = true;
    spans.push({
      id: `span:${row.seq}`,
      parentId,
      kind: row.kind,
      name: row.name,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      attempt: row.attempt,
      status: row.status,
      error: row.error,
      resultJson: row.resultJson,
      childRunId: row.childRunId,
      meta,
    });
  }

  // Ties keep insertion order, which puts a parent ahead of the spans it
  // opened at the same millisecond.
  const order = new Map(spans.map((span, at) => [span.id, at]));
  spans.sort((a, b) => a.startedAt - b.startedAt || order.get(a.id)! - order.get(b.id)!);

  return {
    run,
    spans,
    logs: input.logs,
    children: input.children,
    truncated: input.truncated === true,
    versions,
  };
}
