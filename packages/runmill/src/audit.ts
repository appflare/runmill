/**
 * The handler's side of the audit trail (design §8): who an action's actor
 * is, and the environment's log, `${env}:audit:hub`, which takes one entry
 * per human-scale action after the action succeeds.
 *
 * An entry never holds a secret: ids, names, public session ids, a cf-ray,
 * and an IP address only with `audit.ip`. When the log can't take an entry
 * (it can't be reached, or it holds its cap), the whole entry goes to the
 * Worker's log instead and the response still succeeds: the action happened
 * and can't be undone.
 */
import {
  auditDOName,
  AUDIT_DEFAULT_RETENTION_MS,
  AUDIT_MAX_ENTRIES,
  parseDuration,
  retryDOCall,
  type AuditActor,
  type AuditAppendResult,
  type AuditDetail,
  type AuditEntryInput,
  type AuditPage,
  type AuditQuery,
  type AuditTarget,
  type DurationInput,
} from "@runmill/engine";
import type { Authentication, Principal } from "./auth";
import { sdkConfig } from "./config";
import { sessionNow, type StoredPrincipal } from "./sessions";

/** `auth.audit`: how long entries are kept, how many at most, and whether they record the caller's IP. */
export interface AuditOptions {
  /** How long an entry is kept. Default `"90d"`. Age is the only reason one is removed. */
  retention?: DurationInput;
  /**
   * Record the caller's IP address (`CF-Connecting-IP`) on each entry.
   * Default `false`: an IP address is personal data.
   */
  ip?: boolean;
  /**
   * The most entries the log holds. Default 1,000,000. At it, new entries go
   * to the Worker's log instead and `audit.full` is raised; nothing is
   * evicted to make room.
   */
  maxEntries?: number;
}

/** `auth.audit`, resolved. `off` with `audit: false`: nothing is written to the log. */
export interface ResolvedAudit {
  off: boolean;
  retentionMs: number;
  ip: boolean;
  maxEntries: number;
}

/** Refuse an `auth.audit` that can't be used, with a message that names the field. */
export function checkAuditOptions(value: AuditOptions): void {
  if (value.maxEntries !== undefined && (!Number.isInteger(value.maxEntries) || value.maxEntries < 1)) {
    throw new Error(`auth.audit.maxEntries must be a whole number of at least 1 (got ${value.maxEntries})`);
  }
  if (value.retention !== undefined) parseDuration(value.retention);
  if (value.ip !== undefined && typeof value.ip !== "boolean") throw new Error("auth.audit.ip must be true or false");
}

/** `createRunmill`'s `auth.audit`, under a handler's own, field by field. */
export function resolveAudit(own?: AuditOptions | false): ResolvedAudit {
  const base = sdkConfig().auth?.audit;
  if (own === false || (own === undefined && base === false)) {
    return { off: true, retentionMs: AUDIT_DEFAULT_RETENTION_MS, ip: false, maxEntries: AUDIT_MAX_ENTRIES };
  }
  const merged: AuditOptions = { ...(base === false ? {} : base), ...own };
  const maxEntries = merged.maxEntries ?? AUDIT_MAX_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`auth.audit.maxEntries must be a whole number of at least 1 (got ${merged.maxEntries})`);
  }
  return {
    off: false,
    retentionMs: merged.retention === undefined ? AUDIT_DEFAULT_RETENTION_MS : parseDuration(merged.retention),
    ip: merged.ip === true,
    maxEntries,
  };
}

/**
 * The actor of a request: its principal, with the public id of the session
 * it came from, or its grant. Undefined for a request nothing authenticated.
 */
export function requestActor(auth: Authentication | undefined): AuditActor | undefined {
  if (auth === undefined || auth.refused) return undefined;
  if (auth.principal !== undefined) return principalActor(auth.principal, auth.session?.id);
  if (auth.grant !== undefined) return { id: "grant", source: "grant", scope: auth.grant.scope };
  return undefined;
}

/** A principal as an actor: what the log and the run show of it, and nothing else. */
export function principalActor(p: Principal, session?: string): AuditActor {
  return {
    id: p.id,
    ...(p.name === undefined ? {} : { name: p.name }),
    source: p.source,
    role: p.role,
    ...(p.login === undefined ? {} : { login: p.login }),
    ...(session === undefined ? {} : { session }),
  };
}

/** The actor of a session a login just created, which signs in as `principal`. */
export function sessionActor(
  principal: StoredPrincipal,
  kind: "browser" | "cli",
  session: string | undefined
): AuditActor {
  return {
    id: principal.id,
    ...(principal.name === undefined ? {} : { name: principal.name }),
    source: kind === "cli" ? "cli-session" : "session",
    role: principal.role,
    login: principal.login,
    ...(session === undefined ? {} : { session }),
  };
}

/**
 * Whether an actor is a person rather than a machine, for the actions a
 * machine does at thousands a second (triggers, batch triggers, waitpoint
 * completions): those by keys, the env key, service bindings and public
 * tokens are on the run only, never on the log (design §8.2).
 */
