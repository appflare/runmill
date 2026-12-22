/**
 * Roles, and the redacted views of run data.
 *
 * A principal below a run's `dataRole` sees the run without its data: no
 * payload, output, step results, error messages or stacks, log lines,
 * metadata values or stream chunks. Every projection here is an allowlist:
 * it copies the fields it names into a new object and nothing else, so a
 * field added to a shape later stays out of the redacted view until someone
 * adds it here. Never write one as a copy with fields deleted.
 *
 * The handler applies these to HTTP responses, and the run object to the
 * frames it sends a redacted socket, so the two can't disagree.
 */
import type { AlertActivityRow, AlertEvent, AlertGroupRow } from "./alerts";
import type { BatchOutcomeRow } from "./batch";
import type { BulkMemberRow, BulkRecord } from "./bulk";
import type { RunSnapshot } from "./do/runmill";
import type { RunChildRef, RunTrace, TraceSpan } from "./do/trace";
import type { RunSessionInfo } from "./protocol";
import type { CodeVersion, RunCodeVersions, RunVersionChange } from "./version";

/** Who may do what, lowest first. */
export type Role = "viewer" | "operator" | "admin";

export const ROLES: readonly Role[] = ["viewer", "operator", "admin"];

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export const isRole = (value: unknown): value is Role =>
  value === "viewer" || value === "operator" || value === "admin";

/** Whether `role` is at least `need`. */
export function roleMeets(role: Role, need: Role): boolean {
  return RANK[role] >= RANK[need];
}

/** The stricter of two roles; an absent one doesn't count. */
export function stricterRole(a: Role | undefined, b: Role | undefined): Role | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/** The `dataRole` a task gets when neither it nor the environment names one. */
export const DEFAULT_DATA_ROLE: Role = "operator";

/**
 * What a run reads as: the stricter of the role it was stamped with when it
 * was created and its task's current setting. A run with neither (created
 * before stamps, by a task no longer deployed) is `admin`.
 */
export function effectiveDataRole(stamp: Role | undefined, current: Role | undefined): Role {
  return stricterRole(stamp, current) ?? "admin";
}

/**
 * A live-tail socket's view, from the header the handler sets on the upgrade
 * it forwards. A missing or unknown value is `redacted`, so a forwarding
 * path that forgets the header fails closed.
 */
export type RunView = "full" | "redacted";

export const viewOf = (value: string | null | undefined): RunView => (value === "full" ? "full" : "redacted");

/** Copy `keys` of `from` that are set, and nothing else. */
function pick<T extends object, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    if (Object.hasOwn(from, key) && from[key] !== undefined) out[key] = from[key];
  }
  return out;
}

/** An error as its name alone. */
const errorName = (error: { name: string } | undefined): { name: string } | undefined =>
  error === undefined ? undefined : { name: String(error.name) };

// ---------------------------------------------------------------------------
// Run snapshots

/** The fields of a run snapshot a redacted view withholds, as `redacted` names them. */
export const REDACTED_RUN_FIELDS = [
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
] as const;

/**
 * A run snapshot without its data. `payloadJson`, `output`, `metadata` and
 * `streams` are absent, errors carry their name alone, and two fields stand
 * in for what was withheld: `metadataKeys`, and `streamChunks`, the number of
 * chunks of each stream.
 */
export type RedactedRunSnapshot = Omit<
  RunSnapshot,
  "payloadJson" | "output" | "error" | "steps" | "metadata" | "streams" | "attempts" | "session" | "version" | "drift" | "interrupted"
> & {
  error?: { name: string };
  attempts: Array<{ attempt: number; startedAt: number; endedAt?: number; error?: { name: string } }>;
  steps: RedactedStep[];
  session?: Omit<RunSessionInfo, "error">;
  version?: RunCodeVersions;
  drift?: RunSnapshot["drift"];
  interrupted?: RunSnapshot["interrupted"];
  metadataKeys: string[];
  streamChunks: Record<string, number>;
  redacted: readonly string[];
};

export interface RedactedStep {
  key: string;
  id: string;
  kind: RunSnapshot["steps"][number]["kind"];
  seq: number;
  status: RunSnapshot["steps"][number]["status"];
  attempts: number;
  createdAt: number;
  resumeAt?: number;
  tokenId?: string;
  aborted?: boolean;
  startedAt?: number;
  bodyAttempt?: number;
  error?: { name: string };
}

