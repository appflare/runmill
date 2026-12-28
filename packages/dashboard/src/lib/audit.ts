/**
 * How the dashboard words the audit trail: who an actor is, how a run
 * started, and what a log entry did. Plain functions over the API's shapes,
 * so the run page, the audit log and the tests share one wording.
 */
import type { AuditActor, AuditEntry, RunCanceler, RunInitiator } from "./api";

const LOGIN: Record<string, string> = {
  access: "Access",
  key: "key",
  "env-key": "env key",
  cloudflare: "Cloudflare",
};

/** How an actor signed in, for the parenthesis after their name; undefined when the name says it. */
function how(actor: AuditActor): string | undefined {
  switch (actor.source) {
    case "session":
      return actor.login === undefined ? "session" : LOGIN[actor.login] ?? actor.login;
    case "cli-session":
      return actor.login === undefined ? "CLI" : `CLI, ${LOGIN[actor.login] ?? actor.login}`;
    case "authorize":
      return "app sign-in";
    case "jwt":
      return "identity provider";
    case "access":
      return "Access";
    case "internal":
      return "service binding";
    default:
      return undefined;
  }
}

/** An actor in a sentence: `alice@example.com (Access)`, `key ci`, `a public token (waitpoint)`. */
export function actorLabel(actor: AuditActor): string {
  if (actor.source === "grant") {
    const kind = actor.scope?.slice(0, actor.scope.indexOf(":"));
    return kind === undefined || kind === "" ? "a public token" : `a public token (${kind})`;
  }
  if (actor.source === "key") return `key ${actor.name ?? actor.id.replace(/^key:/, "")}`;
  if (actor.source === "env-key") return "the env key";
  if (actor.source === "open") return "open mode";
  const who = actor.name ?? actor.id;
  const way = how(actor);
  return way === undefined ? who : `${who} (${way})`;
}

/** One line of a run's activity: words, and a run, batch or bulk action to link. */
export interface ActivityLine {
  text: string;
  link?: { to: string; label: string };
  at?: number;
}

const by = (actor: AuditActor | undefined) => (actor === undefined ? "" : ` by ${actorLabel(actor)}`);

/** How a run started, as the run page says it. */
export function initiatorLine(initiator: RunInitiator | undefined): ActivityLine | undefined {
  if (initiator === undefined) return undefined;
  switch (initiator.kind) {
    case "request":
      return { text: `Triggered${by(initiator.by)}` };
    case "replay":
      return { text: `Replayed${by(initiator.by)} from`, link: { to: `/runs/${initiator.runId}`, label: initiator.runId } };
    case "bulk":
      return { text: `Started${by(initiator.by)} by bulk action`, link: { to: `/bulk/${initiator.bulkId}`, label: initiator.bulkId } };
    case "batch":
      return { text: `Started${by(initiator.by)} in batch`, link: { to: `/batches/${initiator.batchId}`, label: initiator.batchId } };
    case "schedule":
      return { text: `Started by schedule ${initiator.schedule}` };
    case "parent":
      return { text: `Triggered${by(initiator.by)} by run`, link: { to: `/runs/${initiator.runId}`, label: initiator.runId } };
    case "code":
      return { text: "Triggered by the Worker's code" };
  }
}

/** Who canceled a run, as the run page says it. */
export function cancelerLine(canceler: RunCanceler | undefined): ActivityLine | undefined {
  if (canceler === undefined) return undefined;
  if (canceler.kind === "bulk") {
    return { text: "Canceled by bulk action", link: { to: `/bulk/${canceler.bulkId}`, label: canceler.bulkId } };
  }
  return { text: `Canceled${by(canceler.by)}` };
}

/** A log entry for a run, as its activity says it. A trigger and a cancel are the run's own lines already. */
export function runEntryLine(entry: AuditEntry): ActivityLine | undefined {
  if (entry.action === "run.replay") {
    const replay = typeof entry.detail?.runId === "string" ? entry.detail.runId : undefined;
    return {
      text: `Replayed${by(entry.actor)}${replay === undefined ? "" : " as"}`,
      ...(replay === undefined ? {} : { link: { to: `/runs/${replay}`, label: replay } }),
      at: entry.at,
    };
  }
  return undefined;
}

/** What an action is, in words, for the audit log's table. */
export function actionLabel(action: string): string {
  const words: Record<string, string> = {
    "run.trigger": "triggered a run",
    "run.cancel": "canceled a run",
    "run.replay": "replayed a run",
    "batch.trigger": "started a batch",
    "batch.kick": "kicked a batch",
    "waitpoint.complete": "completed a waitpoint",
    "bulk.create": "started a bulk action",
    "bulk.confirm": "confirmed a bulk action",
    "bulk.abort": "aborted a bulk action",
    "bulk.kick": "kicked a bulk action",
    "token.mint": "minted a public token",
    "alert.test": "sent a test alert",
    "alert.ack": "acknowledged an alert",
    "alert.snooze": "snoozed an alert",
    "app.register": "registered an app",
    "app.remove": "removed an app",
    "queue.pause": "paused a queue",
    "queue.resume": "resumed a queue",
    "schedule.update": "changed a schedule",
    "schedule.delete": "deleted a schedule",
    "schedule.pause": "paused a schedule",
    "schedule.resume": "resumed a schedule",
    "schedule.kick": "kicked a schedule",
    "environment.destroy": "destroyed an environment",
    "session.login": "signed in",
    "session.logout": "signed out",
    "session.revoke": "ended a session",
    "session.orphaned": "left a refused session",
    "key.create": "created a key",
    "key.update": "changed a key",
    "key.revoke": "revoked a key",
    "auth.bootstrap-close": "closed Cloudflare sign-in",
    "access.role-set": "changed someone's Access roles",
    "access.role-remove": "removed someone's Access roles",
  };
  return words[action] ?? action;
}

/** Where an entry's target opens in the dashboard, when it is a page of its own. */
export function targetLink(target: AuditEntry["target"]): string | undefined {
  switch (target.kind) {
    case "run":
      return `/runs/${target.id}`;
    case "batch":
      return `/batches/${target.id}`;
    case "bulk":
      return `/bulk/${target.id}`;
    default:
      return undefined;
  }
}

/** An entry's detail as `key=value` pairs, in key order. */
export function detailText(detail: AuditEntry["detail"]): string {
  if (detail === undefined) return "";
  return Object.keys(detail)
    .sort()
    .map((key) => `${key}=${String(detail[key])}`)
    .join(" ");
}