export function isPerson(actor: AuditActor | undefined): boolean {
  if (actor === undefined) return false;
  return !(actor.source === "env-key" || actor.source === "key" || actor.source === "internal" || actor.source === "grant");
}

/** What an entry says before the trail stamps it: the rest is the request's. */
export interface AuditNote {
  action: string;
  target: AuditTarget;
  detail?: AuditDetail;
  /** Who did it, when that isn't the request's actor: a login's new session. */
  actor?: AuditActor;
  /** Fold into the same actor's entry for this target from this hour (see `AuditEntryInput.fold`). */
  fold?: true;
}

interface AuditStub {
  auditAppend(args: {
    env: string;
    entries: AuditEntryInput[];
    retentionMs: number;
    maxEntries: number;
  }): Promise<AuditAppendResult>;
  auditList(args: { env: string; query: AuditQuery }): Promise<AuditPage>;
}

const auditStub = (ns: DurableObjectNamespace, env: string): AuditStub =>
  ns.get(ns.idFromName(auditDOName(env))) as unknown as AuditStub;

/** One environment's log, as the handler reads it. */
export function auditLog(ns: DurableObjectNamespace, env: string): Pick<AuditStub, "auditList"> {
  return { auditList: (args) => retryDOCall(() => auditStub(ns, env).auditList(args)) };
}

/**
 * The entries one request records. A route notes what it did; the handler
 * writes the notes once the route has answered, and only when it succeeded
 * (`flush`), so a refused or failed action records nothing. A note marked
 * `now` is written before the route goes on (an environment's destroy is
 * recorded before its walk starts).
 */
export class AuditTrail {
  #notes: AuditNote[] = [];
  #ctx:
    | {
        ns: DurableObjectNamespace;
        env: string;
        actor?: AuditActor;
        ray?: string;
        ip?: string;
        config: ResolvedAudit;
      }
    | undefined;

  /** Tell the trail where it writes and who the request is. Until then it records nothing. */
  bind(ctx: {
    ns: DurableObjectNamespace;
    env: string;
    req: Request;
    actor?: AuditActor;
    config: ResolvedAudit;
  }): void {
    // A call through RunmillInternal carries the headers the calling Worker
    // built, not ones Cloudflare's edge set: its `cf-ray` and
    // `CF-Connecting-IP` say nothing verified, and varying them would
    // defeat folding. Neither is recorded for it.
    const fromEdge = ctx.actor?.source !== "internal";
    const ray = fromEdge ? (ctx.req.headers.get("cf-ray") ?? undefined) : undefined;
    const ip = fromEdge && ctx.config.ip ? (ctx.req.headers.get("CF-Connecting-IP") ?? undefined) : undefined;
    this.#ctx = {
      ns: ctx.ns,
      env: ctx.env,
      config: ctx.config,
      ...(ctx.actor === undefined ? {} : { actor: ctx.actor }),
      ...(ray === undefined || ray === "" ? {} : { ray: ray.slice(0, 64) }),
      ...(ip === undefined || ip === "" ? {} : { ip: ip.slice(0, 64) }),
    };
  }

  /** The request's actor, once bound. */
  get actor(): AuditActor | undefined {
    return this.#ctx?.actor;
  }

  /** Record `note` once the route answers with success. */
  note(note: AuditNote): void {
    this.#notes.push(note);
  }

  /** Record `note` now, whatever the route answers next. */
  async now(note: AuditNote): Promise<void> {
    await this.#write([note]);
  }

  /** Write what the route noted, when it succeeded; forget it otherwise. */
  async flush(succeeded: boolean): Promise<void> {
    const notes = this.#notes;
    this.#notes = [];
    if (succeeded && notes.length > 0) await this.#write(notes);
  }

  async #write(notes: AuditNote[]): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined || ctx.config.off) return;
    const at = sessionNow();
    const entries: AuditEntryInput[] = [];
    for (const note of notes) {
      const actor = note.actor ?? ctx.actor;
      // Nothing authenticated this request, so nothing can be said of who.
      if (actor === undefined) continue;
      entries.push({
        at,
        actor,
        action: note.action,
        target: { kind: note.target.kind, id: note.target.id.slice(0, 512) },
        ...(note.detail === undefined || Object.keys(note.detail).length === 0 ? {} : { detail: note.detail }),
        ...(ctx.ray === undefined ? {} : { ray: ctx.ray }),
        ...(ctx.ip === undefined ? {} : { ip: ctx.ip }),
        ...(note.fold === true ? { fold: true as const } : {}),
      });
    }
    if (entries.length === 0) return;
    let result: AuditAppendResult;
    try {
      result = await retryDOCall(() =>
        auditStub(ctx.ns, ctx.env).auditAppend({
          env: ctx.env,
          entries,
          retentionMs: ctx.config.retentionMs,
          maxEntries: ctx.config.maxEntries,
        })
      );
    } catch (err) {
      for (const entry of entries) console.error("[runmill] audit entry not written to the log", JSON.stringify(entry), err);
      return;
    }
    if (result.full) {
      for (const entry of entries.slice(result.seqs.length)) {
        console.error("[runmill] audit log full; entry kept here instead", JSON.stringify(entry));
      }
    }
  }
}