const RUN_KEPT = [
  "id",
  "taskId",
  "status",
  "runAttempts",
  "tags",
  "replayOf",
  "concurrencyKey",
  "idempotencyKey",
  "queueName",
  "parentRunId",
  "rootRunId",
  "batchId",
  "createdAt",
  "dequeuedAt",
  "startedAt",
  "finishedAt",
  "dataRole",
] as const satisfies readonly (keyof RunSnapshot)[];

const STEP_KEPT = [
  "key",
  "id",
  "kind",
  "seq",
  "status",
  "attempts",
  "createdAt",
  "resumeAt",
  "tokenId",
  "aborted",
  "startedAt",
  "bodyAttempt",
] as const;

const SESSION_KEPT = [
  "pass",
  "attempt",
  "app",
  "appUrl",
  "deploymentId",
  "region",
  "instance",
  "state",
  "dispatchedAt",
  "attachedAt",
  "lastSeenAt",
  "endedAt",
] as const satisfies readonly (keyof RunSessionInfo)[];

const codeVersion = (v: CodeVersion | undefined): CodeVersion | undefined =>
  v === undefined ? undefined : (pick(v, ["id", "tag", "source", "app"] as const) as CodeVersion);

const versionChange = (c: RunVersionChange): RunVersionChange => {
  const out = pick(c, ["pass", "at"] as const) as RunVersionChange;
  const version = codeVersion(c.version);
  if (version !== undefined) out.version = version;
  return out;
};

export function redactRunSnapshot(run: RunSnapshot): RedactedRunSnapshot {
  const out = pick(run, RUN_KEPT) as RedactedRunSnapshot;
  // Copied, not shared: a later change to the source must not reach the view.
  out.tags = [...(run.tags ?? [])].map(String);
  const error = errorName(run.error);
  if (error !== undefined) out.error = error;
  if (run.retry !== undefined) {
    out.retry = pick(run.retry, ["maxAttempts", "backoff", "minDelayMs", "maxDelayMs"] as const);
  }
  out.attempts = (run.attempts ?? []).map((a) => {
    const kept: RedactedRunSnapshot["attempts"][number] = pick(a, ["attempt", "startedAt", "endedAt"] as const);
    const e = errorName(a.error);
    if (e !== undefined) kept.error = e;
    return kept;
  });
  out.steps = (run.steps ?? []).map((s) => {
    const kept = pick(s, STEP_KEPT) as RedactedStep;
    const e = errorName(s.error);
    if (e !== undefined) kept.error = e;
    return kept;
  });
  if (run.pendingVersion !== undefined) out.pendingVersion = pick(run.pendingVersion, ["since"] as const);
  if (run.session !== undefined) out.session = pick(run.session, SESSION_KEPT);
  if (run.version !== undefined) {
    const v: RunCodeVersions = { history: (run.version.history ?? []).map(versionChange) };
    const started = codeVersion(run.version.started);
    const latest = codeVersion(run.version.latest);
    if (started !== undefined) v.started = started;
    if (latest !== undefined) v.latest = latest;
    out.version = v;
  }
  if (run.drift !== undefined) {
    out.drift = run.drift.map((d) => {
      const kept = pick(d, ["kind", "count", "pass", "lastPass", "at"] as const) as NonNullable<RunSnapshot["drift"]>[number];
      kept.stepIds = [...(d.stepIds ?? [])].map(String);
      const version = codeVersion(d.version);
      const previous = codeVersion(d.previousVersion);
      if (version !== undefined) kept.version = version;
      if (previous !== undefined) kept.previousVersion = previous;
      return kept;
    });
  }
  if (run.interrupted !== undefined) {
    out.interrupted = run.interrupted.map((p) => pick(p, ["pass", "attempt", "startedAt", "foundAt"] as const));
  }
  out.metadataKeys = Object.keys(run.metadata ?? {}).sort();
  out.streamChunks = {};
  for (const [name, chunks] of Object.entries(run.streams ?? {})) out.streamChunks[name] = chunks.length;
  out.redacted = REDACTED_RUN_FIELDS;
  return out;
}

// ---------------------------------------------------------------------------
// Traces

/** The `meta` keys of a trace span a redacted view keeps. */
export const TRACE_META_KEPT = [
  "app",
  "pass",
  "session",
  "deploymentId",
  "region",
  "codeVersion",
  "memoKey",
  "execution",
  "resumeAt",
  "tokenId",
  "internal",
] as const;

