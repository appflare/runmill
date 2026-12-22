/**
 * The audit trail: who did what, kept in two places by volume (design §8).
 *
 * - **On the run**, at no extra row: how it started (`RunInitiator`), who
 *   canceled it (`RunCanceler`), and who completed each waitpoint it took
 *   (`completedBy` on the wait). Each rides on a write the run, its queue
 *   item or its token object makes anyway.
 * - **In the environment's log**, `${env}:audit:hub`: one row per
 *   human-scale action (a login, a cancel from the dashboard, a key
 *   created), appended by the handler after the action succeeds.
 *
 * These are the wire shapes of both. They live in their own module so
 * `do/runmill.ts` can name them without an import cycle, as `auth.ts` does.
 */
import type { BatchId, BulkId, RunId } from "./id";
import type { Role } from "./redact";

// `redact.ts` reads actors through `auditActorOf`, so this module checks a
// role itself rather than importing one from there.
const isRole = (value: unknown): value is Role => value === "viewer" || value === "operator" || value === "admin";

/**
 * What authenticated the action: a principal's source, or `grant` for a
 * public token, which is a capability for one resource rather than an
 * identity. `internal` is a service binding (P6).
 */
export type AuditActorSource =
  | "internal"
  | "env-key"
  | "key"
  | "cli-session"
  | "session"
  | "authorize"
  | "jwt"
  | "access"
  | "open"
  | "grant";

/** Who did something. Never a secret: ids, names and public session ids only. */
export interface AuditActor {
  /** The principal's id (`key:k_…`, `access:<sub>`, `env-key`, …), or `grant` for a public token. */
  id: string;
  /** What a person is shown: an email, a key's name. */
  name?: string;
  source: AuditActorSource;
  role?: Role;
  /** A grant's scope (`waitpoint:<id>`, `trigger:<task>`, …). */
  scope?: string;
  /** For a session or a CLI session: how it began (`key`, `env-key`, `cloudflare`, `access`). */
  login?: string;
  /** The session's public id (`s_…`), for a session or a CLI session. */
  session?: string;
}

/** What an action acted on. */
export interface AuditTarget {
  /** `run`, `task`, `queue`, `schedule`, `bulk`, `batch`, `key`, `session`, `app`, `environment`, `alert`, `token`, … */
  kind: string;
  id: string;
}

/** Small facts about an action: counts, the method, a reason. Never payloads. */
export type AuditDetail = Record<string, string | number | boolean>;

/** An entry to append. */
export interface AuditEntryInput {
  /** When the action happened, by the handler's clock. */
  at: number;
  actor: AuditActor;
  /** `run.cancel`, `schedule.update`, `key.create`, `session.login`, … */
  action: string;
  target: AuditTarget;
  detail?: AuditDetail;
  /** `cf-ray`, to find the request in Cloudflare's logs. */
  ray?: string;
  /** Only with `audit.ip`: an IP address is personal data. */
  ip?: string;
  /**
   * Fold this entry into the entry of the same action, actor and target
   * from the same clock hour, when there is one, instead of adding a row
   * (see `AuditEntry.count`). Set by the handler for a machine's actions
   * that come at machine rate: a key minting long-lived tokens, a key
   * replaying the same run. Never for a person's.
   */
  fold?: true;
}

/** A stored entry. */
export interface AuditEntry extends Omit<AuditEntryInput, "fold"> {
  /** Order within the environment: every entry has a higher one than the entries before it. */
  seq: number;
  /**
   * How many actions this entry stands for, when entries were folded into
   * it (see `AuditEntryInput.fold`); absent for one. `at` is the first
   * one's time, `last` the latest's, and `detail` the latest's.
   */
  count?: number;
  last?: number;
}

/** What `auditList` filters on. Every field narrows; none lists everything. */
export interface AuditQuery {
  /** `<kind>:<id>`, such as `run:run_…`. */
  target?: string;
  /** An actor id, such as `key:k_…`. */
  actor?: string;
  /** An action, or a family of them ending in `.` (`run.` for every run action). */
  action?: string;
  /** Entries at or after this time. */
  since?: number;
  /** Entries before this time. */
  until?: number;
  /** Entries with a `seq` below this one: the `next` of the page before. */
  before?: number;
  limit?: number;
}

/** A page of entries, newest first. `next` is the `before` of the page after, when there may be one. */
export interface AuditPage {
  entries: AuditEntry[];
  next?: number;
}

/**
 * What an append did. `full` is set when the log holds its cap: the entries
 * were not stored, and the caller writes them to the Worker's log instead.
 * Nothing is evicted to make room.
 */
export interface AuditAppendResult {
  seqs: number[];
  full?: true;
}

/** How long entries are kept by default (`audit.retention`). Age is the only reason one is removed. */
export const AUDIT_DEFAULT_RETENTION_MS = 90 * 24 * 3_600_000;

/**
 * The most entries the log holds by default (`audit.maxEntries`), far beyond
 * what people do in 90 days. At it, the log refuses new entries rather than
 * evicting old ones, and raises `audit.full`.
 */
export const AUDIT_MAX_ENTRIES = 1_000_000;

/** How often the log's alarm deletes entries past retention. */
export const AUDIT_PRUNE_MS = 24 * 3_600_000;

/** Entries one alarm deletes at a time, before it comes back for more. */
export const AUDIT_PRUNE_BATCH = 2_000;

/** The most entries one page lists. */
export const AUDIT_LIST_MAX = 200;

/**
 * The most rows one listing reads. A filter that matches little stops here
 * and answers a `next` to go on from, so no listing reads the whole log.
 */
export const AUDIT_SCAN_MAX = 5_000;

/** The window a folded entry spans: entries fold only into one from the same clock hour. */
export const AUDIT_FOLD_MS = 3_600_000;

/** How many of a target's newest entries an append looks through for one to fold into. */
export const AUDIT_FOLD_LOOKBACK = 20;

/**
 * What a folding entry is stored with, and what a later one must match to
 * fold into it: the action, and the actor's source and id, and its IP
 * address when one is recorded. Undefined for an entry that may not fold:
 * only a machine's, outside any session, do: a key's, the env key's, and a
 * service binding's (`internal:<caller>`, so each caller folds apart). A
 * browser or CLI session that began with a key carries the key's actor id,
 * so the id alone would fold a key's actions into a person's entry.
 */
export function auditFoldKey(entry: Pick<AuditEntryInput, "action" | "actor" | "ip">): string | undefined {
  const a = entry.actor;
  if ((a.source !== "key" && a.source !== "env-key" && a.source !== "internal") || a.session !== undefined) {
    return undefined;
  }
  return JSON.stringify([entry.action, a.source, a.id, entry.ip ?? null]);
}

/** The most entries one append takes: one request records a handful at most. */
export const AUDIT_APPEND_MAX = 50;

/**
 * How a run started (design §8.2). `by` names the principal or grant behind
 * a request that started it, directly or through a replay, a batch or a bulk
 * action; a trigger from code inside the Worker is `{ kind: "code" }`, since
 * there is no request to attribute it to.
 */
export type RunInitiator =
  | { kind: "request"; by: RunActor }
  | { kind: "replay"; runId: RunId; by?: RunActor }
  | { kind: "bulk"; bulkId: BulkId; runId?: RunId; by?: RunActor }
  | { kind: "batch"; batchId: BatchId; by?: RunActor }
  | { kind: "schedule"; schedule: string }
  | { kind: "parent"; runId: RunId; by?: RunActor }
  | { kind: "code" };

/** Who canceled a run: a request's principal or grant, or a bulk action. */
export type RunCanceler = { kind: "request"; by: RunActor } | { kind: "bulk"; bulkId: BulkId };

/**
 * An actor as a run reports it: whole to a principal, and to the holder of
 * a public token (a `run:` token in `runmill/react`, say) only by what
 * signed it in, so a run's token shows nobody's id, name or email.
 */
export type RunActor = AuditActor | { source: AuditActorSource };

/**
 * What a run's queue item and record keep of the request that started it:
 * the actor, and the bulk action that replayed it, as compact JSON. The rest
 * of an initiator (a schedule, a parent, a batch, a replay's source) is read
 * from the run's other start facts, so it costs nothing to keep.
 */