export const REDACTED_TRACE_FIELDS = ["spans.resultJson", "spans.error.message", "spans.meta", "logs"] as const;

export type RedactedTrace = Omit<RunTrace, "logs" | "spans"> & {
  spans: TraceSpan[];
  /** How many log lines the trace held. */
  logCount: number;
  redacted: readonly string[];
};

export function redactTrace(trace: RunTrace): RedactedTrace {
  const run = pick(trace.run, ["id", "taskId", "status", "createdAt", "dequeuedAt", "startedAt", "finishedAt", "app", "dataRole"] as const);
  const spans = (trace.spans ?? []).map((span) => {
    const kept = pick(span, ["id", "parentId", "kind", "name", "startedAt", "endedAt", "attempt", "status", "childRunId"] as const) as TraceSpan;
    const e = errorName(span.error);
    if (e !== undefined) kept.error = e as TraceSpan["error"];
    if (span.meta !== undefined) {
      const meta: Record<string, string | number | boolean> = {};
      for (const key of TRACE_META_KEPT) {
        if (Object.hasOwn(span.meta, key) && span.meta[key] !== undefined) meta[key] = span.meta[key]!;
      }
      if (Object.keys(meta).length > 0) kept.meta = meta;
    }
    return kept;
  });
  const children = (trace.children ?? []).map((c) => pick(c, ["runId", "taskId", "createdAt", "waited", "status"] as const) as RunChildRef);
  return {
    run: run as RunTrace["run"],
    spans,
    children,
    truncated: trace.truncated === true,
    versions: (trace.versions ?? []).map(versionChange),
    logCount: (trace.logs ?? []).length,
    redacted: REDACTED_TRACE_FIELDS,
  };
}

// ---------------------------------------------------------------------------
// Live-tail frames

/**
 * A frame a run object sends a redacted socket, or `undefined` for one it
 * doesn't send it at all. A `status` frame keeps the status, its time and
 * the error's name; `log`, `stream`, `stream-end`, `metadata` and
 * `metadata-append` frames go to full sockets only.
 */
export function redactRunFrame(frame: Record<string, unknown>): Record<string, unknown> | undefined {
  if (frame.type === "status") {
    const out: Record<string, unknown> = { type: "status" };
    if (frame.seq !== undefined) out.seq = frame.seq;
    if (frame.status !== undefined) out.status = frame.status;
    if (frame.updatedAt !== undefined) out.updatedAt = frame.updatedAt;
    const e = errorName(frame.error as { name: string } | undefined);
    if (e !== undefined) out.error = e;
    return out;
  }
  if (frame.type === "snapshot" && frame.run !== undefined) {
    const out: Record<string, unknown> = { type: "snapshot", run: redactRunSnapshot(frame.run as RunSnapshot) };
    if (frame.seq !== undefined) out.seq = frame.seq;
    return out;
  }
  return undefined;
}

/** The fields of a tag stream's run row: index rows, which carry no run data. */
const TAG_ROW_KEPT = [
  "runId",
  "taskId",
  "status",
  "queue",
  "errorName",
  "createdAt",
  "listedAt",
  "updatedAt",
  "startedAt",
  "finishedAt",
  "parentRunId",
  "concurrencyKey",
  "scheduleKey",
  "tags",
  "attempts",
  "batchKey",
  "codeVersion",
  "codeTag",
  "drifted",
  "pruneAt",
] as const;

/**
 * A tag stream's run row, through an allowlist: the rows carry no run data
 * today, and a field added to them later stays out until it is named here.
 */
export function tagRow(row: Record<string, unknown>): Record<string, unknown> {
  return pick(row, TAG_ROW_KEPT);
}

// ---------------------------------------------------------------------------
// Rows of several tasks

export type RedactedBatchOutcomeRow = Omit<BatchOutcomeRow, "outputJson" | "error"> & {
  error?: { name: string };
  redacted: readonly string[];
};

export const REDACTED_BATCH_OUTCOME_FIELDS = ["outputJson", "error.message"] as const;

export function redactBatchOutcome(row: BatchOutcomeRow): RedactedBatchOutcomeRow {
  const out = pick(row, ["ordinal", "taskId", "runId", "ok", "dataRole"] as const) as RedactedBatchOutcomeRow;
  const e = errorName(row.error);
  if (e !== undefined) out.error = e;
  out.redacted = REDACTED_BATCH_OUTCOME_FIELDS;
  return out;
}

export type RedactedBulkMemberRow = Omit<BulkMemberRow, "error"> & { error?: { name: string }; redacted: readonly string[] };