export interface StoredInitiator {
  by?: AuditActor;
  bulk?: BulkId;
}

/** A stored initiator as text: undefined when there is nothing to keep. */
export function storedInitiatorText(value: StoredInitiator | undefined): string | undefined {
  if (value === undefined || (value.by === undefined && value.bulk === undefined)) return undefined;
  return JSON.stringify(value);
}

/** A stored initiator read back; anything that isn't one reads as nothing. */
export function parseStoredInitiator(raw: unknown): StoredInitiator | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    const value = JSON.parse(raw) as { by?: unknown; bulk?: unknown };
    const by = auditActorOf(value.by);
    const bulk = typeof value.bulk === "string" && value.bulk.startsWith("bulk_") ? (value.bulk as BulkId) : undefined;
    if (by === undefined && bulk === undefined) return undefined;
    return { ...(by === undefined ? {} : { by }), ...(bulk === undefined ? {} : { bulk }) };
  } catch {
    return undefined;
  }
}

const SOURCES: ReadonlySet<string> = new Set<AuditActorSource>([
  "internal",
  "env-key",
  "key",
  "cli-session",
  "session",
  "authorize",
  "jwt",
  "access",
  "open",
  "grant",
]);

/** An actor read from stored JSON, keeping only the fields an actor has. */
export function auditActorOf(value: unknown): AuditActor | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || typeof v.source !== "string" || !SOURCES.has(v.source)) return undefined;
  const text = (key: string) => (typeof v[key] === "string" ? { [key]: v[key] as string } : {});
  return {
    id: v.id,
    source: v.source as AuditActorSource,
    ...text("name"),
    ...(isRole(v.role) ? { role: v.role } : {}),
    ...text("scope"),
    ...text("login"),
    ...text("session"),
  };
}

/**
 * The text a cancel's `by` carries for a request's actor. A bulk action's
 * cancel carries its bulk id instead, which is how a bulk tells its own
 * cancel from someone else's.
 */
export const cancelByActor = (actor: AuditActor): string => JSON.stringify({ by: actor });

/** A run's `canceledBy`, from the `by` its cancel recorded: undefined when the cancel named nobody. */
export function runCancelerOf(by: string | undefined): RunCanceler | undefined {
  if (by === undefined) return undefined;
  if (by.startsWith("bulk_")) return { kind: "bulk", bulkId: by as BulkId };
  try {
    const actor = auditActorOf((JSON.parse(by) as { by?: unknown }).by);
    return actor === undefined ? undefined : { kind: "request", by: actor };
  } catch {
    return undefined;
  }
}

/** What a run's start facts say about how it started. */
export interface InitiatorFacts {
  stored?: StoredInitiator;
  replayOf?: RunId;
  scheduleKey?: string;
  parentRunId?: RunId;
  batchId?: BatchId;
}

/**
 * How a run started, from its start facts. A schedule, a parent and a batch
 * are recorded already; a bulk action and a request's actor are what the
 * stored initiator adds. The most specific wins: a schedule's tick, a
 * parent's child, a bulk action's replay, a replay, a batch member, then a
 * plain request.
 */
export function runInitiatorOf(f: InitiatorFacts): RunInitiator {
  const by = f.stored?.by;
  const withBy = by === undefined ? {} : { by };
  if (f.scheduleKey !== undefined && f.replayOf === undefined) return { kind: "schedule", schedule: f.scheduleKey };
  if (f.parentRunId !== undefined) return { kind: "parent", runId: f.parentRunId, ...withBy };
  if (f.stored?.bulk !== undefined) {
    return { kind: "bulk", bulkId: f.stored.bulk, ...(f.replayOf === undefined ? {} : { runId: f.replayOf }), ...withBy };
  }
  if (f.replayOf !== undefined) return { kind: "replay", runId: f.replayOf, ...withBy };
  if (f.batchId !== undefined) return { kind: "batch", batchId: f.batchId, ...withBy };
  if (by !== undefined) return { kind: "request", by };
  return { kind: "code" };
}