export function redactBulkMember(row: BulkMemberRow): RedactedBulkMemberRow {
  const out = pick(row, ["ordinal", "runId", "taskId", "state", "outcome", "reason", "detail", "createdRunId", "updatedAt"] as const) as RedactedBulkMemberRow;
  const e = errorName(row.error);
  if (e !== undefined) out.error = e;
  out.redacted = ["error.message"];
  return out;
}

const BULK_RECORD_KEPT = [
  "bulkId",
  "kind",
  "name",
  "displayName",
  "source",
  "status",
  "matched",
  "done",
  "skipped",
  "failed",
  "pending",
  "resolvedSince",
  "resolvedUntil",
  "createdAt",
  "updatedAt",
  "finishedAt",
] as const satisfies readonly (keyof BulkRecord)[];

/** A bulk filter's fields: identifiers and times, which a viewer may see (§6.5). */
const BULK_FILTER_KEPT = [
  "since",
  "until",
  "status",
  "taskId",
  "rootOnly",
  "concurrencyKey",
  "scheduleKey",
  "batchKey",
  "drifted",
  "codeVersion",
] as const satisfies readonly (keyof NonNullable<BulkRecord["filter"]>)[];

/** A bulk action's record with `retrying.error` reduced to its name. */
export function redactBulkRecord(record: BulkRecord): BulkRecord & { redacted?: readonly string[] } {
  const out = pick(record, BULK_RECORD_KEPT) as BulkRecord & { redacted?: readonly string[] };
  if (record.filter !== undefined) out.filter = pick(record.filter, BULK_FILTER_KEPT);
  if (record.retrying !== undefined) {
    out.retrying = {
      runId: record.retrying.runId,
      since: record.retrying.since,
      error: { name: String(record.retrying.error.name) } as { name: string; message: string },
    };
    out.redacted = ["retrying.error.message"];
  }
  return out;
}

/** An alert event without an error message: every other field of each event type is an identifier or a count. */
export function redactAlertEvent(event: AlertEvent): AlertEvent {
  switch (event.type) {
    case "run.failed":
      return {
        ...pick(event, ["type", "taskId", "runId", "queue", "at"] as const),
        error: { name: String(event.error.name) } as { name: string; message: string },
      } as AlertEvent;
    case "schedule.missed":
      return pick(event, ["type", "scheduleId", "taskId", "missedTicks", "lastMissedAt", "overdueMs", "reason", "at"] as const) as AlertEvent;
    case "queue.depth":
      return pick(event, ["type", "queue", "depth", "threshold", "at"] as const) as AlertEvent;
    case "run.drifted":
      return {
        ...pick(event, ["type", "taskId", "runId", "kind", "pass", "codeVersion", "previousCodeVersion", "at"] as const),
        stepIds: [...event.stepIds].map(String),
      } as AlertEvent;
    case "task.missing":
      return pick(event, ["type", "taskId", "queue", "runId", "at"] as const) as AlertEvent;
    case "engine.fault":
      return pick(event, ["type", "kind", "queue", "at"] as const) as AlertEvent;
    case "test":
      return pick(event, ["type", "at"] as const) as AlertEvent;
    default:
      // A kind added later: its type and time, until it is named here.
      return pick(event as { type: string; at: number }, ["type", "at"] as const) as unknown as AlertEvent;
  }
}

/** The task an alert event concerns, for judging it by that task's `dataRole`. */
export const alertEventTask = (event: AlertEvent | undefined): string | undefined =>
  event !== undefined && "taskId" in event && typeof event.taskId === "string" ? event.taskId : undefined;

export function redactAlertGroup(group: AlertGroupRow): AlertGroupRow & { redacted?: readonly string[] } {
  const out = pick(group, ["key", "windowStart", "digestAt", "suppressed", "acked", "snoozedUntil"] as const) as AlertGroupRow & {
    redacted?: readonly string[];
  };
  if (group.rule !== undefined) out.rule = { on: group.rule.on, channels: [...group.rule.channels].map(String) };
  if (group.lastEvent !== undefined) {
    out.lastEvent = redactAlertEvent(group.lastEvent);
    out.redacted = ["lastEvent.error.message"];
  }
  return out;
}

export function redactAlertActivity(row: AlertActivityRow): AlertActivityRow {
  return pick(row, ["seq", "at", "kind", "eventType", "channel", "status"] as const) as AlertActivityRow;
}
